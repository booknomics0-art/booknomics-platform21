// @vitest-environment node
import { describe, expect, it } from "vitest";
import { normalizeBookLanguage, resolveLanguageToggle } from "./languageToggle";

describe("normalizeBookLanguage", () => {
  it("treats hi variants as Hindi and everything else as English", () => {
    expect(normalizeBookLanguage("hi")).toBe("hi");
    expect(normalizeBookLanguage("Hindi")).toBe("hi");
    expect(normalizeBookLanguage("hi-IN")).toBe("hi");
    expect(normalizeBookLanguage("en")).toBe("en");
    expect(normalizeBookLanguage(null)).toBe("en");
    expect(normalizeBookLanguage(undefined)).toBe("en");
  });
});

describe("resolveLanguageToggle", () => {
  it("navigates an English book to its published Hindi counterpart", () => {
    expect(
      resolveLanguageToggle("en", "hi", { slug: "atomic-habits-hindi", language: "hi" }),
    ).toEqual({ action: "navigate", slug: "atomic-habits-hindi" });
  });

  it("navigates a Hindi book back to its English counterpart", () => {
    expect(
      resolveLanguageToggle("hi", "en", { slug: "atomic-habits", language: "en" }),
    ).toEqual({ action: "navigate", slug: "atomic-habits" });
  });

  it("stays put when the requested language is the book's own language", () => {
    expect(resolveLanguageToggle("en", "en", null)).toEqual({ action: "stay" });
    expect(
      resolveLanguageToggle("hi", "hi", { slug: "atomic-habits", language: "en" }),
    ).toEqual({ action: "stay" });
  });

  it("reports unavailable when no counterpart exists", () => {
    expect(resolveLanguageToggle("en", "hi", null)).toEqual({ action: "unavailable" });
    expect(resolveLanguageToggle("hi", "en", undefined)).toEqual({ action: "unavailable" });
  });

  it("never navigates to a counterpart in the wrong language", () => {
    expect(
      resolveLanguageToggle("en", "hi", { slug: "another-english-book", language: "en" }),
    ).toEqual({ action: "unavailable" });
  });

  it("reports unavailable when the counterpart slug is empty", () => {
    expect(resolveLanguageToggle("en", "hi", { slug: "  ", language: "hi" })).toEqual({
      action: "unavailable",
    });
  });
});
