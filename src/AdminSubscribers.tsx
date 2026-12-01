import { useCallback, useEffect, useMemo, useState } from "react";
import type { Api, Subscriber, SubStatus } from "./api";

const LABEL: Record<SubStatus, string> = { active: "نشط", pending: "لسه ما سجّلش", expired: "منتهي", disabled: "موقوف" };
const fmt = (ms: number | null) => (ms === null ? "مفتوح" : new Date(ms).toLocaleDateString("ar-EG"));
const left = (ms: number | null) => (ms === null ? "" : ` (${Math.max(0, Math.ceil((ms - Date.now()) / 86_400_000))} يوم)`);
function ago(ms: number, now: number) {
  const delta = Math.max(0, now - ms);
  if (delta < 60_000) return "الآن";
  let unit: Intl.RelativeTimeFormatUnit = "minute", size = 60_000;
  if (delta >= 365 * 86_400_000) { unit = "year"; size = 365 * 86_400_000; }
  else if (delta >= 30 * 86_400_000) { unit = "month"; size = 30 * 86_400_000; }
  else if (delta >= 86_400_000) { unit = "day"; size = 86_400_000; }
  else if (delta >= 3_600_000) { unit = "hour"; size = 3_600_000; }
  return new Intl.RelativeTimeFormat("ar-EG", { numeric: "auto" }).format(-Math.max(1, Math.round(delta / size)), unit);
}

/** إدارة الاشتراكات: ضيف إيميلات + مدة، جدّد، أوقف، امسح الباسورد، احذف. */
export function AdminSubscribers({ api }: { api: Api }) {
  const [list, setList] = useState<Subscriber[]>([]);
  const [emails, setEmails] = useState("");
  const [days, setDays] = useState("30");
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    const r = await api<{ ok: boolean; subscribers: Subscriber[] }>("/admin/subscribers");
    if (r.ok) setList(r.subscribers);
  }, [api]);
  useEffect(() => {
    load();
    const timer = window.setInterval(() => { setNow(Date.now()); load(); }, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  async function add() {
    setMsg("");
    const r = await api<{ ok: boolean; error?: string; added: number; existing: number }>("/admin/subscribers/add", { emails, days: Number(days) || 0 });
    if (!r.ok) { setMsg(r.error || "فشل"); return; }
    setMsg(`اتضاف ${r.added}${r.existing ? ` — ${r.existing} كانوا موجودين` : ""} ✓`);
    setEmails(""); load();
  }
  async function act(email: string, action: string, confirmMsg?: string) {
    if (confirmMsg && !confirm(confirmMsg)) return;
    const r = await api<{ ok: boolean; error?: string }>("/admin/subscribers/update", { email, action, days: Number(days) || 0 });
    if (!r.ok) setMsg(r.error || "فشل"); else load();
  }

  const shown = useMemo(() => list.filter((u) => u.email.includes(q.trim().toLowerCase())), [list, q]);
  const count = (s: SubStatus) => list.filter((u) => u.status === s).length;
  const d = Number(days) || 0;

  return (
    <div className="panel">
      <h2>المشتركين <span className="muted">{list.length} إجمالي · {count("active")} نشط · {count("expired")} منتهي</span></h2>
      <label>الإيميلات (واحد في كل سطر، أو مفصولين بمسافة/فاصلة)</label>
      <textarea className="ltr" value={emails} onChange={(e) => setEmails(e.target.value)} placeholder={"user1@gmail.com\nuser2@gmail.com"} />
      <div className="row">
        <div style={{ width: 170 }}><label style={{ marginTop: 0 }}>مدة الاشتراك (أيام)</label>
          <input className="ltr" type="number" min={0} value={days} onChange={(e) => setDays(e.target.value)} /></div>
        <button className="btn primary" style={{ marginTop: 22 }} onClick={add} disabled={!emails.trim()}>إضافة مشتركين</button>
        <span className="muted" style={{ marginTop: 22 }}>{msg || "الصفر = اشتراك مفتوح بدون انتهاء. المدة بتبدأ من لحظة الإضافة."}</span>
      </div>

      {list.length > 0 && (<>
        <input className="ltr" placeholder="بحث بالإيميل..." value={q} onChange={(e) => setQ(e.target.value)} style={{ marginBottom: 12 }} />
        <div className="tblwrap"><table className="tbl">
          <thead><tr><th>الإيميل</th><th>الحالة</th><th>ينتهي</th><th>آخر نشاط</th><th>آخر دخول</th><th>إجراءات</th></tr></thead>
          <tbody>{shown.map((u) => (
            <tr key={u.email}>
              <td className="ltr">{u.email}</td>
              <td><span className={"badge " + u.status}>{LABEL[u.status]}</span></td>
              <td>{fmt(u.expires_at)}{left(u.expires_at)}</td>
              <td title={u.last_active_at ? new Date(u.last_active_at).toLocaleString("ar-EG") : "لم يسجل نشاط بعد"}>{u.last_active_at ? ago(u.last_active_at, now) : "لم يسجل نشاط بعد"}</td>
              <td title={u.last_login ? new Date(u.last_login).toLocaleString("ar-EG") : "لم يسجل دخول بعد"}>{u.last_login ? fmt(u.last_login) : "—"}</td>
              <td><div className="acts">
                <button className="btn sm" onClick={() => act(u.email, "renew")}>{d > 0 ? `+${d} يوم` : "اجعله مفتوح"}</button>
                {u.status === "disabled" ? <button className="btn sm" onClick={() => act(u.email, "enable")}>تفعيل</button>
                  : <button className="btn sm" onClick={() => act(u.email, "disable")}>إيقاف</button>}
                {u.registered && <button className="btn sm" onClick={() => act(u.email, "reset_pw", "هيتمسح الباسورد ويتقفل عليه، وهيعمل حساب جديد بنفس الإيميل. متأكد؟")}>مسح الباسورد</button>}
                <button className="btn sm danger" onClick={() => act(u.email, "delete", `حذف ${u.email} نهائيًا؟`)}>حذف</button>
              </div></td>
            </tr>))}
          </tbody></table></div>
      </>)}
    </div>
  );
}
