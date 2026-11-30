import type { Config } from "./config";

export class CloudBrowserError extends Error {}

const getIn = (d: any, path: string) =>
  path.split(".").reduce((cur, p) => (cur && typeof cur === "object" && p in cur ? cur[p] : undefined), d);

export const isMock = (cfg: Config) => cfg.cloudbrowser.mock_mode || !cfg.cloudbrowser.api_key;

function headers(cfg: Config) {
  const cb = cfg.cloudbrowser;
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (cb.api_key) h[cb.auth_header || "Authorization"] = `${cb.auth_prefix ?? "Bearer "}${cb.api_key}`;
  return h;
}

export interface CreateOpts {
  start_url?: string; proxy_url?: string | null; country?: string | null;
  cookies?: unknown; timeout_minutes: number;
}

export async function createSession(cfg: Config, o: CreateOpts) {
  if (isMock(cfg)) {
    return {
      session_id: `mock-${crypto.randomUUID().slice(0, 10)}`,
      live_url: "/mock?u=" + encodeURIComponent(o.start_url || ""),
      mock: true,
    };
  }
  const cb = cfg.cloudbrowser;
  const url = cb.base_url.replace(/\/+$/, "") + cb.create_path;
  const payload: Record<string, unknown> = {};
  if (o.start_url) payload[cb.field_start_url] = o.start_url;
  if (o.proxy_url) payload[cb.field_proxy_url] = o.proxy_url;
  if (o.country) payload[cb.field_country] = o.country;
  if (o.cookies) payload[cb.field_cookies] = o.cookies;
  payload[cb.field_timeout] = o.timeout_minutes;

  let resp: Response;
  try {
    resp = await fetch(url, {
      method: cb.create_method.toUpperCase(), headers: headers(cfg), body: JSON.stringify(payload),
      signal: AbortSignal.timeout((cb.request_timeout_seconds || 20) * 1000),
    });
  } catch (e) {
    throw new CloudBrowserError(`تعذر الاتصال بالمتصفح السحابي: ${e}`);
  }
  if (resp.status >= 400) {
    throw new CloudBrowserError(`رفض المتصفح السحابي الطلب (${resp.status}): ${(await resp.text()).slice(0, 300)}`);
  }
  let data: unknown;
  try { data = await resp.json(); } catch { throw new CloudBrowserError("رد المتصفح السحابي مش JSON صالح"); }
  const sid = getIn(data, cb.resp_field_id);
  const live = getIn(data, cb.resp_field_live_url);
  if (!sid || !live) {
    throw new CloudBrowserError(
      "رد المتصفح السحابي ما فيهوش session id أو live_url — راجع أسماء الحقول في لوحة الأدمن (resp_field_id / resp_field_live_url)");
  }
  return { session_id: String(sid), live_url: String(live), mock: false };
}

export async function closeSession(cfg: Config, id: string): Promise<boolean> {
  if (isMock(cfg) || id.startsWith("mock-")) return true;
  const cb = cfg.cloudbrowser;
  const url = cb.base_url.replace(/\/+$/, "") + cb.close_path.replace("{id}", encodeURIComponent(id));
  try {
    const r = await fetch(url, {
      method: cb.close_method.toUpperCase(), headers: headers(cfg),
      signal: AbortSignal.timeout((cb.request_timeout_seconds || 20) * 1000),
    });
    return r.status < 400;
  } catch { return false; }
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
