import { registerTranslations } from "./i18n";

// VIA admin frame (app/admin/layout.tsx): the sidebar / mobile section
// labels, keyed by each section's route (lib/nav.ts adminTiles decides
// which sections a role sees - this only names them). The Arabic labels
// are the tiles' own titles. The role label reuses ws.enter.role.*
// (lib/workspaceText.ts).

export const ADMIN_NAV_KEY_PREFIX = "admin.nav.";

registerTranslations({
  ar: {
    "admin.frame.title": "إدارة المنصة",
    "admin.frame.sections_aria": "أقسام إدارة المنصة",
    "admin.nav./admin": "نظرة عامة",
    "admin.nav./admin/approvals": "مركز الموافقات",
    "admin.nav./admin/brands/requests": "طلبات العلامات التجارية",
    "admin.nav./admin/verification": "طابور التحقق",
    "admin.nav./admin/vendors": "المتاجر",
    "admin.nav./admin/offers": "إشراف العروض",
    "admin.nav./admin/orders": "الطلبات",
    "admin.nav./admin/analytics": "التحليلات",
    "admin.nav./admin/media": "مكتبة الوسائط",
    "admin.nav./admin/content": "استوديو المحتوى",
    "admin.nav./admin/users": "المستخدمون",
    "admin.nav./admin/settings": "الإعدادات والفريق",
    "admin.nav./admin/name-change-requests": "طلبات تغيير الاسم",
    "admin.nav./admin/categories": "التصنيفات",
    "admin.nav./admin/brands": "العلامات التجارية",
    "admin.nav./admin/canonical-products": "المنتجات المرجعية",
    "admin.nav./admin/branch-orders": "إلغاء/استرداد الطلبات",
    "admin.nav./admin/returns": "الإرجاعات المتصاعدة",
    "admin.nav./admin/reviews": "بلاغات المراجعات",
    "admin.nav./admin/audit-logs": "سجل التدقيق",
    "admin.nav./admin/feature-flags": "أعلام الميزات",
    "admin.nav./admin/vendors/performance": "أداء المتاجر",
    "admin.nav./admin/size-guides": "أدلة المقاسات",
    "admin.nav./admin/collections": "مجموعات المنصة",
    "admin.nav./admin/alert-recipients": "مستلمو تنبيهات المنصة",
  },
  en: {
    "admin.frame.title": "Platform management",
    "admin.frame.sections_aria": "Platform admin sections",
    "admin.nav./admin": "Overview",
    "admin.nav./admin/approvals": "Approval Center",
    "admin.nav./admin/brands/requests": "Brand requests",
    "admin.nav./admin/verification": "Verification queue",
    "admin.nav./admin/vendors": "Stores",
    "admin.nav./admin/offers": "Offer moderation",
    "admin.nav./admin/orders": "Orders",
    "admin.nav./admin/analytics": "Analytics",
    "admin.nav./admin/media": "Media Library",
    "admin.nav./admin/content": "Content Studio",
    "admin.nav./admin/users": "Users",
    "admin.nav./admin/settings": "Settings & Team",
    "admin.nav./admin/name-change-requests": "Name change requests",
    "admin.nav./admin/categories": "Categories",
    "admin.nav./admin/brands": "Brands",
    "admin.nav./admin/canonical-products": "Canonical products",
    "admin.nav./admin/branch-orders": "Order cancellations & refunds",
    "admin.nav./admin/returns": "Escalated returns",
    "admin.nav./admin/reviews": "Reported reviews",
    "admin.nav./admin/audit-logs": "Audit log",
    "admin.nav./admin/feature-flags": "Feature flags",
    "admin.nav./admin/vendors/performance": "Store performance",
    "admin.nav./admin/size-guides": "Size guides",
    "admin.nav./admin/collections": "Platform collections",
    "admin.nav./admin/alert-recipients": "Platform alert recipients",
  },
});
