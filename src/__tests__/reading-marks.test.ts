import { describe, it, expect } from "vitest";

import { registerWordPressPrimitives } from "../mcp/registry";

const readHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

describe("WordPress reading marks", () => {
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

  it("marks only the site reads and accounts for every registered tool", () => {
    const marks = Object.fromEntries(
      [...registeredConfigs()].map(([name, config]) => [name, config.annotations]),
    );
    expect(marks).toStrictEqual({
      wordpress_site_tools_list: { title: "List WordPress tools", ...readHints },
      wordpress_site_tool_call: { title: "Call a read-only WordPress tool", ...readHints },
      wordpress_site_tool_write: undefined,
    });
  });

  it("keeps the other declarations on the marked tools", () => {
    const configs = registeredConfigs();
    for (const [name, label] of Object.entries({
      wordpress_site_tool_call: "WordPress action performed",
      wordpress_site_tools_list: "WordPress tools loaded",
    })) {
      const config = configs.get(name)!;
      expect(config.outward).toBe("none");
      expect(config).not.toHaveProperty("passthroughStep");
      expect(config.chatStep).toStrictEqual({ label });
    }
  });
});
