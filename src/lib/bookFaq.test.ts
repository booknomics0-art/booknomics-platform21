import { describe, expect, it } from "vitest";
import { extractBookFaqs, stripFaqSection } from "./bookFaq";

// Real fixture: the tail of Catching Fire's `overview` field in D1
// (booknomics-production, verified 25 Dec 2026). The direct answer sits at
// the top of the same field; the FAQ section is appended at the end.
const CATCHING_FIRE_OVERVIEW = [
  "Catching Fire (2009) is Suzanne Collins's sequel to The Hunger Games. Victors Katniss Everdeen and Peeta Mellark return to the arena for the 75th Hunger Games, the Quarter Quell, where tributes are reaped from past victors. As the Games become a rebellion, Katniss must survive while the districts rise against the Capitol. For dystopian YA readers and film fans.",
  "",
  "Six months after Katniss Everdeen and Peeta Mellark won the 74th Hunger Games together, they are rich, famous, and living in the Victor's Village in District 12 — and they are not safe.",
  "",
  "### Frequently asked questions",
  "",
  "**Why does Peeta volunteer in the reaping?**",
  "At the Quarter Quell reaping, Haymitch Abernathy's name is drawn from the victors' pool. Peeta volunteers to take his place so Haymitch — Katniss and Peeta's mentor — does not have to return to the arena.",
  "",
  "**How does Katniss escape the Quarter Quell arena?**",
  "Katniss fires an arrow into the arena's force field at its weakest point, which destroys the arena. In the chaos she is rescued by the rebels, who have been planning an uprising against the Capitol.",
  "",
  "**Is Catching Fire the second Hunger Games book?**",
  "Yes. It is the second book of the trilogy, published in 2009 between The Hunger Games (2008) and Mockingjay (2010).",
  "",
  "**Is there a Catching Fire film?**",
  "Yes. The Hunger Games: Catching Fire was released in 2013, directed by Francis Lawrence and starring Jennifer Lawrence as Katniss. It grossed over $865 million worldwide, the highest-grossing film of the series.",
].join("\n");

describe("extractBookFaqs", () => {
  it("parses all 4 book-specific FAQs from a real D1 overview", () => {
    const faqs = extractBookFaqs(CATCHING_FIRE_OVERVIEW);
    expect(faqs).toHaveLength(4);
    expect(faqs[0].q).toBe("Why does Peeta volunteer in the reaping?");
    expect(faqs[0].a).toContain("Haymitch Abernathy's name is drawn");
    expect(faqs[1].q).toBe("How does Katniss escape the Quarter Quell arena?");
    expect(faqs[1].a).toContain("force field at its weakest point");
    expect(faqs[2].q).toBe("Is Catching Fire the second Hunger Games book?");
    expect(faqs[3].q).toBe("Is there a Catching Fire film?");
    expect(faqs[3].a).toContain("Francis Lawrence");
  });

  it("returns [] when the overview has no FAQ section", () => {
    expect(extractBookFaqs("A plain overview with no questions.")).toEqual([]);
    expect(extractBookFaqs("")).toEqual([]);
    expect(extractBookFaqs(null)).toEqual([]);
    expect(extractBookFaqs(undefined)).toEqual([]);
  });

  it("matches the Hindi FAQ heading too", () => {
    const faqs = extractBookFaqs(
      ["परिचय।", "", "### अक्सर पूछे जाने वाले प्रश्न", "", "**लेखक कौन हैं?**", "लेखक प्रेमचंद हैं।"].join("\n"),
    );
    expect(faqs).toHaveLength(1);
    expect(faqs[0].q).toBe("लेखक कौन हैं?");
  });

  it("keeps multi-paragraph answers and ignores inline bold inside answers", () => {
    const faqs = extractBookFaqs(
      [
        "### Frequently asked questions",
        "",
        "**What is it about?**",
        "First paragraph with **bold words** inside.",
        "",
        "Second paragraph of the same answer.",
        "",
        "**Next?**",
        "Short.",
      ].join("\n"),
    );
    expect(faqs).toHaveLength(2);
    expect(faqs[0].a).toContain("First paragraph with bold words inside.");
    expect(faqs[0].a).toContain("Second paragraph of the same answer.");
  });

  it("skips a question with an empty answer", () => {
    const faqs = extractBookFaqs(
      ["### Frequently asked questions", "", "**Empty one?**", "", "**Real one?**", "Has an answer."].join("\n"),
    );
    expect(faqs).toHaveLength(1);
    expect(faqs[0].q).toBe("Real one?");
  });
});

describe("stripFaqSection", () => {
  it("removes the trailing FAQ section and keeps the direct answer", () => {
    const stripped = stripFaqSection(CATCHING_FIRE_OVERVIEW);
    expect(stripped).toContain("Catching Fire (2009) is Suzanne Collins's sequel");
    expect(stripped).toContain("Six months after Katniss Everdeen");
    expect(stripped).not.toContain("Frequently asked questions");
    expect(stripped).not.toContain("Why does Peeta volunteer");
  });

  it("is a no-op without an FAQ section", () => {
    expect(stripFaqSection("Just an overview.")).toBe("Just an overview.");
    expect(stripFaqSection("")).toBe("");
    expect(stripFaqSection(null)).toBe("");
  });
});
