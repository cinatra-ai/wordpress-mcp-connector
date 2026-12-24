/**
 * Security proof: deleteWordPressInstanceAction calls
 * requireExtensionAction(WORDPRESS_PACKAGE_ID, "manage") as its FIRST executable
 * statement, so an unprivileged caller cannot delete an instance.
 *
 * Where it runs: this repository's own CI skips its tests (it declares host
 * packages as optional peers), and the host's extension suites run them at the
 * commit the host pins.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** This package's own `src/`, relative to this test file. */
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

function extractFunctionBody(source: string, fnName: string): string {
  const marker = new RegExp(`(?:export\\s+)?async function ${fnName}\\b`);
  const m = marker.exec(source);
  if (!m) throw new Error(`fn ${fnName} not found`);
  let i = source.indexOf("{", m.index);
  const bodyStart = i;
  let depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  return source.slice(bodyStart + 1, i);
}

function firstExecutableStatement(body: string): string {
  let s = body;
  for (;;) {
    const before = s;
    s = s.replace(/^\s+/, "");
    if (s.startsWith("//")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1);
    } else if (s.startsWith("/*")) {
      const end = s.indexOf("*/");
      s = end === -1 ? "" : s.slice(end + 2);
    } else if (/^["']use server["'];/.test(s)) {
      s = s.replace(/^["']use server["'];/, "");
    }
    if (s === before) break;
  }
  return s;
}

describe("wordpress delete action — extension manage gate", () => {
  it("deleteWordPressInstanceAction: the FIRST executable statement is the requireExtensionAction manage gate", () => {
    const source = readFileSync(
      join(SRC, "setup-actions.ts"),
      "utf-8",
    );
    const body = extractFunctionBody(source, "deleteWordPressInstanceAction");
    expect(
      firstExecutableStatement(body).startsWith(
        `await requireExtensionAction(WORDPRESS_PACKAGE_ID, "manage");`,
      ),
    ).toBe(true);
  });
});
