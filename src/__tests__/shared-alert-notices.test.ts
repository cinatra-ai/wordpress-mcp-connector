// The notices of the site cards are the shared Alert of the host, which draws
// the ground, the border and the corner in each theme. No card draws a notice
// box of its own. A small row keeps its 14px corner: it is not a card, so it
// does not read the card radius of the theme.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(join(process.cwd(), "src", file), "utf8");

describe("the notices of the site cards", () => {
  it.each([
    ["wordpress-site-tools-card.tsx", 'data-testid="site-tools-open-warning"'],
    ["wordpress-trusted-site-card.tsx", 'data-testid="trusted-site-disclosure"'],
    ["wordpress-least-privilege-card.tsx", 'data-testid="least-privilege-card"'],
  ])("%s draws its notice with the shared Alert", (file, marker) => {
    const source = read(file);
    const alert = source.slice(source.lastIndexOf("<Alert", source.indexOf(marker)));
    expect(alert.slice(0, alert.indexOf(">"))).toContain(marker);
    expect(source).not.toMatch(/(?:bg|border)-(?:warning|destructive)\//);
  });

  it("no small row reads the card radius", () => {
    expect(read("wordpress-site-tools-card.tsx")).not.toContain("rounded-card");
    expect(read("wordpress-site-tools-card.tsx").match(/data-corner="box"/g)).toHaveLength(4);
  });
});
