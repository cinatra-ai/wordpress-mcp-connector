// The views of this connector draw with the shared components of the host. No
// view sets a box, a text size or a button colour of its own; what is left is
// the small row, which keeps its 14px corner because it is not a card.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");
const views = readdirSync(SRC).filter((file) => file.endsWith(".tsx"));

/** The opening tags of `name`. A tag name that goes on (AlertTitle) is no hit. */
const tagsOf = (source: string, name: string) =>
  source.match(new RegExp(`<${name}\\s(?:=>|[^<>])*>`, "g")) ?? [];

describe("the shared components", () => {
  it.each(views)("%s has no box, no text size and no weight of its own", (file) => {
    // The one size a view sets is the drawn 16px of the dialog's title.
    const source = read(file).replace('data-title="confirm" className="w-full border-b border-border pb-[9px] text-base"', "");
    expect(source).not.toMatch(/\btext-\[|\btext-(?:base|lg|xl)\b|\bfont-(?:semibold|bold)\b/);
    expect(source).not.toMatch(/\brounded-(?:card|panel|control)\b|\bshadow-|\bsoft-panel\b|\bbg-/);
    expect(source).not.toMatch(/\buppercase\b|\btracking-|\bborder-(?:warning|destructive|dashed)\b/);
  });

  it.each([
    ["settings-page.tsx", 1],
    ["wordpress-trusted-site-card.tsx", 2],
    ["wordpress-site-tools-card.tsx", 1],
    ["wordpress-remote-assist-install-card.tsx", 1],
  ])("%s draws its card with the shared Card", (file, count) => {
    expect(tagsOf(read(file), "Card")).toHaveLength(count);
  });

  it("the setup form stands on the page, with a labelled field and no card", () => {
    const source = read("wordpress-nango-connect-card.tsx");
    expect(tagsOf(source, "Card")).toEqual([]);
    expect(tagsOf(source, "FieldLabel")).toHaveLength(1);
  });

  it("only four small rows keep a corner of their own", () => {
    for (const file of views) {
      const boxes = read(file).match(/<[a-z]+\s(?:=>|[^<>])*data-corner="box"(?:=>|[^<>])*>/g) ?? [];
      expect(boxes, file).toHaveLength(file === "wordpress-site-tools-card.tsx" ? 4 : 0);
      for (const box of boxes) expect(box).toMatch(/className="[^"]*\brounded-xl\b/);
    }
  });

  it.each([
    ["wordpress-site-tools-card.tsx", 'data-testid="site-tools-open-warning"'],
    ["wordpress-trusted-site-card.tsx", 'data-testid="trusted-site-disclosure"'],
    ["wordpress-least-privilege-card.tsx", 'data-testid="least-privilege-card"'],
  ])("%s draws its notice with the shared Alert", (file, marker) => {
    expect(tagsOf(read(file), "Alert").filter((tag) => tag.includes(marker))).toHaveLength(1);
  });

  it("no alert title is cut after one line in the retro theme", () => {
    const titles = views.flatMap((file) => tagsOf(read(file), "AlertTitle"));
    expect(titles).toHaveLength(2);
    for (const title of titles) expect(title).toMatch(/className="(?:flex|block)!/);
  });

  it("Disconnect is the destructive button, with no classes of its own", () => {
    const button = /<Button\s([^<>]*)>\s*<Unplug[^<>]*>\s*Disconnect\s*<\/Button>/.exec(
      read("wordpress-disconnect-button.tsx"),
    )?.[1];
    expect(button).toContain('variant="destructive"');
    expect(button).not.toContain("className");
  });

  it("Cancel in the disclosure has the text colour of the page, not the muted one of the text around it", () => {
    const button = tagsOf(read("wordpress-trusted-site-card.tsx"), "Button").find((tag) => tag.includes('"ghost"'));
    expect(button).toContain('className="text-foreground"');
  });

  it.each(["Discovered MCP servers", "Pipeline readiness", "Tool selection", "Denied (always blocked"])(
    "the small label %s is set as the kicker of the design",
    (label) => {
      const found = Array.from(
        read("wordpress-site-tools-card.tsx").matchAll(/<p className="([^"]*)">\s*([^<]*)/g),
      ).filter((match) => match[2].startsWith(label));
      expect(found.map((match) => match[1])).toEqual(["text-xs font-medium text-muted-foreground"]);
    },
  );
});
