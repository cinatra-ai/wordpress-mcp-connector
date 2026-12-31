// cinatra#2017 S2 (gateway PR-1, CONNECTOR half) — the governed connector-instance
// invoker primitives: wordpress_site_tool_call / wordpress_site_tools_list.
//
// These are thin, connector-owned entry points to the governed invoker (Plane C):
// schema-parse → call the host invoker capability via the deps slot. This suite
// pins the security-load-bearing contract:
//   • connectorKey / kind are NOT connector-facing (M6) — the shapes carry none and
//     an injected connectorKey/kind is stripped by the schema, never forwarded;
//   • no actor is read from tool input (§2.4) — identity is host-derived;
//   • args are forwarded UNMODIFIED (§3.7);
//   • fail-loud when the invoker capability is unbound;
//   • the connector types the invoker against the shared @cinatra-ai/sdk-extensions
//     contract (cinatra#2017 S2, C3 swap) and inlines the host-fenced capability id;
//   • the tools_list row carries the schema-bearing fields (§10-A2) and an
//     OPAQUE host-owned serverId (§10-A1).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi, beforeEach } from "vitest";

import { createWordPressPrimitiveHandlers } from "@cinatra-ai/wordpress-mcp-connector/mcp-handlers";
import { registerWordPressPrimitives } from "../mcp/registry";
import {
  registerWordPressConnector,
  getWordPressDeps,
  _resetWordPressDepsForTests,
  type WordPressConnectorDeps,
} from "../deps";
import { register } from "../register";
import type {
  HostConnectorInstanceInvokerService,
  SiteToolRow,
  SiteToolsListPage,
} from "@cinatra-ai/sdk-extensions";

// The governed-invoker capability id. The SDK keeps the id host-fenced (an
// extension inlines the literal), so register.ts inlines it directly; these
// tests mirror that same literal.
const CONNECTOR_INSTANCE_INVOKER_CAP = "@cinatra-ai/host:connector-instance-invoker";

// ---------------------------------------------------------------------------
// Handler behavior — mocked invoker capability on the deps slot.
// ---------------------------------------------------------------------------
const invokeSiteToolMock = vi.fn(async (_input: unknown): Promise<unknown> => ({ ok: true }));
const listSiteToolsMock = vi.fn(
  async (_input: unknown): Promise<SiteToolsListPage> => ({ tools: [], catalogRevision: "rev-1" }),
);

// Only the two invoker members are exercised by these handlers; a cast keeps the
// stub focused (the handlers read nothing else from the slot).
function registerInvokerDeps(overrides: Partial<WordPressConnectorDeps> = {}) {
  registerWordPressConnector({
    invokeSiteTool: invokeSiteToolMock,
    listSiteTools: listSiteToolsMock,
    listMcpInstances: () => [],
    ...overrides,
  } as WordPressConnectorDeps);
}

const MODEL_ACTOR = { actorType: "model", source: "agent" } as const;

describe("wordpress_site_tool_write — governed invoker primitive", () => {
  let handlers: ReturnType<typeof createWordPressPrimitiveHandlers>;
  beforeEach(() => {
    _resetWordPressDepsForTests();
    invokeSiteToolMock.mockReset().mockResolvedValue({ ok: true });
    listSiteToolsMock.mockReset().mockResolvedValue({ tools: [], catalogRevision: "rev-1" });
    registerInvokerDeps();
    handlers = createWordPressPrimitiveHandlers();
  });

  const call = (input: unknown) =>
    (handlers as any).wordpress_site_tool_write({
      primitiveName: "wordpress_site_tool_write",
      input,
      actor: MODEL_ACTOR,
      mode: "agentic",
    });

  it("is registered as a handler key", () => {
    expect(typeof (handlers as any).wordpress_site_tool_write).toBe("function");
  });

  it("forwards toolName + args VERBATIM to the host invoker and returns its result", async () => {
    invokeSiteToolMock.mockResolvedValueOnce({ postId: 99 });
    const result = await call({ toolName: "core/get-site-info", args: { verbose: true } });
    expect(invokeSiteToolMock).toHaveBeenCalledWith({
      toolName: "core/get-site-info",
      args: { verbose: true },
    });
    expect(result).toEqual({ postId: 99 });
  });

  it("defaults args to {} when omitted (a no-argument tool is callable)", async () => {
    await call({ toolName: "core/discover" });
    expect(invokeSiteToolMock).toHaveBeenCalledWith({ toolName: "core/discover", args: {} });
  });

  it("threads instanceId + serverId through when supplied", async () => {
    await call({ toolName: "ewpa/create-post", args: { title: "T" }, instanceId: "wp-1", serverId: "mcp-adapter-default" });
    expect(invokeSiteToolMock).toHaveBeenCalledWith({
      toolName: "ewpa/create-post",
      args: { title: "T" },
      instanceId: "wp-1",
      serverId: "mcp-adapter-default",
    });
  });

  it("omits absent optionals (never forwards an explicit undefined instanceId/serverId)", async () => {
    await call({ toolName: "core/ping", args: {} });
    const forwarded = invokeSiteToolMock.mock.calls[0][0] as Record<string, unknown>;
    expect(forwarded).not.toHaveProperty("instanceId");
    expect(forwarded).not.toHaveProperty("serverId");
  });

  // M6 / R2-B1 — connectorKey and kind are NOT connector-facing. An injected
  // connectorKey/kind must be STRIPPED by the schema and never reach the invoker.
  it("STRIPS an injected connectorKey / kind — never forwards connector identity (M6)", async () => {
    await call({
      toolName: "core/get-site-info",
      args: {},
      connectorKey: "drupal",
      kind: "drupal",
    });
    const forwarded = invokeSiteToolMock.mock.calls[0][0] as Record<string, unknown>;
    expect(forwarded).not.toHaveProperty("connectorKey");
    expect(forwarded).not.toHaveProperty("kind");
    expect(forwarded).toEqual({ toolName: "core/get-site-info", args: {} });
  });

  // §2.4 — identity is host-derived; the handler never reads request.actor. A
  // malicious actor payload carrying a connectorKey must not leak into the call.
  it("reads NO actor from the request — a forged actor.connectorKey is ignored (§2.4)", async () => {
    await (handlers as any).wordpress_site_tool_write({
      primitiveName: "wordpress_site_tool_write",
      input: { toolName: "core/ping", args: {} },
      actor: { actorType: "model", source: "agent", connectorKey: "drupal", userId: "attacker" },
      mode: "agentic",
    });
    const forwarded = invokeSiteToolMock.mock.calls[0][0] as Record<string, unknown>;
    expect(forwarded).toEqual({ toolName: "core/ping", args: {} });
    expect(JSON.stringify(forwarded)).not.toContain("attacker");
  });

  it("rejects an empty toolName via the schema", async () => {
    await expect(call({ toolName: "", args: {} })).rejects.toThrow();
    expect(invokeSiteToolMock).not.toHaveBeenCalled();
  });

  it("rejects a non-object args via the schema", async () => {
    await expect(call({ toolName: "core/ping", args: "not-an-object" })).rejects.toThrow();
    expect(invokeSiteToolMock).not.toHaveBeenCalled();
  });

  // FAIL-CLOSED: an unbound invoker member (skewed/partial deps slot) DENIES
  // descriptively — the primitive never reaches WordPress off the governed channel.
  it("FAILS LOUD when the invoker capability is unbound (no ungoverned call)", async () => {
    _resetWordPressDepsForTests();
    registerInvokerDeps({ invokeSiteTool: undefined });
    const h = createWordPressPrimitiveHandlers();
    await expect(
      (h as any).wordpress_site_tool_write({
        primitiveName: "wordpress_site_tool_write",
        input: { toolName: "core/ping", args: {} },
        actor: MODEL_ACTOR,
        mode: "agentic",
      }),
    ).rejects.toThrow(/governed connector-instance invoker is unavailable|connector-instance-invoker unbound/);
  });
});

describe("wordpress_site_tools_list — governed list primitive", () => {
  let handlers: ReturnType<typeof createWordPressPrimitiveHandlers>;
  beforeEach(() => {
    _resetWordPressDepsForTests();
    invokeSiteToolMock.mockReset().mockResolvedValue({ ok: true });
    listSiteToolsMock.mockReset().mockResolvedValue({ tools: [], catalogRevision: "rev-1" });
    registerInvokerDeps();
    handlers = createWordPressPrimitiveHandlers();
  });

  const call = (input: unknown) =>
    (handlers as any).wordpress_site_tools_list({
      primitiveName: "wordpress_site_tools_list",
      input,
      actor: MODEL_ACTOR,
      mode: "agentic",
    });

  it("is registered as a handler key", () => {
    expect(typeof (handlers as any).wordpress_site_tools_list).toBe("function");
  });

  it("returns the governed list page from the host list surface", async () => {
    const page: SiteToolsListPage = {
      tools: [
        {
          name: "core/get-site-info",
          serverId: "mcp-adapter-default",
          inputSchema: { type: "object", properties: {} },
          rawAnnotations: {},
          derivedClass: "read",
          policyStatus: "allowed",
          cacheAgeMs: 12,
          catalogRevision: "rev-7",
        },
      ],
      nextCursor: "cursor-2",
      catalogRevision: "rev-7",
    };
    listSiteToolsMock.mockResolvedValueOnce(page);
    const result = await call({});
    expect(result).toEqual(page);
  });

  it("forwards instanceId / serverId / cursor through, omitting absent optionals", async () => {
    await call({ instanceId: "wp-1", cursor: "c-1" });
    expect(listSiteToolsMock).toHaveBeenCalledWith({ instanceId: "wp-1", cursor: "c-1" });
    const forwarded = listSiteToolsMock.mock.calls[0][0] as Record<string, unknown>;
    expect(forwarded).not.toHaveProperty("serverId");
  });

  describe("the site of the listing (cinatra#7136)", () => {
    const stored = (over: Record<string, unknown> = {}) => ({
      id: "wp-1", name: "Corporate blog", siteUrl: "https://blog.example.com", username: "editor",
      applicationPassword: "stored-secret", connectionId: "conn-1", ...over,
    });
    // Logins as a person may type them, raw: the parts are put together here,
    // because a written-out address with a login would read as a real one. They
    // never pass through URL, which would encode them before the connector does.
    const PASSWORD = "made-up";
    const rawLogin = (address: string, password = PASSWORD, user = "editor") =>
      address.replace("://", () => ["://", user, ":", password, "@"].join(""));
    // A stored value with a login, and what comes back for it, as the name and
    // as the address alike.
    const ADDRESS = "https://example.com/blog";
    const second = rawLogin("https://example.org");
    const encoded = (text: string, times: number): string => (times === 0 ? text : encoded(encodeURIComponent(text), times - 1));
    const LOGINS: Array<[string, string, string]> = [
      ["in the authority", rawLogin(ADDRESS), ADDRESS],
      ["in the authority, with a user alone", rawLogin(ADDRESS).replace(`:${PASSWORD}`, ""), ADDRESS],
      ["in the authority, before a port", rawLogin("http://localhost:8080/blog"), "http://localhost:8080/blog"],
      ["with a blank", rawLogin(ADDRESS, "made up"), ADDRESS],
      ["with a tab", rawLogin(ADDRESS, "made\tup"), ADDRESS],
      ["with a line break", rawLogin(ADDRESS, "made\nup"), ADDRESS],
      ["with encoded characters", rawLogin(ADDRESS, "made%20up%40%2F"), ADDRESS],
      ["with unencoded characters", rawLogin(ADDRESS, "m\u00e4de<up>|^"), ADDRESS],
      ["with several at-signs", rawLogin(ADDRESS, "made@up@"), ADDRESS],
      ["with a colon", rawLogin(ADDRESS, "made:up"), ADDRESS],
      ["in the path", `${ADDRESS}/${second}`, ""],
      ["in the path, behind a login in the authority", `${rawLogin(ADDRESS)}/${second}`, ""],
      ["in the query", `${ADDRESS}?next=${second}`, ""],
      ["in the fragment", `${ADDRESS}#${second}`, ""],
      ["in the path, encoded once", `${ADDRESS}/${encoded(second, 1)}`, ""],
      ["in the path, encoded twice", `${ADDRESS}/${encoded(second, 2)}`, ""],
      ["in the path, encoded three times", `${ADDRESS}/${encoded(second, 3)}`, ""],
      ["in the path, with every character of the at-sign's code encoded", `${ADDRESS}/editor:${PASSWORD}%25%34%30example.org`, ""],
      ["in the path, with a tab inside the at-sign's code", `${ADDRESS}/editor:${PASSWORD}%4\t0example.org`, ""],
      ["in the path, with a wide at-sign", `${ADDRESS}/editor:${PASSWORD}\uff20example.org`, ""],
      ["in the query, encoded once", `${ADDRESS}?next=${encoded(second, 1)}`, ""],
      ["in the fragment, encoded twice", `${ADDRESS}#${encoded(second, 2)}`, ""],
      ["with an encoded at-sign in the authority", rawLogin(ADDRESS).replace(/@/g, "%40"), ""],
      ["with a twice encoded at-sign in the authority", rawLogin(ADDRESS).replace(/@/g, "%2540"), ""],
      ["with a password of digits and a slash", rawLogin(ADDRESS, "12/ab"), ""],
      ["with a password of digits and a backslash", rawLogin(ADDRESS, "12\\ab"), ""],
      ["with a password of digits and a question mark", rawLogin(ADDRESS, "12?ab"), ""],
      ["with a password of digits and a number sign", rawLogin(ADDRESS, "12#ab"), ""],
      ["without a scheme", rawLogin(ADDRESS).slice("https://".length), ""],
      ["without a scheme, with a user alone", "editor@example.com", ""],
      ["without a scheme, with a blank", rawLogin(ADDRESS, "made up").slice("https://".length), ""],
      ["with a scheme that is not http", rawLogin("ftp://example.com"), ""],
      ["in an address that does not parse", rawLogin("https://not a host"), ""],
      ["inside a longer text", `My blog ${second}`, ""],
    ];
    const withSites = (...rows: unknown[]) =>
      registerInvokerDeps({ listMcpInstances: () => rows } as unknown as Partial<WordPressConnectorDeps>);

    it("adds the stored name and address of the named site, and nothing else of its record", async () => {
      withSites(stored({ id: "wp-2", name: "Other site", siteUrl: "https://other.example.com" }), stored());
      expect(await call({ instanceId: "wp-1" })).toEqual({
        tools: [], catalogRevision: "rev-1",
        site: { name: "Corporate blog", siteUrl: "https://blog.example.com" },
      });
    });

    it("keeps a path of the address and leaves a login in it out", async () => {
      withSites(stored({ siteUrl: rawLogin("https://example.com/blog") }));
      const result = (await call({ instanceId: "wp-1" })) as { site?: unknown };
      expect(result.site).toEqual({ name: "Corporate blog", siteUrl: "https://example.com/blog" });
      expect(JSON.stringify(result)).not.toContain(PASSWORD);
    });

    it.each(LOGINS)("returns no part of a login %s, as the name and as the address", async (_label, raw, returned) => {
      withSites(stored({ name: raw }));
      expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site, "as the name").toEqual({
        name: returned, siteUrl: "https://blog.example.com",
      });
      withSites(stored({ siteUrl: raw }));
      expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site, "as the address").toEqual({
        name: "Corporate blog", siteUrl: returned,
      });
    });

    it("returns no name that is encoded too many times to be read, and answers at once", async () => {
      withSites(stored({ name: `%${"25".repeat(100_000)}` }));
      const started = performance.now();
      expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site).toEqual({ name: "", siteUrl: "https://blog.example.com" });
      expect(performance.now() - started).toBeLessThan(2_000);
    });

    it("drops a query and a fragment of the address", async () => {
      withSites(stored({ siteUrl: "https://example.com/blog?lang=en#top" }));
      expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site).toMatchObject({ siteUrl: "https://example.com/blog" });
    });

    it.each(["News: the blog", "Notes / drafts", "100% Caf\u00e9 %zz", "https://example.com/"])(
      "returns the name %s as it is stored",
      async (name) => {
        withSites(stored({ name }));
        expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site).toMatchObject({ name });
      },
    );

    it("returns no title with an at-sign: it cannot be told from a login", async () => {
      withSites(stored({ name: "Caf\u00e9 @ Berlin" }));
      expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site).toEqual({ name: "", siteUrl: "https://blog.example.com" });
    });

    it.each(["not an address", "javascript:alert(1)"])("reads %s as no address", async (siteUrl) => {
      withSites(stored({ siteUrl }));
      expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site).toEqual({ name: "Corporate blog", siteUrl: "" });
    });

    it("names no site when the host refuses the listing: the stored sites are not even read", async () => {
      const listMcpInstances = vi.fn(() => [stored()]);
      registerInvokerDeps({ listMcpInstances } as unknown as Partial<WordPressConnectorDeps>);
      listSiteToolsMock.mockRejectedValueOnce(new Error("not authorized"));
      await expect(call({ instanceId: "wp-1" })).rejects.toThrow("not authorized");
      expect(listMcpInstances).not.toHaveBeenCalled();
    });

    it("names no site when the call names none, or when none is stored under the id", async () => {
      withSites(stored());
      expect(await call({})).not.toHaveProperty("site");
      expect(await call({ instanceId: "wp-9" })).not.toHaveProperty("site");
    });
  });

  it("STRIPS an injected connectorKey / kind (M6)", async () => {
    await call({ instanceId: "wp-1", connectorKey: "drupal", kind: "drupal" });
    const forwarded = listSiteToolsMock.mock.calls[0][0] as Record<string, unknown>;
    expect(forwarded).toEqual({ instanceId: "wp-1" });
  });

  it("FAILS LOUD when the invoker capability is unbound (no catalog off-channel)", async () => {
    _resetWordPressDepsForTests();
    registerInvokerDeps({ listSiteTools: undefined });
    const h = createWordPressPrimitiveHandlers();
    await expect(
      (h as any).wordpress_site_tools_list({
        primitiveName: "wordpress_site_tools_list",
        input: {},
        actor: MODEL_ACTOR,
        mode: "agentic",
      }),
    ).rejects.toThrow(/governed connector-instance invoker is unavailable|connector-instance-invoker unbound/);
    expect(listSiteToolsMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// registry — both primitives are model-visible (registered), relay still omitted.
// ---------------------------------------------------------------------------
describe("registerWordPressPrimitives — the S2 gateway primitives are registered", () => {
  it("registers wordpress_site_tool_call and wordpress_site_tools_list", () => {
    const registered: string[] = [];
    const server = {
      registerTool: (name: string) => registered.push(name),
    } as unknown as Parameters<typeof registerWordPressPrimitives>[0];
    registerWordPressPrimitives(server);
    expect(registered).toContain("wordpress_site_tool_call");
    expect(registered).toContain("wordpress_site_tools_list");
    // Regression: the content-editor relay stays OFF the MCP surface (cinatra#246).
    expect(registered).not.toContain("wordpress_content_editor_run");
  });
});

// ---------------------------------------------------------------------------
// register(ctx) — the invoker deps bind to the VENDORED capability id, fail-loud.
// ---------------------------------------------------------------------------
describe("register(ctx) — governed-invoker capability binding (cinatra#2017 S2)", () => {
  function activateWithServices(impls: Record<string, unknown>) {
    const resolveProviders = vi.fn((capability: string) =>
      impls[capability] !== undefined
        ? [{ packageName: "@cinatra-ai/host", impl: impls[capability] }]
        : [],
    );
    const ctx = {
      capabilities: { registerProvider: () => {}, resolveProviders },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never;
    register(ctx);
    return { resolveProviders };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    _resetWordPressDepsForTests();
  });

  it("binds invokeSiteTool / listSiteTools against the governed capability id and forwards VERBATIM (no connectorKey/kind added)", async () => {
    const invokeSiteTool = vi.fn(async () => ({ done: true }));
    const listSiteTools = vi.fn(async () => ({ tools: [], catalogRevision: "r" }));
    const { resolveProviders } = activateWithServices({
      [CONNECTOR_INSTANCE_INVOKER_CAP]: { invokeSiteTool, listSiteTools },
    });
    // Probe-safe: no resolution happened at registration.
    expect(resolveProviders).not.toHaveBeenCalled();

    await expect(
      getWordPressDeps().invokeSiteTool!({ toolName: "core/ping", args: {} }),
    ).resolves.toEqual({ done: true });
    // The connector-facing dep forwards exactly what it was given — the host derives
    // connectorKey from the verified packageName; nothing is added connector-side.
    expect(invokeSiteTool).toHaveBeenCalledWith({ toolName: "core/ping", args: {} });

    await getWordPressDeps().listSiteTools!({ instanceId: "wp-1" });
    expect(listSiteTools).toHaveBeenCalledWith({ instanceId: "wp-1" });
  });

  it("FAILS LOUD (descriptive) when the invoker capability is not registered", async () => {
    activateWithServices({}); // no @cinatra-ai/host:connector-instance-invoker
    await expect(
      getWordPressDeps().invokeSiteTool!({ toolName: "core/ping", args: {} }),
    ).rejects.toThrow(/host service "@cinatra-ai\/host:connector-instance-invoker" is not registered/);
    await expect(
      getWordPressDeps().listSiteTools!({}),
    ).rejects.toThrow(/host service "@cinatra-ai\/host:connector-instance-invoker" is not registered/);
  });
});

// ---------------------------------------------------------------------------
// SDK invoker contract (cinatra#2017 S2, C3 swap + §10-A1/A2) — the connector
// consumes the shared @cinatra-ai/sdk-extensions surface.
// ---------------------------------------------------------------------------
describe("SDK invoker contract (cinatra#2017 S2, C3) — shared @cinatra-ai/sdk-extensions surface", () => {
  it("pins the inlined capability-id literal to the design literal", () => {
    expect(CONNECTOR_INSTANCE_INVOKER_CAP).toBe("@cinatra-ai/host:connector-instance-invoker");
  });

  it("the shared invoker shape is structurally usable (compile + runtime construction)", async () => {
    // A conforming impl assigns to the shared SDK type — the proof that the
    // connector types the capability against the canonical published contract.
    const impl: HostConnectorInstanceInvokerService = {
      invokeSiteTool: async () => ({ ok: true }),
      listSiteTools: async () => ({ tools: [], catalogRevision: "r" }),
    };
    await expect(impl.invokeSiteTool({ toolName: "t", args: {} })).resolves.toEqual({ ok: true });
    await expect(impl.listSiteTools({})).resolves.toEqual({ tools: [], catalogRevision: "r" });
  });

  it("the tools_list row carries the schema-bearing fields (§10-A2) on an OPAQUE serverId (§10-A1)", () => {
    // §10-A2: inputSchema (required) + outputSchema? + label? + description? are
    // part of the frozen row. §10-A1: serverId is the host-owned opaque constant
    // "mcp-adapter-default" — never endpoint-derived; the connector treats it as an
    // opaque string. This constructs a fully-populated row against the shared SDK type.
    const row: SiteToolRow = {
      name: "ewpa/create-post",
      serverId: "mcp-adapter-default",
      inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
      outputSchema: { type: "object" },
      label: "Create post",
      description: "Create a WordPress post",
      rawAnnotations: { destructive: "false" },
      derivedClass: "write",
      policyStatus: "allowed",
      cacheAgeMs: 0,
      catalogRevision: "rev-1",
    };
    expect(row.inputSchema).toBeDefined();
    expect(row.serverId).toBe("mcp-adapter-default");
    expect(row).toMatchObject({ outputSchema: expect.anything(), label: "Create post", description: expect.anything() });
  });

  // Static guard — the C3 swap: core landed + published the contract, so the
  // connector now CONSUMES it from @cinatra-ai/sdk-extensions. The vendored mirror
  // is gone; the capability id stays an inlined literal (the SDK keeps the id
  // host-fenced — an extension inlines it, never imports the constant).
  describe("static: the invoker contract is consumed from the SDK (C3 swap)", () => {
    const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
    const registerSrc = read("../register.ts");
    const depsSrc = read("../deps.ts");

    it("the vendored invoker-contract module is deleted", () => {
      expect(existsSync(new URL("../mcp/invoker-contract.ts", import.meta.url))).toBe(false);
    });

    it("register.ts types the invoker against the SDK contract, inlines the cap id, and drops the vendored module", () => {
      expect(registerSrc).toContain("from \"@cinatra-ai/sdk-extensions\"");
      expect(registerSrc).toContain("HostConnectorInstanceInvokerService");
      expect(registerSrc).toContain("\"@cinatra-ai/host:connector-instance-invoker\"");
      expect(registerSrc).not.toContain("./mcp/invoker-contract");
    });

    it("deps.ts imports the invoker input/output types from the SDK, not the vendored module", () => {
      expect(depsSrc).toContain("from \"@cinatra-ai/sdk-extensions\"");
      expect(depsSrc).toContain("SiteToolCallInput");
      expect(depsSrc).not.toContain("./mcp/invoker-contract");
    });
  });
});
