import { useEffect, useMemo, useState } from "react";
import { makeApi } from "./api";
import { AdminSubscribers } from "./AdminSubscribers";

type Section = "cloudbrowser" | "site_proxy" | "session";
interface F { s: Section; k: string; label: string; type?: "text" | "password" | "number" | "bool" }

const MAIN: F[] = [
  { s: "cloudbrowser", k: "api_key", label: "مفتاح الـ API", type: "password" },
  { s: "cloudbrowser", k: "base_url", label: "الرابط الأساسي (base_url)" },
  { s: "cloudbrowser", k: "enabled", label: "الأداة شغالة للمستخدمين", type: "bool" },
  { s: "cloudbrowser", k: "mock_mode", label: "وضع تجريبي (بدون اتصال حقيقي)", type: "bool" },
];
const ADV: F[] = [
  { s: "cloudbrowser", k: "auth_header", label: "اسم هيدر التوثيق" }, { s: "cloudbrowser", k: "auth_prefix", label: "بادئة المفتاح" },
  { s: "cloudbrowser", k: "create_path", label: "مسار إنشاء الجلسة" }, { s: "cloudbrowser", k: "create_method", label: "طريقة الإنشاء" },
  { s: "cloudbrowser", k: "close_path", label: "مسار الإغلاق ({id})" }, { s: "cloudbrowser", k: "close_method", label: "طريقة الإغلاق" },
  { s: "cloudbrowser", k: "field_start_url", label: "حقل الرابط الابتدائي" }, { s: "cloudbrowser", k: "field_proxy_url", label: "حقل البروكسي" },
  { s: "cloudbrowser", k: "field_country", label: "حقل الدولة" }, { s: "cloudbrowser", k: "field_cookies", label: "حقل الكوكيز" },
  { s: "cloudbrowser", k: "field_timeout", label: "حقل المدة" }, { s: "cloudbrowser", k: "resp_field_id", label: "حقل الـ id في الرد" },
  { s: "cloudbrowser", k: "resp_field_live_url", label: "حقل رابط العرض في الرد" },
  { s: "cloudbrowser", k: "request_timeout_seconds", label: "مهلة الطلب (ثواني)", type: "number" },
];
const PROXY: F[] = [
  { s: "site_proxy", k: "enabled", label: "متاح للمستخدمين", type: "bool" }, { s: "site_proxy", k: "host", label: "Host" },
  { s: "site_proxy", k: "port", label: "Port", type: "number" }, { s: "site_proxy", k: "scheme", label: "Scheme" },
  { s: "site_proxy", k: "user", label: "User" }, { s: "site_proxy", k: "password", label: "Password", type: "password" },
  { s: "site_proxy", k: "template", label: "قالب اليوزر ({user} و {cc} و {sid})" },
  { s: "site_proxy", k: "sticky", label: "جلسة IP ثابتة (Sticky)", type: "bool" },
  { s: "site_proxy", k: "sesstime", label: "مدة الجلسة الثابتة (دقيقة)", type: "number" },
];
const SESSION: F[] = [
  { s: "session", k: "duration_minutes", label: "مدة الجلسة (دقائق)", type: "number" },
  { s: "session", k: "default_start_url", label: "الرابط الافتراضي" },
];

export function BrowzriAdmin({ apiBase = "/api", header = true }: { apiBase?: string; header?: boolean }) {
  const api = useMemo(() => makeApi(apiBase), [apiBase]);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [pw, setPw] = useState(""); const [loginErr, setLoginErr] = useState("");
  const [data, setData] = useState<Record<string, any> | null>(null);
  const [countries, setCountries] = useState("");
  const [msg, setMsg] = useState({ save: "", test: "", pw: "" });
  const [pwForm, setPwForm] = useState({ current: "", next: "" });

  async function load() {
    const c = await api("/admin/config");
    if (c.ok === false) { setAuthed(false); return; }
    setData(c); setAuthed(true);
    setCountries((c.countries as { code: string; name: string }[]).map((x) => `${x.code}|${x.name}`).join("\n"));
  }
  useEffect(() => { load(); }, []); // eslint-disable-line

  const set = (f: F, v: unknown) => setData((d) => d && { ...d, [f.s]: { ...d[f.s], [f.k]: v } });

  async function login(e: React.FormEvent) {
    e.preventDefault(); setLoginErr("");
    const r = await api("/admin/login", { password: pw });
    if (r.ok) { setPw(""); load(); } else setLoginErr(r.error || "فشل الدخول");
  }
  async function save() {
    if (!data) return false;
    const list = countries.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf("|"); return { code: l.slice(0, i).trim(), name: l.slice(i + 1).trim() }; });
    const r = await api("/admin/config", { cloudbrowser: data.cloudbrowser, site_proxy: data.site_proxy, session: data.session, countries: list });
    setMsg((m) => ({ ...m, save: r.ok ? "اتحفظ ✓" : "فشل الحفظ" }));
    if (r.ok) load();
    return !!r.ok;
  }
  async function test() {
    setMsg((m) => ({ ...m, test: "جاري الاختبار..." }));
    if (!(await save())) return;
    const r = await api("/admin/test", {});
    setMsg((m) => ({ ...m, test: r.ok ? (r.mock ? "نجح (وضع تجريبي — مفيش اتصال حقيقي)" : "نجح — الجلسة اتفتحت واتقفلت") : "فشل: " + r.error }));
  }
  async function changePw() {
    const r = await api("/admin/password", { current: pwForm.current, new: pwForm.next });
    if (r.ok) { setAuthed(false); setMsg((m) => ({ ...m, pw: "" })); setPwForm({ current: "", next: "" }); }
    else setMsg((m) => ({ ...m, pw: r.error }));
  }
  async function logout() { await api("/admin/logout", {}); setAuthed(false); setData(null); }

  const field = (f: F) => {
    const v = data?.[f.s]?.[f.k];
    if (f.type === "bool") return (
      <label className="chk" key={f.s + f.k}><input type="checkbox" checked={!!v} onChange={(e) => set(f, e.target.checked)} /> {f.label}</label>);
    return (
      <div key={f.s + f.k}><label>{f.label}</label>
        <input className="ltr" type={f.type || "text"} autoComplete="off" value={v ?? ""} onChange={(e) => set(f, f.type === "number" ? e.target.value : e.target.value)} /></div>);
  };

  const Hdr = header ? <div className="hdr"><img src="/header.png" alt="" /></div> : null;

  if (authed === null) return <div className="bz" dir="rtl">{Hdr}</div>;
  if (!authed) return (
    <div className="bz" dir="rtl">{Hdr}
      <div className="wrap narrow"><form className="panel" onSubmit={login}>
        <h2>لوحة أدمن براوزري</h2>
        <label htmlFor="bzpw">كلمة المرور</label>
        <input id="bzpw" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus required />
        {loginErr && <p className="err">{loginErr}</p>}
        <p><button className="btn primary" type="submit">دخول</button></p>
      </form></div></div>);

  return (
    <div className="bz" dir="rtl">{Hdr}
      <div className="wrap">
        <div className="row between"><h2 style={{ margin: 0 }}>لوحة الأدمن — براوزري</h2>
          <span><a className="btn sm" href="/" target="_blank" rel="noreferrer">صفحة المستخدم</a> <button className="btn sm" onClick={logout}>خروج</button></span></div>
        {data?.default_password_warning && <div className="warn">كلمة المرور الحالية هي الافتراضية (admin123) — غيّرها من تحت.</div>}

        <AdminSubscribers api={api} />

        <div className="panel"><h2>المتصفح السحابي (cloudbrowser.ai)</h2>
          <div className="f">{MAIN.map(field)}</div>
          <details><summary>إعدادات متقدمة (المسارات وأسماء الحقول)</summary><div className="f">{ADV.map(field)}</div></details>
          <div className="row"><button className="btn" onClick={test}>اختبار الاتصال</button><span className="muted">{msg.test}</span></div></div>

        <div className="panel"><h2>بروكسي الموقع</h2><div className="f">{PROXY.map(field)}</div></div>

        <div className="panel"><h2>الجلسة والدول</h2><div className="f">{SESSION.map(field)}</div>
          <label>الدول (سطر لكل دولة: الكود|الاسم)</label>
          <textarea className="rtl tall" value={countries} onChange={(e) => setCountries(e.target.value)} /></div>

        <div className="row"><button className="btn primary" onClick={save}>حفظ كل الإعدادات</button><span className="muted">{msg.save}</span></div>

        <div className="panel" style={{ marginTop: 24 }}><h2>تغيير كلمة مرور الأدمن</h2>
          <div className="f">
            <div><label>الحالية</label><input type="password" autoComplete="off" value={pwForm.current} onChange={(e) => setPwForm({ ...pwForm, current: e.target.value })} /></div>
            <div><label>الجديدة</label><input type="password" autoComplete="off" value={pwForm.next} onChange={(e) => setPwForm({ ...pwForm, next: e.target.value })} /></div></div>
          <div className="row"><button className="btn" onClick={changePw}>تغيير</button><span className="err">{msg.pw}</span></div></div>
      </div>
    </div>
  );
}
