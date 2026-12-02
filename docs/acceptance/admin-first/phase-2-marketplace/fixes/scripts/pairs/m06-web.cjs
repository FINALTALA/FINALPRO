exports.text = [
  [`    "mpa.cat.restrictReason": "سبب التقييد",\n`, `    "mpa.cat.restrictReason": "سبب التقييد",\n    "mpa.cat.restrictReasonShown": "سبب التقييد: {reason}",\n`],
  [`    "mpa.cat.restrictReason": "Restriction reason",\n`, `    "mpa.cat.restrictReason": "Restriction reason",\n    "mpa.cat.restrictReasonShown": "Restriction reason: {reason}",\n`],
];
exports.categories = [
  [`  parent_id: string | null;\n  is_restricted: boolean;\n}`, `  parent_id: string | null;\n  is_restricted: boolean;\n  /** M-06: returned to platform admins only. */\n  restriction_reason?: string | null;\n}`],
  [`{row.is_restricted && <span className="badge">{t("mpa.cat.restricted")}</span>}`, `{row.is_restricted && <span className="badge">{t("mpa.cat.restricted")}</span>}\n                      {row.is_restricted && row.restriction_reason && (\n                        <div className="muted" style={{ fontSize: 13, marginTop: 2 }} data-testid="category-restriction-reason">\n                          {fillMp(t("mpa.cat.restrictReasonShown"), { reason: row.restriction_reason })}\n                        </div>\n                      )}`],
];
exports.canonical = [
  [`  is_restricted: boolean;\n  merged_into_id: string | null;\n  variants: VariantDto[];\n}`, `  is_restricted: boolean;\n  /** M-06: returned to platform admins only. */\n  restriction_reason?: string | null;\n  merged_into_id: string | null;\n  variants: VariantDto[];\n}`],
  [`{d.is_restricted && <span className="badge">{t("mpa.cat.restricted")}</span>}\n              </p>`, `{d.is_restricted && <span className="badge">{t("mpa.cat.restricted")}</span>}\n              </p>\n              {d.is_restricted && d.restriction_reason && (\n                <p className="muted" data-testid="canonical-restriction-reason">\n                  {fillMp(t("mpa.cat.restrictReasonShown"), { reason: d.restriction_reason })}\n                </p>\n              )}`],
];
