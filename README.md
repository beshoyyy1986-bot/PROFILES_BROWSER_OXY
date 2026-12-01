# براوزري — نسخة Cloudflare

متصفح سحابي (صفحتين بجوار بعض) كـ Worker واحد: واجهة React + API + Durable Objects. من غير سيرفر منفصل.

## الهيكل
- `worker/index.ts` — الراوتر (API المستخدم + الأدمن)
- `worker/session.ts` — Durable Object لكل مستخدم: الجلسة + منبّه القفل التلقائي بعد المدة
- `worker/users.ts` — واجهة Supabase للمشتركين (بيانات الدخول المجزأة + الاشتراك + آخر نشاط)، مع Durable Object لتخفيف تحديثات النشاط
- `worker/config.ts` — Durable Object عالمي لإعدادات الأدمن (API، بروكسي الموقع، الدول، المدة)
- `worker/cloudbrowser.ts` — الاتصال بـ cloudbrowser.ai (المسارات وأسماء الحقول كلها من لوحة الأدمن)
- `src/BrowzriTool.tsx` / `src/BrowzriAdmin.tsx` — مكوّنات React (بتاخد `apiBase` عشان تتدمج في موقعك)
- `src/browzri.css` — كل الستايل داخل `.bz`، وألوانه متغيرات في أول الملف

## النشر التلقائي من GitHub
- يُربط Worker `browzri` بمستودع GitHub عبر Cloudflare Workers Builds على الفرع `main`؛ كل تحديث للفرع يبني وينشر تلقائيًا.
- أوامر البناء والنشر: `npm run build` ثم `npx wrangler deploy`.
- بيانات اعتماد النشر محفوظة في Cloudflare Build Token، ولا تُحفظ أسرار في ملفات المشروع أو GitHub Actions.
- افتح `/admin` بعد النشر (كلمة المرور الافتراضية `admin123` — غيّرها فورًا)، وأدخل إعدادات الخدمة ثم اختبر الاتصال.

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
- بيانات المشتركين تُحفظ في جدول `public.browzri_subscribers` على Supabase؛ كلمة المرور لا تُحفظ كنص صريح ولا تُرسل إلى المتصفح. تسجيل الحساب المخصص لا يتطلب تأكيد بريد.
- آخر نشاط يتحدث عند استخدام الـ API، بحد أقصى مرة كل دقيقة لكل مشترك، وتعرض لوحة الإدارة الوقت النسبي مع التوقيت الدقيق عند المرور عليه.
- قبل النشر الأول، طبّق migration `supabase/migrations/20261201000000_browzri_subscribers.sql`، ثم اضبط أسرار Worker: `SUPABASE_URL` و`SUPABASE_ANON_KEY` و`BROWZRI_DB_RPC_SECRET`.
- يظل Durable Object `UserStore` معرفًا كوسيط توافق/تخفيف للتحديثات؛ مصدر بيانات الاشتراكات الأساسي أصبح Supabase.
