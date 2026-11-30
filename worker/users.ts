import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export interface User {
  email: string;
  password_hash: string | null; // null = مشترك لسه ما عملش حساب
  created_at: number;
  expires_at: number | null; // null = اشتراك مفتوح بدون انتهاء
  disabled: boolean;
  last_login: number | null;
}
export type UserStatus = "pending" | "active" | "expired" | "disabled";

export function userStatus(u: User, now = Date.now()): UserStatus {
  if (u.disabled) return "disabled";
  if (u.expires_at !== null && u.expires_at <= now) return "expired";
  return u.password_hash ? "active" : "pending";
}

const DAY = 86_400_000;
const key = (email: string) => "u:" + email;

/** مخزن المشتركين — Durable Object واحد عالمي. المفتاح هو الإيميل (lowercase). */
export class UserStore extends DurableObject<Env> {
  async get(email: string): Promise<User | null> {
    return (await this.ctx.storage.get<User>(key(email))) ?? null;
  }
  async list(): Promise<User[]> {
    return [...(await this.ctx.storage.list<User>({ prefix: "u:" })).values()];
  }
  async add(emails: string[], expires_at: number | null): Promise<{ added: number; existing: number }> {
    let added = 0, existing = 0;
    for (const email of emails) {
      if (await this.ctx.storage.get(key(email))) { existing++; continue; }
      const u: User = { email, password_hash: null, created_at: Date.now(), expires_at, disabled: false, last_login: null };
      await this.ctx.storage.put(key(email), u);
      added++;
    }
    return { added, existing };
  }
  /** إنشاء الباسورد لأول مرة — مسموح بس لو الإيميل مضاف كمشترك وفعّال. */
  async register(email: string, password_hash: string): Promise<{ ok: true; expires_at: number | null } | { ok: false; code: "not_subscribed" | "disabled" | "expired" | "exists" }> {
    const u = await this.get(email);
    if (!u) return { ok: false, code: "not_subscribed" };
    const st = userStatus(u);
    if (st === "disabled") return { ok: false, code: "disabled" };
    if (st === "expired") return { ok: false, code: "expired" };
    if (u.password_hash) return { ok: false, code: "exists" };
    u.password_hash = password_hash;
    u.last_login = Date.now();
    await this.ctx.storage.put(key(email), u);
    return { ok: true, expires_at: u.expires_at };
  }
  async touch(email: string): Promise<void> {
    const u = await this.get(email);
    if (u) { u.last_login = Date.now(); await this.ctx.storage.put(key(email), u); }
  }
  /** add_days: يزوّد من تاريخ الانتهاء الحالي (أو من النهارده لو منتهي). expires_at = null يخليه مفتوح. */
  async patch(email: string, p: { add_days?: number; expires_at?: number | null; disabled?: boolean; clear_password?: boolean }): Promise<User | null> {
    const u = await this.get(email);
    if (!u) return null;
    if (typeof p.add_days === "number") u.expires_at = Math.max(Date.now(), u.expires_at ?? 0) + p.add_days * DAY;
    if (p.expires_at !== undefined) u.expires_at = p.expires_at;
    if (typeof p.disabled === "boolean") u.disabled = p.disabled;
    if (p.clear_password) u.password_hash = null;
    await this.ctx.storage.put(key(email), u);
    return u;
  }
  async remove(email: string): Promise<boolean> {
    return this.ctx.storage.delete(key(email));
  }
}
