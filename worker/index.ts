import { closeSession, createSession, CloudBrowserError } from "./cloudbrowser";
import { getConfig, saveConfig, type Config } from "./config";
import { fromHex, hashPassword, hmac, randomHex, safeEqual, toHex, verifyPassword } from "./crypto";
import type { Env } from "./env";
import { userStatus, type User } from "./users";

export { UserSession } from "./session";
export { ConfigStore } from "./config";
export { UserStore } from "./users";

const MASK = "••••••••";
const AUTH_COOKIE = "bz_auth";
const AUTH_TTL = 60 * 60 * 24 * 30; // 30 يوم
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


// ───── حسابات المشتركين ─────
const normEmail = (v: unknown) => {
  const e = String(v ?? "").trim().toLowerCase();
  return e.length <= 120 && /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(e) ? e : null;
};
const REG_ERR: Record<string, string> = {
  not_subscribed: "الإيميل ده مش ضمن المشتركين. تواصل مع الإدارة لتفعيل اشتراكك.",
  disabled: "الحساب ده متوقف. تواصل مع الإدارة.",
  expired: "اشتراكك منتهي. تواصل مع الإدارة للتجديد.",
  exists: "الحساب ده متسجل قبل كده — اعمل تسجيل دخول.",
};
async function authCookie(cfg: Config, email: string) {
  const hex = toHex(new TextEncoder().encode(email)), exp = Math.floor(Date.now() / 1000) + AUTH_TTL;
  return setCookie(AUTH_COOKIE, `${hex}.${exp}.${await hmac(cfg.secret, `user.${hex}.${exp}`)}`, AUTH_TTL);
}
type AuthResult = { ok: true; user: User } | { ok: false; error: string; code: "auth" | "expired" | "disabled"; email?: string };
async function authUser(req: Request, env: Env, cfg: Config): Promise<AuthResult> {
  const fail = (error = "سجّل دخول الأول", code: "auth" | "expired" | "disabled" = "auth", email?: string): AuthResult => ({ ok: false, error, code, email });
  const [hex, exp, sig] = (readCookie(req, AUTH_COOKIE) || "").split(".");
  if (!hex || !exp || !sig || Number(exp) < Date.now() / 1000) return fail();
  if (!safeEqual(sig, await hmac(cfg.secret, `user.${hex}.${exp}`))) return fail();
  const email = new TextDecoder().decode(fromHex(hex));
  const user = await env.USER_STORE.get(env.USER_STORE.idFromName("global")).get(email);
  if (!user || !user.password_hash) return fail("الحساب ده مش متاح. تواصل مع الإدارة.", "auth", user ? undefined : email);
  const st = userStatus(user);
  if (st === "disabled") return fail(REG_ERR.disabled, "disabled", email);
  if (st === "expired") return fail(REG_ERR.expired, "expired", email);
  await env.USER_STORE.get(env.USER_STORE.idFromName("global")).touch(email);
  return { ok: true, user };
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

async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;
  const body = async () => ((await req.json().catch(() => ({}))) ?? {}) as any;
  const sessionOf = (email: string) => env.USER_SESSION.get(env.USER_SESSION.idFromName("u:" + email));
  const store = () => env.USER_STORE.get(env.USER_STORE.idFromName("global"));
  const slow = (ms: number) => new Promise((r) => setTimeout(r, ms)); // إبطاء محاولات التخمين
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

  // ───── تسجيل الدخول (بريد + باسورد، من غير تأكيد بريد) ─────
  if (path === "/api/auth/me" && method === "GET") {
    const a = await authUser(req, env, cfg);
    return a.ok ? json({ ok: true, email: a.user.email, expires_at: a.user.expires_at }) : json({ ok: false, error: a.error, code: a.code }, 401);
  }
  if (path === "/api/auth/register" && method === "POST") {
    await slow(400);
    const { email, password } = await body();
    const e = normEmail(email), pw = String(password ?? "");
    if (!e) return json({ ok: false, error: "اكتب إيميل صحيح" });
    if (pw.length < 6 || pw.length > 200) return json({ ok: false, error: "كلمة المرور لازم 6 حروف على الأقل" });
    const r = await store().register(e, await hashPassword(pw));
    if (!r.ok) return json({ ok: false, error: REG_ERR[r.code] });
    return json({ ok: true, email: e, expires_at: r.expires_at }, 200, { "Set-Cookie": await authCookie(cfg, e) });
  }
  if (path === "/api/auth/login" && method === "POST") {
    await slow(600);
    const { email, password } = await body();
    const e = normEmail(email);
    const u = e ? await store().get(e) : null;
    if (!e || !u || !u.password_hash || !(await verifyPassword(String(password ?? ""), u.password_hash)))
      return json({ ok: false, error: "الإيميل أو كلمة المرور غلط — ولو لسه ما عملتش حساب، اختار \"حساب جديد\"." }, 401);
    const st = userStatus(u);
    if (st === "disabled" || st === "expired") return json({ ok: false, error: REG_ERR[st] }, 403);
    await store().markLogin(e);
    return json({ ok: true, email: e, expires_at: u.expires_at }, 200, { "Set-Cookie": await authCookie(cfg, e) });
  }
  if (path === "/api/auth/logout" && method === "POST") return json({ ok: true }, 200, { "Set-Cookie": setCookie(AUTH_COOKIE, "", 0) });

  // ───── الأداة (للمشتركين بس) ─────
  const closeM = path.match(/^\/api\/close\/(\w+)$/);
  if ((path === "/api/state" && method === "GET") || (method === "POST" && (path === "/api/start" || path === "/api/reset" || closeM))) {
    const a = await authUser(req, env, cfg);
    if (!a.ok) {
      if (a.email && a.code !== "auth") await sessionOf(a.email).reset().catch(() => {}); // الاشتراك انتهى/اتوقف: اقفل الصفحات المفتوحة
      return json({ ok: false, error: a.error, code: a.code }, 401);
    }
    const s = sessionOf(a.user.email);
    if (path === "/api/state") return json(await s.getState());
    if (path === "/api/start") return json(await s.start((await body()).slots || {}));
    if (path === "/api/reset") return json({ ok: true, state: await s.reset() });
    return json(await s.closeSlot(closeM![1]));
  }

  // ───── الأدمن ─────
  if (path === "/api/admin/recover" && method === "POST") {
    const token = env.ADMIN_RESET_TOKEN;
    const presented = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!token || !safeEqual(presented, token)) return json({ ok: false }, 404);
    const { password } = await body();
    const nextPassword = String(password || "");
    if (nextPassword.length < 12) return json({ ok: false, error: "كلمة المرور قصيرة" }, 400);
    await saveConfig(env, { ...cfg, admin_password_hash: await hashPassword(nextPassword), secret: randomHex(32) });
    return json({ ok: true });
  }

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

    // ───── المشتركين ─────
    if (path === "/api/admin/subscribers" && method === "GET") {
      const list = (await store().list()).sort((a, b) => b.created_at - a.created_at);
      return json({ ok: true, subscribers: list.map((u) => ({
        email: u.email, status: userStatus(u), registered: !!u.password_hash,
        expires_at: u.expires_at, created_at: u.created_at, last_login: u.last_login, last_active_at: u.last_active_at,
      })) });
    }
    if (path === "/api/admin/subscribers/add" && method === "POST") {
      const { emails, days } = await body();
      const list = [...new Set(String(emails ?? "").split(/[\s,;]+/).map(normEmail).filter((x): x is string => !!x))].slice(0, 500);
      if (!list.length) return json({ ok: false, error: "مفيش إيميلات صحيحة في اللي كتبته" });
      const d = Number(days);
      const r = await store().add(list, Number.isFinite(d) && d > 0 ? Date.now() + Math.min(d, 3650) * 86_400_000 : null);
      return json({ ok: true, ...r });
    }
    if (path === "/api/admin/subscribers/update" && method === "POST") {
      const { email, action, days } = await body();
      const e = normEmail(email);
      if (!e) return json({ ok: false, error: "إيميل غلط" });
      if (action === "delete") {
        await sessionOf(e).reset().catch(() => {});
        return json({ ok: await store().remove(e) });
      }
      const d = Number(days);
      const patch =
        action === "renew" ? (Number.isFinite(d) && d > 0 ? { add_days: Math.min(d, 3650) } : { expires_at: null }) :
        action === "disable" ? { disabled: true } :
        action === "enable" ? { disabled: false } :
        action === "reset_pw" ? { clear_password: true } : null;
      if (!patch) return json({ ok: false, error: "إجراء غير معروف" });
      const u = await store().patch(e, patch);
      if (!u) return json({ ok: false, error: "المشترك مش موجود" });
      if (action === "disable" || action === "reset_pw") await sessionOf(e).reset().catch(() => {});
      return json({ ok: true });
    }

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
    try {
      return await handle(req, env);
    } catch (e) {
      console.error(e);
      return json({ ok: false, error: "خطأ داخلي في السيرفر" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
