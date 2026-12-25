// A small label is set as the kicker of the design: sans, weight 500, in the
// muted colour, without capitals and without tracking. Capitals would also
// change what a user name says.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");

/** The classes of the `<p>` whose text starts with `text`. */
function classesOfParagraph(file: string, text: string): string[] {
  const found = Array.from(read(file).matchAll(/<p className="([^"]*)">\s*([^<]*)/g)).filter((match) => match[2].startsWith(text));
  expect(found, `${file} draws "${text}" once`).toHaveLength(1);
  return found[0][1].split(/\s+/);
}

describe("the small labels", () => {
  it.each([
    ["settings-page.tsx", "Username: {instance.username}"],
    ["wordpress-site-tools-card.tsx", "Discovered MCP servers"],
    ["wordpress-site-tools-card.tsx", "Pipeline readiness"],
    ["wordpress-site-tools-card.tsx", "Tool selection"],
    ["wordpress-site-tools-card.tsx", "Denied (always blocked"],
  ])("%s: %s", (file, text) => {
    const classes = classesOfParagraph(file, text).filter((token) => !/^m[tby]?-/.test(token));
    expect(classes).toEqual(["text-xs", "font-medium", "text-muted-foreground"]);
  });

  it("no screen sets capitals or tracking", () => {
    for (const file of readdirSync(SRC).filter((name) => name.endsWith(".tsx"))) {
      expect(read(file), file).not.toMatch(/\buppercase\b|\btracking-/);
    }
  });

  it('"Preferred" is the shared badge', () => {
    expect(read("wordpress-nango-connect-card.tsx")).toContain('<Badge variant="secondary">Preferred</Badge>');
  });

  it("Disconnect is the destructive button, with no colours of its own", () => {
    const button = /<Button\s([^<>]*)>\s*Disconnect\s*<\/Button>/.exec(read("settings-page.tsx"))?.[1] ?? "";
    expect(button).toContain('variant="destructive"');
    expect(button).not.toContain("className");
  });
});
