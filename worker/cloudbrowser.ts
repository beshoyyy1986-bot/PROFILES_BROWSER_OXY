import type { Config } from "./config";

export class CloudBrowserError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "CloudBrowserError";
    this.status = status;
  }
}

const getIn = (d: any, path: string) =>
  path.split(".").reduce((cur, p) => (cur && typeof cur === "object" && p in cur ? cur[p] : undefined), d);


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
  device?: "desktop" | "mobile"; label?: string;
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
    throw new CloudBrowserError(msg, Number.isFinite(status) ? status : resp.status);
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

type Send = (method: string, params?: object, sessionId?: string, ms?: number) => Promise<any>;
interface Cdp { send: Send; close: () => void; alive: boolean }

/** يفتح قناة CDP على مستوى المتصفح (جرّب wss الأول وبعدين ws). onEvent بيستقبل أحداث CDP (الرسائل اللي من غير id). */
async function openCdp(address: string, onEvent?: (m: any) => void): Promise<Cdp> {
  let ws: WebSocket | null = null;
  let lastErr = "";
  for (const scheme of ["https", "http"]) {
    try {
      const url = wsAddress(address).replace(/^wss?/i, scheme);
      const r = await fetch(url, { headers: { Upgrade: "websocket" }, signal: AbortSignal.timeout(10_000) });
      if (r.webSocket) { ws = r.webSocket; break; }
      lastErr = `HTTP ${r.status}`;
    } catch (e) { lastErr = e instanceof Error ? e.message : String(e); }
  }
  if (!ws) throw new Error(`تعذر فتح قناة التحكم في المتصفح (${lastErr})`);
  ws.accept();
  let id = 0;
  const pending = new Map<number, (m: any) => void>();
  const cdp: Cdp = { alive: true, close: () => { try { ws!.close(); } catch { /* تجاهل */ } }, send: null as unknown as Send };
  const dead = () => {
    cdp.alive = false;
    for (const f of pending.values()) f({ error: { message: "القناة اتقفلت" } });
    pending.clear();
  };
  ws.addEventListener("message", (ev) => {
    try {
      const m = JSON.parse(String(ev.data));
      if (m.id !== undefined) { const f = pending.get(m.id); if (f) { pending.delete(m.id); f(m); } }
      else onEvent?.(m);
    } catch { /* تجاهل */ }
  });
  ws.addEventListener("close", dead);
  ws.addEventListener("error", dead);
  cdp.send = (method, params = {}, sessionId, ms = 10_000) =>
    new Promise<any>((resolve, reject) => {
      if (!cdp.alive) return reject(new Error(`${method}: القناة مقفولة`));
      const n = ++id;
      const t = setTimeout(() => { pending.delete(n); reject(new Error(`${method} timeout`)); }, ms);
      pending.set(n, (m) => { clearTimeout(t); m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result); });
      ws!.send(JSON.stringify(sessionId ? { id: n, method, params, sessionId } : { id: n, method, params }));
    });
  return cdp;
}

/** قناة مؤقتة: بتتقفل بعد ما الدالة تخلص (للكوكيز والتنقل وضبط النافذة — حاجات بتفضل بعد القفل). */
async function withCdp<T>(address: string, fn: (send: Send) => Promise<T>): Promise<T> {
  const cdp = await openCdp(address);
  try { return await fn(cdp.send); } finally { cdp.close(); }
}

async function setWindow(send: Send, targetId: string, mobile: boolean) {
  const { windowId } = await send("Browser.getWindowForTarget", { targetId });
  // «normal» الأول عشان الحالة تتجدد حتى لو كانت نفس الحالة (بعد ما شاشة الـ VNC تغيّر حجمها)
  await send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }).catch(() => {});
  await send("Browser.setWindowBounds", { windowId, bounds: { windowState: mobile ? "fullscreen" : "maximized" } });
}

/** يعيد ضبط نافذة المتصفح على حجم شاشة الـ VNC الحالية (بتتنادى بعد ما العارض يفتح ويغيّر حجم الشاشة). */
export async function fitWindow(cfg: Config, address: string, mobile: boolean): Promise<boolean> {
  try {
    await withCdp(address, async (send) => {
      const { targetInfos } = await send("Target.getTargets");
      const page = (targetInfos as any[]).find((t) => t.type === "page");
      if (page) await setWindow(send, page.targetId, mobile);
    });
    return true;
  } catch { return false; }
}

// ───── هوية الموبايل: لغات الدول + كتالوج أجهزة (User-Agent) ─────
const COUNTRY: Record<string, { lang: string; tz: string }> = {
  EG: { lang: "ar-EG,ar", tz: "Africa/Cairo" }, SA: { lang: "ar-SA,ar", tz: "Asia/Riyadh" }, AE: { lang: "ar-AE,ar", tz: "Asia/Dubai" },
  KW: { lang: "ar-KW,ar", tz: "Asia/Kuwait" }, QA: { lang: "ar-QA,ar", tz: "Asia/Qatar" }, BH: { lang: "ar-BH,ar", tz: "Asia/Bahrain" },
  OM: { lang: "ar-OM,ar", tz: "Asia/Muscat" }, JO: { lang: "ar-JO,ar", tz: "Asia/Amman" }, IQ: { lang: "ar-IQ,ar", tz: "Asia/Baghdad" },
  MA: { lang: "ar-MA,ar", tz: "Africa/Casablanca" }, DZ: { lang: "ar-DZ,ar", tz: "Africa/Algiers" }, TN: { lang: "ar-TN,ar", tz: "Africa/Tunis" },
  TR: { lang: "tr-TR,tr", tz: "Europe/Istanbul" }, GB: { lang: "en-GB,en", tz: "Europe/London" }, DE: { lang: "de-DE,de", tz: "Europe/Berlin" },
  FR: { lang: "fr-FR,fr", tz: "Europe/Paris" }, US: { lang: "en-US,en", tz: "America/New_York" }, CA: { lang: "en-CA,en", tz: "America/Toronto" },
};

export interface MobileDevice {
  name: string; ua: string; platform: string; w: number; h: number; dpr: number;
  /** Android بس: بيانات الـ Client Hints (Sec-CH-UA) عشان تطابق الـ User-Agent. */
  android?: { model: string; osVersion: string };
}

const DEVICES: MobileDevice[] = [
  { name: "iPhone 15 Pro", platform: "iPhone", w: 393, h: 852, dpr: 3, ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1" },
  { name: "iPhone 14", platform: "iPhone", w: 390, h: 844, dpr: 3, ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1" },
  { name: "Pixel 8", platform: "Linux armv81", w: 412, h: 915, dpr: 2.625, android: { model: "Pixel 8", osVersion: "14.0.0" }, ua: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36" },
  { name: "Galaxy S23", platform: "Linux armv81", w: 360, h: 780, dpr: 3, android: { model: "SM-S911B", osVersion: "13.0.0" }, ua: "Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36" },
  { name: "Xiaomi 13", platform: "Linux armv81", w: 393, h: 873, dpr: 2.75, android: { model: "2211133G", osVersion: "13.0.0" }, ua: "Mozilla/5.0 (Linux; Android 13; 2211133G) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36" },
];

/** اختيار جهاز ثابت لنفس الـ seed/الدولة (نفس البصمة في كل مرة). */
export function pickDevice(seed: string, cc: string): MobileDevice {
  let h = 2166136261;
  for (const ch of `${seed}|${cc}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return DEVICES[Math.abs(h) % DEVICES.length];
}

export function mobileUA(dev: MobileDevice): string { return dev.ua; }

export interface EmuOpts { dev: MobileDevice; lang: string; tz?: string }

/** الهوية الكاملة للجهاز (ثابتة لنفس label+الدولة) — بتتستخدم وقت الفتح ووقت إعادة وصل الـ keeper. */
export function emuFor(label: string, cc: string): EmuOpts {
  const code = (cc || "").toUpperCase();
  const info = COUNTRY[code] ?? COUNTRY.EG;
  return { dev: pickDevice(label, code || "EG"), lang: info.lang, tz: COUNTRY[code]?.tz };
}

/**
 * وضع الموبايل الحقيقي. فيه فرق مهم: --user-agent في الـ Args بيغيّر النص بس؛ المتصفح بيفضل شغال بحجم وسلوك الكمبيوتر
 * (مفيش viewport موبايل ولا touch ولا Client Hints). التغيير الحقيقي بيتم بـ Emulation.* وده بيتشال أول ما قناة CDP تتقفل،
 * عشان كده لازم قناة ثابتة (Keeper) تفضل مفتوحة طول الجلسة.
 */
async function applyMobile(send: Send, sessionId: string, e: EmuOpts): Promise<string[]> {
  const fails: string[] = [];
  const run = async (method: string, params: object) => {
    try { await send(method, params, sessionId); return true; }
    catch (err) { fails.push(`${method.replace("Emulation.", "")}: ${err instanceof Error ? err.message : err}`); return false; }
  };
  const major = (e.dev.ua.match(/Chrome\/(\d+)/) || [])[1];
  const ua: Record<string, unknown> = { userAgent: e.dev.ua, platform: e.dev.platform };
  if (e.lang) ua.acceptLanguage = e.lang;
  if (e.dev.android && major) {
    const brands = [{ brand: "Chromium", version: major }, { brand: "Google Chrome", version: major }, { brand: "Not.A/Brand", version: "24" }];
    ua.userAgentMetadata = {
      brands, fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.version === "24" ? "24.0.0.0" : `${b.version}.0.0.0` })),
      platform: "Android", platformVersion: e.dev.android.osVersion, architecture: "", model: e.dev.android.model, mobile: true,
    };
  }
  await run("Emulation.setUserAgentOverride", ua);
  // width/height = 0 → المقاس يتبع نافذة المتصفح الحالية (اللي بتتظبط على شاشة الـ VNC) بس بسلوك موبايل (meta viewport + scrollbars موبايل)
  if (!(await run("Emulation.setDeviceMetricsOverride", { width: 0, height: 0, deviceScaleFactor: 0, mobile: true }))) {
    fails.pop();
    await run("Emulation.setDeviceMetricsOverride", { width: e.dev.w, height: e.dev.h, deviceScaleFactor: e.dev.dpr, mobile: true });
  }
  await run("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await run("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" });
  if (e.tz) await run("Emulation.setTimezoneOverride", { timezoneId: e.tz });
  return fails;
}

// قنوات ثابتة (واحدة لكل متصفح) بتفضل مفتوحة عشان الـ Emulation يفضل شغال على كل التابات الجديدة كمان.
const keepers = new Map<string, Cdp>();

export const keeperSend = (address: string): Send | null => { const k = keepers.get(address); return k?.alive ? k.send : null; };

export function stopKeeper(address: string) {
  const k = keepers.get(address);
  if (k) { k.close(); keepers.delete(address); }
}

/** يتأكد إن في قناة ثابتة حيّة للمتصفح ده وإن وضع الموبايل متطبّق على كل صفحاته (ويرجّع تحذيرات لو حاجة فشلت). */
export async function ensureKeeper(address: string, emu: EmuOpts): Promise<string[]> {
  if (keepers.get(address)?.alive) return [];
  const warns: string[] = [];
  let cdp!: Cdp;
  // أي صفحة جديدة بتتوقف لحد ما نطبّق عليها الموبايل وبعدين نكمّلها — فمفيش تحميل بهوية الكمبيوتر.
  const onEvent = (m: any) => {
    if (m.method !== "Target.attachedToTarget") return;
    const { sessionId, targetInfo, waitingForDebugger } = m.params ?? {};
    if (!sessionId) return;
    void (async () => {
      if (targetInfo?.type === "page") await applyMobile(cdp.send, sessionId, emu);
      if (waitingForDebugger) await cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
    })();
  };
  cdp = await openCdp(address, onEvent);
  keepers.set(address, cdp);
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    for (const t of (targetInfos as any[]).filter((x) => x.type === "page")) {
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
      warns.push(...(await applyMobile(cdp.send, sessionId, emu)));
    }
    await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  } catch (e) {
    keepers.delete(address); cdp.close();
    throw e;
  }
  return warns;
}

/** فحص الـ IP من الصفحة الفاضية (about:blank) قبل التنقل — صفحة الموقع نفسها ممكن CSP بتاعها يمنع الطلب. */
async function checkIp(send: Send, sessionId: string): Promise<string> {
  const expression = `(async()=>{for(const u of ['https://ipinfo.io/json','https://api.ipify.org?format=json']){try{const c=new AbortController();setTimeout(()=>c.abort(),5000);const r=await fetch(u,{signal:c.signal});const j=await r.json();if(j.ip)return j.ip+'|'+(j.country||'')}catch(e){}}return ''})()`;
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId, 14_000);
  return String(r?.result?.value ?? "");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** يشغّل دالة على الصفحة الرئيسية؛ لو الـ session اتقفلت (الصفحة اتبدلت) يجيب الصفحة من جديد ويعيد المحاولة. */
async function onPage<T>(send: Send, fn: (sessionId: string, targetId: string) => Promise<T>): Promise<T> {
  let last: unknown = new Error("مفيش صفحة مفتوحة");
  for (let i = 0; i < 4; i++) {
    try {
      const { targetInfos } = await send("Target.getTargets");
      const page = (targetInfos as any[]).find((t) => t.type === "page" && !/^devtools:/.test(String(t.url)));
      if (!page) throw new Error("مفيش صفحة مفتوحة");
      const { sessionId } = await send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
      return await fn(sessionId, page.targetId);
    } catch (e) { last = e; await sleep(700 * (i + 1)); }
  }
  throw last;
}

/** يحط الكوكيز، يظبّط النافذة، يتأكد من الموبايل والبروكسي، ويفتح الرابط — كله على قناة واحدة. أي فشل هنا مش بيقفل الجلسة. */
async function drive(send: Send, o: { startUrl: string; cookies: CdpCookie[]; mobile: boolean; proxy: boolean; country?: string | null }): Promise<string[]> {
  const warns: string[] = [];
  if (o.cookies.length) {
    try { await send("Storage.setCookies", { cookies: o.cookies }); }
    catch (e) { warns.push(`الكوكيز ما اتضافتش (${e instanceof Error ? e.message : e})`); }
  }
  // فحوصات (الموبايل + الـ IP) على الصفحة الفاضية — فشلها بيطلع تحذير بس
  try {
    await onPage(send, async (sessionId, targetId) => {
      try { await setWindow(send, targetId, o.mobile); } catch (e) { warns.push(`ضبط حجم النافذة فشل (${e instanceof Error ? e.message : e})`); }
      if (o.mobile) {
        const r = await send("Runtime.evaluate", {
          expression: "navigator.userAgent+'|'+navigator.maxTouchPoints+'|'+matchMedia('(pointer:coarse)').matches", returnByValue: true,
        }, sessionId);
        const [ua, touch, coarse] = String(r?.result?.value ?? "").split("|");
        if (!/Mobile|Android|iPhone/i.test(ua || "")) warns.push("وضع الموبايل ما اتطبّقش (الـ User-Agent لسه كمبيوتر)");
        else if (!(Number(touch) > 0) || coarse !== "true") warns.push("الـ User-Agent موبايل بس اللمس مش متفعّل");
      }
      if (o.proxy) {
        const [ip, cc] = (await checkIp(send, sessionId)).split("|");
        if (!ip) warns.push("البروكسي: مفيش رد من خدمات فحص الـ IP — غالبًا البروكسي مش شغال (بيانات الدخول أو الـ host/port)");
        else if (o.country && cc && cc.toUpperCase() !== o.country.toUpperCase()) warns.push(`البروكسي شغال بس الـ IP من ${cc} مش ${o.country} (${ip})`);
        else warns.push(`IP: ${ip}${cc ? " · " + cc : ""}`);
      }
    });
  } catch (e) { warns.push(`الفحص فشل (${e instanceof Error ? e.message : e})`); }

  // التنقل: لو مفيش صفحة نقدر نكلّمها، نفتح تاب جديد بالرابط مباشرة (بيتطبّق عليه الموبايل أوتوماتيك من الـ keeper)
  try { await onPage(send, (sessionId) => send("Page.navigate", { url: o.startUrl }, sessionId)); }
  catch (e) {
    try { await send("Target.createTarget", { url: o.startUrl }); warns.push("الصفحة الأصلية ما ردّتش فاتفتح الرابط في تاب جديد"); }
    catch (e2) { warns.push(`فتح الرابط فشل (${e2 instanceof Error ? e2.message : e2})`); }
  }
  return warns;
}

export async function createSession(cfg: Config, o: CreateOpts) {
  if (!(cfg.cloudbrowser.api_key || "").trim()) throw new CloudBrowserError("مفتاح CloudBrowser مش متحط — ادخل /admin وحطه في خانة مفتاح الـ API");
  const mobile = o.device !== "desktop";
  const cc = (o.country || "").toUpperCase();
  const info = COUNTRY[cc];
  const body: Record<string, unknown> = {
    Headless: false, Stealth: true, Browser: 0,
    KeepOpen: Math.max(60, Math.round(o.timeout_minutes * 60) + 60), // ثواني؛ الـ Durable Object بيقفل عند انتهاء المدة
    Label: o.label || `browzri-${crypto.randomUUID().slice(0, 8)}`,
  };
  if (o.proxy_url) {
    const u = new URL(o.proxy_url);
    body.Proxy = {
      Host: u.hostname, Port: u.port || (u.protocol === "https:" ? "443" : "80"),
      Username: decodeURIComponent(u.username), Password: decodeURIComponent(u.password),
    };
  }
  const withArgs: Record<string, unknown> = { ...body };
  if (mobile) {
    const dev = pickDevice(String(body.Label), cc || "EG");
    withArgs.Args = ["--user-agent=" + mobileUA(dev), "--touch-events=enabled", `--lang=${(info?.lang || "ar-EG,ar").split(",")[0]}`];
  }

  const warns: string[] = [];
  let opened: any;
  try { opened = await api(cfg, "Open", withArgs); }
  catch (e) {
    // الـ Args اختيارية: لو الفتح فشل بسببها (مش بسبب المفتاح/الاشتراك/الحد) نعيد من غيرها
    if (withArgs.Args && e instanceof CloudBrowserError && !(e.status && [401, 402, 403, 404].includes(e.status))) {
      opened = await api(cfg, "Open", body);
      warns.push("الجهاز المحمول اتفتح من غير User-Agent خاص (الإعدادات الإضافية اترفضت)");
    } else throw e;
  }
  const address: string | undefined = opened.address;
  if (!address) throw new CloudBrowserError("رد Open ما فيهوش address");

  // من هنا المتصفح مفتوح فعلًا (وبيتحسب عليك) — أي فشل لازم يقفله.
  try {
    const m = address.match(/\.ai\/(.*?)\/devtools/);
    if (!m?.[1]) throw new CloudBrowserError(`شكل العنوان غير متوقع: ${address}`);
    const rd = await api(cfg, "StartRemoteDesktop", { address });
    if (!rd.password) throw new CloudBrowserError("رد StartRemoteDesktop ما فيهوش password");
    const live_url = `https://browser.cloudbrowser.ai/${m[1]}/${rd.password}`;

    // وضع الموبايل الحقيقي: قناة ثابتة لازم تتفتح قبل التنقل عشان أول تحميل يبقى بهوية الموبايل
    if (mobile) {
      try { warns.push(...(await ensureKeeper(address, emuFor(String(body.Label), cc)))); }
      catch (e) { warns.push(`وضع الموبايل ما اتطبّقش (${e instanceof Error ? e.message : e})`); }
    }

    const startUrl = o.start_url || "about:blank";
    const dsend = (mobile ? keeperSend(address) : null);
    const dopts = { startUrl, cookies: toCdpCookies(o.cookies, startUrl), mobile, proxy: !!o.proxy_url, country: cc || null };
    try { warns.push(...(dsend ? await drive(dsend, dopts) : await withCdp(address, (send) => drive(send, dopts)))); }
    catch (e) { warns.push(`الجلسة اتفتحت بس التحكم فيها فشل (${e instanceof Error ? e.message : e})`); }
    return { session_id: address, live_url, mock: false, warning: warns.length ? warns.join(" · ") : null, cbl: String(body.Label), cc };
  } catch (e) {
    await closeSession(cfg, address);
    throw e;
  }
}

export async function closeSession(cfg: Config, id: string): Promise<boolean> {
  stopKeeper(id);
  try { await api(cfg, "Close", { address: id }); return true; } catch { return false; }
}

/** رابط بروكسي الموقع — نفس قالب الأداة الـ desktop (mo.py): {user}-cc-{cc} + جلسة ثابتة sessid/sesstime. */
export function buildSiteProxyUrl(cfg: Config, cc: string, sid: string): string | null {
  const sp = cfg.site_proxy;
  if (!sp.enabled || !cc || !sp.host) return null;
  let user = sp.template.replaceAll("{user}", sp.user).replaceAll("{cc}", cc.toUpperCase()).replaceAll("{sid}", sid);
  if (sp.sticky && !user.includes("sessid")) user += `-sessid-${sid}-sesstime-${Math.max(1, Math.trunc(sp.sesstime || 30))}`;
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
