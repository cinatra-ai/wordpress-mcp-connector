// The notices of the site cards are the shared Alert of the host, which draws
// the ground, the border and the corner in each theme. No card draws a notice
// box of its own. A small row keeps its 14px corner: it is not a card, so it
// does not read the card radius of the theme.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(join(process.cwd(), "src", file), "utf8");

const classesOf = (tag: string) => (/className="([^"]*)"/.exec(tag)?.[1] ?? "").split(/\s+/);

describe("the notices of the site cards", () => {
  it.each([
    ["wordpress-site-tools-card.tsx", 'data-testid="site-tools-open-warning"'],
    ["wordpress-trusted-site-card.tsx", 'data-testid="trusted-site-disclosure"'],
    ["wordpress-least-privilege-card.tsx", 'data-testid="least-privilege-card"'],
  ])("%s draws its notice with the shared Alert", (file, marker) => {
    const source = read(file);
    // The Alert itself: a tag name that goes on (AlertTitle) does not match.
    const alerts = source.match(/<Alert\s[^<>]*>/g) ?? [];
    expect(alerts.filter((tag) => tag.includes(marker))).toHaveLength(1);
    expect(source).not.toMatch(/(?:bg|border)-(?:warning|destructive)\//);
  });

  it("each small row carries its own corner, not the card radius", () => {
    const rows = read("wordpress-site-tools-card.tsx").match(/<li\s[^<>]*data-corner="box"[^<>]*>/g) ?? [];
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(classesOf(row), row).toContain("rounded-xl");
      expect(classesOf(row), row).not.toContain("rounded-card");
    }
  });
});
