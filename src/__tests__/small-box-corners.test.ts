// The boxes of the settings page keep a 14px corner of their own. They do not
// read the card radius of the theme, so a wider card corner does not reach
// them. The attribute lets a theme give these boxes its own corner.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");
const read = (file: string) => readFileSync(join(SRC, file), "utf8");

// The class text of a tag, written as a plain string or as a template.
const classesOf = (tag: string) =>
  (/className=(?:"([^"]*)"|\{`([^`]*)`\})/.exec(tag)?.slice(1).find(Boolean) ?? "").split(/\s+/);

describe("the corners of the boxes on the settings page", () => {
  it.each([
    ["settings-page.tsx", 2],
    ["wordpress-least-privilege-card.tsx", 1],
    ["wordpress-site-tools-card.tsx", 5],
    ["wordpress-trusted-site-card.tsx", 1],
  ])("%s gives each box its own corner", (file, count) => {
    const boxes = (read(file).match(/<[a-z]+\s[^<>]*>/g) ?? []).filter((tag) =>
      tag.includes('data-corner="box"'),
    );
    expect(boxes).toHaveLength(count);
    for (const box of boxes) expect(classesOf(box), box).toContain("rounded-xl");
  });

  it("no view reads the card radius", () => {
    const readers = readdirSync(SRC).filter(
      (file) => file.endsWith(".tsx") && read(file).includes("rounded-card"),
    );
    expect(readers).toEqual([]);
  });
});
