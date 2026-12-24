import { describe, expect, it } from "vitest";
import { joinSplitCitationLinks } from "./document-references";

describe("joinSplitCitationLinks", () => {
  it("puts a wrapped title and file path back on one line", () => {
    const href = "pipelines/productstrategycy26/stages/crawl/1nv5kjjHtWqhp6F_QwSuYH3TWdmvoLF0YMZSm7_9oWdM.pdf";
    const raw = `in 2028 [Red Hat AI CY2026 Product Strategy]\n(${href}) .`;
    expect(joinSplitCitationLinks(raw)).toBe(
      `in 2028 [Red Hat AI CY2026 Product Strategy](${href}) .`,
    );
    const wrapped = `[Red\nHat AI CY2026 Product Strategy, p.12]\n(${href})`;
    expect(joinSplitCitationLinks(wrapped)).toBe(
      `[Red Hat AI CY2026 Product Strategy, p.12](${href})`,
    );
    const intact = `See [Edge](${href}#13).`;
    expect(joinSplitCitationLinks(intact)).toBe(intact);
  });
});
