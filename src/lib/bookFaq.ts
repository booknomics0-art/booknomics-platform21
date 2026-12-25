import type { FaqItem } from "../components/BookFAQ";

/**
 * Book-specific FAQs saved by the AEO/GEO fix packs.
 *
 * The packs append the FAQs as markdown at the END of a book's `overview`
 * field:
 *
 *   ### Frequently asked questions
 *
 *   **Why does Peeta volunteer in the reaping?**
 *   At the Quarter Quell reaping, Haymitch Abernathy's name is drawn ...
 *
 *   **How does Katniss escape the Quarter Quell arena?**
 *   Katniss fires an arrow into the arena's force field ...
 *
 * The prerender caps the overview at 2,200 chars
 * (scripts/prerender-all-books.mjs, `richSection(overviewRaw, 2200)`), so a
 * trailing FAQ section never reaches server HTML on its own. Parse it out
 * here so both the React page and the prerender scripts can render it as a
 * dedicated FAQ section with FAQPage schema instead.
 *
 * The Node-side mirror of this parser lives in scripts/lib/book-faq.mjs —
 * keep the two in sync (same heading match, same `**question**` rule, same
 * answer normalisation).
 */

const FAQ_HEADING = /^###\s+(Frequently asked questions|अक्सर पूछे जाने वाले प्रश्न)\s*$/;

function normaliseAnswer(lines: string[]): string {
  return lines
    .join("\n")
    .replace(/\*\*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Parse the book-specific FAQs out of an overview field. Returns [] when the overview carries no FAQ section. */
export function extractBookFaqs(overview: string | null | undefined): FaqItem[] {
  if (!overview) return [];
  const lines = overview.split("\n");
  const headIdx = lines.findIndex((line) => FAQ_HEADING.test(line.trim()));
  if (headIdx === -1) return [];

  const faqs: FaqItem[] = [];
  let question: string | null = null;
  let answerLines: string[] = [];
  const flush = () => {
    if (question) {
      const answer = normaliseAnswer(answerLines);
      if (answer) faqs.push({ q: question, a: answer });
    }
    question = null;
    answerLines = [];
  };

  for (const raw of lines.slice(headIdx + 1)) {
    const line = raw.trim();
    const qm = line.match(/^\*\*(.+?)\*\*\s*$/);
    if (qm) {
      flush();
      question = qm[1].trim();
      continue;
    }
    if (question) answerLines.push(raw);
  }
  flush();
  return faqs;
}

/** Remove the trailing FAQ section from an overview field (no-op when there is none). */
export function stripFaqSection(overview: string | null | undefined): string {
  if (!overview) return "";
  const lines = overview.split("\n");
  const headIdx = lines.findIndex((line) => FAQ_HEADING.test(line.trim()));
  if (headIdx === -1) return overview;
  return lines.slice(0, headIdx).join("\n").trimEnd();
}
