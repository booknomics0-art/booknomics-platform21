/**
 * Book-specific FAQs saved by the AEO/GEO fix packs — Node-side parser for
 * the prerender scripts (scripts/prerender-all-books.mjs and
 * scripts/prerender-aeo-geo.mjs).
 *
 * The packs append the FAQs as markdown at the END of a book's `overview`
 * field:
 *
 *   ### Frequently asked questions
 *
 *   **Why does Peeta volunteer in the reaping?**
 *   At the Quarter Quell reaping, Haymitch Abernathy's name is drawn ...
 *
 * The prerender caps the overview at 2,200 chars, so a trailing FAQ section
 * never reaches server HTML on its own. Parse it out here so the prerender
 * can render it as a dedicated FAQ section with FAQPage schema instead.
 *
 * The TypeScript mirror of this parser lives in src/lib/bookFaq.ts — keep
 * the two in sync (same heading match, same `**question**` rule, same
 * answer normalisation).
 */

const FAQ_HEADING = /^###\s+(Frequently asked questions|अक्सर पूछे जाने वाले प्रश्न)\s*$/;

function normaliseAnswer(lines) {
  return lines
    .join("\n")
    .replace(/\*\*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Parse the book-specific FAQs out of an overview field. Returns [] when the overview carries no FAQ section. */
export function extractBookFaqs(overview) {
  if (!overview) return [];
  const lines = String(overview).split("\n");
  const headIdx = lines.findIndex((line) => FAQ_HEADING.test(line.trim()));
  if (headIdx === -1) return [];

  const faqs = [];
  let question = null;
  let answerLines = [];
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
export function stripFaqSection(overview) {
  if (!overview) return "";
  const lines = String(overview).split("\n");
  const headIdx = lines.findIndex((line) => FAQ_HEADING.test(line.trim()));
  if (headIdx === -1) return overview;
  return lines.slice(0, headIdx).join("\n").trimEnd();
}
