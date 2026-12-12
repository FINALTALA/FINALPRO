# ABO — سجل الترخيص والنسب (المهمة 4.1)

- **تاريخ المراجعة:** 2026-12-02
- **المصدر الرسمي:** `https://amazon-berkeley-objects.s3.us-east-1.amazonaws.com/` (حاوية S3 عامة، منطقة us-east-1)
- **سجل AWS:** https://registry.opendata.aws/amazon-berkeley-objects/
- **الملفات المرجعية المحفوظة:** `raw/official/README.md` (Last-Modified: 2023-07-18، ETag `dae433a721bbfbcee0a558912fbe29b6`)، `raw/official/listings-README.md`، `raw/official/images-README.md`، `raw/official/LICENSE-CC-BY-4.0.txt`
- **الإصدار:** لا يوجد رقم إصدار رسمي. نثبّت الإصدار بتواريخ الملفات وبصماتها: ملفات listings بتاريخ 2021-06-16، و`images.csv.gz` بتاريخ 2021-06-17. بصمات SHA-256 في `provenance/SHA256SUMS.txt`، وبصمات MD5 مطابقة لـ ETag الرسمي (17/17 OK).

## الترخيص
Creative Commons Attribution 4.0 International (CC BY 4.0). يسمح بالاستخدام التجاري والتعديل بشرط:
1. **النسب:** ذكر المصدر ورابط الترخيص وبيان إن أُجريت تعديلات، دون الإيحاء بأن المرخِّص يؤيد VIA.
2. **لا قيود إضافية:** لا نفرض شروطًا أو وسائل تقنية تمنع الآخرين مما يسمح به الترخيص على المادة نفسها.

## نص النسب المطلوب (يُرفق بأي مشتق أو تقرير)
> Data: Amazon Berkeley Objects (ABO), © Amazon.com, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).
> Dataset built by Matthieu Guillaumin, Thomas Dideriksen, Kenan Deng, Himanshu Arora (Amazon.com), Jasmine Collins and Jitendra Malik (UC Berkeley).
> Changes: filtered to fashion product types, fields extracted/normalised, synthetic store/offer layers added by VIA for internal testing.

## ملاحظات قانونية لا يحسمها الترخيص
- CC BY 4.0 يغطي حقوق النشر في البيانات والصور، **ولا يمنح حقوق العلامات التجارية**. أسماء مثل Amazon وPUMA وSkechers تبقى علامات أصحابها؛ تُستخدم داخل بيئة الاختبار فقط، ولا تظهر في واجهات VIA أو مواد تسويق.
- الترخيص لا يجعل `item_id` أو `model_number` حقيقة تطابق عبر متاجر؛ هي معرّفات قوائم Amazon (راجع التقرير §6).
- بيانات ABO لا تدخل DEMO أو الإنتاج (D5 في الخطة).
