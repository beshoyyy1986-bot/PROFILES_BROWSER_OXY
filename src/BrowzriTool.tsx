import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { makeApi, type AuthInfo, type PublicConfig, type PublicState } from "./api";
import { AuthCard } from "./Auth";

type ViewMode = "wide" | "phone";
interface SlotForm { enabled: boolean; start_url: string; proxy_mode: "none" | "site" | "custom"; country: string; custom_proxy: string; cookies: string; device: "desktop" | "mobile" }

const readView = (): ViewMode => { try { return localStorage.getItem("bz_view") === "phone" ? "phone" : "wide"; } catch { return "wide"; } };

export function BrowzriTool({ apiBase = "/api", header = true }: { apiBase?: string; header?: boolean }) {
  const api = useMemo(() => makeApi(apiBase), [apiBase]);
  const [cfg, setCfg] = useState<PublicConfig | null>(null);
  const [state, setState] = useState<PublicState | null>(null);
  const [view, setViewState] = useState<ViewMode>(readView);
  const [remaining, setRemaining] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [auth, setAuth] = useState<AuthInfo | null | false>(null); // null = لسه بيتحمّل، false = مش داخل
  const [notice, setNotice] = useState("");
  const [toast, setToast] = useState<{ msg: string; kind: "ok" | "err" } | null>(null);
  const [form, setForm] = useState<SlotForm[]>([
    { enabled: true, start_url: "", proxy_mode: "none", country: "EG", custom_proxy: "", cookies: "", device: "mobile" },
    { enabled: false, start_url: "", proxy_mode: "none", country: "EG", custom_proxy: "", cookies: "", device: "mobile" },
  ]);

  const setView = (v: ViewMode) => { setViewState(v); try { localStorage.setItem("bz_view", v); } catch { /* ignore */ } };
  const flash = (msg: string, kind: "ok" | "err") => { setToast({ msg, kind }); setTimeout(() => setToast(null), 3500); };
  const patch = (i: number, p: Partial<SlotForm>) => setForm((f) => f.map((s, j) => (j === i ? { ...s, ...p } : s)));

  /** لو السيرفر رد بإن الجلسة/الاشتراك مش سليم، نرجّع شاشة الدخول (ومعاها السبب لو الاشتراك انتهى أو اتوقف). */
  const lost = (r: any) => {
    if (!r?.code) return false;
    setAuth(false); setState(null); setNotice(r.code === "auth" ? "" : r.error || "");
    return true;
  };

  const refresh = useCallback(async () => {
    const s = await api<PublicState>("/state");
    if (lost(s)) return;
    setState(s); setRemaining(s.remaining_seconds ?? 0);
  }, [api]); // eslint-disable-line

  useEffect(() => {
    api<PublicConfig>("/config").then((c) => { setCfg(c); if (c.countries[0]) setForm((f) => f.map((s) => ({ ...s, country: c.countries[0].code }))); });
    api<any>("/auth/me").then((r) => { if (r.ok) setAuth({ email: r.email, expires_at: r.expires_at }); else lost(r); });
  }, [api]); // eslint-disable-line

  useEffect(() => {
    if (!auth) return;
    refresh();
    const poll = setInterval(refresh, 5000);
    return () => clearInterval(poll);
  }, [auth, refresh]);

  useEffect(() => {
    if (!state?.active) return;
    const t = setInterval(() => setRemaining((r) => Math.max(0, r - 1)), 1000);
    return () => clearInterval(t);
  }, [state?.active]);
  useEffect(() => { if (state?.active && remaining === 0) refresh(); }, [remaining, state?.active, refresh]);

  async function start() {
    setErr(""); setBusy(true);
    const slots = Object.fromEntries(form.map((s, i) => [String(i + 1), s]));
    const r = await api<{ ok: boolean; error: string | null; state: PublicState }>("/start", { slots });
    setBusy(false);
    if (lost(r)) return;
    if (r.state) { setState(r.state); setRemaining(r.state.remaining_seconds ?? 0); }
    if (!r.ok) { setErr(r.error || "حصل خطأ"); return; }
    const errs = Object.entries(r.state.slots).filter(([, s]) => s.error).map(([i, s]) => `الصفحة ${i}: ${s.error}`);
    if (errs.length) flash(errs.join(" | "), "err");
  }
  async function closeSlot(id: string) { const r = await api<{ state: PublicState }>("/close/" + id, {}); if (!lost(r)) setState(r.state); }
  /** بعد فتح عارض noVNC: نظبّط نافذة المتصفح البعيد على مقاس الشاشة. الاتصال بالعارض ممكن ياخد كذا ثانية، فبنعيد المحاولة على فترات. */
  function fit(id: string) {
    for (const ms of [0, 1500, 3500, 6000, 10000]) setTimeout(() => { api("/fit/" + id, {}).catch(() => {}); }, ms);
  }
  /** تفاصيل الـ IP مجرد معلومة؛ أي حاجة تانية تنبيه حقيقي. */
  const infoOnly = (w: string) =>
    w.split(" · ").every((p) => /^IP:/.test(p) || /^[A-Z]{2}$/.test(p));
  async function reset() {
    if (!confirm("هتتقفل كل الصفحات ويتمسح كل حاجة. متأكد؟")) return;
    const r = await api<{ state: PublicState }>("/reset", {}); if (lost(r)) return; setState(r.state); flash("تم عمل Reset كامل", "ok");
  }

  async function logout() { await api("/auth/logout", {}); setAuth(false); setState(null); setNotice(""); }

  const open = state ? Object.entries(state.slots).filter(([, s]) => s.status === "open") : [];
  const mm = String(Math.floor(remaining / 60)).padStart(2, "0"), ss = String(remaining % 60).padStart(2, "0");

  const ViewSwitch = (
    <div className="seg" role="group" aria-label="طريقة العرض">
      <button className={view === "wide" ? "on" : ""} onClick={() => setView("wide")}>عرض كبير</button>
      <button className={view === "phone" ? "on" : ""} onClick={() => setView("phone")}>هاتفين</button>
    </div>
  );

  const Hdr = header ? <div className="hdr"><img src="/header.png" alt="براوزري" /></div> : null;
  if (auth === null) return <div className="bz" dir="rtl">{Hdr}</div>;
  if (auth === false) return (
    <div className="bz" dir="rtl">{Hdr}
      <div className="wrap narrow"><AuthCard api={api} notice={notice} onDone={(a) => { setNotice(""); setAuth(a); }} /></div>
    </div>);
  const daysLeft = auth.expires_at === null ? null : Math.max(0, Math.ceil((auth.expires_at - Date.now()) / 86_400_000));

  return (
    <div className="bz" dir="rtl">
      {Hdr}
      <div className="wrap">
        <div className="userbar">
          <div className="who"><i className="avatar">{auth.email[0].toUpperCase()}</i>
            <span className="em">{auth.email}</span>
            <span className={"pill" + (daysLeft !== null && daysLeft <= 3 ? " low" : "")}>{daysLeft === null ? "اشتراك مفتوح" : daysLeft === 0 ? "ينتهي النهارده" : `باقي ${daysLeft} يوم`}</span></div>
          <button className="btn sm" onClick={logout}>تسجيل خروج</button>
        </div>
        {!state?.active ? (
          <div>
            <div className="bar panel intro">
              <div className="muted">افتح صفحة أو صفحتين في متصفح سحابي منفصل — الجلسة <b>{cfg?.duration_minutes ?? 30}</b> دقيقة وتتقفل تلقائي.</div>
              {ViewSwitch}
            </div>
            <div className="grid2">
              {form.map((s, i) => (
                <div key={i} className={"panel slot" + (s.enabled ? "" : " off")}>
                  <h2><span className="ttl"><i className="num">{i + 1}</i>الصفحة {i + 1}</span>
                    <label className="sw"><input type="checkbox" checked={s.enabled} onChange={(e) => patch(i, { enabled: e.target.checked })} /> تفعيل</label>
                  </h2>
                  <div className="fields">
                    <label>الرابط اللي هيفتح</label>
                    <input className="ltr" value={s.start_url} placeholder={cfg?.default_start_url} onChange={(e) => patch(i, { start_url: e.target.value })} />
                    <label>جهاز المتصفح</label>
                    <select value={s.device} onChange={(e) => patch(i, { device: e.target.value as SlotForm["device"] })}>
                      <option value="mobile">موبايل (بصمة جهاز حقيقي)</option>
                      <option value="desktop">كمبيوتر</option>
                    </select>
                    <label>البروكسي</label>
                    <select value={s.proxy_mode} onChange={(e) => patch(i, { proxy_mode: e.target.value as SlotForm["proxy_mode"] })}>
                      <option value="none">بدون بروكسي</option>
                      {cfg?.site_proxy_enabled && <option value="site">بروكسي الموقع (اختار الدولة)</option>}
                      <option value="custom">بروكسي خاص بيا</option>
                    </select>
                    {s.proxy_mode === "site" && (<>
                      <label>الدولة</label>
                      <select value={s.country} onChange={(e) => patch(i, { country: e.target.value })}>
                        {cfg?.countries.map((c) => <option key={c.code} value={c.code}>{c.name} ({c.code})</option>)}
                      </select></>)}
                    {s.proxy_mode === "custom" && (<>
                      <label>البروكسي (host:port:user:pass أو user:pass@host:port)</label>
                      <input className="ltr" value={s.custom_proxy} placeholder="http://user:pass@host:port" onChange={(e) => patch(i, { custom_proxy: e.target.value })} /></>)}
                    <label>الكوكيز (اختياري — JSON أو نص)</label>
                    <textarea value={s.cookies} placeholder='[{"name":"...","value":"...","domain":".example.com"}]' onChange={(e) => patch(i, { cookies: e.target.value })} />
                  </div>
                </div>
              ))}
            </div>
            <div className="startrow">
              <button className="btn primary" disabled={busy || cfg?.tool_enabled === false} onClick={start}>{busy ? "جاري الفتح..." : "ابدأ الجلسة"}</button>
              {cfg?.tool_enabled === false ? <span className="err">الأداة متوقفة حاليًا</span> : <span className="err">{err}</span>}
            </div>
          </div>
        ) : (
          <div>
            <div className="bar panel livebar">
              <div>الوقت المتبقي: <span className={"timer" + (remaining <= 120 ? " low" : "")}>{mm}:{ss}</span></div>
              <div className="actions">{ViewSwitch}<button className="btn danger" onClick={reset}>Reset كامل</button></div>
            </div>
            <div className={`viewers ${view}${open.length > 1 ? " two" : ""}`}>
              {open.map(([id, s]) => (
                <div className="vw" key={s.session_id}>
                  <div className="top"><span>الصفحة {id} — {s.label}{s.mock ? " (تجريبي)" : ""}</span>
                    <button className="btn sm danger" onClick={() => closeSlot(id)}>إغلاق</button></div>
                  {s.warning ? <div className="vwarn">{s.warning.split(" · ").map((w, k) => <span key={k} className={/^IP:/.test(w) || /^[A-Z]{2}$/.test(w) ? "chip info" : "chip bad"}>{w}</span>)}</div> : null}
                  <iframe src={s.live_url ?? undefined} title={`browzri-${id}`} onLoad={() => fit(id)} allow="clipboard-read; clipboard-write; fullscreen; microphone; camera" />
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      {toast && <div className={"toast " + toast.kind}>{toast.msg}</div>}
    </div>
  );
}
