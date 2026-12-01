export type Api = <T = any>(path: string, body?: unknown) => Promise<T>;

/** apiBase: "/api" في الأداة المنفصلة، أو أي مسار تاني عند الدمج في موقعك. */
export function makeApi(base: string): Api {
  return async (path, body) => {
    const r = await fetch(base + path, {
      credentials: "same-origin",
      ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    try { return await r.json(); } catch { return { ok: false, error: "رد غير صالح من السيرفر" } as any; }
  };
}

export interface Slot {
  status: "empty" | "open" | "closed" | "error";
  session_id: string | null; live_url: string | null; mock: boolean; error: string | null; label: string | null;
  device: "desktop" | "mobile"; warning: string | null;
}
export interface PublicState {
  active: boolean; duration_minutes: number; remaining_seconds: number | null; slots: Record<string, Slot>;
}
export interface PublicConfig {
  countries: { code: string; name: string }[]; site_proxy_enabled: boolean; tool_enabled: boolean;
  duration_minutes: number; default_start_url: string;
}

export interface AuthInfo { email: string; expires_at: number | null }
export type SubStatus = "pending" | "active" | "expired" | "disabled";
export interface Subscriber {
  email: string; status: SubStatus; registered: boolean;
  expires_at: number | null; created_at: number; last_login: number | null; last_active_at: number | null;
}
