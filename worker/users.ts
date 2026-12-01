import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export interface User {
  email: string;
  password_hash: string | null;
  created_at: number;
  expires_at: number | null;
  disabled: boolean;
  last_login: number | null;
  last_active_at: number | null;
}
export type UserStatus = "pending" | "active" | "expired" | "disabled";

export function userStatus(u: User, now = Date.now()): UserStatus {
  if (u.disabled) return "disabled";
  if (u.expires_at !== null && u.expires_at <= now) return "expired";
  return u.password_hash ? "active" : "pending";
}

const DAY = 86_400_000;
const ACTIVITY_INTERVAL = 60_000;
const SECRET_PREFIX = "activity:";

/** واجهة RPC إلى Supabase؛ بيانات المشتركين وكلمات المرور المجزأة محفوظة في Postgres. */
export class UserStore extends DurableObject<Env> {
  private async rpc<T>(action: string, email: string | null = null, data: Record<string, unknown> = {}): Promise<T> {
    const url = this.env.SUPABASE_URL.replace(/\/+$/, "");
    const response = await fetch(`${url}/rest/v1/rpc/browzri_user_store`, {
      method: "POST",
      headers: {
        apikey: this.env.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${this.env.SUPABASE_ANON_KEY}`,
        "Content-Profile": "public",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_secret: this.env.BROWZRI_DB_RPC_SECRET, p_action: action, p_email: email, p_data: data }),
    });
    if (!response.ok) throw new Error(`Supabase subscriber RPC failed (${response.status}, ${action})`);
    return await response.json() as T;
  }

  get(email: string): Promise<User | null> {
    return this.rpc<User | null>("get", email);
  }

  list(): Promise<User[]> {
    return this.rpc<User[]>("list");
  }

  add(emails: string[], expires_at: number | null): Promise<{ added: number; existing: number }> {
    return this.rpc("add", null, { emails, expires_at });
  }

  register(email: string, password_hash: string): Promise<{ ok: true; expires_at: number | null } | { ok: false; code: "not_subscribed" | "disabled" | "expired" | "exists" }> {
    return this.rpc("register", email, { password_hash });
  }

  /** يُسجل نجاح تسجيل الدخول ويحدّث آخر نشاط. */
  async markLogin(email: string): Promise<void> {
    await this.rpc("login", email);
    await this.ctx.storage.put(SECRET_PREFIX + email, Date.now());
  }

  /** يحدّث last_active_at مرة واحدة على الأكثر كل دقيقة لكل مشترك. */
  async touch(email: string): Promise<void> {
    const key = SECRET_PREFIX + email;
    const now = Date.now();
    const last = await this.ctx.storage.get<number>(key);
    if (last && now - last < ACTIVITY_INTERVAL) return;
    await this.rpc("touch", email);
    await this.ctx.storage.put(key, now);
  }

  patch(email: string, patch: { add_days?: number; expires_at?: number | null; disabled?: boolean; clear_password?: boolean }): Promise<User | null> {
    return this.rpc<User | null>("patch", email, patch);
  }

  async remove(email: string): Promise<boolean> {
    const result = await this.rpc<{ ok: boolean }>("remove", email);
    await this.ctx.storage.delete(SECRET_PREFIX + email);
    return result.ok;
  }
}
