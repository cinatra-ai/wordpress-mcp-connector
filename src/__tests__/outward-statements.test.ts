import { describe, it, expect } from "vitest";

import { registerWordPressPrimitives } from "../mcp/registry";

// cinatra#4515: a registration states whether its tool acts outward on a
// person's behalf. `outward: {}` states that it does, `outward: "none"` that it
// does not (it only reads, or changes only this instance's own records), and no
// field states nothing. This test pins what every tool of this connector
// registers, so a new tool, or a changed statement, shows up here. The read
// proxy may state "none" because its handler refuses every ability that is not
// a known read (site-tool-guarded-read.test.ts and
// site-tool-passthrough-steps.test.ts); the write tool keeps `outward: {}`.
describe("what each WordPress tool states about acting outward (cinatra#4515)", () => {
  function registeredConfigs(): Map<string, Record<string, unknown>> {
    const configs = new Map<string, Record<string, unknown>>();
    const server = {
      registerTool: (name: string, config: Record<string, unknown>) => {
        configs.set(name, config);
      },
    } as unknown as Parameters<typeof registerWordPressPrimitives>[0];
    registerWordPressPrimitives(server);
    return configs;
  }

  const UNSTATED = "(nothing stated)";
  function statement(config: Record<string, unknown>): unknown {
    return "outward" in config ? config.outward : UNSTATED;
  }

  it("states exactly: none on the read proxy and the list tool, {} on the write tool, and its item on the write tool that carries a file", () => {
    const stated = Object.fromEntries(
      [...registeredConfigs()].map(([name, config]) => [name, statement(config)]),
    );
    expect(stated).toEqual({
      wordpress_site_tool_call: "none",
      wordpress_site_tool_write: {},
      wordpress_site_tool_write_with_file: {
        subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" },
      },
      wordpress_site_tools_list: "none",
    });
  });

  it("states the exact text \"none\" on the read proxy and the list tool, not another value", () => {
    const configs = registeredConfigs();
    for (const name of ["wordpress_site_tool_call", "wordpress_site_tools_list"]) {
      expect(configs.get(name)?.outward).toBe("none");
    }
  });

  it("keeps the other declarations of the tools next to the statements", () => {
    const configs = registeredConfigs();
    expect(configs.get("wordpress_site_tool_call")?.chatStep).toEqual({ label: "WordPress action performed" });
    expect(configs.get("wordpress_site_tools_list")?.chatStep).toEqual({ label: "WordPress tools loaded" });
    expect(configs.get("wordpress_site_tool_write")?.passthroughStep).toBe("publishing");
  });
});
