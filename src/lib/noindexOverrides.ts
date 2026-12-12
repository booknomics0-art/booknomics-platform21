// TEMPORARY Fix 5 noindex override (sample-first, 3 pages only).
// These pages stay in the database with status "published"; this list makes
// the client runtime treat them as noindex until each page is rewritten with
// book-specific content. Keep in sync with
// scripts/fix5-noindex-overrides.json (same 3 slugs) and remove a slug from
// both files when that page has been rewritten.
export const FIX5_NOINDEX_OVERRIDE_SLUGS: ReadonlySet<string> = new Set([
  "beartown-fredrik-backman-summary",
  "anugerah-zaharah-nawawi-summary",
  "made-in-vietnam-thuan-summary",
]);

export function isFix5NoindexOverride(slug: string | null | undefined): boolean {
  return !!slug && FIX5_NOINDEX_OVERRIDE_SLUGS.has(slug);
}
