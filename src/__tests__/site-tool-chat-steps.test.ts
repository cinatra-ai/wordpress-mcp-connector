import { describe, it, expect } from "vitest";

import { registerWordPressPrimitives } from "../mcp/registry";

// cinatra#5102: a registration declares how the chat shows a call of the tool
// as a step. The read proxy and the list tool declare the label the chat shows
// when a call completes; the write tool declares no chat step.
describe("the site tools declare their chat steps (cinatra#5102)", () => {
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

  it("registers wordpress_site_tool_call with chatStep { label: \"WordPress action performed\" }", () => {
    const config = registeredConfigs().get("wordpress_site_tool_call");
    expect(config).toBeDefined();
    expect(config!.chatStep).toEqual({ label: "WordPress action performed" });
  });

  it("registers wordpress_site_tools_list with chatStep { label: \"WordPress tools loaded\" }", () => {
    const config = registeredConfigs().get("wordpress_site_tools_list");
    expect(config).toBeDefined();
    expect(config!.chatStep).toEqual({ label: "WordPress tools loaded" });
  });

  it("declares a chat step on these two tools only", () => {
    const declared = [...registeredConfigs()]
      .filter(([, config]) => "chatStep" in config)
      .map(([name]) => name)
      .sort();
    expect(declared).toEqual(["wordpress_site_tool_call", "wordpress_site_tools_list"]);
  });
});
