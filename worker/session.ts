import { DurableObject } from "cloudflare:workers";
import { buildSiteProxyUrl, closeSession, createSession, CloudBrowserError, emuFor, ensureKeeper, fitWindow, normalizeCustomProxy } from "./cloudbrowser";
import { getConfig } from "./config";
import type { Env } from "./env";

export const SLOT_IDS = ["1", "2"] as const;
type SlotId = (typeof SLOT_IDS)[number];
export type SlotDevice = "desktop" | "mobile";

export interface Slot {
  status: "empty" | "open" | "closed" | "error";
  session_id: string | null; live_url: string | null; mock: boolean; error: string | null; label: string | null;
  device: SlotDevice; warning: string | null;
  /** معلومات داخلية لإعادة وصل قناة وضع الموبايل لو الـ Durable Object اتعمله restart. */
  cbl?: string | null; cc?: string | null;
}
interface State {
  active: boolean; started_at: number | null; expires_at: number | null; duration_minutes: number;
  slots: Record<SlotId, Slot>;
}
export interface SlotInput {
  enabled?: boolean; proxy_mode?: string; country?: string; custom_proxy?: string; cookies?: string; start_url?: string;
  device?: string;
}
export type PublicState = Omit<State, "started_at" | "expires_at"> & { remaining_seconds: number | null };

const emptySlot = (status: Slot["status"] = "empty", error: string | null = null): Slot => ({
  status, session_id: null, live_url: null, mock: false, error, label: null, device: "mobile", warning: null,
});
const newState = (): State => ({
  active: false, started_at: null, expires_at: null, duration_minutes: 30,
  slots: { "1": emptySlot(), "2": emptySlot() },
});

function parseCookies(raw?: string): unknown {
  const t = (raw || "").trim();
  if (!t) return null;
  if (t[0] === "[" || t[0] === "{") { try { return JSON.parse(t); } catch { /* نص عادي */ } }
  return t;
}

/** Durable Object لكل مستخدم: جلسته (حد أقصى صفحتين) + منبّه بيقفلها تلقائي عند انتهاء الوقت. */
export class UserSession extends DurableObject<Env> {
  private starting = false;

  private async load(): Promise<State> {
    return (await this.ctx.storage.get<State>("state")) ?? newState();
  }
  private async save(s: State) { await this.ctx.storage.put("state", s); }

  private async closeAllOpen(s: State) {
    const cfg = await getConfig(this.env);
    await Promise.all(SLOT_IDS.map(async (id) => {
      const sl = s.slots[id];
      if (sl.status === "open" && sl.session_id) await closeSession(cfg, sl.session_id);
    }));
  }

  private async expireIfNeeded(s: State): Promise<State> {
    if (s.active && s.expires_at && Date.now() >= s.expires_at) {
      await this.closeAllOpen(s);
      s = { ...newState(), slots: { "1": emptySlot("closed"), "2": emptySlot("closed") } };
      await this.save(s);
    }
    return s;
  }

  private pub(s: State): PublicState {
    return {
      active: s.active, duration_minutes: s.duration_minutes, slots: s.slots,
      remaining_seconds: s.active && s.expires_at ? Math.max(0, Math.floor((s.expires_at - Date.now()) / 1000)) : null,
    };
  }

  private reviving = false;
  /** لو قناة وضع الموبايل وقعت (restart/deploy) نرجّعها — من غير ما نعطّل رد الـ state. */
  private reviveKeepers(s: State) {
    if (this.reviving || !s.active) return;
    const todo = SLOT_IDS.map((id) => s.slots[id]).filter((sl) => sl.status === "open" && !sl.mock && sl.device !== "desktop" && sl.session_id && sl.cbl);
    if (!todo.length) return;
    this.reviving = true;
    this.ctx.waitUntil((async () => {
      try { await Promise.all(todo.map((sl) => ensureKeeper(sl.session_id!, emuFor(sl.cbl!, sl.cc || "")).catch(() => [])));
      } finally { this.reviving = false; }
    })());
  }

  async getState(): Promise<PublicState> {
    const s = await this.expireIfNeeded(await this.load());
    this.reviveKeepers(s);
    return this.pub(s);
  }

  async start(slotsCfg: Record<string, SlotInput>): Promise<{ ok: boolean; error: string | null; state: PublicState }> {
    const fail = async (error: string) => ({ ok: false, error, state: await this.getState() });
    if (this.starting) return fail("جاري فتح الجلسة...");
    this.starting = true;
    try {
      const st = await this.expireIfNeeded(await this.load());
      if (st.active) return fail("في جلسة شغالة بالفعل — اعمل Reset الأول قبل ما تبدأ جلسة جديدة");

      const cfg = await getConfig(this.env);
      if (!cfg.cloudbrowser.enabled) return fail("الأداة متوقفة حاليًا من الإدارة");
      if (!SLOT_IDS.some((id) => slotsCfg?.[id]?.enabled)) return fail("لازم تفعّل صفحة واحدة على الأقل قبل بدء الجلسة");

      const duration = Math.max(1, Number(cfg.session.duration_minutes) || 30);
      const defaultUrl = cfg.session.default_start_url || "https://www.google.com";

      const results = await Promise.all(SLOT_IDS.map(async (id): Promise<Slot> => {
        const sc = slotsCfg[id];
        if (!sc?.enabled) return emptySlot();
        const mode = sc.proxy_mode || "none";
        const country = (sc.country || "").toUpperCase().trim();
        const device: SlotDevice = sc.device === "desktop" ? "desktop" : "mobile";
        let startUrl = (sc.start_url || "").trim() || defaultUrl;
        if (!/^[a-z][\w+.-]*:\/\//i.test(startUrl)) startUrl = "https://" + startUrl;
        if (!/^https?:\/\//i.test(startUrl)) return emptySlot("error", "الرابط لازم يبدأ بـ http أو https");

        let proxyUrl: string | null = null;
        const label: string[] = [];
        if (mode === "site") {
          const sid = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
          proxyUrl = buildSiteProxyUrl(cfg, country, sid);
          if (!proxyUrl) return emptySlot("error", "بروكسي الموقع مش متفعّل أو الدولة ناقصة");
          label.push("بروكسي الموقع — " + (cfg.countries.find((c) => c.code === country)?.name ?? country));
        } else if (mode === "custom") {
          if (!(sc.custom_proxy || "").trim()) return emptySlot("error", "اكتب البروكسي الخاص بيك أو اختار وضع تاني");
          proxyUrl = normalizeCustomProxy(sc.custom_proxy!);
          if (!proxyUrl) return emptySlot("error", "صيغة البروكسي غير صحيحة (host:port:user:pass أو user:pass@host:port)");
          label.push("بروكسي خاص");
        } else label.push("بدون بروكسي");
        label.push(device === "mobile" ? "موبايل" : "كمبيوتر");

        const cookies = parseCookies(sc.cookies);
        if (cookies) label.push("كوكيز مضافة");

        try {
          const r = await createSession(cfg, {
            start_url: startUrl, proxy_url: proxyUrl, country: mode === "site" ? country : null,
            cookies, timeout_minutes: duration, device,
            label: `browzri-${id}-${crypto.randomUUID().slice(0, 8)}`,
          });
          return { status: "open", session_id: r.session_id, live_url: r.live_url, mock: r.mock, error: null, label: label.join(" + "), device, warning: r.warning, cbl: r.cbl, cc: r.cc };
        } catch (e) {
          return emptySlot("error", e instanceof CloudBrowserError ? e.message : String(e));
        }
      }));

      const slots = { "1": results[0], "2": results[1] } as Record<SlotId, Slot>;
      if (!results.some((r) => r.status === "open")) {
        return fail(results.find((r) => r.error)?.error ?? "فشل فتح أي صفحة — راجع الإعدادات أو حاول تاني");
      }
      const now = Date.now();
      const next: State = { active: true, started_at: now, expires_at: now + duration * 60_000, duration_minutes: duration, slots };
      await this.save(next);
      await this.ctx.storage.setAlarm(next.expires_at!);
      return { ok: true, error: null, state: this.pub(next) };
    } finally {
      this.starting = false;
    }
  }

  async closeSlot(id: string): Promise<{ ok: boolean; error: string | null; state: PublicState }> {
    if (!(SLOT_IDS as readonly string[]).includes(id)) return { ok: false, error: "صفحة غير معروفة", state: await this.getState() };
    const s = await this.expireIfNeeded(await this.load());
    const sl = s.slots[id as SlotId];
    if (sl.status === "open") {
      if (sl.session_id) await closeSession(await getConfig(this.env), sl.session_id);
      s.slots[id as SlotId] = emptySlot("closed");
      if (SLOT_IDS.every((i) => s.slots[i].status !== "open")) { s.active = false; s.expires_at = null; await this.ctx.storage.deleteAlarm(); }
      await this.save(s);
    }
    return { ok: true, error: null, state: this.pub(s) };
  }

  /** بعد ما عارض noVNC يفتح ويظبط حجم الشاشة: نكبّر/نصغّر نافذة المتصفح البعيد على نفس المقاس. */
  async fitSlot(id: string): Promise<{ ok: boolean }> {
    if (!(SLOT_IDS as readonly string[]).includes(id)) return { ok: false };
    const s = await this.load();
    const sl = s.slots[id as SlotId];
    if (!sl || sl.status !== "open" || !sl.session_id) return { ok: false };
    const cfg = await getConfig(this.env);
    this.reviveKeepers(s);
    return { ok: await fitWindow(cfg, sl.session_id, sl.device !== "desktop") };
  }

  async reset(): Promise<PublicState> {
    const s = await this.load();
    await this.closeAllOpen(s);
    await this.ctx.storage.deleteAlarm();
    const n = newState();
    await this.save(n);
    return this.pub(n);
  }

  async alarm() {
    const s = await this.load();
    if (s.active && s.expires_at && Date.now() < s.expires_at) { await this.ctx.storage.setAlarm(s.expires_at); return; }
    await this.expireIfNeeded(s);
  }
}
