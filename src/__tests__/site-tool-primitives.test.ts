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
      id: "wp-1", name: "Corporate blog", siteUrl: "https://blog.example.com", username: "account",
      applicationPassword: "stored-secret", connectionId: "conn-1", orgId: "org-1",
      updatedAt: "2026-01-01T00:00:00.000Z", ...over,
    });
    const withSites = (...rows: unknown[]) =>
      registerInvokerDeps({ listMcpInstances: () => rows } as unknown as Partial<WordPressConnectorDeps>);

    // Raw values, as a person may type them. A login is put together here from
    // its parts, because a written-out one would read as a real one.
    const USER = "editor";
    const PASSWORD = "made-up";
    const HOST = "site.example";
    const SITE = `https://${HOST}`;
    const login = (password = PASSWORD, at = "@") => [USER, ":", password, at].join("");
    const encoded = (text: string, times: number): string => (times === 0 ? text : encoded(encodeURIComponent(text), times - 1));
    const VALUES: Array<[string, string, string | undefined]> = [
      ["a login", `https://${login()}${HOST}`, SITE],
      ["a login before a port", `http://${login()}localhost:8080`, "http://localhost:8080"],
      ["a user alone", `https://${USER}@${HOST}`, SITE],
      ["a password alone", `https://${login().slice(USER.length)}${HOST}`, SITE],
      ["a login with a second at-sign", `https://${login(`${PASSWORD}@x`)}${HOST}`, SITE],
      ["a login with two at-signs in a row", `https://${login()}@${HOST}`, SITE],
      ["a login with a blank", `https://${login(`${PASSWORD} b`)}${HOST}`, SITE],
      ["a login with a tab", `https://${login(`\t${PASSWORD}`)}${HOST}`, SITE],
      ["a login with a line break behind it", `https://${login()}\n${HOST}`, SITE],
      ["a login with a null character", `https://${login(`${PASSWORD}\0`)}${HOST}`, SITE],
      ["a user with a control character", `https://${USER}\x01@${HOST}`, SITE],
      ["a login behind backslashes", `https:\\\\${login()}${HOST}`, SITE],
      ["a login behind one slash", `https:/${login()}${HOST}`, SITE],
      ["a login behind no slash", `https:${login()}${HOST}`, SITE],
      ["a login behind three slashes", `https:///${login()}${HOST}`, SITE],
      ["a login in the path", `${SITE}/${login()}x`, SITE],
      ["a login in the path, encoded once", `${SITE}/${encoded(login(), 1)}x`, SITE],
      ["a login in the path, encoded twice", `${SITE}/${encoded(login(), 2)}x`, SITE],
      ["a login in the path, with an encoded tab in the at-sign", `${SITE}/${login(PASSWORD, "%254%090")}x`, SITE],
      ["a login in the query", `${SITE}?a=${login()}x`, SITE],
      ["a login in the fragment", `${SITE}#${login()}x`, SITE],
      ["a login before an international host", `https://${login()}b\u00fccher.example`, "https://xn--bcher-kva.example"],
      ["a login before a short IPv4 address", `https://${login()}127.1`, "https://127.0.0.1"],
      ["a login before an IPv6 address", `https://${login()}[::1]:8080`, "https://[::1]:8080"],
      ["a path, a query and a fragment", `${SITE}/blog/?lang=en#top`, SITE],
      ["the default port", `${SITE}:443`, SITE],
      ["a login encoded once", `https://${encoded(login(), 1)}${HOST}`, undefined],
      ["a login encoded twice", `https://${encoded(login(), 2)}${HOST}`, undefined],
      ["a login encoded three times", `https://${encoded(login(), 3)}${HOST}`, undefined],
      ["a login with an encoded at-sign", `https://${login(PASSWORD, "%40")}${HOST}`, undefined],
      ["a user with an encoded at-sign", `https://${USER}%40${HOST}`, undefined],
      ["a user with a twice encoded at-sign", `https://${USER}%2540${HOST}`, undefined],
      ["a user with a wide at-sign", `https://${USER}\uff20${HOST}`, undefined],
      ["a user with a small at-sign", `https://${USER}\ufe6b${HOST}`, undefined],
      ["a user with a null character in place of the at-sign", `https://${USER}\0${HOST}`, undefined],
      ["a user in the zone of an IPv6 address", `https://[::1%25${USER}]`, undefined],
      ["a user in place of an IPv6 address", `https://[${USER}]`, undefined],
      ["a login without a scheme", `${login()}${HOST}`, undefined],
      ["a user without a scheme", `${USER}@${HOST}`, undefined],
      ["a scheme that is not http", `ftp://${login()}${HOST}`, undefined],
      ["a script", "javascript:alert(1)", undefined],
      ["no address", "not an address", undefined],
      ["nothing", "", undefined],
    ];

    it.each(VALUES)("gives scheme, host and port or no site for a stored address with %s", async (_label, siteUrl, expected) => {
      withSites(stored({ siteUrl }));
      const result = await call({ instanceId: "wp-1" });
      expect(result).toEqual({ tools: [], catalogRevision: "rev-1", ...(expected ? { site: { siteUrl: expected } } : {}) });
      expect(JSON.stringify(result)).not.toMatch(new RegExp(`${USER}|${PASSWORD}`));
    });

    it.each([
      ["https://first/second", "https://first"],
      ["https://first:12/second", "https://first:12"],
    ])("gives the host and the port that the parser reads in %s", async (siteUrl, expected) => {
      withSites(stored({ siteUrl }));
      expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site).toEqual({ siteUrl: expected });
    });

    it("gives the site that the call names, and nothing else of its record", async () => {
      withSites(stored({ id: "wp-2", siteUrl: "https://other.example.com" }), stored());
      expect(((await call({ instanceId: "wp-1" })) as { site?: unknown }).site).toEqual({ siteUrl: "https://blog.example.com" });
    });

    it("passes on the refusal of the host, with nothing of the stored site", async () => {
      withSites(stored());
      listSiteToolsMock.mockRejectedValueOnce(new Error("not authorized"));
      await expect(call({ instanceId: "wp-1" })).rejects.toThrow(/^not authorized$/);
    });

    // The host judges the caller on the record that is stored when it reads it.
    // Each case changes the stored records at one moment of a listing that the
    // host allows, before or after it judged. The host here allows only what
    // `judged` holds, so an answer may name only that site.
    const OTHER = { siteUrl: "https://replacement.example.com", orgId: "org-2", updatedAt: "2026-01-02T00:00:00.000Z" };
    const CHANGES: Array<[string, unknown[]]> = [
      ["another site is saved under the id", [stored(OTHER)]],
      ["another site is saved under the id in the same moment", [stored({ ...OTHER, updatedAt: stored().updatedAt })]],
      ["the site moves to another organization", [stored({ orgId: "org-2" })]],
      ["the site is saved again as it was", [stored({ updatedAt: OTHER.updatedAt })]],
      ["the site is removed", []],
      ["a second site has the same id", [stored(), stored(OTHER)]],
    ];
    const listingWith = async (moment: "before" | "after", from: unknown[], to: unknown[]) => {
      let rows = from;
      registerInvokerDeps({ listMcpInstances: () => rows } as unknown as Partial<WordPressConnectorDeps>);
      let judged: unknown[] = [];
      listSiteToolsMock.mockImplementationOnce(async () => {
        await Promise.resolve();
        if (moment === "before") rows = to;
        judged = rows;
        await Promise.resolve();
        if (moment === "after") rows = to;
        return { tools: [], catalogRevision: "rev-1" };
      });
      const result = await call({ instanceId: "wp-1" });
      return { result, judged };
    };

    it.each(CHANGES.flatMap(([label, to]) => [["before", label, to], ["after", label, to]] as const))(
      "names no site when, %s the host judged the caller, %s",
      async (moment, _label, to) => {
        const { result, judged } = await listingWith(moment, [stored()], [...to]);
        expect(judged).toEqual(moment === "before" ? to : [stored()]);
        expect(result).toEqual({ tools: [], catalogRevision: "rev-1" });
      },
    );

    it("names no site when a site was first stored under the id during the listing", async () => {
      expect((await listingWith("after", [], [stored()])).result).not.toHaveProperty("site");
    });

    it("names the site when only another site changed during the listing", async () => {
      const { result } = await listingWith("after", [stored()], [stored({ ...OTHER, id: "wp-2" }), stored()]);
      expect(result).toHaveProperty("site", { siteUrl: "https://blog.example.com" });
    });

    it("names no site for a record without the time of its last save", async () => {
      withSites(stored({ updatedAt: undefined }));
      expect(await call({ instanceId: "wp-1" })).not.toHaveProperty("site");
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
