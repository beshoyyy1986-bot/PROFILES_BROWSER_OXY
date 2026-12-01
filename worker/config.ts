import { DurableObject } from "cloudflare:workers";
import { hashPassword, randomHex } from "./crypto";
import type { Env } from "./env";

export interface Country { code: string; name: string }
export interface Config {
  admin_password_hash: string;
  secret: string;
  cloudbrowser: {
    enabled: boolean; base_url: string; api_key: string;
    auth_header: string; auth_prefix: string;
    create_path: string; create_method: string; close_path: string; close_method: string;
    field_country: string; field_proxy_url: string; field_cookies: string; field_start_url: string; field_timeout: string;
    resp_field_id: string; resp_field_live_url: string; request_timeout_seconds: number;
  };
  site_proxy: {
    enabled: boolean; host: string; port: number; scheme: string; user: string; password: string; template: string;
    sticky: boolean; sesstime: number;
  };
  session: { duration_minutes: number; default_start_url: string };
  countries: Country[];
}

export const DEFAULT_COUNTRIES: Country[] = [
  ["EG", "مصر"], ["SA", "السعودية"], ["AE", "الإمارات"], ["KW", "الكويت"], ["QA", "قطر"],
  ["BH", "البحرين"], ["OM", "عمان"], ["JO", "الأردن"], ["IQ", "العراق"], ["MA", "المغرب"],
  ["DZ", "الجزائر"], ["TN", "تونس"], ["TR", "تركيا"], ["GB", "بريطانيا"], ["DE", "ألمانيا"],
  ["FR", "فرنسا"], ["US", "أمريكا"], ["CA", "كندا"],
].map(([code, name]) => ({ code, name }));

const DEFAULTS: Omit<Config, "admin_password_hash" | "secret"> = {
  cloudbrowser: {
    enabled: true, base_url: "https://production.cloudbrowser.ai", api_key: "",
    auth_header: "Authorization", auth_prefix: "Bearer ",
    create_path: "/v1/sessions", create_method: "POST", close_path: "/v1/sessions/{id}", close_method: "DELETE",
    field_country: "proxy_country", field_proxy_url: "proxy_url", field_cookies: "cookies",
    field_start_url: "start_url", field_timeout: "timeout_minutes",
    resp_field_id: "id", resp_field_live_url: "live_url", request_timeout_seconds: 20,
  },
  site_proxy: {
    enabled: true, host: "pr.oxylabs.io", port: 7777, scheme: "http",
    user: "customer-mobile_1055e167", password: "", template: "{user}-cc-{cc}", sticky: true, sesstime: 30,
  },
  session: { duration_minutes: 30, default_start_url: "https://www.google.com" },
  countries: DEFAULT_COUNTRIES,
};

function mergeDefaults(cfg: any, defaults: any): boolean {
  let changed = false;
  for (const [k, v] of Object.entries(defaults)) {
    if (!(k in cfg)) { cfg[k] = structuredClone(v); changed = true; }
    else if (v && typeof v === "object" && !Array.isArray(v) && typeof cfg[k] === "object") {
      if (mergeDefaults(cfg[k], v)) changed = true;
    }
  }
  return changed;
}

/** مخزن الإعدادات — Durable Object واحد عالمي (اتساق قوي: تغيير الأدمن يبان فورًا). */
export class ConfigStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      let cfg = await ctx.storage.get<Config>("cfg");
      if (!cfg) {
        cfg = {
          admin_password_hash: await hashPassword("admin123"), // غيّرها أول ما تدخل
          secret: randomHex(32),
          ...structuredClone(DEFAULTS),
        };
        await ctx.storage.put("cfg", cfg);
      } else {
        let changed = mergeDefaults(cfg, DEFAULTS);
        // إعدادات المثال القديمة → بيانات Oxylabs الحقيقية (الباسورد بس بيتكتب من لوحة الأدمن)
        if (cfg.site_proxy?.host === "pr.example-provider.io") {
          cfg.site_proxy.host = DEFAULTS.site_proxy.host; cfg.site_proxy.port = DEFAULTS.site_proxy.port; cfg.site_proxy.user = DEFAULTS.site_proxy.user; changed = true;
        }
        if (changed) await ctx.storage.put("cfg", cfg);
      }
    });
  }
  async get(): Promise<Config> {
    return (await this.ctx.storage.get<Config>("cfg"))!;
  }
  async set(cfg: Config): Promise<void> {
    await this.ctx.storage.put("cfg", cfg);
  }
}

let cache: { at: number; cfg: Config } | null = null;

export async function getConfig(env: Env): Promise<Config> {
  if (cache && Date.now() - cache.at < 5000) return cache.cfg;
  const cfg = await env.CONFIG_STORE.get(env.CONFIG_STORE.idFromName("global")).get();
  cache = { at: Date.now(), cfg };
  return cfg;
}

export async function saveConfig(env: Env, cfg: Config) {
  await env.CONFIG_STORE.get(env.CONFIG_STORE.idFromName("global")).set(cfg);
  cache = { at: Date.now(), cfg };
}
