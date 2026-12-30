// The relocated WordPress REST vendor client (cinatra#975 Wave 3 — the
// vendor-publish-direction inversion, epic #978). These tests pin the
// BEHAVIOR-PARITY invariants of the port out of core `src/lib/wordpress-api.ts`:
//   - host deps resolve LAZILY per call and FAIL LOUD when unresolved;
//   - the per-instance connection use-gate runs before EVERY Nango-authed
//     call with the EXACT import-era audit coordinates (`source:
//     "wordpress-api"`) and a deny propagates fail-closed (no fetch);
//   - the nango-save materializer path stays UNGATED (parity with the core
//     module's codex-reviewed comment);
//   - request/response logging routes through the #981 `ctx.logger.capture`
//     channel ("wordpress-api"), gated by the SAME persisted `loggingEnabled`
//     flag, and NEVER carries the application password / Nango credential;
//   - the webhook-subscription client keeps DIRECT Basic auth (no Nango) and
//     its 201/409-success + 404-idempotent-delete semantics;
//   - the local-dev unvalidated persist keeps its loopback hard-gate.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Buffer } from "node:buffer";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createWordPressClient,
  WORDPRESS_API_CAPTURE_CHANNEL,
  REMOTE_ASSIST_CATALOG_PLUGIN_SLUG,
} from "../lib/wordpress-client";
import { REMOTE_ASSIST_CATALOG_PLUGIN_SLUG as DEPS_CATALOG_PLUGIN_SLUG } from "../deps";

type ProviderMap = Record<string, unknown>;

function buildCtx(impls: ProviderMap, opts: { captureDirectory?: string } = {}) {
  const capture = vi.fn(async () => {});
  const captureDirectory = vi.fn(() => opts.captureDirectory ?? "/data-root/logs/wp/wordpress-api");
  const resolveProviders = vi.fn((capability: string) =>
    impls[capability] !== undefined
      ? [{ packageName: "@cinatra-ai/host", impl: impls[capability] }]
      : [],
  );
  const ctx = {
    capabilities: { registerProvider: vi.fn(), resolveProviders },
    logger: {
      debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
      capture,
      captureDirectory,
    },
  } as never;
  return { ctx, capture, captureDirectory, resolveProviders };
}

/** In-memory connector-config capability (the host `connector-config` shape). */
function buildConfigStore(initial: Record<string, unknown> = {}) {
  const store: Record<string, unknown> = { ...initial };
  return {
    store,
    impl: {
      read: <T,>(connectorId: string, fallback: T): T =>
        (connectorId in store ? (store[connectorId] as T) : fallback),
      write: (connectorId: string, value: unknown) => {
        store[connectorId] = value;
      },
      update: (connectorId: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
        store[connectorId] = change({ ...(store[connectorId] as Record<string, unknown> | undefined) });
      },
    },
  };
}

function buildNango(overrides: Record<string, unknown> = {}) {
  return {
    isNangoConfigured: vi.fn(() => true),
    providerConfigKeys: { wordpress: "cinatra-wordpress" },
    ensureNangoIntegration: vi.fn(async () => ({})),
    importNangoConnection: vi.fn(async () => ({})),
    getNangoConnection: vi.fn(async () => null),
    getNangoCredentials: vi.fn(async () => ({ username: "wp-admin", password: "app-pass-1" })),
    deleteNangoConnection: vi.fn(async () => {}),
    ...overrides,
  };
}

function buildGate(overrides: Record<string, unknown> = {}) {
  return {
    resolveOrSeedInstanceIdentity: vi.fn(async () => ({ identityResolved: true })),
    enforceInstanceConnectionUse: vi.fn(async () => ({ gated: true })),
    ...overrides,
  };
}

const INSTANCE = {
  id: "inst-1",
  name: "Site One",
  siteUrl: "https://site.example",
  username: "wp-admin",
  applicationPassword: "app-pass-1",
  providerConfigKey: "cinatra-wordpress",
  connectionId: "inst-1",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  orgId: "org-1",
  runBy: "user-1",
};

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}

const realFetch = globalThis.fetch;
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe("createWordPressClient — lazy resolution + fail-loud", () => {
  it("does NO host-service resolution at construction (probe-safe)", () => {
    const { ctx, resolveProviders } = buildCtx({});
    createWordPressClient(ctx);
    expect(resolveProviders).not.toHaveBeenCalled();
  });

  it("fails LOUD (names the capability) when connector-config is unresolved", () => {
    const { ctx } = buildCtx({});
    const client = createWordPressClient(ctx);
    expect(() => client.getWordPressAPISettings()).toThrowError(
      /@cinatra-ai\/host:connector-config.*not registered/,
    );
  });
});

describe("settings/status reads (connector-config-backed)", () => {
  it("normalizes rows and drops incomplete ones — the core getWordPressAPISettings behavior", () => {
    const config = buildConfigStore({
      wordpress: {
        instances: [
          { ...INSTANCE, siteUrl: "site.example/" },
          { id: "broken", name: "", siteUrl: "x", username: "u", applicationPassword: "p" },
        ],
      },
    });
    const { ctx } = buildCtx({ "@cinatra-ai/host:connector-config": config.impl });
    const client = createWordPressClient(ctx);
    const settings = client.getWordPressAPISettings();
    expect(settings.instances).toHaveLength(1);
    expect(settings.instances[0]).toMatchObject({
      id: "inst-1",
      siteUrl: "https://site.example",
      orgId: "org-1",
      runBy: "user-1",
    });
    expect(settings.loggingEnabled).toBe(true);
    expect(client.getWordPressAPIStatus()).toEqual({
      status: "connected",
      detail: "1 WordPress instance is configured.",
    });
    expect(client.readWordPressInstanceById("inst-1")?.name).toBe("Site One");
    expect(client.readWordPressInstanceById("nope")).toBeNull();
  });

  it("reports not_connected with the exact core detail copy when no instance is configured", () => {
    const config = buildConfigStore();
    const { ctx } = buildCtx({ "@cinatra-ai/host:connector-config": config.impl });
    const client = createWordPressClient(ctx);
    expect(client.getWordPressAPIStatus()).toEqual({
      status: "not_connected",
      detail: "Add one or more WordPress instances to publish blog post drafts.",
    });
  });

  it("exposes the #981 capture directory as the logging-settings directory", () => {
    const config = buildConfigStore();
    const { ctx, captureDirectory } = buildCtx(
      { "@cinatra-ai/host:connector-config": config.impl },
      { captureDirectory: "/managed/logs/pkg/wordpress-api" },
    );
    const client = createWordPressClient(ctx);
    expect(client.getWordPressLoggingSettings()).toEqual({
      enabled: true,
      directory: "/managed/logs/pkg/wordpress-api",
    });
    expect(captureDirectory).toHaveBeenCalledWith(WORDPRESS_API_CAPTURE_CHANNEL);
  });

  it("setWordPressInstanceBlogConnector throws on an unknown instance and persists a clear/set", () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const { ctx } = buildCtx({ "@cinatra-ai/host:connector-config": config.impl });
    const client = createWordPressClient(ctx);
    expect(() => client.setWordPressInstanceBlogConnector("missing", "x")).toThrowError(
      'WordPress instance "missing" not found.',
    );
    client.setWordPressInstanceBlogConnector("inst-1", "site-connector-a");
    expect(client.readWordPressInstanceById("inst-1")?.blogConnectorId).toBe("site-connector-a");
    client.setWordPressInstanceBlogConnector("inst-1", "default");
    expect(client.readWordPressInstanceById("inst-1")?.blogConnectorId).toBeUndefined();
  });
});

describe("Nango-authed content path — use-gate + credential resolution + capture", () => {
  it("a use-gate DENY propagates fail-closed — no WordPress request is made", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const gate = buildGate({
      enforceInstanceConnectionUse: vi.fn(async () => {
        throw new Error("connection use denied");
      }),
    });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": gate,
    });
    const client = createWordPressClient(ctx);
    await expect(
      client.readWordPressPostStatus({ instance: INSTANCE, wordpressPostId: 1 }),
    ).rejects.toThrowError("connection use denied");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips capture when the persisted loggingEnabled flag is false (same gate as the core module)", async () => {
    const config = buildConfigStore({
      wordpress: { instances: [INSTANCE], loggingEnabled: false },
    });
    const { ctx, capture } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const client = createWordPressClient(ctx);
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 9, status: "draft" }));
    await client.readWordPressPostStatus({ instance: INSTANCE, wordpressPostId: 9 });
    expect(capture).not.toHaveBeenCalled();
  });
});

describe("readWordPressPostStatus / deleteWordPressPost — page-aware routing", () => {
  function buildClient() {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    return createWordPressClient(ctx);
  }

  it("readWordPressPostStatus routes postType:'page' to /wp/v2/pages/{id}", async () => {
    const client = buildClient();
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 81, status: "publish", link: "https://site.example/uat-page" }));
    const res = await client.readWordPressPostStatus({ instance: INSTANCE, wordpressPostId: 81, postType: "page" });
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("rest_route=%2Fwp%2Fv2%2Fpages%2F81");
    expect(url).not.toContain("%2Fposts%2F");
    expect(res).toMatchObject({ id: 81, status: "publish" });
  });

  it("readWordPressPostStatus still routes posts (no postType) to /wp/v2/posts/{id}", async () => {
    const client = buildClient();
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 82, status: "draft" }));
    await client.readWordPressPostStatus({ instance: INSTANCE, wordpressPostId: 82 });
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("rest_route=%2Fwp%2Fv2%2Fposts%2F82");
    expect(url).not.toContain("%2Fpages%2F");
  });

  it("deleteWordPressPost routes postType:'page' to a DELETE on /wp/v2/pages/{id}", async () => {
    const client = buildClient();
    fetchMock.mockResolvedValueOnce(jsonResponse({ deleted: true, previous: { status: "publish" } }));
    const res = await client.deleteWordPressPost({ instance: INSTANCE, wordpressPostId: 81, postType: "page" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("DELETE");
    expect(url).toContain("rest_route=%2Fwp%2Fv2%2Fpages%2F81");
    expect(url).not.toContain("%2Fposts%2F");
    expect(res).toEqual({ deleted: true, previousStatus: "publish" });
  });

  it("deleteWordPressPost still routes posts (no postType) to a DELETE on /wp/v2/posts/{id}", async () => {
    const client = buildClient();
    fetchMock.mockResolvedValueOnce(jsonResponse({ deleted: true, previous: { status: "draft" } }));
    await client.deleteWordPressPost({ instance: INSTANCE, wordpressPostId: 82 });
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("rest_route=%2Fwp%2Fv2%2Fposts%2F82");
    expect(url).not.toContain("%2Fpages%2F");
  });
});

describe("saveWordPressInstance", () => {
  // red-first-pin: uses the site address as the stored name on edit when the settings title is null
  it("uses the site address as the stored name on edit when the settings title is null", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
    });
    const client = createWordPressClient(ctx);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ title: null }));

    await client.saveWordPressInstance({
      id: INSTANCE.id,
      siteUrl: INSTANCE.siteUrl,
      username: INSTANCE.username,
    });
    expect(client.readWordPressInstanceById(INSTANCE.id)?.name).toBe(INSTANCE.siteUrl);
  });
});

describe("saveWordPressInstanceFromNangoConnection — the UNGATED materializer path", () => {
  // red-first-pin: neither preserves nor adopts runBy without orgId
  it("neither preserves nor adopts runBy without orgId", async () => {
    const existing = { ...INSTANCE, orgId: undefined, runBy: "stored-user" };
    const config = buildConfigStore({ wordpress: { instances: [existing] } });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
    });
    const client = createWordPressClient(ctx);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ title: null }));

    const saved = await client.saveWordPressInstanceFromNangoConnection({
      siteUrl: INSTANCE.siteUrl,
      providerConfigKey: "cinatra-wordpress",
      connectionId: "inst-1",
      runBy: "new-user",
    });
    expect(saved.orgId).toBeUndefined();
    expect(saved.runBy).toBeUndefined();
  });

  it("never calls the use-gate (route machinery owns authorization) and preserves existing bindings", async () => {
    const existing = { ...INSTANCE, blogConnectorId: "site-connector-a" };
    const config = buildConfigStore({ wordpress: { instances: [existing] } });
    const nango = buildNango();
    const gate = buildGate();
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": gate,
    });
    const client = createWordPressClient(ctx);
    // Validation probes: /users/me then /settings.
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ name: "WP Admin" }))
      .mockResolvedValueOnce(jsonResponse({ title: "Site One Renamed" }));

    const saved = await client.saveWordPressInstanceFromNangoConnection({
      siteUrl: "https://site.example",
      providerConfigKey: "cinatra-wordpress",
      connectionId: "inst-1",
    });

    expect(gate.enforceInstanceConnectionUse).not.toHaveBeenCalled();
    expect(saved).toMatchObject({
      id: "inst-1",
      name: "Site One Renamed",
      blogConnectorId: "site-connector-a",
      orgId: "org-1",
      runBy: "user-1",
    });
    const persisted = client.readWordPressInstanceById("inst-1");
    expect(persisted?.name).toBe("Site One Renamed");
  });
});

describe("deleteWordPressInstance", () => {
  it("removes the Nango connection for a bound row, then drops the row", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const nango = buildNango();
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": nango,
    });
    const client = createWordPressClient(ctx);
    await client.deleteWordPressInstance("inst-1");
    expect(nango.deleteNangoConnection).toHaveBeenCalledWith("cinatra-wordpress", "inst-1");
    expect(client.getWordPressAPISettings().instances).toHaveLength(0);
  });
});

describe("cinatra/v1/webhooks subscription client — DIRECT Basic auth, no Nango", () => {
  const creds = { siteUrl: "https://site.example", username: "wp-admin", applicationPassword: "app-pass-1" };

  it("register treats 409 (already existed) as success and never touches nango/gate", async () => {
    const { ctx, resolveProviders } = buildCtx({});
    const client = createWordPressClient(ctx);
    const sub = { id: "s1", event_type: "post_published", target_url: "https://cb", post_types: [], created_at: "t" };
    fetchMock.mockResolvedValueOnce(jsonResponse(sub, { status: 409 }));
    const result = await client.registerWordPressWebhookSubscription(creds, {
      event_type: "post_published",
      target_url: "https://cb",
    });
    expect(result).toEqual(sub);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://site.example/index.php?rest_route=/cinatra/v1/webhooks");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from("wp-admin:app-pass-1").toString("base64")}`,
    );
    // Direct Basic auth path: NO capability resolution at all.
    expect(resolveProviders).not.toHaveBeenCalled();
  });

  it("delete treats 404 as idempotent success", async () => {
    const { ctx } = buildCtx({});
    const client = createWordPressClient(ctx);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(client.deleteWordPressWebhookSubscription(creds, "s1")).resolves.toBeUndefined();
  });
});

describe("persistLocalDevWordPressInstanceUnvalidated — loopback hard-gate", () => {
  it("refuses a non-local site URL before touching any host service", async () => {
    const { ctx, resolveProviders } = buildCtx({});
    const client = createWordPressClient(ctx);
    await expect(
      client.persistLocalDevWordPressInstanceUnvalidated({
        siteUrl: "https://prod.example",
        username: "u",
        applicationPassword: "p",
      }),
    ).rejects.toThrowError("Unvalidated WordPress instance persistence is local-dev only.");
    expect(resolveProviders).not.toHaveBeenCalled();
  });

  it("persists a loopback row (no lastValidatedAt) and seeds the identity best-effort", async () => {
    const config = buildConfigStore();
    const nango = buildNango();
    const gate = buildGate();
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": gate,
    });
    const client = createWordPressClient(ctx);
    const row = await client.persistLocalDevWordPressInstanceUnvalidated({
      siteUrl: "http://localhost:8080",
      username: "dev",
      applicationPassword: "dev-pass",
    });
    expect(row.lastValidatedAt).toBeUndefined();
    expect(row.providerConfigKey).toBe("cinatra-wordpress");
    expect(nango.importNangoConnection).toHaveBeenCalledWith(
      expect.objectContaining({ connectorKey: "wordpress", connectionId: row.id }),
    );
    expect(gate.resolveOrSeedInstanceIdentity).toHaveBeenCalledWith({
      connectorKey: "wordpress",
      connectionId: row.id,
      binding: { orgId: undefined, runBy: undefined },
    });
    expect(client.readWordPressInstanceById(row.id)?.username).toBe("dev");
  });
});

// cinatra#2021 S6/delta — remote-assist catalog-plugin install. WordPress's
// OWN `install_plugins` REST capability check on the connected site is the
// SOLE authority on whether this succeeds; these tests attack the
// escalation / confused-deputy legs directly: can the call ever be pointed
// at a different plugin, escalate past a 403 by retrying/reauthenticating,
// or request an active install that would additionally need
// `activate_plugins`?
describe("installCatalogPluginRemote — REST-403-is-the-authority, no escalation path", () => {
  it("pin drift guard: the connector-client slug and the deps.ts slug never diverge", () => {
    expect(REMOTE_ASSIST_CATALOG_PLUGIN_SLUG).toBe(DEPS_CATALOG_PLUGIN_SLUG);
    expect(REMOTE_ASSIST_CATALOG_PLUGIN_SLUG).toBe("enable-abilities-for-mcp");
  });

  it("happy path: installs INACTIVE via the SAME Nango Basic-auth path as every other writer, gated + captured identically", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const nango = buildNango();
    const gate = buildGate();
    const { ctx, capture } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": gate,
    });
    const client = createWordPressClient(ctx);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { plugin: "enable-abilities-for-mcp/enable-abilities-for-mcp.php", status: "inactive" },
        { status: 201 },
      ),
    );

    const result = await client.installCatalogPluginRemote("inst-1");

    // Same use-gate + credential-resolution posture as every other writer —
    // "no new credential handling" is a hard invariant, not a description.
    expect(gate.enforceInstanceConnectionUse).toHaveBeenCalledWith({
      connectorKey: "wordpress",
      connectionId: "inst-1",
      binding: { orgId: "org-1", runBy: "user-1" },
      source: "wordpress-api",
    });
    expect(nango.getNangoCredentials).toHaveBeenCalledWith("cinatra-wordpress", "inst-1");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://site.example/index.php?rest_route=%2Fwp%2Fv2%2Fplugins");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from("wp-admin:app-pass-1").toString("base64")}`,
    );
    // The ONLY body this call can ever send: the hardcoded catalog slug,
    // requesting INACTIVE (never active — activation stays a separate,
    // explicit, site-admin step, and requesting active would additionally
    // require activate_plugins, which this action must never need).
    expect(JSON.parse(init.body as string)).toEqual({
      slug: "enable-abilities-for-mcp",
      status: "inactive",
    });

    expect(result).toEqual({
      outcome: "installed",
      status: 201,
      plugin: "enable-abilities-for-mcp/enable-abilities-for-mcp.php",
    });

    expect(capture).toHaveBeenCalledWith(
      WORDPRESS_API_CAPTURE_CHANNEL,
      expect.objectContaining({ label: "wordpress-install-catalog-plugin-remote", kind: "request" }),
    );
    expect(capture).toHaveBeenCalledWith(
      WORDPRESS_API_CAPTURE_CHANNEL,
      expect.objectContaining({ label: "wordpress-install-catalog-plugin-remote", kind: "response" }),
    );
    for (const call of capture.mock.calls as unknown[][]) {
      expect(JSON.stringify(call)).not.toContain("app-pass-1");
    }
  });

  it("a REST 403 (WordPress's own install_plugins denial) surfaces as `forbidden` — never retried, never a different outcome", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const client = createWordPressClient(ctx);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { code: "rest_cannot_manage_plugins", message: "Sorry, you are not allowed to manage plugins for this site." },
        { status: 403 },
      ),
    );

    const result = await client.installCatalogPluginRemote("inst-1");

    expect(result).toEqual({ outcome: "forbidden", status: 403 });
    // Exactly ONE request — a 403 is never retried, and never triggers a
    // second attempt under a different credential (there is no "as someone
    // else" path anywhere in this client).
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a non-403 WordPress error surfaces the REST response VERBATIM, never invented copy", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const client = createWordPressClient(ctx);
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: "rest_plugin_not_found", message: "Plugin not found in the WordPress.org plugin directory." }, { status: 404 }),
    );

    const result = await client.installCatalogPluginRemote("inst-1");

    expect(result).toEqual({
      outcome: "error",
      status: 404,
      wpCode: "rest_plugin_not_found",
      wpMessage: "Plugin not found in the WordPress.org plugin directory.",
    });
  });

  it("an unknown instance id resolves a typed error WITHOUT ever calling fetch (no credential to resolve)", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const client = createWordPressClient(ctx);

    const result = await client.installCatalogPluginRemote("does-not-exist");

    expect(result.outcome).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a use-gate DENY resolves a typed error (fail-closed) rather than an uncaught rejection", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const gate = buildGate({
      enforceInstanceConnectionUse: vi.fn(async () => {
        throw new Error("connection use denied");
      }),
    });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": gate,
    });
    const client = createWordPressClient(ctx);

    const result = await client.installCatalogPluginRemote("inst-1");

    expect(result).toEqual({ outcome: "error", status: 0, wpMessage: "connection use denied" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a network/transport failure resolves a typed error instead of throwing", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const client = createWordPressClient(ctx);
    fetchMock.mockRejectedValueOnce(new Error("fetch failed: ECONNREFUSED"));

    const result = await client.installCatalogPluginRemote("inst-1");

    expect(result).toEqual({ outcome: "error", status: 0, wpMessage: "fetch failed: ECONNREFUSED" });
  });

  it("a FAILING audit capture never changes the install outcome (no-throw audit wrapper)", async () => {
    const config = buildConfigStore({ wordpress: { instances: [INSTANCE] } });
    const { ctx, capture } = buildCtx({
      "@cinatra-ai/host:connector-config": config.impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    // The host capture surface rejecting must be invisible to the caller —
    // an audit failure after WordPress already responded must not turn a
    // real install result into an uncaught rejection.
    capture.mockRejectedValue(new Error("capture backend down"));
    const client = createWordPressClient(ctx);
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { plugin: "enable-abilities-for-mcp/enable-abilities-for-mcp.php", status: "inactive" },
        { status: 201 },
      ),
    );

    const result = await client.installCatalogPluginRemote("inst-1");

    expect(result).toEqual({
      outcome: "installed",
      status: 201,
      plugin: "enable-abilities-for-mcp/enable-abilities-for-mcp.php",
    });
  });
});

// cinatra#4893: what is known after a file was sent. A person is told from this whether the file is on the site, so a
// lost or unclear answer must never read as a refusal.
describe("sendWordPressMedia", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const files: [string, string, Uint8Array][] = [
    ["image/png", "png", png],
    ["image/jpeg", "jpg", new Uint8Array([0xff, 0xd8, 0xff])],
    ["image/gif", "gif", Buffer.from("GIF87a")],
    ["image/webp", "webp", Buffer.from("RIFF\x24\0\0\0WEBP")],
  ];
  const setup = (over: { gate?: ReturnType<typeof buildGate>; config?: Record<string, unknown> } = {}) => {
    const nango = buildNango();
    const built = buildCtx({
      "@cinatra-ai/host:connector-config": buildConfigStore({ wordpress: { instances: [INSTANCE], ...over.config } }).impl,
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": over.gate ?? buildGate(),
    });
    const client = createWordPressClient(built.ctx);
    return { ...built, nango, send: (title = "A lighthouse", instance = INSTANCE, mimeType = "image/png", bytes: Uint8Array = png) =>
      client.sendWordPressMedia({ instance, bytes, mimeType, title }) };
  };
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    fetchMock.mockResolvedValueOnce(jsonResponse(body, { status, headers }));

  it("sends the bytes once to the media library of the site and answers the new media item", async () => {
    answer(201, { id: 41, source_url: "https://site.example/a.png" });
    await expect(setup().send()).resolves.toEqual({ state: "done", mediaId: 41, sourceUrl: "https://site.example/a.png" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).origin).toBe("https://site.example");
    expect(new URL(url).searchParams.get("rest_route")).toBe("/wp/v2/media");
    expect(init).toMatchObject({ method: "POST", redirect: "manual",
      headers: { "Content-Type": "image/png", "Content-Disposition": 'attachment; filename="a-lighthouse.png"' } });
    expect(new Uint8Array(init.body as Buffer)).toEqual(png);
  });

  it("answers a media item without an address, and names a file without a title", async () => {
    answer(200, { id: 41, source_url: 5 });
    await expect(setup().send("***")).resolves.toEqual({ state: "done", mediaId: 41 });
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].headers).toMatchObject({
      "Content-Disposition": 'attachment; filename="image.png"' });
  });

  it.each([400, 401, 403, 404, 405, 406, 410, 411, 413, 414, 415, 422, 429, 431, 451])("answers refused on status %d", async (status) => {
    answer(status, { message: "Sorry, you are not allowed." });
    await expect(setup().send()).resolves.toEqual({
      state: "refused", reason: `The site answered with status ${status}: Sorry, you are not allowed.` });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["<html>", '{"message": "Sorry'])("answers refused on status 403 with incomplete or invalid JSON (%s)", async (body) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 403 }));
    await expect(setup().send()).resolves.toEqual({ state: "refused", reason: "The site answered with status 403." });
  });

  it("keeps the site's answer when capture deletes response fields in place", async () => {
    const { send, capture } = setup({ config: { loggingEnabled: true } });
    const redacted: number[] = [];
    type Entry = { kind: string; body: { status: number; body: Record<string, unknown> } };
    capture.mockImplementation(async (_channel?: string, entry?: Entry) => {
      if (entry?.kind !== "response") return;
      const { status, body } = entry.body;
      delete body.id;
      delete body.source_url;
      delete body.message;
      redacted.push(status);
    });
    answer(201, { id: 41, source_url: "https://site.example/a.png" });
    await expect(send()).resolves.toEqual({ state: "done", mediaId: 41, sourceUrl: "https://site.example/a.png" });
    answer(403, { message: "Denied." });
    await expect(send()).resolves.toEqual({ state: "refused", reason: "The site answered with status 403: Denied." });
    expect(redacted).toEqual([201, 403]);
  });

  it.each(["image/avif", "image/svg+xml", ""])("refuses type '%s' before checking credentials", async (type) => {
    const gate = buildGate();
    await expect(setup({ gate }).send(undefined, undefined, type)).resolves.toEqual({
      state: "refused", reason: expect.stringContaining(type || "(empty)"),
    });
    expect(gate.enforceInstanceConnectionUse).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const mismatches: [string, string, Uint8Array][] = files.flatMap(([type]) =>
    files.filter(([other]) => other !== type).map(([other, , bytes]): [string, string, Uint8Array] =>
      [type, other, bytes]),
  );
  it.each<[string, string, Uint8Array]>([
    ...mismatches,
    ["image/png", "text", Buffer.from("hello")],
    ["image/png", "an empty file", new Uint8Array()],
    ["image/png", "a truncated signature", png.slice(0, -1)],
    ["image/webp", "WAV", Buffer.from("RIFF\x24\0\0\0WAVE")],
  ])("refuses %s with bytes from %s before reading credentials or logging", async (type, _source, bytes) => {
    const gate = buildGate();
    const { send, capture, nango } = setup({ gate, config: { loggingEnabled: true } });
    await expect(send("Photo", INSTANCE, type, bytes)).resolves.toEqual({
      state: "refused", reason: `The file's first bytes do not match ${type}.`,
    });
    expect(gate.enforceInstanceConnectionUse).not.toHaveBeenCalled();
    expect(nango.getNangoCredentials).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("also accepts GIF89a", async () => {
    answer(201, { id: 41 });
    await expect(setup().send("Photo", INSTANCE, "image/gif", Buffer.from("GIF89a"))).resolves.toEqual({
      state: "done", mediaId: 41,
    });
  });

  it.each(files)("names a %s file with the .%s ending", async (type, extension, bytes) => {
    answer(201, { id: 41 });
    await expect(setup().send("Photo", INSTANCE, type, bytes)).resolves.toEqual({ state: "done", mediaId: 41 });
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      "Content-Disposition": `attachment; filename="photo.${extension}"`,
    });
  });

  it("answers refused, and sends nothing, when the connection may not be used", async () => {
    const gate = buildGate({ enforceInstanceConnectionUse: vi.fn(async () => { throw new Error("denied"); }) });
    await expect(setup({ gate }).send()).resolves.toEqual({ state: "refused", reason: "denied" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each<[string, () => unknown]>([
    ["no prototype", () => Object.create(null)],
    ["a throwing conversion", () => ({ toString() { throw new Error(); } })],
    ["a throwing message", () => Object.defineProperty(new Error(), "message", { get() { throw new Error(); } })],
    ["a numeric message", () => Object.assign(new Error(), { message: 42 })],
    ["a blank message", () => new Error("  ")],
  ])("keeps the outcome when a rejection has %s", async (_name, rejection) => {
    const gate = buildGate({ enforceInstanceConnectionUse: vi.fn().mockRejectedValue(rejection()) });
    await expect(setup({ gate }).send()).resolves.toEqual({ state: "refused", reason: expect.stringMatching(/\S/) });
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockRejectedValueOnce(rejection());
    await expect(setup().send()).resolves.toEqual({ state: "not-known", reason: expect.stringMatching(/\S/) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Changing MEDIA_TIMEOUT_MS or omitting the timeoutMs option shifts the abort.
  it("answers not-known at 120 seconds when fetch waits for its signal", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    try {
      fetchMock.mockImplementationOnce((_url, { signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }));
      const settled = vi.fn();
      const pending = setup().send().then(settled);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith({ state: "not-known", reason: expect.stringContaining("120000ms") });
      await pending;
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([301, 302, 303, 307, 308])("answers not-known on a redirect with status %d, and does not follow it", async (status) => {
    answer(status, {}, { Location: "https://site.example/missing" });
    await expect(setup().send()).resolves.toEqual({
      state: "not-known", reason: `The site answered with a redirect (status ${status}), which was not followed.` });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers not-known when a real site takes the file and redirects to a page that is missing", async () => {
    const seen: string[] = [];
    const site = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      req.resume().on("end", () => {
        if (req.method === "POST") res.writeHead(303, { Location: "/missing" }).end();
        else res.writeHead(404, { "Content-Type": "application/json" }).end('{"message":"No such page."}');
      });
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    try {
      const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
      fetchMock.mockImplementation(realFetch);
      await expect(setup().send("A lighthouse", { ...INSTANCE, siteUrl })).resolves.toMatchObject({ state: "not-known" });
      expect(seen).toEqual([expect.stringMatching(/^POST /)]);
    } finally {
      site.close();
    }
  });

  it.each<[string, () => void]>([
    ["no answer came", () => fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))],
    ["the answer timed out", () => fetchMock.mockRejectedValueOnce(new DOMException("late", "TimeoutError"))],
    ["the wait for the request ended (408)", () => answer(408, {})],
    ["a status is not in the list of refusals (409)", () => answer(409, { message: "conflict" })],
    ["a proxy closed the request (499)", () => answer(499, {})],
    ["the site failed (500), also when it names an item", () => answer(500, { id: 41 })],
    ["a proxy gave up (504)", () => answer(504, {})],
    ["the site only took the request (202)", () => answer(202, { id: 41 })],
    ["the answer is not JSON", () => fetchMock.mockResolvedValueOnce(new Response("<html>", { status: 201 }))],
    ["the answer breaks off", () => fetchMock.mockResolvedValueOnce(new Response('{"id": 4', { status: 201 }))],
    ["the answer is empty", () => fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }))],
    ["the answer is a list", () => answer(200, [{ id: 41 }])],
    ["the answer names no id", () => answer(201, { source_url: "x" })],
    ["the id is a text", () => answer(201, { id: "41" })],
    ["the id is zero", () => answer(201, { id: 0 })],
    ["the id is no whole number", () => answer(201, { id: 4.5 })],
  ])("answers not-known when %s", async (_name, arrange) => {
    arrange();
    await expect(setup().send()).resolves.toEqual({ state: "not-known", reason: expect.stringMatching(/\S/) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Promise<void>]>([
    ["never settles", () => new Promise<void>(() => {})],
    ["throws", () => { throw new Error("log down"); }],
    ["rejects", () => Promise.reject(new Error("log down"))],
  ])("returns the site's answer when capture %s for both entries", async (_name, capture) => {
    const logged = setup({ config: { loggingEnabled: true } });
    logged.capture.mockImplementation(capture);
    answer(201, { id: 41 });
    await expect(logged.send()).resolves.toEqual({ state: "done", mediaId: 41 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logged.capture).toHaveBeenCalledTimes(2);
    expect(logged.capture).toHaveBeenNthCalledWith(1, WORDPRESS_API_CAPTURE_CHANNEL, expect.objectContaining({ kind: "request" }));
    expect(logged.capture).toHaveBeenNthCalledWith(2, WORDPRESS_API_CAPTURE_CHANNEL, expect.objectContaining({ kind: "response" }));
    expect(JSON.stringify(logged.capture.mock.calls)).not.toMatch(/app-pass-1|Basic /);
  });
});

describe("saving one site in the list as it is stored at that moment", () => {
  type Row = { loggingEnabled?: boolean; instances: unknown[] };
  const site = (id: string, more: Record<string, unknown> = {}) => ({
    ...INSTANCE,
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    connectionId: id as string | undefined,
    ...more,
  });
  const REMOVED = "The WordPress site was not saved, because it was removed in the meantime.";
  const CHANGED = "The WordPress site was not saved, because it was changed in the meantime. Try again.";
  const SHARED = "The WordPress site was not saved, because another site has the same connection.";
  const LOGIN = { username: "wp-admin", applicationPassword: "app-pass-1" };
  const LOCAL = { ...LOGIN, siteUrl: "http://localhost:8080" };
  const CONNECTION = { providerConfigKey: "cinatra-wordpress", connectionId: "one", siteUrl: "https://one.example" };
  /** A site that is not complete: it is not listed, and it stays on the row as it is. */
  const UNFINISHED = { id: "unfinished", siteUrl: LOCAL.siteUrl };

  function setup(...instances: unknown[]) {
    const config = buildConfigStore({ wordpress: { loggingEnabled: true, instances } });
    /** What this process read earlier: a plain read answers it, a change works on what is stored. */
    let earlier = structuredClone(config.store.wordpress) as Row;
    let meanwhile: (() => void) | undefined;
    const nango = buildNango();
    fetchMock.mockImplementation(async (url: string | URL) => {
      meanwhile?.();
      return jsonResponse(decodeURIComponent(String(url)).includes("/settings") ? { title: "Example site" } : { name: "Example user" });
    });
    const impl = { ...config.impl, read: () => structuredClone(earlier) };
    const update = vi.spyOn(impl, "update");
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": impl,
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const row = () => config.store.wordpress as Row;
    const store = (...next: unknown[]) => {
      config.store.wordpress = { ...row(), instances: next };
    };
    return {
      client: createWordPressClient(ctx),
      setRow: (next: Row) => {
        config.store.wordpress = next;
      },
      impl,
      nango,
      update,
      row,
      store,
      sites: () => row().instances as { id: string }[],
      readEarlier: (...next: unknown[]) => {
        earlier = { loggingEnabled: true, instances: next };
      },
      whileTheSiteIsAsked: (change: () => void) => {
        meanwhile = change;
      },
      /** The row changes right after the save has looked at it first. */
      afterTheFirstLook: (change: () => void) => {
        const { update: apply } = config.impl;
        update.mockImplementationOnce((key, look) => {
          try {
            apply(key, look);
          } finally {
            change();
          }
        });
      },
      expectNothingAsked: () => {
        expect(fetchMock).not.toHaveBeenCalled();
        expect(nango.getNangoCredentials).not.toHaveBeenCalled();
        expect(nango.importNangoConnection).not.toHaveBeenCalled();
      },
    };
  }
  type Setup = ReturnType<typeof setup>;
  /** A way to save, and what it stores for a site. */
  const NAMED: [string, (h: Setup, id: string) => Promise<unknown>, Record<string, string>?][] = [
    ["by its password", (h, id) => h.client.saveWordPressInstance({ ...LOGIN, siteUrl: "https://newer.example", id }), { ...LOGIN, name: "Example site", siteUrl: "https://newer.example" }],
    ["for local development", (h, id) => h.client.persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, name: "Local", id }), { ...LOCAL, name: "Local" }],
  ];

  it.each(NAMED)("a save that names an id %s is refused when the stored row does not have it", async (_way, save) => {
    // What was read earlier does not count, whether it has the site or not.
    for (const earlier of [[site("one")], []]) {
      const h = setup(site("two"), UNFINISHED);
      h.readEarlier(...earlier);
      await expect(save(h, "one")).rejects.toThrow(REMOVED);
      expect(h.sites()).toEqual([site("two"), UNFINISHED]);
      h.expectNothingAsked();
    }
  });

  it.each(NAMED)("a save %s changes the site it names, also when an earlier read did not have it", async (_way, save, changed) => {
    const h = setup(site("two"), site("one", { blogConnectorId: "a-blog", username: "older", applicationPassword: "older" }));
    h.readEarlier();
    const saved = await save(h, " one ");
    expect(saved).toMatchObject({ ...changed, id: "one", blogConnectorId: "a-blog", connectionId: "one", orgId: "org-1" });
    expect(h.sites()).toEqual([site("two"), saved]);
  });

  it.each(NAMED)("a save %s, by the id in the list, changes a site that is stored with spaces around its id", async (_way, save, changed) => {
    const h = setup(site("two"), site(" one ", { connectionId: undefined, blogConnectorId: "a-blog" }));
    const listed = (await h.client.listWordPressInstances()).find((instance) => instance.blogConnectorId === "a-blog");
    const saved = await save(h, listed?.id ?? "");
    expect(saved).toMatchObject({ ...changed, id: "one", connectionId: "one", blogConnectorId: "a-blog" });
    expect(h.sites()).toEqual([site("two"), saved]);
  });

  it.each(NAMED)("a save %s is refused when the site it names is removed before it is stored", async (_way, save) => {
    const h = setup(site("two"), site("one"));
    h.afterTheFirstLook(() => h.store(site("two")));
    await expect(save(h, "one")).rejects.toThrow(REMOVED);
    expect(h.sites()).toEqual([site("two")]);
    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
  });

  it("a save without a password is refused when the site has another one by then", async () => {
    const h = setup(site("one"));
    const newer = site("one", { applicationPassword: "app-pass-2" });
    h.whileTheSiteIsAsked(() => h.store(newer));
    const change = { id: "one", siteUrl: "https://one.example", username: "wp-admin" };
    await expect(h.client.saveWordPressInstance(change)).rejects.toThrow(CHANGED);
    expect(h.sites()).toEqual([newer]);
  });

  const ALL: typeof NAMED = [
    ...NAMED,
    ["for local development, at its address", (h) => h.client.persistLocalDevWordPressInstanceUnvalidated(LOCAL)],
    ["by its connection", (h) => h.client.saveWordPressInstanceFromNangoConnection(CONNECTION)],
  ];
  describe.each([
    ["names", { connectionId: "one" }],
    ["has as its id", { id: "one", connectionId: undefined }],
    ["has as its id, with spaces around it", { id: " one ", connectionId: undefined }],
  ])("a connection that another entry %s", (_how, other) => {
    it.each(ALL)("is refused before anything is asked or stored, %s", async (_way, save) => {
      const own = site("own", { siteUrl: LOCAL.siteUrl, connectionId: "one" });
      const before = [own, { ...UNFINISHED, ...other }];
      const h = setup(...before);
      await expect(save(h, "own")).rejects.toThrow(SHARED);
      expect(h.sites()).toEqual(before);
      h.expectNothingAsked();
    });

    it.each(ALL)("by then is refused, %s", async (_way, save) => {
      const own = site("own", { siteUrl: LOCAL.siteUrl, connectionId: "one" });
      const h = setup(own);
      const now = [own, { ...UNFINISHED, ...other }];
      h.afterTheFirstLook(() => h.store(...now));
      await expect(save(h, "own")).rejects.toThrow(SHARED);
      expect(h.sites()).toEqual(now);
      expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    });
  });

  it.each(NAMED)("a save that names an id %s and is refused writes nothing, whatever is stored", async (_way, save) => {
    for (const instances of [{ one: site("one") }, "one", undefined, [site("two")]]) {
      const h = setup();
      const stored = { loggingEnabled: true, instances } as Row;
      h.setRow(stored);
      await expect(save(h, "one")).rejects.toThrow(REMOVED);
      expect(h.row()).toBe(stored);
    }
  });

  it("an entry without an id has no connection, so it is never the site that is connected", async () => {
    const entry = (more: object) => ({ ...UNFINISHED, siteUrl: "https://other.example", ...more });
    const now = [entry({ id: "", connectionId: "one" }), entry({ id: undefined, connectionId: "one" }), entry({ id: "  " })];
    for (const first of [[], now.slice(0, 1), now]) {
      const h = setup(...first);
      h.whileTheSiteIsAsked(() => h.store(...now));
      const saved = await h.client.saveWordPressInstanceFromNangoConnection(CONNECTION);
      expect(saved).toMatchObject(CONNECTION);
      expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(h.sites()).toEqual([saved, ...now]);
    }
  });

  it("connecting a site changes the site that has this connection as its id", async () => {
    const h = setup(site("two"), site("one", { connectionId: undefined, blogConnectorId: "a-blog" }));
    // Spaces around a connection do not make it another one.
    const connection = { ...CONNECTION, providerConfigKey: " cinatra-wordpress ", connectionId: " one " };
    const saved = await h.client.saveWordPressInstanceFromNangoConnection(connection);
    expect(saved).toMatchObject({ ...CONNECTION, id: "one", name: "Example site", blogConnectorId: "a-blog" });
    expect(h.sites()).toEqual([site("two"), saved]);
    expect(h.nango.getNangoCredentials.mock.calls.map((call: unknown[]) => call.slice(0, 2))).toEqual([["cinatra-wordpress", "one"]]);
  });

  it("the same connection id under another provider is another connection", async () => {
    const older = site("older", { connectionId: "one", providerConfigKey: "older-provider" });
    const h = setup(older);
    const saved = await h.client.saveWordPressInstanceFromNangoConnection(CONNECTION);
    expect(saved.id).not.toBe("older");
    expect(h.sites()).toEqual([saved, older]);
  });

  it.each([
    ["another site has it", [site("two", { connectionId: "one" })]],
    ["its site is removed", []],
  ])("connecting a site is refused when %s by then", async (_what, now) => {
    const h = setup(site("one"));
    h.whileTheSiteIsAsked(() => h.store(...now));
    await expect(h.client.saveWordPressInstanceFromNangoConnection(CONNECTION)).rejects.toThrow(CHANGED);
    expect(h.sites()).toEqual(now);
  });

  it.each<[string, (h: Setup) => Promise<unknown>]>([
    ["by its password", (h) => h.client.saveWordPressInstance({ ...LOGIN, siteUrl: "https://new.example" })],
    ["by its connection", (h) => h.client.saveWordPressInstanceFromNangoConnection({ ...CONNECTION, siteUrl: "https://new.example", connectionId: "new" })],
  ])("adding a site %s keeps what is stored during the save", async (_way, save) => {
    const h = setup(site("one"));
    const now = [site("two"), null, site("one"), UNFINISHED];
    h.whileTheSiteIsAsked(() => {
      h.store(...now);
      h.row().loggingEnabled = false;
    });
    const saved = await save(h);
    expect(h.row()).toEqual({ loggingEnabled: false, instances: [saved, ...now] });
  });

  it("a new site takes the place of a complete one at its address only", async () => {
    const h = setup(site("two", { siteUrl: LOCAL.siteUrl }), UNFINISHED);
    const saved = await h.client.saveWordPressInstanceFromNangoConnection({ ...CONNECTION, siteUrl: LOCAL.siteUrl });
    expect(h.sites()).toEqual([saved, UNFINISHED]);
    h.store(UNFINISHED);
    const local = await h.client.persistLocalDevWordPressInstanceUnvalidated(LOCAL);
    expect(h.sites()).toEqual([local, UNFINISHED]);
  });

  it("a host that cannot change one setting gets an error before anything is asked or stored", async () => {
    for (const [, save] of ALL) {
      const h = setup(site("one"));
      Object.assign(h.impl, { update: undefined });
      await expect(save(h, "one")).rejects.toThrow("cannot change one setting");
      expect(h.sites()).toEqual([site("one")]);
      h.expectNothingAsked();
    }
  });
});
