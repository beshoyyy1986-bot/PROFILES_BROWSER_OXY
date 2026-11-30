import { closeSession, createSession, CloudBrowserError } from "./cloudbrowser";
import { getConfig, saveConfig, type Config } from "./config";
import { hashPassword, hmac, randomHex, safeEqual, verifyPassword } from "./crypto";
import type { Env } from "./env";

export { UserSession } from "./session";
export { ConfigStore } from "./config";

const MASK = "••••••••";
const UID_COOKIE = "bz_uid";
const ADMIN_COOKIE = "bz_admin";
const ADMIN_TTL = 60 * 60 * 12; // 12 ساعة

const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });

function readCookie(req: Request, name: string) {
  const m = (req.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}
const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

async function isAdmin(req: Request, cfg: Config) {
  const tok = readCookie(req, ADMIN_COOKIE);
  if (!tok) return false;
  const [exp, sig] = tok.split(".");
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, await hmac(cfg.secret, "admin." + exp));
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function maskedConfig(cfg: Config, defaultPw: boolean) {
  return {
    cloudbrowser: { ...cfg.cloudbrowser, api_key: cfg.cloudbrowser.api_key ? MASK : "" },
    site_proxy: { ...cfg.site_proxy, password: cfg.site_proxy.password ? MASK : "" },
    session: cfg.session, countries: cfg.countries, default_password_warning: defaultPw,
  };
}

/** يدمج القيم الواردة داخل قسم الإعدادات مع الحفاظ على نوع كل حقل. */
function applySection(section: Record<string, any>, incoming: Record<string, any> | undefined, secretKey?: string) {
  for (const [k, v] of Object.entries(incoming || {})) {
    if (!(k in section)) continue;
    if (k === secretKey && (v === MASK || v == null)) continue;
    if (typeof section[k] === "boolean") section[k] = !!v;
    else if (typeof section[k] === "number") { const n = Number(v); if (Number.isFinite(n)) section[k] = Math.trunc(n); }
    else section[k] = typeof v === "string" ? v.trim() : v;
  }
}

async function handle(req: Request, env: Env, uid: string): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  const body = async () => ((await req.json().catch(() => ({}))) ?? {}) as any;
  const session = () => env.USER_SESSION.get(env.USER_SESSION.idFromName(uid));
  const cfg = await getConfig(env);

  if (path === "/mock") {
    return new Response(
      `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#0c0e13;color:#eef0f6;font-family:system-ui,sans-serif;text-align:center"><div><div style="font-size:42px">🖥️</div><h3>وضع تجريبي (Mock)</h3><p style="color:#9aa3b8">ده عرض وهمي لحد ما تضيف مفتاح الـ API من لوحة الأدمن.</p><p dir="ltr" style="color:#ffd36b;word-break:break-all;padding:0 20px">${esc(url.searchParams.get("u") || "")}</p></div></body></html>`,
      { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // ───── المستخدم ─────
  if (path === "/api/config" && method === "GET") {
    return json({
      countries: cfg.countries, site_proxy_enabled: cfg.site_proxy.enabled, tool_enabled: cfg.cloudbrowser.enabled,
      duration_minutes: cfg.session.duration_minutes, default_start_url: cfg.session.default_start_url,
    });
  }
  if (path === "/api/state" && method === "GET") return json(await session().getState());
  if (path === "/api/start" && method === "POST") return json(await session().start((await body()).slots || {}));
  if (path === "/api/reset" && method === "POST") return json({ ok: true, state: await session().reset() });
  const closeM = path.match(/^\/api\/close\/(\w+)$/);
  if (closeM && method === "POST") return json(await session().closeSlot(closeM[1]));

  // ───── الأدمن ─────
  if (path === "/api/admin/login" && method === "POST") {
    await new Promise((r) => setTimeout(r, 600)); // إبطاء محاولات التخمين
    const { password } = await body();
    if (!(await verifyPassword(String(password || ""), cfg.admin_password_hash))) return json({ ok: false, error: "كلمة المرور غلط" }, 401);
    const exp = Math.floor(Date.now() / 1000) + ADMIN_TTL;
    return json({ ok: true }, 200, { "Set-Cookie": setCookie(ADMIN_COOKIE, `${exp}.${await hmac(cfg.secret, "admin." + exp)}`, ADMIN_TTL) });
  }
  if (path === "/api/admin/logout" && method === "POST") {
    return json({ ok: true }, 200, { "Set-Cookie": setCookie(ADMIN_COOKIE, "", 0) });
  }
  if (path.startsWith("/api/admin/")) {
    if (!(await isAdmin(req, cfg))) return json({ ok: false, error: "غير مصرح" }, 401);

    if (path === "/api/admin/me") return json({ ok: true });

    if (path === "/api/admin/config" && method === "GET") {
      return json(maskedConfig(cfg, await verifyPassword("admin123", cfg.admin_password_hash)));
    }
    if (path === "/api/admin/config" && method === "POST") {
      const data = await body();
      const next: Config = structuredClone(cfg);
      applySection(next.cloudbrowser, data.cloudbrowser, "api_key");
      applySection(next.site_proxy, data.site_proxy, "password");
      applySection(next.session, data.session);
      next.session.duration_minutes = Math.max(1, Math.min(240, next.session.duration_minutes));
      if (Array.isArray(data.countries)) {
        const seen = new Set<string>();
        next.countries = [];
        for (const c of data.countries) {
          const code = String(c?.code || "").trim().toUpperCase();
          const name = String(c?.name || "").trim();
          if (/^[A-Z]{2}$/.test(code) && name && !seen.has(code)) { seen.add(code); next.countries.push({ code, name }); }
        }
      }
      await saveConfig(env, next);
      return json({ ok: true });
    }
    if (path === "/api/admin/password" && method === "POST") {
      const { current, new: pw } = await body();
      if (!(await verifyPassword(String(current || ""), cfg.admin_password_hash))) return json({ ok: false, error: "كلمة المرور الحالية غلط" });
      if (String(pw || "").length < 6) return json({ ok: false, error: "كلمة المرور الجديدة لازم 6 حروف على الأقل" });
      await saveConfig(env, { ...cfg, admin_password_hash: await hashPassword(String(pw)), secret: randomHex(32) });
      return json({ ok: true, relogin: true }, 200, { "Set-Cookie": setCookie(ADMIN_COOKIE, "", 0) });
    }
    if (path === "/api/admin/test" && method === "POST") {
      try {
        const r = await createSession(cfg, { start_url: "https://example.com", timeout_minutes: 1 });
        await closeSession(cfg, r.session_id);
        return json({ ok: true, mock: r.mock, live_url: r.live_url, session_id: r.session_id });
      } catch (e) {
        return json({ ok: false, error: e instanceof CloudBrowserError ? e.message : String(e) });
      }
    }
  }
  return json({ ok: false, error: "غير موجود" }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    let uid = readCookie(req, UID_COOKIE);
    const fresh = !uid || !/^[0-9a-f]{32}$/.test(uid);
    if (fresh) uid = randomHex(16);
    let res: Response;
    try {
      res = await handle(req, env, uid!);
    } catch (e) {
      console.error(e);
      res = json({ ok: false, error: "خطأ داخلي في السيرفر" }, 500);
    }
    if (fresh) {
      res = new Response(res.body, res);
      res.headers.append("Set-Cookie", setCookie(UID_COOKIE, uid!, 60 * 60 * 24 * 30));
    }
    return res;
  },
} satisfies ExportedHandler<Env>;
