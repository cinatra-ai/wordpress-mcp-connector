// `register(ctx)` shape — the Stage 3 transport-DI inversion plus the
// cinatra#172 Stage H3 extension: the connector binds its host deps slot
// itself (always-bind since the post-cutover sweep, lazy per-call
// host-service resolution) over mcp-pagination, the
// EXTENDED `@cinatra-ai/host:wordpress-mcp` (connection/instance-admin reads)
// and the NEW `@cinatra-ai/host:wordpress-content` (post/media CRUD).
// Leaf-graph pin: the entry imports ONLY ./deps. Slot-timing coverage
// (cinatra#172 finding 8): the slot is populated AT ACTIVATION — before the
// settings page / MCP handlers resolve it — and an unbound slot fails LOUD
// naming the package and the registration step.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import type { WordPressInstanceSettings } from "../lib/wordpress-client";
import { register } from "../register";
import {
  getWordPressDeps,
  listInstancesSorted,
  registerWordPressConnector,
  _resetWordPressDepsForTests,
} from "../deps";

function activateWithServices(impls: Record<string, unknown>) {
  const resolveProviders = vi.fn((capability: string) =>
    impls[capability] !== undefined
      ? [{ packageName: "@cinatra-ai/host", impl: impls[capability] }]
      : [],
  );
  const ctx = {
    capabilities: { registerProvider: () => {}, resolveProviders },
  } as never;
  register(ctx);
  return { resolveProviders };
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetWordPressDepsForTests();
});

describe("register(ctx) — transport-DI deps binding (Stage 3)", () => {
  it("binds the deps slot when absent, resolving host services LAZILY at call time", async () => {
    const decodeCursor = vi.fn(() => 3);
    const deleteInstance = vi.fn(async () => {});
    const { resolveProviders } = activateWithServices({
      "@cinatra-ai/host:mcp-pagination": { decodeCursor, buildListPage: vi.fn() },
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance,
      },
    });
    // No host-service resolution happened at registration (probe-safe).
    expect(resolveProviders).not.toHaveBeenCalled();
    expect(getWordPressDeps().decodeCursor("x")).toBe(3);
    await getWordPressDeps().deleteInstance("id-1");
    expect(deleteInstance).toHaveBeenCalledWith("id-1");
  });

  it("REPLACES a pre-bound deps slot (always-bind — a hot-update digest swap re-binds fresh resolvers)", () => {
    const sentinel = vi.fn(() => 42);
    registerWordPressConnector({ decodeCursor: sentinel } as never);
    activateWithServices({ "@cinatra-ai/host:mcp-pagination": { decodeCursor: () => 0 } });
    expect(getWordPressDeps().decodeCursor("x")).toBe(0);
    expect(sentinel).not.toHaveBeenCalled();
  });

  it("binds the connection-admin + content members LAZILY against wordpress-mcp AND wordpress-content (cinatra#172 Stage H3)", async () => {
    const getAPIStatus = vi.fn(() => ({ status: "connected" as const, detail: "1 instance" }));
    const createDraft = vi.fn(async () => ({ wordpressPostId: 10, adminUrl: "a" }));
    const readPostStatus = vi.fn(async () => ({ id: 10, status: "draft", adminUrl: "a" }));
    const listPublishedPosts = vi.fn(async () => ({ items: [], total: 0 }));
    const listPublishedPages = vi.fn(async () => ({ items: [], total: 0 }));
    const deletePost = vi.fn(async () => ({ deleted: true }));
    const uploadMedia = vi.fn(async () => ({ mediaId: 7 }));
    const updateDraftMeta = vi.fn(async () => ({ id: 10 }));
    const { resolveProviders } = activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus,
      },
      "@cinatra-ai/host:wordpress-content": {
        createDraft,
        readPostStatus,
        listPublishedPosts,
        listPublishedPages,
        deletePost,
        uploadMedia,
        updateDraftMeta,
      },
    });
    // Slot bound at activation, BEFORE any settings-page render / MCP handler
    // resolves it — and with NO host-service resolution yet (probe-safe).
    expect(resolveProviders).not.toHaveBeenCalled();

    expect(getWordPressDeps().getApiStatus()).toEqual({ status: "connected", detail: "1 instance" });

    const instance = { id: "wp-1", name: "S", siteUrl: "https://wp.example", username: "u", applicationPassword: "p" };
    const payload = { title: "T", content: "C", excerpt: "", status: "draft" as const };
    await expect(getWordPressDeps().createDraft({ instance, payload })).resolves.toMatchObject({
      wordpressPostId: 10,
    });
    expect(createDraft).toHaveBeenCalledWith({ instance, payload });

    await expect(getWordPressDeps().readPostStatus({ instance, wordpressPostId: 10 })).resolves.toEqual({
      id: 10,
      status: "draft",
      adminUrl: "a",
    });

    await expect(
      getWordPressDeps().listPublishedPosts(instance, { offset: 0, limit: 10 }),
    ).resolves.toEqual({ items: [], total: 0 });
    expect(listPublishedPosts).toHaveBeenCalledWith(instance, { offset: 0, limit: 10 });

    await expect(
      getWordPressDeps().listPublishedPages(instance, { offset: 0, limit: 10 }),
    ).resolves.toEqual({ items: [], total: 0 });
    expect(listPublishedPages).toHaveBeenCalledWith(instance, { offset: 0, limit: 10 });

    await expect(getWordPressDeps().deletePost({ instance, wordpressPostId: 10 })).resolves.toEqual({
      deleted: true,
    });

    const media = { instance, imageBase64: "QUJD", imageMimeType: "image/png", title: "img" };
    await expect(getWordPressDeps().uploadMedia(media)).resolves.toEqual({ mediaId: 7 });
    expect(uploadMedia).toHaveBeenCalledWith(media);

    await expect(
      getWordPressDeps().updateDraftMeta({ instance, wordpressPostId: 10, meta: { k: "v" } }),
    ).resolves.toEqual({ id: 10 });

    // In-admin readPost/updatePost were RETIRED in cinatra#1214 S1 (the
    // get/update reroute to callWordPressMcp); the deps slot no longer binds
    // them. The auth seam the MCP client uses IS bound (from the connector's
    // own client) — a lazy function, resolved on call.
    expect(typeof getWordPressDeps().buildWordPressBasicAuthHeader).toBe("function");

    expect(getAPIStatus).toHaveBeenCalledTimes(1);
  });

  it("requireInstanceWriteAuthority binds the host instance-write-authority service for KIND 'wordpress' and forwards only instanceId+primitiveName (cinatra#409)", async () => {
    const requireWrite = vi.fn(async () => {});
    const selectForConnector = vi.fn((_kind: string) => ({ requireWrite }));
    activateWithServices({
      // The REAL host capability id + shape (HostInstanceWriteAuthorityService):
      // selectForConnector(kind).requireWrite({ instanceId, primitiveName }).
      "@cinatra-ai/host:instance-write-authority": { selectForConnector },
    });
    await expect(
      getWordPressDeps().requireInstanceWriteAuthority({
        instanceId: "wp-1",
        primitiveName: "wordpress_post_update",
      }),
    ).resolves.toBeUndefined();
    // The connector names ONLY its own static kind — never a package id.
    expect(selectForConnector).toHaveBeenCalledWith("wordpress");
    // It forwards ONLY the non-identity coordinates; the host derives the
    // trusted actor itself (never from the connector).
    expect(requireWrite).toHaveBeenCalledWith({
      instanceId: "wp-1",
      primitiveName: "wordpress_post_update",
    });
  });

  it("requireInstanceWriteAuthority FAILS LOUD on an old host that did not publish the instance-write-authority service (cinatra#409 fail-closed)", async () => {
    // No @cinatra-ai/host:instance-write-authority provider registered.
    activateWithServices({});
    await expect(
      getWordPressDeps().requireInstanceWriteAuthority({
        instanceId: "wp-1",
        primitiveName: "wordpress_post_update",
      }),
    ).rejects.toThrow(/host service "@cinatra-ai\/host:instance-write-authority" is not registered/);
  });

  it("listInstancesSorted orders most-recently-updated first (host listWordPressInstances ordering)", () => {
    activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: () => [
          { id: "old", updatedAt: "2026-01-01T00:00:00Z" },
          { id: "new", updatedAt: "2026-03-01T00:00:00Z" },
          { id: "mid", updatedAt: "2026-02-01T00:00:00Z" },
        ],
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus: vi.fn(),
      },
    });
    expect(listInstancesSorted().map((i) => i.id)).toEqual(["new", "mid", "old"]);
  });

  it("buildNativeReadInjection degrades to null when the wordpress-mcp service predates the S4 member — and forwards verbatim when it exists (cinatra#2019 skew)", async () => {
    // The connector's own register(ctx) ALWAYS binds a lazy wrapper for this
    // dep, so on a post-cutover host that merely predates the HOST-side
    // member the toolbox's per-instance decision resolves null (zero
    // emission) rather than throwing — the invokeSiteTool skew posture.
    activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus: vi.fn(),
        // NO buildNativeReadInjection member (a pre-S4 Cinatra).
      },
    });
    await expect(
      getWordPressDeps().buildNativeReadInjection?.({ instanceId: "wp-1", surface: "chat" }),
    ).resolves.toBeNull();

    // With the member published, input and result pass through verbatim.
    const grant = { serverId: "mcp-adapter-default", allowedTools: ["ewpa-get-post"] };
    const buildNativeReadInjection = vi.fn(async () => grant);
    activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus: vi.fn(),
        buildNativeReadInjection,
      },
    });
    await expect(
      getWordPressDeps().buildNativeReadInjection?.({ instanceId: "wp-1", surface: "chat" }),
    ).resolves.toBe(grant);
    expect(buildNativeReadInjection).toHaveBeenCalledWith({ instanceId: "wp-1", surface: "chat" });
  });

  it("calls each per-instance member with the argument that the host takes", async () => {
    // Doubles that accept any argument hid a call with the wrong one: these
    // refuse it, as the host does. The host takes `{ instanceId }` in each
    // member of the trusted-site and the tool policy surface, and the bare id
    // in the two older reads.
    const byObject = <T,>(result: T) =>
      vi.fn(async (input: unknown) => {
        const id = (input as { instanceId?: unknown } | null)?.instanceId;
        if (typeof id !== "string" || !id.trim()) throw new Error("refused: invalid_input");
        return result;
      });
    const byId = <T,>(result: T) =>
      vi.fn(async (id: unknown) => {
        if (typeof id !== "string" || !id.trim()) throw new Error("refused: invalid_input");
        return result;
      });
    const off = { mode: "off" };
    const explained = { mode: "off", consentStale: false, verifiedNames: [], ejected: [] };
    const toolPolicy = { instanceId: "wp-1", mode: "restricted", allow: [], deny: [] };
    const metadata = { status: "unknown", reason: "unparseable" };
    const host = {
      readNativeInjectionPolicy: byObject(off),
      setNativeInjectionMode: byObject(off),
      explainNativeReadInjection: byObject(explained),
      buildNativeReadInjection: byObject(null),
      readInstanceToolPolicy: byObject(toolPolicy),
      setInstanceToolPolicy: byObject(toolPolicy),
      listInstanceServers: byId([]),
      resolveConnectedSiteMetadata: byId(metadata),
    };
    activateWithServices({ "@cinatra-ai/host:wordpress-mcp": host });
    const deps = getWordPressDeps();

    await expect(deps.readNativeInjectionPolicy?.("wp-1")).resolves.toEqual(off);
    expect(host.readNativeInjectionPolicy).toHaveBeenCalledWith({ instanceId: "wp-1" });

    await deps.setNativeInjectionMode?.({ instanceId: "wp-1", mode: "trusted_site" });
    expect(host.setNativeInjectionMode).toHaveBeenCalledWith({ instanceId: "wp-1", mode: "trusted_site" });

    await expect(deps.explainNativeReadInjection?.({ instanceId: "wp-1" })).resolves.toEqual(explained);
    await expect(deps.buildNativeReadInjection?.({ instanceId: "wp-1", surface: "chat" })).resolves.toBeNull();
    expect(host.buildNativeReadInjection).toHaveBeenCalledWith({ instanceId: "wp-1", surface: "chat" });

    await expect(deps.readInstanceToolPolicy?.({ instanceId: "wp-1" })).resolves.toEqual(toolPolicy);
    await expect(
      deps.setInstanceToolPolicy?.({ instanceId: "wp-1", mode: "restricted", allow: [], deny: [] }),
    ).resolves.toEqual(toolPolicy);

    await expect(deps.listInstanceServers?.("wp-1")).resolves.toEqual([]);
    await expect(deps.resolveConnectedSiteMetadata?.("wp-1")).resolves.toEqual(metadata);
  });

  it("reads no trusted-site policy from a host that does not publish the member", async () => {
    activateWithServices({ "@cinatra-ai/host:wordpress-mcp": {} });
    await expect(getWordPressDeps().readNativeInjectionPolicy?.("wp-1")).resolves.toBeNull();
  });

  it("resolveConnectedSiteMetadata degrades to the tri-state's OWN unknown/no_inventory shape on a host that predates the member — NEVER null, NEVER a throw (cinatra#2021 S6 skew, D6/D8 silence-as-safety)", async () => {
    // This is the exact skew boundary the least-privilege warning card's
    // "never renders nothing" guarantee depends on: an older Cinatra that
    // simply doesn't have this member yet must be INDISTINGUISHABLE, from the
    // card's point of view, from a site that has genuinely never reported —
    // both are the SAME honest "unknown" state, never a silent null a caller
    // could `??`-collapse away, and never a thrown error that could crash the
    // settings page.
    activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus: vi.fn(),
        // NO resolveConnectedSiteMetadata member (a pre-S6 Cinatra).
      },
    });
    await expect(
      getWordPressDeps().resolveConnectedSiteMetadata?.("wp-1"),
    ).resolves.toEqual({ status: "unknown", reason: "no_inventory" });

    // With the member published, the host's tri-state passes through
    // VERBATIM — including a "known" (administrator) result, so the connector
    // adapter never re-interprets or waters down what the host reported.
    const known = {
      status: "known" as const,
      wpVersion: "6.9",
      phpVersion: "8.2",
      adapterVersion: "1.0.0",
      abilitiesPluginVersion: null,
      connectedUserRole: "administrator",
      permalinkStructure: "pretty" as const,
      receivedAt: "2026-07-01T00:00:00.000Z",
    };
    const resolveConnectedSiteMetadata = vi.fn(async () => known);
    activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus: vi.fn(),
        resolveConnectedSiteMetadata,
      },
    });
    await expect(getWordPressDeps().resolveConnectedSiteMetadata?.("wp-1")).resolves.toBe(known);
    expect(resolveConnectedSiteMetadata).toHaveBeenCalledWith("wp-1");

    // And an "unknown" host result also passes through verbatim (the
    // connector adapter never collapses a host-reported unknown into a
    // DIFFERENT unknown reason).
    const hostUnparseable = { status: "unknown" as const, reason: "unparseable" as const };
    activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus: vi.fn(),
        resolveConnectedSiteMetadata: vi.fn(async () => hostUnparseable),
      },
    });
    await expect(
      getWordPressDeps().resolveConnectedSiteMetadata?.("wp-1"),
    ).resolves.toEqual({ status: "unknown", reason: "unparseable" });
  });

  it("resolveConnectedSiteMetadata degrades to unknown/no_inventory even when a PUBLISHED host implementation itself throws or resolves null — the guarantee is enforced at THIS layer, not merely delegated to the caller", async () => {
    // A host that DOES publish the member but violates its own contract (a
    // rejected promise, or a contract-violating null/undefined resolve) must
    // not surface as a rejected promise or a nullish value here — the whole
    // point of resolving this member centrally is that every caller (the
    // settings page today, any future consumer) gets the SAME honest
    // "unknown" guarantee without having to re-implement its own catch/??.
    activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus: vi.fn(),
        resolveConnectedSiteMetadata: vi.fn(async () => {
          throw new Error("simulated host-side failure (e.g. a DB read error)");
        }),
      },
    });
    await expect(
      getWordPressDeps().resolveConnectedSiteMetadata?.("wp-1"),
    ).resolves.toEqual({ status: "unknown", reason: "no_inventory" });

    activateWithServices({
      "@cinatra-ai/host:wordpress-mcp": {
        listInstances: vi.fn(() => []),
        probeAdapter: vi.fn(),
        resolveServerUrl: vi.fn(),
        isPrivateUrl: vi.fn(),
        deleteInstance: vi.fn(),
        getAPIStatus: vi.fn(),
        // Contract-violating: a published member that resolves null instead
        // of a real tri-state (should never happen per the host's own
        // typing, but the adapter does not TRUST that — it verifies).
        resolveConnectedSiteMetadata: vi.fn(async () => null as never),
      },
    });
    await expect(
      getWordPressDeps().resolveConnectedSiteMetadata?.("wp-1"),
    ).resolves.toEqual({ status: "unknown", reason: "no_inventory" });
  });

  it("fails LOUD (descriptive) on a missing host service at call time", () => {
    activateWithServices({});
    expect(() => getWordPressDeps().listMcpInstances()).toThrow(
      /host service "@cinatra-ai\/host:wordpress-mcp" is not registered/,
    );
    expect(() => getWordPressDeps().decodeCursor("x")).toThrow(
      /host service "@cinatra-ai\/host:mcp-pagination" is not registered/,
    );
    // The connection-admin read rides the same wordpress-mcp service (H3)…
    expect(() => getWordPressDeps().getApiStatus()).toThrow(
      /host service "@cinatra-ai\/host:wordpress-mcp" is not registered/,
    );
    // …while the content CRUD rides the SEPARATE wordpress-content service.
    expect(() =>
      getWordPressDeps().createDraft({
        instance: { id: "i", name: "n", siteUrl: "s", username: "u", applicationPassword: "p" },
        payload: { title: "", content: "", excerpt: "", status: "draft" },
      }),
    ).toThrow(/host service "@cinatra-ai\/host:wordpress-content" is not registered/);
  });

  it("fails LOUD with the package name + registration step when the SLOT itself is unbound", () => {
    // No register(ctx) ran at all (e.g. a settings-page bundle resolving the
    // slot before activation): the getter must name the package and the
    // missing registration step.
    expect(() => getWordPressDeps()).toThrow(
      /@cinatra-ai\/wordpress-mcp-connector: host runtime deps not registered[\s\S]*registerWordPressConnector/,
    );
  });
});

describe("register(ctx) — relocated WordPress client provider-flip (cinatra#975 Wave 3)", () => {
  function activateCapturing(impls: Record<string, unknown> = {}) {
    const getActor = vi.fn(async (): Promise<{
      userId: string; organizationId: string | null; orgRole: string | null;
    } | null> => ({ userId: "user-1", organizationId: "org-1", orgRole: "admin" }));
    const registerProvider = vi.fn();
    const resolveProviders = vi.fn((capability: string) =>
      impls[capability] !== undefined
        ? [{ packageName: "@cinatra-ai/host", impl: impls[capability] }]
        : [],
    );
    const ctx = {
      authSession: { getActor },
      capabilities: { registerProvider, resolveProviders },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never;
    register(ctx);
    return { registerProvider, resolveProviders, getActor };
  }

  function registeredImpl(registerProvider: ReturnType<typeof vi.fn>, capability: string) {
    const call = registerProvider.mock.calls.find(([id]) => id === capability);
    expect(call, `provider registration for ${capability}`).toBeDefined();
    const [, provider] = call as [string, { packageName: string; impl: Record<string, unknown> }];
    expect(provider.packageName).toBe("@cinatra-ai/wordpress-mcp-connector");
    return provider.impl;
  }

  it("registers the connector-owned client under the SAME host ids (wordpress-content + wordpress-mcp) with NO resolution at activation (probe-safe)", () => {
    const { registerProvider, resolveProviders } = activateCapturing();
    // The Wave-2 widget-auth registration is unchanged and rides along.
    registeredImpl(registerProvider, "@cinatra-ai/host:wordpress-widget-auth");

    const content = registeredImpl(registerProvider, "@cinatra-ai/host:wordpress-content");
    // The existing HostWordPressContentService member set MINUS the in-admin
    // readPost/updatePost, which cinatra#1214 S1 RETIRED (the get/update reroute
    // to the MCP client — the client no longer has readWordPressPost/
    // updateWordPressPost to back them), MINUS createDraft/updateDraftMeta/
    // listPublishedPosts/listPublishedPages, RETIRED by cinatra#2022 S7 PR-κ
    // (their backing wordpress-client.ts methods were deleted as call-site-
    // orphaned once cinatra core's blog-publish path re-pointed onto the
    // governed invoker, PR-β — org-wide grep confirmed zero remaining callers).
    for (const member of ["readPostStatus", "deletePost", "uploadMedia"]) {
      expect(typeof content[member], `wordpress-content.${member}`).toBe("function");
    }
    expect(content.readPost, "wordpress-content.readPost retired (S1)").toBeUndefined();
    expect(content.updatePost, "wordpress-content.updatePost retired (S1)").toBeUndefined();
    expect(content.createDraft, "wordpress-content.createDraft retired (S7 PR-κ)").toBeUndefined();
    expect(content.updateDraftMeta, "wordpress-content.updateDraftMeta retired (S7 PR-κ)").toBeUndefined();
    expect(content.listPublishedPosts, "wordpress-content.listPublishedPosts retired (S7 PR-κ)").toBeUndefined();
    expect(content.listPublishedPages, "wordpress-content.listPublishedPages retired (S7 PR-κ)").toBeUndefined();

    const admin = registeredImpl(registerProvider, "@cinatra-ai/host:wordpress-mcp");
    // Client-backed contract members…
    for (const member of ["listInstances", "getAPIStatus", "getAPISettings", "readInstanceById", "deleteInstance"]) {
      expect(typeof admin[member], `wordpress-mcp.${member}`).toBe("function");
    }
    expect(typeof (admin.webhookSubscriptions as Record<string, unknown>).list).toBe("function");
    expect(typeof (admin.webhookSubscriptions as Record<string, unknown>).register).toBe("function");
    expect(typeof (admin.webhookSubscriptions as Record<string, unknown>).remove).toBe("function");
    // …plus the ADDITIVE relocated-client members (core export names) the
    // core-eviction follow-up re-points to.
    for (const member of [
      "validateWordPressInstanceConnection", "saveWordPressInstance",
      "saveWordPressInstanceFromNangoConnection", "persistLocalDevWordPressInstanceUnvalidated",
      "setWordPressInstanceBlogConnector", "saveWordPressLoggingSettings",
      "getWordPressLoggingSettings", "listWordPressInstances", "readLatestPublishedWordPressPost",
    ]) {
      expect(typeof admin[member], `wordpress-mcp.${member}`).toBe("function");
    }
    // EXPLICIT NON-MEMBERS: probes/url-policy/actor-scoped listing/dev-mode
    // guards stay HOST-published (this slice relocates only wordpress-api.ts).
    for (const member of ["probeAdapter", "resolveServerUrl", "resolveEndpoint", "isPrivateUrl", "listAuthorizedInstances", "devSaveInstance", "devPersistLocalInstanceUnvalidated", "devInvalidateProbeCache"]) {
      expect(admin[member], `wordpress-mcp.${member} must stay host-side`).toBeUndefined();
    }

    // Probe-safe: building the client + impls resolved NOTHING.
    expect(resolveProviders).not.toHaveBeenCalled();
  });

  describe("nango-connection-materializer", () => {
    const input = {
      connectorKey: "wordpress",
      providerConfigKey: "cinatra-wordpress",
      connectionId: "connection-1",
      siteUrl: "  https://site.example  ",
    };

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    function setup(credentials: { username: string; password: string } | null = {
      username: "wp-admin", password: "app-pass-1",
    }) {
      const store: Record<string, { instances: WordPressInstanceSettings[] }> = {};
      const update = vi.fn((key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
        store[key] = change({ ...store[key] }) as { instances: WordPressInstanceSettings[] };
      });
      const evict = vi.fn();
      const getNangoCredentials = vi.fn(async () => credentials);
      const settingsResponse = vi.fn(() => Response.json({ title: "Site One" }));
      const fetchMock = vi.fn(async (url: string) => {
        const route = new URL(url).searchParams.get("rest_route");
        if (route === "/wp/v2/users/me") return Response.json({ name: "WP Admin" });
        if (route === "/wp/v2/settings") return settingsResponse();
        throw new Error(`Unexpected WordPress route: ${route}`);
      });
      vi.stubGlobal("fetch", fetchMock);
      const { registerProvider, resolveProviders, getActor } = activateCapturing({
        "@cinatra-ai/host:connector-config": {
          read: (key: string, fallback: unknown) => store[key] ?? fallback,
          update,
        },
        "nango-system": {
          getNangoCredentials,
          getNangoConnection: async () => null,
        },
        "@cinatra-ai/host:wordpress-mcp": { devInvalidateProbeCache: evict },
      });
      const provider = registeredImpl(registerProvider, "nango-connection-materializer") as {
        materialize(connection: Omit<typeof input, "siteUrl"> & {
          siteUrl?: string;
          scope?: "app" | "user";
          userId?: string;
        }): Promise<{ handled: boolean }>;
      };
      return { provider, resolveProviders, store, update, evict, fetchMock, getNangoCredentials, settingsResponse, getActor };
    }

    it("registers the WordPress provider without resolving services at activation", () => {
      const { provider, resolveProviders } = setup();
      expect(provider.materialize).toBeTypeOf("function");
      expect(resolveProviders).not.toHaveBeenCalled();
    });

    it("handles user scope without accessing the site or changing shared state", async () => {
      const { provider, update, getNangoCredentials, fetchMock, evict } = setup();
      await expect(provider.materialize({ ...input, scope: "user", userId: "user-1" }))
        .resolves.toEqual({ handled: true });
      expect(update).not.toHaveBeenCalled();
      expect(getNangoCredentials).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(evict).not.toHaveBeenCalled();
    });

    it("handles user scope without a site URL", async () => {
      const { provider } = setup();
      await expect(provider.materialize({
        connectorKey: input.connectorKey,
        providerConfigKey: input.providerConfigKey,
        connectionId: input.connectionId,
        scope: "user",
        userId: "user-1",
      })).resolves.toEqual({ handled: true });
    });

    // red-first-pin: stores the session organization and user even when the connection names another user
    it("stores the session organization and user even when the connection names another user", async () => {
      const { provider, store } = setup();
      await provider.materialize({ ...input, scope: "app", userId: "user-2" });
      expect(store.wordpress.instances).toMatchObject([{ orgId: "org-1", runBy: "user-1" }]);
    });

    it("saves a new site without a binding when there is no active organization", async () => {
      const { provider, getActor, store } = setup();
      getActor.mockResolvedValueOnce({ userId: "user-1", organizationId: null, orgRole: null });
      await expect(provider.materialize(input)).resolves.toEqual({ handled: true });
      const [saved] = store.wordpress.instances;
      expect(saved.connectionId).toBe(input.connectionId);
      expect(saved.orgId).toBeUndefined();
      expect(saved.runBy).toBeUndefined();
    });

    // red-first-pin: binds an unbound connection to the session on the next save
    it("binds an unbound connection to the session on the next save", async () => {
      const { provider, getActor, store } = setup();
      getActor.mockResolvedValueOnce({ userId: "user-1", organizationId: null, orgRole: null });
      await provider.materialize(input);
      const { id } = store.wordpress.instances[0];
      await provider.materialize(input);
      expect(store.wordpress.instances).toMatchObject([{ id, orgId: "org-1", runBy: "user-1" }]);
    });

    it("keeps the stored binding on reconnect with another organization or none", async () => {
      const { provider, getActor, store } = setup();
      await provider.materialize(input);
      const binding = { orgId: "org-2", runBy: "user-2" };
      Object.assign(store.wordpress.instances[0], binding);
      await provider.materialize(input);
      expect(store.wordpress.instances).toMatchObject([binding]);
      getActor.mockResolvedValueOnce({ userId: "user-1", organizationId: null, orgRole: null });
      await provider.materialize(input);
      expect(store.wordpress.instances).toMatchObject([binding]);
    });

    // red-first-pin: saves the instance for app scope
    it("saves the instance for app scope", async () => {
      const { provider, store } = setup();
      await expect(provider.materialize({ ...input, scope: "app" })).resolves.toEqual({ handled: true });
      expect(store.wordpress.instances).toMatchObject([{ connectionId: input.connectionId }]);
    });

    // red-first-pin: saves the instance when scope is omitted
    it("saves the instance when scope is omitted", async () => {
      const { provider, store } = setup();
      await expect(provider.materialize(input)).resolves.toEqual({ handled: true });
      expect(store.wordpress.instances).toMatchObject([{ connectionId: input.connectionId }]);
    });

    // red-first-pin: uses the site URL when settings return HTML on reconnect
    it("uses the site URL when settings return HTML on reconnect", async () => {
      const { provider, store, settingsResponse } = setup();
      await provider.materialize(input);
      settingsResponse.mockReturnValueOnce(new Response("<html></html>"));
      await provider.materialize(input);
      expect(store.wordpress.instances).toMatchObject([{ name: "https://site.example" }]);
    });

    // red-first-pin: uses the site URL when the title is empty on reconnect
    it("uses the site URL when the title is empty on reconnect", async () => {
      const { provider, store, settingsResponse } = setup();
      await provider.materialize(input);
      settingsResponse.mockReturnValueOnce(Response.json({ title: "" }));
      await provider.materialize(input);
      expect(store.wordpress.instances).toMatchObject([{ name: "https://site.example" }]);
    });

    // red-first-pin: uses the site URL when the first settings response has no body
    it("uses the site URL when the first settings response has no body", async () => {
      const { provider, store, settingsResponse } = setup();
      settingsResponse.mockReturnValueOnce(new Response(null));
      await provider.materialize(input);
      expect(store.wordpress.instances).toMatchObject([{ name: "https://site.example" }]);
    });

    // red-first-pin: uses the new site URL when settings omit the title after a URL change
    it("uses the new site URL when settings omit the title after a URL change", async () => {
      const { provider, store, settingsResponse } = setup();
      await provider.materialize(input);
      settingsResponse.mockReturnValueOnce(Response.json({}));
      await provider.materialize({ ...input, siteUrl: "https://other.example" });
      expect(store.wordpress.instances).toMatchObject([{ name: "https://other.example" }]);
    });

    it("saves the instance before evicting the trimmed site's caches", async () => {
      const { provider, store, update, evict } = setup();
      await expect(provider.materialize(input)).resolves.toEqual({ handled: true });
      expect(store.wordpress.instances).toMatchObject([{
        siteUrl: "https://site.example",
        providerConfigKey: input.providerConfigKey,
        connectionId: input.connectionId,
        name: "Site One",
      }]);
      expect(evict).toHaveBeenCalledTimes(1);
      expect(evict).toHaveBeenCalledWith("https://site.example");
      expect(update.mock.invocationCallOrder.at(-1)).toBeLessThan(evict.mock.invocationCallOrder[0]);
    });

    it("ignores other connectors without resolving services or sending requests", async () => {
      const { provider, resolveProviders, fetchMock } = setup();
      await expect(provider.materialize({ ...input, connectorKey: "linkedin" })).resolves.toEqual({ handled: false });
      expect(resolveProviders).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects a blank site address without writing or evicting", async () => {
      const { provider, update, evict } = setup();
      await expect(provider.materialize({ ...input, siteUrl: "   " })).rejects.toThrow(
        new Error("Enter the WordPress site domain before connecting with Nango."),
      );
      expect(update).not.toHaveBeenCalled();
      expect(evict).not.toHaveBeenCalled();
    });

    it("propagates a failed credential lookup without storing a site or evicting", async () => {
      const { provider, store, evict } = setup(null);
      await expect(provider.materialize(input)).rejects.toThrow("Unable to load the WordPress credentials from Nango.");
      expect(store.wordpress.instances).toEqual([]);
      expect(evict).not.toHaveBeenCalled();
    });

    it("updates the same row when both handlers save a new connection", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const { provider, store } = setup();
      await provider.materialize(input);
      const { id, createdAt } = store.wordpress.instances[0];
      expect(id).toBeTruthy();
      expect(createdAt).toBe(new Date().toISOString());

      vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
      await provider.materialize(input);
      expect(store.wordpress.instances).toHaveLength(1);
      expect(store.wordpress.instances[0]).toMatchObject({ id, createdAt, updatedAt: new Date().toISOString() });
    });
  });

  it("the registered client provider serves calls through the published capabilities (connector-config-backed read)", () => {
    const { registerProvider } = activateCapturing({
      "@cinatra-ai/host:connector-config": {
        read: <T,>(_id: string, fallback: T): T => fallback,
        write: () => {},
      },
    });
    const admin = registeredImpl(registerProvider, "@cinatra-ai/host:wordpress-mcp");
    expect((admin.getAPIStatus as () => { status: string })().status).toBe("not_connected");
  });

  it("offers only its logging setting to the Telemetry page: a save is read back and keeps the sites", async () => {
    const store: Record<string, unknown> = { wordpress: { instances: [{ id: "site-1", name: "Site", siteUrl: "https://site.example", username: "ada" }] } };
    const { registerProvider } = activateCapturing({
      "@cinatra-ai/host:connector-config": {
        read: <T,>(id: string, fallback: T): T => (store[id] as T) ?? fallback,
        write: (id: string, value: unknown) => {
          store[id] = value;
        },
        update: (id: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
          store[id] = change({ ...(store[id] as Record<string, unknown> | undefined) });
        },
      },
    });
    const impl = registeredImpl(registerProvider, "llm-provider-surface") as {
      getLoggingSettings: () => { enabled: boolean };
      saveLoggingSettings: (enabled: boolean) => Promise<void>;
    };
    // Nothing of a model provider: no models, no connection, no key.
    expect(impl).toEqual({ providerId: "wordpress", getLoggingSettings: expect.any(Function), saveLoggingSettings: expect.any(Function) });

    // On while nothing is stored.
    expect(impl.getLoggingSettings().enabled).toBe(true);
    for (const enabled of [false, true]) {
      await impl.saveLoggingSettings(enabled);
      expect(impl.getLoggingSettings().enabled).toBe(enabled);
      expect(store.wordpress).toMatchObject({ loggingEnabled: enabled, instances: [{ id: "site-1" }] });
    }
  });

  it("the deps slot PREFERS the host-published provider over the connector's own same-id registration (no self-shadow)", () => {
    const hostGetAPIStatus = vi.fn(() => ({ status: "connected" as const, detail: "host" }));
    const resolveProviders = vi.fn((capability: string) => {
      if (capability !== "@cinatra-ai/host:wordpress-mcp") return [];
      return [
        // Deliberately list the SELF-registered provider FIRST — the deps
        // resolver must still pick the host's.
        { packageName: "@cinatra-ai/wordpress-mcp-connector", impl: { getAPIStatus: vi.fn() } },
        { packageName: "@cinatra-ai/host", impl: { getAPIStatus: hostGetAPIStatus } },
      ];
    });
    const ctx = {
      capabilities: { registerProvider: vi.fn(), resolveProviders },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never;
    register(ctx);
    expect(getWordPressDeps().getApiStatus()).toEqual({ status: "connected", detail: "host" });
    expect(hostGetAPIStatus).toHaveBeenCalledTimes(1);
  });
});
