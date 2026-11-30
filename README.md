# براوزري — نسخة Cloudflare

متصفح سحابي (صفحتين بجوار بعض) كـ Worker واحد: واجهة React + API + Durable Objects. من غير سيرفر منفصل.

## الهيكل
- `worker/index.ts` — الراوتر (API المستخدم + الأدمن)
- `worker/session.ts` — Durable Object لكل مستخدم: الجلسة + منبّه القفل التلقائي بعد المدة
- `worker/users.ts` — Durable Object للمشتركين (الإيميل + الباسورد المشفّر + تاريخ الانتهاء)
- `worker/config.ts` — Durable Object عالمي لإعدادات الأدمن (API، بروكسي الموقع، الدول، المدة)
- `worker/cloudbrowser.ts` — الاتصال بـ cloudbrowser.ai (المسارات وأسماء الحقول كلها من لوحة الأدمن)
- `src/BrowzriTool.tsx` / `src/BrowzriAdmin.tsx` — مكوّنات React (بتاخد `apiBase` عشان تتدمج في موقعك)
- `src/browzri.css` — كل الستايل داخل `.bz`، وألوانه متغيرات في أول الملف

## النشر من GitHub
1. ارفع المجلد ده على repo.
2. Cloudflare Dashboard ← Workers & Pages ← Create ← Import a repository.
3. Build command: `npm run build` — Deploy command: `npx wrangler deploy`
4. بعد أول نشر: افتح `/admin` (كلمة المرور الافتراضية `admin123` — غيّرها فورًا)، حط الـ API، وشيل "وضع تجريبي"، ودوس "اختبار الاتصال".

> الـ Durable Objects (SQLite) محتاجة تكون متاحة في خطتك — راجع صفحة Pricing بتاعة Cloudflare.

## تجربة محلية
```
npm install
npm run cf:dev     # بيبني الواجهة ويشغّل الـ Worker على http://localhost:8787
```
أو للتطوير السريع: `npx wrangler dev` في تيرمينال و`npm run dev` في تاني.

## الدمج في موقعك لاحقًا
```tsx
import { BrowzriTool } from "./BrowzriTool";
import { BrowzriAdmin } from "./BrowzriAdmin";
<BrowzriTool apiBase="/api/browzri" header={false} />
```
ونفس الـ Worker يتربط بدومينك بـ Route (`yourdomain.com/api/browzri/*`) عشان نفس الدومين والكوكيز تشتغل.

## نظام الاشتراكات وتسجيل الدخول
- الدخول بإيميل + باسورد، **من غير تأكيد بريد**. الموقع مش بيتفتح غير للمشتركين.
- من `/admin` ← قسم "المشتركين": ضيف إيميلات (واحد في كل سطر) مع مدة بالأيام (0 = مفتوح). المدة بتبدأ من لحظة الإضافة.
- المشترك يدخل الموقع ← "حساب جديد" ← يكتب إيميله وباسورد ← يدخل على طول. التسجيل مرفوض لأي إيميل مش مضاف.
- من الجدول: تجديد (+ عدد الأيام اللي مكتوب فوق)، إيقاف/تفعيل، مسح الباسورد (يعمل حساب جديد)، حذف.
- لما الاشتراك ينتهي أو يتوقف أو يتحذف: بيتطرد من الموقع وبتتقفل صفحاته المفتوحة تلقائي.
- النشر لازم يشمل migration الجديدة `v2` (موجودة في `wrangler.jsonc`) عشان الـ Durable Object `UserStore`.
