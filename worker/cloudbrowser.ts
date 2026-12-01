import type { Config } from "./config";

export class CloudBrowserError extends Error {}

const getIn = (d: any, path: string) =>
  path.split(".").reduce((cur, p) => (cur && typeof cur === "object" && p in cur ? cur[p] : undefined), d);

export const isMock = (cfg: Config) => cfg.cloudbrowser.mock_mode || !cfg.cloudbrowser.api_key;

function headers(cfg: Config) {
  // الـ API الحقيقي: Authorization: Bearer <token>. مش بنعتمد على auth_header/auth_prefix المخزّنين:
  // حفظ الإعدادات بيعمل trim() فـ "Bearer " كانت بتتحفظ "Bearer" من غير مسافة → هيدر "Bearer<token>" → 401.
  const key = (cfg.cloudbrowser.api_key || "").trim().replace(/^bearer\s+/i, "").replace(/\s+/g, "");
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (key) h["Authorization"] = `Bearer ${key}`;
  return h;
}

export interface CreateOpts {
  start_url?: string; proxy_url?: string | null; country?: string | null;
  cookies?: unknown; timeout_minutes: number;
}

/**
 * CloudBrowser الحقيقي (من الدوكيومنتيشن الرسمي):
 *   POST {base}/api/v1/Browser/Open  → { address, status }   (الـ status جوه الـ body، الـ HTTP ممكن يبقى 200)
 *   POST {base}/api/v1/Browser/StartRemoteDesktop {address} → { password, success }
 *   POST {base}/api/v1/Browser/Close {address}
 * رابط العرض: https://browser.cloudbrowser.ai/{id}/{password} (noVNC) — الـ id من العنوان: ".ai/<id>/devtools".
 * القيم القديمة المخزّنة في لوحة الأدمن (api.cloudbrowser.ai و /v1/sessions) كانت تخمين وسبب خطأ 530/1016،
 * فالـ base هنا ثابت إلا لو الأدمن حط رابط production.cloudbrowser.ai صراحة.
 */
const NATIVE_BASE = "https://production.cloudbrowser.ai";
const OPEN_ERRORS: Record<number, string> = {
  401: "مفتاح الـ API غلط (401)",
  402: "مفيش اشتراك فعّال في CloudBrowser (402)",
  403: "وحدات CloudBrowser خلصت — فعّل وحدات إضافية من إعدادات حسابك (403)",
  404: "وصلت للحد الأقصى من المتصفحات المتوازية في اشتراك CloudBrowser (404) — اقفل متصفحات مفتوحة أو ارفع الباقة",
};

function nativeBase(cfg: Config) {
  const b = (cfg.cloudbrowser.base_url || "").replace(/\/+$/, "");
  return /^https?:\/\/production\.cloudbrowser\.ai$/i.test(b) ? b : NATIVE_BASE;
}

async function api(cfg: Config, action: string, body: unknown): Promise<any> {
  const cb = cfg.cloudbrowser;
  let resp: Response;
  try {
    resp = await fetch(`${nativeBase(cfg)}/api/v1/Browser/${action}`, {
      method: "POST", headers: headers(cfg), body: JSON.stringify(body),
      signal: AbortSignal.timeout((cb.request_timeout_seconds || 20) * 1000),
    });
  } catch (e) {
    throw new CloudBrowserError(`تعذر الاتصال بالمتصفح السحابي: ${e}`);
  }
  const text = await resp.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* مش JSON */ }
  const status = Number(data?.status ?? resp.status);
  if (resp.status >= 400 || (data && data.status !== undefined && status !== 200) || data?.success === false) {
    const msg = OPEN_ERRORS[status] ?? `رفض المتصفح السحابي الطلب (${status}): ${text.slice(0, 300)}`;
    throw new CloudBrowserError(msg);
  }
  if (!data) throw new CloudBrowserError("رد المتصفح السحابي مش JSON صالح");
  return data;
}

const wsAddress = (a: string) => (/^wss?:\/\//i.test(a) ? a : `ws://${a}`);

export type CdpCookie = Record<string, unknown>;

/** يحوّل JSON (EditThisCookie/Cookie-Editor) أو نص "a=b; c=d" لكوكيز CDP. */
export function toCdpCookies(raw: unknown, startUrl: string): CdpCookie[] {
  const out: CdpCookie[] = [];
  const same = (s: unknown) => {
    const v = String(s ?? "").toLowerCase();
    return v === "strict" ? "Strict" : v === "lax" ? "Lax" : v === "no_restriction" || v === "none" ? "None" : undefined;
  };
  const list: any[] = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? ((raw as any).cookies ?? [raw]) : [];
  for (const c of list) {
    if (!c?.name) continue;
    const ck: CdpCookie = { name: String(c.name), value: String(c.value ?? ""), path: c.path || "/" };
    if (c.domain) ck.domain = c.domain; else ck.url = startUrl;
    if (c.secure !== undefined) ck.secure = !!c.secure;
    if (c.httpOnly !== undefined) ck.httpOnly = !!c.httpOnly;
    const exp = c.expirationDate ?? c.expires;
    if (typeof exp === "number" && exp > 0 && !c.session) ck.expires = exp;
    const ss = same(c.sameSite); if (ss) ck.sameSite = ss;
    out.push(ck);
  }
  if (typeof raw === "string") {
    for (const part of raw.split(";")) {
      const i = part.indexOf("="); if (i < 1) continue;
      out.push({ name: part.slice(0, i).trim(), value: part.slice(i + 1).trim(), url: startUrl });
    }
  }
  return out;
}

/** يتصل بالمتصفح عبر CDP (WebSocket) ويحط الكوكيز ويفتح الرابط. أي فشل هنا مش بيقفل الجلسة. */
async function drive(address: string, startUrl: string, cookies: CdpCookie[]): Promise<string | null> {
  const wsUrl = wsAddress(address).replace(/^ws/i, "http");
  let ws: WebSocket | null = null;
  try {
    const r = await fetch(wsUrl, { headers: { Upgrade: "websocket" }, signal: AbortSignal.timeout(10_000) });
    ws = r.webSocket;
    if (!ws) return "تعذر فتح قناة التحكم في المتصفح";
    ws.accept();
    let id = 0;
    const pending = new Map<number, (m: any) => void>();
    ws.addEventListener("message", (ev) => {
      try { const m = JSON.parse(String(ev.data)); const f = pending.get(m.id); if (f) { pending.delete(m.id); f(m); } } catch { /* تجاهل */ }
    });
    const send = (method: string, params: object = {}, sessionId?: string) =>
      new Promise<any>((resolve, reject) => {
        const n = ++id;
        const t = setTimeout(() => { pending.delete(n); reject(new Error(`${method} timeout`)); }, 8000);
        pending.set(n, (m) => { clearTimeout(t); m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result); });
        ws!.send(JSON.stringify(sessionId ? { id: n, method, params, sessionId } : { id: n, method, params }));
      });

    let warn: string | null = null;
    if (cookies.length) {
      try { await send("Storage.setCookies", { cookies }); }
      catch (e) { warn = `الكوكيز ما اتضافتش (${e instanceof Error ? e.message : e})`; }
    }
    const { targetInfos } = await send("Target.getTargets");
    const page = (targetInfos as any[]).find((t) => t.type === "page");
    if (page) {
      const { sessionId } = await send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
      await send("Page.navigate", { url: startUrl }, sessionId);
    } else {
      await send("Target.createTarget", { url: startUrl });
    }
    return warn;
  } catch (e) {
    return `الجلسة اتفتحت بس فتح الرابط فشل (${e instanceof Error ? e.message : e})`;
  } finally {
    try { ws?.close(); } catch { /* تجاهل */ }
  }
}

export async function createSession(cfg: Config, o: CreateOpts) {
  if (isMock(cfg)) {
    return {
      session_id: `mock-${crypto.randomUUID().slice(0, 10)}`,
      live_url: "/mock?u=" + encodeURIComponent(o.start_url || ""),
      mock: true, warning: null as string | null,
    };
  }
  const body: Record<string, unknown> = {
    Headless: false, Stealth: true, Browser: 0,
    KeepOpen: Math.max(60, Math.round(o.timeout_minutes * 60) + 60), // ثواني؛ الـ Durable Object بيقفل عند انتهاء المدة
    Label: `browzri-${Date.now().toString(36)}`,
  };
  if (o.proxy_url) {
    const u = new URL(o.proxy_url);
    body.Proxy = {
      Host: u.hostname, Port: u.port || (u.protocol === "https:" ? "443" : "80"),
      Username: decodeURIComponent(u.username), Password: decodeURIComponent(u.password),
    };
  }

  const opened = await api(cfg, "Open", body);
  const address: string | undefined = opened.address;
  if (!address) throw new CloudBrowserError("رد Open ما فيهوش address");

  // من هنا المتصفح مفتوح فعلًا (وبيتحسب عليك) — أي فشل لازم يقفله.
  try {
    const m = address.match(/\.ai\/(.*?)\/devtools/);
    if (!m?.[1]) throw new CloudBrowserError(`شكل العنوان غير متوقع: ${address}`);
    const rd = await api(cfg, "StartRemoteDesktop", { address });
    if (!rd.password) throw new CloudBrowserError("رد StartRemoteDesktop ما فيهوش password");
    const live_url = `https://browser.cloudbrowser.ai/${m[1]}/${rd.password}`;

    const startUrl = o.start_url || "about:blank";
    const warning = await drive(address, startUrl, toCdpCookies(o.cookies, startUrl));
    return { session_id: address, live_url, mock: false, warning };
  } catch (e) {
    await closeSession(cfg, address);
    throw e;
  }
}

export async function closeSession(cfg: Config, id: string): Promise<boolean> {
  if (isMock(cfg) || id.startsWith("mock-")) return true;
  try { await api(cfg, "Close", { address: id }); return true; } catch { return false; }
}

/** رابط بروكسي الموقع — نفس قالب الأداة الـ desktop ({user}-cc-{cc}). */
export function buildSiteProxyUrl(cfg: Config, cc: string): string | null {
  const sp = cfg.site_proxy;
  if (!sp.enabled || !cc || !sp.host) return null;
  const user = sp.template.replaceAll("{user}", sp.user).replaceAll("{cc}", cc.toUpperCase());
  return `${sp.scheme || "http"}://${encodeURIComponent(user)}:${encodeURIComponent(sp.password)}@${sp.host}:${sp.port}`;
}

/** host:port:user:pass | user:pass@host:port | scheme://... → رابط موحّد أو null. */
export function normalizeCustomProxy(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  let m = t.match(/^(?:(\w+):\/\/)?(?:([^:@/]+):([^@/]*)@)?([^:/@\s]+):(\d{1,5})\/?$/);
  let scheme: string | undefined, user: string | undefined, pw: string | undefined, host: string, port: string;
  if (m) {
    [, scheme, user, pw, host, port] = m as unknown as string[];
  } else {
    const p = t.split(":");
    if (p.length >= 4 && /^\d+$/.test(p[1])) { [host, port] = [p[0], p[1]]; user = p[2]; pw = p.slice(3).join(":"); }
    else return null;
  }
  if (+port < 1 || +port > 65535) return null;
  scheme = (scheme || "http").toLowerCase();
  if (scheme === "socks") scheme = "socks5";
  const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pw || "")}@` : "";
  return `${scheme}://${auth}${host}:${port}`;
}
