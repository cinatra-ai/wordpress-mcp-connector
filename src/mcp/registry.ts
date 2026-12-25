import { z } from "zod";
import type { ExtensionMcpToolServer, ExtensionMcpToolResult } from "@cinatra-ai/sdk-extensions";
import {
  createWordPressPrimitiveHandlers,
  siteToolCallSchema,
  siteToolsListSchema,
  siteToolWriteWithFileSchema,
} from "./handlers";

// cinatra-ai/cinatra#2022 S7 (PR-θ): the 12 old per-operation `wordpress_*`
// facade tools are DELETED. They are enumerated once, in this repo's CHANGELOG
// entry for that deletion, and are deliberately NOT re-spelled in shipped code
// (cinatra#2022's close gate is a SHIPPED-CODE search that must return zero
// hits for those names; this repo's CHANGELOG and the deletion-regression
// tests that assert their ABSENCE keep them by design) — they were thin
// wrappers routing through the plugin's own cinatra-content-server
// (Layer C, S8's deletion target) or, for the two in-admin editing tools
// (_post_get/_post_update), through the governed connector-instance invoker
// under the SAME transitional names. Callers reach the site's own MCP catalog
// directly through the two generic primitives below (`wordpress_site_tool_call`
// / `wordpress_site_tools_list`), which have been registered — dark — since S2.
const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny }> = {
  // `wordpress_content_editor_run` is NOT registered here. cinatra-ai/cinatra
  // #2022 S7 extracted it into its own relay-only module (`./relay`) — see
  // the `registerWordPressPrimitives` loop below for why that keeps it off
  // tools/list (cinatra#246).

  // cinatra#2017 S2 — governed connector-instance invoker (Plane C). Registered
  // + classified + wired; shipped DARK in S2 (delegated deny-by-default + no
  // agent-run allowlist kept them off every live model surface) — S7 cut over
  // the perimeters that reach them and (PR-θ) deleted the old facade these
  // primitives supersede.
  "wordpress_site_tool_call": {
    description:
      "Call a READ ability of a connected WordPress site's own MCP catalog, through the governed connector-instance invoker. Provide toolName (and args matching that tool's schema). An ability that writes or publishes is refused here: call wordpress_site_tool_write for it. instanceId is required only when your session is not pinned to a single site; serverId only when the tool name is ambiguous across the site's enrolled MCP servers.",
    inputSchema: siteToolCallSchema,
  },
  "wordpress_site_tool_write": {
    description:
      "Call an ability of a connected WordPress site's own MCP catalog that writes or publishes, through the governed connector-instance invoker. Provide toolName (and args matching that tool's schema). In an agent run each call waits for the person's recorded decision. instanceId is required only when your session is not pinned to a single site; serverId only when the tool name is ambiguous across the site's enrolled MCP servers.",
    inputSchema: siteToolCallSchema,
  },
  "wordpress_site_tool_write_with_file": {
    description:
      "Write to a connected WordPress site together with ONE stored picture: use it when the post carries a picture the person released, and use wordpress_site_tool_write when it carries none. The picture is uploaded to the site's media library and its id is put into the argument named by fileArgument, for example the featured image of a new post; then the ability named by toolName is called once. Name the picture by artifactId and representationRevisionId; never send its bytes. In an agent run the call waits for the person's recorded decision, and only a picture shown with that decision is taken. PNG, JPEG, WebP and GIF, at most 25 MiB. When the write fails after the upload, the answer names the file that is on the site, and the next call uses it instead of uploading it again.",
    inputSchema: siteToolWriteWithFileSchema,
  },
  "wordpress_site_tools_list": {
    description:
      "List the tools available on a connected WordPress site's own MCP catalog — each with its input schema, annotations, derived class, and policy status — through the governed connector-instance invoker. instanceId is required only when your session is not pinned to a single site; pass cursor to page through large catalogs.",
    inputSchema: siteToolsListSchema,
  },
};

// cinatra#3745: `wordpress_site_tool_write` writes and publishes on a person's
// behalf, so its registration declares `outward`: the host holds each call of
// it during an agent run for the person's recorded decision. Its inputs carry
// no stored item with a revision, so it names no subject. The read proxy and
// the list tool state the opposite (below). A declaration only adds a hold; it
// never authorizes a call, and a host that does not read the field ignores it.
// Spread from a constant so an SDK config type without the field accepts it.
//
// cinatra#4893: `wordpress_site_tool_write_with_file` acts outward too, and its
// inputs do carry a stored item with a revision. It names those two inputs as
// its subject, so during an agent run the host serves the call only when that
// item and revision are among the ones the person released.
const OUTWARD_TOOLS: Record<string, { outward: { subject?: { artifactId: string; representationRevisionId: string } } }> = {
  wordpress_site_tool_write: { outward: {} },
  wordpress_site_tool_write_with_file: {
    outward: { subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" } },
  },
};

// cinatra#4515: `wordpress_site_tool_call` and `wordpress_site_tools_list` state
// the opposite, `outward: "none"`. The list tool reads the site's tool catalog.
// The call tool is read-only: its handler forwards an ability only when it is a
// known read AND the catalog row says read-only, through the host's guarded
// read method, and refuses every other ability before the invoker (see
// `readRow` and `callGuardedRead` in `./handlers`); writes and publishes go
// through `wordpress_site_tool_write`. The statement lets the host tell "does
// not act outward" from "nothing stated". It is a statement, not a permission:
// the host still decides the tool by its own rules. A host older than SDK ABI
// 2.9.0 cannot read the value and holds the tool during an agent run. Spread
// from a constant like `outward` above.
const NO_OUTWARD_TOOL_NAMES = new Set(["wordpress_site_tool_call", "wordpress_site_tools_list"]);
const NO_OUTWARD = { outward: "none" as const };

// cinatra#3745 (owner decision 1234 A): a flow step reads the page and writes
// the reviewed change without a model. The host serves a connector tool to such
// a step only when its registration declares `passthroughStep`:
//   - "publishing": served only to a declared publishing step whose card a
//     person released, consumed once per released decision.
//   - "read" (served with no person's decision) is NOT declared on the read
//     tool yet. Its catalog check is not atomic with the call, and today's host
//     checks only the destructive class at execution, so a row that turned
//     into an ordinary write would run. The declaration is added only after the
//     host refuses, in the same resolution that executes the call, an entry
//     that is not read-class (see AGENTS.md).
// Spread from a constant, like `outward`, so an SDK config type without the
// field accepts it. A host that does not read the field ignores it.
const PASSTHROUGH_STEPS: Record<string, { passthroughStep: "publishing" }> = {
  wordpress_site_tool_write: { passthroughStep: "publishing" },
  wordpress_site_tool_write_with_file: { passthroughStep: "publishing" },
};

// cinatra#5102: a registration states how the chat shows a call of the tool as
// a step. The read proxy and the list tool declare the label the chat shows
// when a call completes. The proxy's label names no ability, because the tool
// name alone does not say which site ability a call reached. It is
// presentation only: the model sees and calls the tools as before, and the
// field grants and refuses nothing. Spread from a constant, like `outward`, so
// an SDK config type without the field accepts it.
const CHAT_STEPS: Record<string, { chatStep: { label?: string; hidden?: boolean } }> = {
  wordpress_site_tool_call: { chatStep: { label: "WordPress action performed" } },
  wordpress_site_tools_list: { chatStep: { label: "WordPress tools loaded" } },
};

// The five markings of the MCP standard, for a tool that declares them.
// `destructiveHint: false`: the handler refuses an ability the site marks as
// destructive.
const ANNOTATIONS: Record<string, { annotations: NonNullable<Parameters<ExtensionMcpToolServer["registerTool"]>[1]["annotations"]> }> = {
  wordpress_site_tool_write_with_file: {
    annotations: {
      title: "Write to a WordPress site with a stored picture",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
};

export function registerWordPressPrimitives(server: ExtensionMcpToolServer) {
  const handlers = createWordPressPrimitiveHandlers();

  // cinatra#246: the content-editor RELAY (`wordpress_content_editor_run`,
  // `../mcp/relay.ts`) is a dispatch primitive (it sends an A2A task to the
  // wordpress-content-editor agent), not a CMS read/write capability, and
  // must NEVER be exposed as a model-visible MCP tool — when the leaf agent
  // has the cinatra MCP server injected it would otherwise see the name in
  // tools/list and call it, re-dispatching itself (observed: recursive
  // mcp_call -> 504). It is deliberately never part of `handlers` above (S7
  // extracted it into its own module precisely so this loop cannot
  // accidentally register it); callers import `runContentEditorRelay`
  // directly instead.
  for (const [name, handler] of Object.entries(handlers)) {
    const meta = TOOL_META[name] ?? { description: name, inputSchema: z.object({}).passthrough() };
    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: meta.inputSchema,
        ...(OUTWARD_TOOLS[name] ?? {}),
        ...(NO_OUTWARD_TOOL_NAMES.has(name) ? NO_OUTWARD : {}),
        ...(PASSTHROUGH_STEPS[name] ?? {}),
        ...(CHAT_STEPS[name] ?? {}),
        ...(ANNOTATIONS[name] ?? {}),
      },
      async (input): Promise<ExtensionMcpToolResult> => {
        const result = await handler({
          primitiveName: name,
          input,
          // cinatra#409: this synthetic literal is NO LONGER an authorization
          // input. Write authz is enforced inside the handler via the host dep
          // `requireInstanceWriteAuthority`, which derives the trusted user
          // actor host-side from the active MCP request frame
          // (mcpRequestContextStorage) — NEVER from this field or from tool
          // input. `request.actor` is typed `unknown` by the SDK and is kept
          // here only to satisfy the ExtensionPrimitiveRequest shape; nothing
          // in the handlers reads it for an authorization decision.
          actor: { actorType: "model", source: "agent" },
          mode: "agentic",
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: Array.isArray(result)
            ? { items: result }
            : typeof result === "object" && result !== null
              ? (result as Record<string, unknown>)
              : { result },
        };
      },
    );
  }
}
