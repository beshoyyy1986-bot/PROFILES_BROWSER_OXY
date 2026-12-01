import type { ConfigStore } from "./config";
import type { UserSession } from "./session";
import type { UserStore } from "./users";

export interface Env {
  ASSETS: Fetcher;
  USER_SESSION: DurableObjectNamespace<UserSession>;
  CONFIG_STORE: DurableObjectNamespace<ConfigStore>;
  USER_STORE: DurableObjectNamespace<UserStore>;
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  BROWZRI_DB_RPC_SECRET: string;
  ADMIN_RESET_TOKEN?: string;
}
