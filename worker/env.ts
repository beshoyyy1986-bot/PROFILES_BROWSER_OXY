import type { ConfigStore } from "./config";
import type { UserSession } from "./session";

export interface Env {
  ASSETS: Fetcher;
  USER_SESSION: DurableObjectNamespace<UserSession>;
  CONFIG_STORE: DurableObjectNamespace<ConfigStore>;
}
