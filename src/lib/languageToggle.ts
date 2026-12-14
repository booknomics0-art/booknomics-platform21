// Language-toggle decision for the book page.
//
// The stored counterpart edition (linked via alternate_book_id) is the only
// source of truth for the other language. Live machine translation is not
// used here: in Cloudflare auth mode the page only holds a cookie session,
// while /api/translate requires a Supabase access token and reads the book
// from the legacy Supabase table, so that call cannot succeed for D1 books.

export type BookLanguage = "en" | "hi";

export interface CounterpartEdition {
  slug: string;
  language: string;
}

export type LanguageToggleDecision =
  | { action: "stay" }
  | { action: "navigate"; slug: string }
  | { action: "unavailable" };

export const normalizeBookLanguage = (language: string | null | undefined): BookLanguage => {
  const value = (language || "").trim().toLowerCase();
  return value === "hi" || value.startsWith("hi-") || value === "hindi" ? "hi" : "en";
};

export const resolveLanguageToggle = (
  bookLanguage: string | null | undefined,
  next: BookLanguage,
  counterpart: CounterpartEdition | null | undefined,
): LanguageToggleDecision => {
  if (next === normalizeBookLanguage(bookLanguage)) return { action: "stay" };
  const slug = counterpart?.slug?.trim();
  if (slug && normalizeBookLanguage(counterpart?.language) === next) {
    return { action: "navigate", slug };
  }
  return { action: "unavailable" };
};
