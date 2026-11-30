import { useState } from "react";
import type { Api, AuthInfo } from "./api";

/** شاشة الدخول / إنشاء الحساب — بريد + باسورد من غير تأكيد بريد. التسجيل متاح بس للإيميلات اللي الأدمن ضافها. */
export function AuthCard({ api, notice, onDone }: { api: Api; notice?: string; onDone: (a: AuthInfo) => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setErr("");
    if (mode === "register" && pw !== pw2) { setErr("كلمتين المرور مش زي بعض"); return; }
    setBusy(true);
    const r = await api<{ ok: boolean; error?: string; email: string; expires_at: number | null }>(`/auth/${mode}`, { email, password: pw });
    setBusy(false);
    if (r.ok) onDone({ email: r.email, expires_at: r.expires_at });
    else setErr(r.error || "حصل خطأ");
  }

  return (
    <form className="panel authcard" onSubmit={submit}>
      <div className="seg" role="tablist">
        <button type="button" className={mode === "login" ? "on" : ""} onClick={() => { setMode("login"); setErr(""); }}>تسجيل الدخول</button>
        <button type="button" className={mode === "register" ? "on" : ""} onClick={() => { setMode("register"); setErr(""); }}>حساب جديد</button>
      </div>
      {notice && <div className="warn">{notice}</div>}
      <label htmlFor="bzem">الإيميل</label>
      <input id="bzem" className="ltr" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
      <label htmlFor="bzpw1">كلمة المرور</label>
      <input id="bzpw1" type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} value={pw} onChange={(e) => setPw(e.target.value)} required minLength={mode === "register" ? 6 : undefined} />
      {mode === "register" && (<>
        <label htmlFor="bzpw2">تأكيد كلمة المرور</label>
        <input id="bzpw2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} required />
        <p className="muted" style={{ margin: "10px 0 0" }}>التسجيل متاح بس للإيميلات المشتركة. اكتب نفس الإيميل اللي اشتركت بيه.</p>
      </>)}
      {err && <p className="err">{err}</p>}
      <p style={{ marginBottom: 0 }}><button className="btn primary block" type="submit" disabled={busy}>{busy ? "لحظة..." : mode === "login" ? "دخول" : "إنشاء الحساب والدخول"}</button></p>
    </form>
  );
}
