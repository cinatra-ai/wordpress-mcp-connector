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
import { ensureWordPressAppPasswordReconciled, firstWireWordPressInstance, type WordPressDevSetupDeps } from "../dev-setup";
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

describe("saving the site of a connection in the list as it is stored at that moment", () => {
  type Row = { loggingEnabled?: boolean; instances: unknown };
  const site = (id: string, more: Record<string, unknown> = {}) => ({
    ...INSTANCE,
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    providerConfigKey: "cinatra-wordpress",
    connectionId: `connection-${id}`,
    ...more,
  });
  /** A site that is not complete: it is not listed, and it stays on the row as it is. */
  const UNFINISHED = { id: "unfinished", siteUrl: "https://unfinished.example" };
  const CHANGED = "The WordPress site was not saved, because it was changed in the meantime. Try again.";
  const ONE = { siteUrl: "https://newer.example", providerConfigKey: "cinatra-wordpress", connectionId: "connection-one" };
  const NAMED = { ...ONE, name: "Example site", applicationPassword: "app-pass-1" };

  function setup(...instances: unknown[]) {
    const config = buildConfigStore(structuredClone({ wordpress: { loggingEnabled: true, instances } }));
    let meanwhile: (() => void) | undefined;
    const nango = buildNango();
    fetchMock.mockImplementation(async (url: string | URL) => {
      meanwhile?.();
      return jsonResponse(decodeURIComponent(String(url)).includes("/settings") ? { title: "Example site" } : { name: "Example user" });
    });
    /** What this process read earlier: a plain read answers it, a change works on what is stored. */
    const impl = { ...config.impl, read: () => ({ loggingEnabled: true, instances: [site("earlier")] }) };
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": impl,
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    /** A copy is stored, so a change of the stored objects themselves shows against what a case expects. */
    const setRow = (next: Row) => {
      const stored = structuredClone(next);
      config.store.wordpress = stored;
      return stored;
    };
    const client = createWordPressClient(ctx);
    return {
      client,
      impl,
      nango,
      row: () => config.store.wordpress as Row,
      setRow,
      save: (more: Partial<typeof ONE> & { orgId?: string; runBy?: string } = {}) =>
        client.saveWordPressInstanceFromNangoConnection({ ...ONE, ...more }),
      whileTheSiteIsAsked: (change: () => void) => {
        meanwhile = change;
      },
    };
  }

  it("changes the site of the connection at its place and keeps what is beside it", async () => {
    const h = setup(site("two"), null, site("one"), UNFINISHED);
    const saved = await h.save();
    expect(saved).toMatchObject({ ...NAMED, id: "one" });
    expect(h.row()).toEqual({ loggingEnabled: true, instances: [site("two"), null, saved, UNFINISHED] });
  });

  it("a new site keeps what is stored during the save, except a site at the same address", async () => {
    const h = setup(site("three"));
    h.whileTheSiteIsAsked(() =>
      h.setRow({ loggingEnabled: false, instances: [site("two"), null, site("three", { siteUrl: `${ONE.siteUrl}/` }), UNFINISHED] }),
    );
    const saved = await h.save({ orgId: "org-3", runBy: "user-3" });
    expect(saved).toMatchObject({ ...NAMED, orgId: "org-3", runBy: "user-3" });
    expect(h.row()).toEqual({ loggingEnabled: false, instances: [saved, site("two"), null, UNFINISHED] });
  });

  it("is refused when the site of the connection is removed during the save, and writes nothing", async () => {
    const h = setup(site("two"), site("one"));
    let stored: Row | undefined;
    h.whileTheSiteIsAsked(() => {
      stored = h.setRow({ loggingEnabled: true, instances: [site("two")] });
    });
    await expect(h.save()).rejects.toThrow(CHANGED);
    expect(h.row()).toBe(stored);
    expect(stored).toEqual({ loggingEnabled: true, instances: [site("two")] });
  });

  it.each([
    ["the site it had", [site("one")], "https://two.example"],
    ["the site it had, at the same address", [site("one")], ONE.siteUrl],
    ["no site", [], "https://two.example"],
  ])("is refused when another site has the connection by then instead of %s, and writes nothing", async (_what, first, siteUrl) => {
    const h = setup(...first);
    const other = site("two", { siteUrl, connectionId: ONE.connectionId, applicationPassword: "app-pass-2" });
    let stored: Row | undefined;
    h.whileTheSiteIsAsked(() => {
      stored = h.setRow({ loggingEnabled: true, instances: [site("three"), other] });
    });
    await expect(h.save()).rejects.toThrow(CHANGED);
    expect(h.row()).toBe(stored);
    expect(stored).toEqual({ loggingEnabled: true, instances: [site("three"), other] });
  });

  const ORDERS: ["before" | "after"][] = [["before"], ["after"]];
  const inOrder = (order: "before" | "after", other: unknown, one: unknown) => (order === "before" ? [other, one] : [one, other]);
  const shared = (more: Record<string, unknown> = {}) => site("two", { connectionId: ONE.connectionId, ...more });

  it.each(ORDERS)("is refused when another site gets the connection too and stands %s the first one, and writes nothing", async (order) => {
    for (const siteUrl of ["https://two.example", ONE.siteUrl, "https://one.example"]) {
      const h = setup(...inOrder(order, site("two", { siteUrl }), site("one")));
      let stored: Row | undefined;
      const instances = inOrder(order, shared({ siteUrl }), site("one"));
      h.whileTheSiteIsAsked(() => {
        stored = h.setRow({ loggingEnabled: true, instances });
      });
      await expect(h.save()).rejects.toThrow(CHANGED);
      expect(h.row()).toBe(stored);
      expect(stored).toEqual({ loggingEnabled: true, instances });
    }
  });

  it.each(ORDERS)("is refused when no site had the connection and two have it by then, the other one %s", async (order) => {
    for (const siteUrl of ["https://two.example", ONE.siteUrl]) {
      const h = setup();
      const instances = inOrder(order, shared({ siteUrl }), site("one", { siteUrl: ONE.siteUrl }));
      h.whileTheSiteIsAsked(() => h.setRow({ loggingEnabled: true, instances }));
      await expect(h.save()).rejects.toThrow(CHANGED);
      expect(h.row()).toEqual({ loggingEnabled: true, instances });
    }
  });

  it.each(ORDERS)("is refused when the site has lost the connection or is not complete by then, another site %s it", async (order) => {
    for (const changed of [site("one", { connectionId: "connection-new" }), site("one", { applicationPassword: "" })]) {
      const h = setup(...inOrder(order, site("two"), site("one")));
      const instances = inOrder(order, site("two"), changed);
      let stored: Row | undefined;
      h.whileTheSiteIsAsked(() => {
        stored = h.setRow({ instances });
      });
      await expect(h.save()).rejects.toThrow(CHANGED);
      expect(h.row()).toBe(stored);
      expect(stored).toEqual({ instances });
    }
  });

  it.each(ORDERS)("a site that stands %s it stays: one at the same address, one with this connection id under another provider, one that is not complete", async (order) => {
    const beside = [
      site("two", { siteUrl: ONE.siteUrl }),
      shared({ providerConfigKey: "another-provider" }),
      shared({ username: "" }),
    ];
    for (const other of beside) {
      const h = setup(...inOrder(order, other, site("one")));
      const saved = await h.save();
      expect(saved).toMatchObject({ ...NAMED, id: "one" });
      expect(h.row().instances).toEqual(inOrder(order, other, saved));
    }
  });

  it.each(ORDERS)("a new site stands in front and takes the place of every entry at its address, the site beside them %s the listed one", async (order) => {
    const h = setup(...inOrder(order, site("two"), site("three", { siteUrl: ONE.siteUrl })), { id: "half", siteUrl: ONE.siteUrl });
    const saved = await h.save();
    expect(saved).toMatchObject(NAMED);
    expect(["two", "three", "half"]).not.toContain(saved.id);
    expect(h.row().instances).toEqual([saved, site("two")]);
  });

  it("the row itself keeps its other settings, but no password", async () => {
    for (const instances of [[site("one")], []]) {
      const h = setup();
      const seed = { loggingEnabled: false, another: { field: 1 }, applicationPassword: "app-pass-3", instances };
      h.setRow(seed);
      const saved = await h.save();
      expect(h.row()).toEqual({ loggingEnabled: false, another: { field: 1 }, instances: [saved] });
      expect(h.row()).not.toHaveProperty("applicationPassword");
    }
  });

  it("a connection is its provider and its id", async () => {
    const other = site("one", { providerConfigKey: "another-provider" });
    const h = setup(other);
    const saved = await h.save();
    expect(saved.id).not.toBe("one");
    expect(h.row().instances).toEqual([saved, other]);
    // A stored site without a provider has the one of this connector.
    h.setRow({ instances: [other, site("two", { connectionId: ONE.connectionId, providerConfigKey: undefined })] });
    const found = await h.save();
    expect(found).toMatchObject({ ...NAMED, id: "two" });
    expect(h.row()).toEqual({ instances: [other, found] });
  });

  it("keeps the other fields of the site, and what changed beside it during the save", async () => {
    const one = site("one", { blogConnectorId: "a-blog", orgId: "org-2", runBy: "user-2", another: { field: 1 } });
    const h = setup(site("two"), one);
    h.whileTheSiteIsAsked(() => h.setRow({ loggingEnabled: false, instances: [site("three"), UNFINISHED, one] }));
    const saved = await h.save({ orgId: "org-3", runBy: "user-3" });
    const { username, lastValidatedAt, updatedAt } = saved;
    const next = { ...one, ...NAMED, username, lastValidatedAt, updatedAt };
    expect(h.row()).toEqual({ loggingEnabled: false, instances: [site("three"), UNFINISHED, next] });
  });

  it("is refused when the id, the address or the login of the site changed during the save, and writes nothing; the next save stores it", async () => {
    for (const more of [{ id: "newer" }, { siteUrl: "https://moved.example" }, { username: "newer" }, { applicationPassword: "app-pass-2" }]) {
      const h = setup(site("two"), site("one"));
      const instances = [site("two"), site("one", more)];
      h.whileTheSiteIsAsked(() => h.setRow({ instances }));
      await expect(h.save()).rejects.toThrow(CHANGED);
      expect(h.row()).toEqual({ instances });
      const saved = await h.save();
      expect(saved).toMatchObject({ ...NAMED, id: more.id ?? "one" });
      expect(h.row()).toEqual({ instances: [site("two"), saved] });
    }
  });

  it("is refused when two sites that share the connection change places during the save, and writes nothing", async () => {
    const h = setup(site("one"), shared());
    const instances = [shared(), site("one")];
    h.whileTheSiteIsAsked(() => h.setRow({ instances }));
    await expect(h.save()).rejects.toThrow(CHANGED);
    expect(h.row()).toEqual({ instances });
  });

  it("keeps what else changed in the site during the save, and the order or form of its fields does not count", async () => {
    const one: ReturnType<typeof site> & Record<string, unknown> = site("one", { blogConnectorId: "a-blog", orgId: "org-1", runBy: "user-1", another: 1 });
    const { orgId: _orgId, runBy: _runBy, ...unbound } = one;
    const { another: _another, ...known } = one;
    const withoutProvider = { ...one, providerConfigKey: undefined };
    const kept = [
      { ...one, blogConnectorId: "newer", another: 2 },
      { ...one, orgId: "org-2", runBy: "user-2" },
      unbound,
      known,
      withoutProvider,
      Object.fromEntries(Object.entries(one).reverse()),
      { ...one, name: "Newer", updatedAt: undefined, siteUrl: `${one.siteUrl}/`, username: ` ${one.username} `, connectionId: ` ${one.connectionId} ` },
    ];
    for (const [first, newer] of [...kept.map((newer) => [one, newer]), [withoutProvider, one]]) {
      const h = setup(site("two"), first);
      h.whileTheSiteIsAsked(() => h.setRow({ instances: [site("two"), newer] }));
      const saved = await h.save({ orgId: "org-3", runBy: "user-3" });
      const { username, lastValidatedAt, updatedAt } = saved;
      const binding = newer === unbound ? { orgId: "org-3", runBy: "user-3" } : {};
      expect(saved).toEqual({ ...newer, ...NAMED, username, lastValidatedAt, updatedAt, ...binding });
      expect(h.row()).toEqual({ instances: [site("two"), saved] });
    }
  });

  it("of two saves of one new connection at the same time, the one that comes to be stored second is refused", async () => {
    for (const [first, second] of [[0, 1], [1, 0]]) {
      const h = setup(site("two"));
      const credentials = await h.nango.getNangoCredentials();
      let goOn = () => {};
      const firstIsStored = new Promise<void>((resolve) => {
        goOn = resolve;
      });
      let asked = 0;
      h.nango.getNangoCredentials.mockImplementation(async () => {
        if (asked++ === second) await firstIsStored;
        return credentials;
      });
      const saves = [h.save(), h.save()];
      const saved = await saves[first];
      const stored = h.row();
      expect(asked).toBe(2);
      expect(saved).toMatchObject(NAMED);
      expect(stored).toEqual({ loggingEnabled: true, instances: [saved, site("two")] });
      goOn();
      await expect(saves[second]).rejects.toThrow(CHANGED);
      expect(h.row()).toBe(stored);
      expect(stored).toEqual({ loggingEnabled: true, instances: [saved, site("two")] });
      const again = await h.save();
      expect(again).toMatchObject({ ...NAMED, id: saved.id });
      expect(h.row()).toEqual({ loggingEnabled: true, instances: [again, site("two")] });
    }
  });

  it.each(ORDERS)("two sites that share the connection: the first in the list is saved, the other one %s", async (order) => {
    const h = setup(...inOrder(order, shared(), site("one")));
    const saved = await h.save();
    expect(saved).toMatchObject({ ...NAMED, id: order === "before" ? "two" : "one" });
    expect(h.row().instances).toEqual(order === "before" ? [saved, site("one")] : [saved, shared()]);
  });

  it.each(ORDERS)("the saved id is one listed site after the save, the other site with it %s; the save is refused when that one gets the connection during it", async (order) => {
    const other = site("one", { siteUrl: "https://two.example", connectionId: "connection-two", updatedAt: undefined, another: "other" });
    const half = { ...UNFINISHED, id: "one" };
    const h = setup(half, ...inOrder(order, other, site("one", { another: "one" })));
    const saved = await h.save();
    expect(saved).toMatchObject({ ...NAMED, id: "one", another: "one" });
    expect(h.row().instances).toEqual([half, saved]);
    const instances = [half, ...inOrder(order, { ...other, connectionId: ONE.connectionId }, site("one"))];
    h.setRow({ instances: [half, other, site("one")] });
    h.whileTheSiteIsAsked(() => h.setRow({ instances }));
    await expect(h.save()).rejects.toThrow(CHANGED);
    expect(h.row()).toEqual({ instances });
  });

  it("writes the listed sites beside it in the form in which the list is read, and leaves an entry that is not listed as it is", async () => {
    const odd = { name: " Site two ", siteUrl: "two.example/", connectionId: 5, createdAt: 5, updatedAt: undefined, orgId: 5, runBy: " user-2 ", another: { field: 1 } };
    for (const first of [[site("one")], []]) {
      const h = setup(...first, site("two", odd), { ...UNFINISHED, name: " half ", updatedAt: 5 });
      const saved = await h.save();
      const { updatedAt } = saved;
      const written = site("two", { connectionId: undefined, createdAt: updatedAt, updatedAt, orgId: undefined, runBy: "user-2", another: { field: 1 } });
      expect(h.row().instances).toEqual([saved, written, { ...UNFINISHED, name: " half ", updatedAt: 5 }]);
    }
  });

  it.each(["providerConfigKey", "connectionId"] as const)("compares, reads, stores and removes one form of the %s", async (field) => {
    const blanks = ` ${ONE[field]} `;
    for (const [stored, given] of [[blanks, ONE[field]], [ONE[field], blanks], [blanks, blanks]]) {
      const h = setup(site("one", { [field]: stored }));
      const saved = await h.save({ [field]: given });
      expect(saved).toMatchObject({ ...NAMED, id: "one" });
      expect(h.row().instances).toEqual([saved]);
      expect(h.nango.getNangoCredentials).toHaveBeenCalledWith(ONE.providerConfigKey, ONE.connectionId);
      h.impl.read = () => h.row() as ReturnType<typeof h.impl.read>;
      await h.client.deleteWordPressInstance("one");
      expect(h.nango.deleteNangoConnection).toHaveBeenCalledExactlyOnceWith(ONE.providerConfigKey, ONE.connectionId);
    }
  });

  it.each(["  ", 42, null])("a stored connection id that is %j is none", async (connectionId) => {
    const h = setup(site("two", { connectionId }));
    h.impl.read = () => h.row() as ReturnType<typeof h.impl.read>;
    const read = h.client.readWordPressInstanceById("two");
    expect(read).toMatchObject({ id: "two", siteUrl: "https://two.example" });
    expect(read?.connectionId).toBeUndefined();
    const saved = await h.save({ connectionId: String(connectionId) });
    expect(saved.id).not.toBe("two");
    await h.client.deleteWordPressInstance("two");
    expect(h.nango.deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("an entry that is not complete lends a new site no id, blog connector or binding, and stays", async () => {
    const half = { ...UNFINISHED, connectionId: ONE.connectionId, blogConnectorId: "a-blog", orgId: "org-2", runBy: "user-2" };
    const h = setup(half);
    const saved = await h.save();
    expect(saved.id).not.toBe("unfinished");
    expect([saved.blogConnectorId, saved.orgId, saved.runBy]).toEqual([undefined, undefined, undefined]);
    expect(h.row().instances).toEqual([saved, half]);
  });

  it("a save without credentials in Nango, or on a host without `update`, is refused and writes nothing", async () => {
    const h = setup(site("one"));
    const stored = h.row();
    h.nango.getNangoCredentials.mockResolvedValueOnce(null as never);
    await expect(h.save()).rejects.toThrow("Unable to load the WordPress credentials from Nango.");
    expect(h.row()).toBe(stored);
    expect(fetchMock).not.toHaveBeenCalled();
    Object.assign(h.impl, { update: undefined });
    h.nango.getNangoCredentials.mockClear();
    await expect(h.save()).rejects.toThrow("cannot change one setting");
    expect(h.nango.getNangoCredentials).not.toHaveBeenCalled();
    expect(h.row()).toBe(stored);
    expect(stored).toEqual({ loggingEnabled: true, instances: [site("one")] });
  });
});

describe("saving a site by its id in the list as it is stored at that moment", () => {
  type Row = Record<string, unknown> & { instances: unknown };
  const site = (id: string, more: Record<string, unknown> = {}) => ({
    ...INSTANCE,
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    providerConfigKey: "cinatra-wordpress",
    connectionId: `connection-${id}`,
    ...more,
  });
  const UNFINISHED = { id: "unfinished", siteUrl: "https://unfinished.example", applicationPassword: "app-pass-9" };
  const REMOVED = "The WordPress site was not saved, because it was removed in the meantime.";
  const CHANGED = "The WordPress site was not saved, because it was changed in the meantime. Try again.";
  const NEWER = { siteUrl: "https://newer.example", username: "wp-admin" };
  const PASSWORD = "app-pass-1";
  const NO_PROVIDER = { providerConfigKey: undefined };
  const ANOTHER_PROVIDER = { providerConfigKey: "another-provider" };
  const SAVES: [string, string | undefined][] = [["with a password", PASSWORD], ["without a password", undefined]];

  function setup(...instances: unknown[]) {
    const config = buildConfigStore(structuredClone({ wordpress: { loggingEnabled: true, instances } }));
    let meanwhile: (() => void) | undefined;
    const nango = buildNango();
    fetchMock.mockImplementation(async (url: string | URL) => {
      meanwhile?.();
      return jsonResponse(decodeURIComponent(String(url)).includes("/settings") ? { title: "Example site" } : { name: "Example user" });
    });
    /** What this process read earlier: a plain read answers it, a change works on what is stored. */
    const impl = { ...config.impl, read: () => ({ loggingEnabled: true, instances: [site("one")] }) as unknown };
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": impl,
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    /** A copy is stored, so a change of the stored objects themselves shows against what a case expects. */
    const setRow = (next: Row) => {
      const stored = structuredClone(next);
      config.store.wordpress = stored;
      return stored;
    };
    const client = createWordPressClient(ctx);
    return {
      client,
      impl,
      nango,
      row: () => config.store.wordpress as Row,
      setRow,
      save: (id?: string, applicationPassword?: string, more: { blogConnectorId?: string; orgId?: string; runBy?: string } = {}) =>
        client.saveWordPressInstance({ ...NEWER, ...more, id, applicationPassword }),
      whileTheSiteIsAsked: (change: () => void) => {
        meanwhile = change;
      },
    };
  }

  it.each(SAVES)("a save %s that names an id is refused when the list does not have it, and writes nothing", async (_way, password) => {
    const rows = [
      [site("two"), null, "text"],
      [site("two"), { ...UNFINISHED, id: "one" }],
      [site("two"), site("one", { applicationPassword: " " })],
      { one: site("one") },
      undefined,
    ];
    for (const instances of rows) {
      const h = setup();
      const stored = h.setRow({ another: { field: 1 }, instances });
      await expect(h.save("one", password)).rejects.toThrow(REMOVED);
      expect(h.row()).toBe(stored);
      expect(stored).toEqual({ another: { field: 1 }, instances });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(h.nango.getNangoCredentials).not.toHaveBeenCalled();
      expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    }
  });

  it.each(SAVES)("a save %s changes the site it names and keeps the others, in every order", async (_way, password) => {
    const beside = [
      site("two", { siteUrl: NEWER.siteUrl }),
      { ...UNFINISHED, id: "one" },
      null,
    ];
    for (const other of beside) {
      for (const swap of [false, true]) {
        const h = setup(...(swap ? [site("one"), other] : [other, site("one")]));
        const saved = await h.save("one", password);
        expect(saved).toMatchObject({ ...NEWER, id: "one", name: "Example site", applicationPassword: PASSWORD, connectionId: "connection-one" });
        expect(h.row()).toEqual({ loggingEnabled: true, instances: swap ? [saved, other] : [other, saved] });
      }
    }
  });

  it.each(SAVES)("a save %s is refused when the site is removed or not complete before it is stored, and writes nothing", async (_way, password) => {
    for (const instances of [
      [site("two")],
      [site("two"), site("one", { username: "" })],
      // Only its name is missing, so it is not listed any more, with the same address and login.
      [site("two"), site("one", { name: "" })],
      [{ ...UNFINISHED, id: "one", applicationPassword: PASSWORD }],
    ]) {
      const h = setup(site("two"), site("one"));
      let stored: Row | undefined;
      h.whileTheSiteIsAsked(() => {
        stored = h.setRow({ instances });
      });
      await expect(h.save("one", password)).rejects.toThrow(CHANGED);
      expect(h.row()).toBe(stored);
      expect(stored).toEqual({ instances });
      expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    }
  });

  it.each(SAVES)("a save %s is refused when the address or the login of the site changed before it is stored; the next save stores it", async (_way, password) => {
    for (const more of [{ siteUrl: "https://moved.example" }, { username: "newer" }, { applicationPassword: "app-pass-2" }]) {
      const h = setup(site("two"), site("one"));
      const instances = [site("two"), site("one", more)];
      h.whileTheSiteIsAsked(() => h.setRow({ instances }));
      await expect(h.save("one", password)).rejects.toThrow(CHANGED);
      expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
      expect(h.row()).toEqual({ instances });
      const saved = await h.save("one", password);
      expect(saved).toMatchObject({ ...NEWER, id: "one", applicationPassword: password ?? more.applicationPassword ?? PASSWORD });
      expect(h.row()).toEqual({ instances: [site("two"), saved] });
    }
  });

  it("a save is refused when the login of the site changes at the moment in which it is stored", async () => {
    const h = setup(site("two"), site("one"));
    const instances = [site("two"), site("one", { username: "newer" })];
    const { update } = h.impl;
    h.impl.update = (key, change) => {
      // A look ends here with its error. For a save the row changes after this first run, so the change runs again.
      change(structuredClone(h.row()));
      h.setRow({ instances });
      update(key, change);
    };
    await expect(h.save("one", PASSWORD)).rejects.toThrow(CHANGED);
    expect(h.row()).toEqual({ instances });
    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
  });

  it.each(SAVES)("a save %s keeps what else changed in the site before it is stored, and the order or form of its fields does not count", async (_way, password) => {
    const one: ReturnType<typeof site> & Record<string, unknown> = site("one", { blogConnectorId: "a-blog", orgId: "org-1", runBy: "user-1", another: 1 });
    const { another: _another, ...known } = one;
    const { orgId: _orgId, runBy: _runBy, ...unbound } = one;
    const withoutProvider = { ...one, providerConfigKey: undefined };
    const kept = [
      { ...one, blogConnectorId: "newer", another: 2, connectionId: "newer", createdAt: "2026-02-02T00:00:00.000Z" },
      { ...one, providerConfigKey: "another-provider" },
      { ...one, orgId: "org-2", runBy: "user-2" },
      unbound,
      known,
      withoutProvider,
      Object.fromEntries(Object.entries(one).reverse()),
      { ...one, name: "Newer", updatedAt: undefined, siteUrl: `${one.siteUrl}/`, username: ` ${one.username} ` },
    ];
    for (const [first, newer] of [...kept.map((newer) => [one, newer]), [withoutProvider, one]]) {
      const h = setup(site("two"), first);
      h.whileTheSiteIsAsked(() => h.setRow({ instances: [site("two"), newer] }));
      const saved = await h.save("one", password);
      const { lastValidatedAt, updatedAt } = saved;
      expect(saved).toEqual({ ...newer, providerConfigKey: newer.providerConfigKey ?? "cinatra-wordpress", ...NEWER, name: "Example site", lastValidatedAt, updatedAt });
      expect(h.row()).toEqual({ instances: [site("two"), saved] });
      const { connectionId, providerConfigKey } = saved;
      expect(h.nango.importNangoConnection).toHaveBeenCalledWith(expect.objectContaining({ connectionId, providerConfigKey }));
    }
  });

  it("changing a site keeps its other fields, and what changed beside it during the save", async () => {
    const one = site("one", { blogConnectorId: "a-blog", orgId: "org-2", runBy: "user-2", another: { field: 1 } });
    const h = setup(site("two"), one);
    h.whileTheSiteIsAsked(() => h.setRow({ loggingEnabled: false, another: 1, instances: [site("three"), one, UNFINISHED] }));
    const saved = await h.save("one");
    const { lastValidatedAt, updatedAt } = saved;
    const next = { ...one, ...NEWER, name: "Example site", lastValidatedAt, updatedAt };
    expect(h.row()).toEqual({ loggingEnabled: false, another: 1, instances: [site("three"), next, UNFINISHED] });
    h.whileTheSiteIsAsked(() => {});
    expect(await h.save("one", undefined, { blogConnectorId: " ", orgId: "org-3" })).toMatchObject({ blogConnectorId: undefined, orgId: "org-2", runBy: "user-2" });
    expect(await h.save("one", undefined, { orgId: "org-3", runBy: "user-3" })).toMatchObject({ orgId: "org-3", runBy: "user-3" });
  });

  it("the saved id is one listed site after the save, in every order; the save is refused when these sites change during it", async () => {
    const half = { ...UNFINISHED, id: "one" };
    const other = site("one", { siteUrl: "https://two.example", connectionId: "connection-other", applicationPassword: "app-pass-2", updatedAt: undefined });
    for (const both of [[other, site("one")], [site("one"), other]]) {
      const h = setup(half, ...both, site("two"));
      const saved = await h.save("one");
      const [{ connectionId, applicationPassword }] = both;
      expect(saved).toMatchObject({ ...NEWER, connectionId, applicationPassword });
      expect(h.nango.importNangoConnection).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ connectionId, credentials: { type: "BASIC", username: NEWER.username, password: applicationPassword } }),
      );
      expect(h.row().instances).toEqual([half, saved, site("two")]);
      const [first, second] = both;
      for (const [before, during] of [
        [both, [second, first]],
        [both, [first]],
        [[first], both],
        [both, [first, { ...second, username: "newer" }]],
      ]) {
        h.setRow({ instances: before });
        h.whileTheSiteIsAsked(() => h.setRow({ instances: during }));
        await expect(h.save("one")).rejects.toThrow(CHANGED);
        expect(h.row()).toEqual({ instances: during });
      }
      expect(h.nango.importNangoConnection).toHaveBeenCalledTimes(1);
    }
  });

  it("writes the listed sites beside it in the form in which the list is read, and no other entry", async () => {
    const odd = { name: " Site two ", siteUrl: "two.example/", connectionId: 5, createdAt: 5, updatedAt: undefined, orgId: 5, runBy: " user-2 ", another: { field: 1 } };
    const half = { ...UNFINISHED, name: " half ", updatedAt: 5 };
    for (const id of ["one", undefined]) {
      const h = setup(...(id ? [site("one")] : []), site("two", odd), half);
      const saved = await h.save(id, PASSWORD);
      const { updatedAt } = saved;
      const written = site("two", { connectionId: undefined, createdAt: updatedAt, updatedAt, orgId: undefined, runBy: "user-2", another: { field: 1 } });
      expect(h.row().instances).toEqual([saved, written, half]);
    }
  });

  const TAKEN = "The WordPress site was not saved, because another site in the list has its connection.";
  /** A site with the connection that it has, or gets from its id. */
  const CONNECTIONS = [
    [site("one"), "connection-one"],
    [site("one", { connectionId: undefined }), "one"],
  ] as const;

  it.each(SAVES)("a save %s is refused when another listed site has the connection that the site has or would get, in every order", async (_way, password) => {
    for (const [provider, itsProvider] of [[{}, {}], [NO_PROVIDER, {}], [{}, NO_PROVIDER], [NO_PROVIDER, NO_PROVIDER], [ANOTHER_PROVIDER, ANOTHER_PROVIDER]]) {
      for (const [one, connectionId] of CONNECTIONS) {
        const named = { ...one, ...itsProvider };
        const other = site("two", { connectionId, ...provider });
        for (const instances of [[named, other], [other, named]]) {
          const h = setup(...instances);
          await expect(h.save(named.id, password)).rejects.toThrow(TAKEN);
          expect(h.row()).toEqual({ loggingEnabled: true, instances });
          expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
        }
      }
    }
  });

  it.each(SAVES)("a save %s is refused when another site gets the connection that the site has or would get before it is stored", async (_way, password) => {
    for (const [named, connectionId] of CONNECTIONS) {
      const h = setup(site("two"), named);
      const instances = [site("two", { connectionId }), named];
      h.whileTheSiteIsAsked(() => h.setRow({ instances }));
      await expect(h.save(named.id, password)).rejects.toThrow(TAKEN);
      expect(h.row()).toEqual({ instances });
      expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    }
  });

  it.each([" one", "one ", "  "])("a stored site with the id %j is not complete: no read lists it, nothing finds it, and a save leaves it", async (id) => {
    const padded = site("one", { id });
    const h = setup(padded, site("two"));
    h.impl.read = () => h.row() as ReturnType<typeof h.impl.read>;
    const instances = [padded, site("two")];
    expect(h.client.getWordPressAPISettings().instances).toEqual([site("two")]);
    expect(await h.client.listWordPressInstances()).toEqual([site("two")]);
    expect(h.client.readWordPressInstanceById(id)).toBeNull();
    expect(() => h.client.setWordPressInstanceBlogConnector(id, "a-blog")).toThrow("not found");
    for (const password of [PASSWORD, undefined]) await expect(h.save(id, password)).rejects.toThrow(REMOVED);
    const local = { siteUrl: "http://localhost:8080", username: "admin", applicationPassword: PASSWORD };
    await expect(h.client.persistLocalDevWordPressInstanceUnvalidated({ ...local, id })).rejects.toThrow(REMOVED);
    expect(h.row()).toEqual({ loggingEnabled: true, instances });
    expect(fetchMock).not.toHaveBeenCalled();
    // A site that is added gets an id of its own, also at the connection of this one.
    const added = await h.client.saveWordPressInstanceFromNangoConnection({ siteUrl: NEWER.siteUrl, providerConfigKey: "cinatra-wordpress", connectionId: "connection-one" });
    expect(added.id).not.toContain(id.trim() || " ");
    expect(h.row().instances).toEqual([added, ...instances]);
    await h.client.deleteWordPressInstance(id);
    expect(h.nango.deleteNangoConnection).not.toHaveBeenCalled();
    expect(h.client.getWordPressAPISettings().instances).toEqual([added, site("two")]);
  });

  it("a save without a password never takes the one of a site whose id differs in the blanks at its ends", async () => {
    const padded = site("one", { id: " one ", siteUrl: "https://padded.example", applicationPassword: "app-pass-9" });
    const named = site("one", { applicationPassword: "app-pass-2" });
    for (const instances of [[padded, named], [named, padded]]) {
      fetchMock.mockClear();
      const h = setup(...instances);
      const saved = await h.save("one");
      expect(saved).toMatchObject({ ...NEWER, id: "one", connectionId: "connection-one", applicationPassword: "app-pass-2" });
      expect(h.row().instances).toEqual(instances.map((instance) => (instance === named ? saved : padded)));
      const asked = JSON.stringify(fetchMock.mock.calls);
      expect(asked).toContain(Buffer.from(`${NEWER.username}:app-pass-2`).toString("base64"));
      expect(asked).not.toContain(Buffer.from(`${NEWER.username}:app-pass-9`).toString("base64"));
      expect(h.nango.importNangoConnection).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ connectionId: "connection-one", credentials: { type: "BASIC", username: NEWER.username, password: "app-pass-2" } }),
      );
    }
    fetchMock.mockClear();
    const h = setup(padded);
    await expect(h.save("one")).rejects.toThrow(REMOVED);
    expect(h.row()).toEqual({ loggingEnabled: true, instances: [padded] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([" one", "one ", "  "])("the id %j that is given names no other listed site", async (id) => {
    const instances = [site("one", { siteUrl: "http://localhost:8080" })];
    const h = setup(...instances);
    h.impl.read = () => h.row() as ReturnType<typeof h.impl.read>;
    expect(h.client.readWordPressInstanceById(id)).toBeNull();
    for (const password of [PASSWORD, undefined]) await expect(h.save(id, password)).rejects.toThrow(REMOVED);
    const local = { siteUrl: "http://localhost:8080", username: "admin", applicationPassword: PASSWORD };
    await expect(h.client.persistLocalDevWordPressInstanceUnvalidated({ ...local, id })).rejects.toThrow(REMOVED);
    expect(() => h.client.setWordPressInstanceBlogConnector(id, "a-blog")).toThrow("not found");
    await h.client.deleteWordPressInstance(id);
    expect(h.row()).toEqual({ loggingEnabled: true, instances });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    expect(h.nango.deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("only a listed site with this connection and provider keeps it from another one", async () => {
    const rows = [
      [{}, site("two", { connectionId: "one", ...ANOTHER_PROVIDER })],
      [ANOTHER_PROVIDER, site("two", { connectionId: "one" })],
      [ANOTHER_PROVIDER, site("two", { connectionId: "one", ...NO_PROVIDER })],
      [{}, { ...UNFINISHED, connectionId: "one" }],
      [{}, site("one", { siteUrl: "https://two.example", connectionId: "one" })],
    ] as const;
    for (const [itsProvider, other] of rows) {
      for (const connectionId of [undefined, "one"]) {
        const h = setup(site("one", { connectionId, ...itsProvider }), other);
        const saved = await h.save("one");
        expect(saved).toMatchObject({ ...NEWER, id: "one", connectionId: "one" });
        expect(h.row().instances).toEqual("id" in other && other.id === "one" ? [saved] : [saved, other]);
      }
    }
  });

  it("a site that is stored without a connection gets its own id as the connection", async () => {
    const h = setup(site("one", { connectionId: undefined }));
    expect(await h.save("one")).toMatchObject({ id: "one", connectionId: "one" });
    expect(h.row().instances).toMatchObject([{ id: "one", connectionId: "one" }]);
    expect(h.nango.importNangoConnection).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "one" }));
  });

  it("the development check of a site asks the provider and the connection that the site has when it is stored", async () => {
    const h = setup(site("one"));
    h.whileTheSiteIsAsked(() => h.setRow({ instances: [site("one", { connectionId: "newer", ...ANOTHER_PROVIDER })] }));
    h.nango.getNangoCredentials.mockImplementation((async (providerConfigKey: string, connectionId: string) => {
      const imports = h.nango.importNangoConnection.mock.calls as unknown as [Record<string, unknown>][];
      return imports.find(([input]) => input.providerConfigKey === providerConfigKey && input.connectionId === connectionId)?.[0].credentials ?? null;
    }) as never);
    const outcome = await ensureWordPressAppPasswordReconciled(
      {
        wp: {
          readInstanceById: h.client.readWordPressInstanceById,
          devInvalidateProbeCache: vi.fn(),
          devSaveInstance: h.client.saveWordPressInstance,
        },
        nango: h.nango,
      } as unknown as WordPressDevSetupDeps,
      { instanceId: "one", siteUrl: "https://one.example", username: "wp-admin", providerConfigKey: "cinatra-wordpress", connectionId: "connection-one" },
    );
    expect(outcome).toMatchObject({ working: true, rotated: false });
    const used = { providerConfigKey: "another-provider", connectionId: "newer" };
    expect(h.nango.importNangoConnection).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(used));
    expect(h.nango.getNangoCredentials).toHaveBeenLastCalledWith("another-provider", "newer", { forceRefresh: true });
    expect(h.row().instances).toMatchObject([{ id: "one", ...used }]);
  });

  it("writes the known fields of the site in the form in which the list is read", async () => {
    const odd = { id: 42, providerConfigKey: " cinatra-wordpress ", connectionId: 42, createdAt: 5, blogConnectorId: 5, orgId: 5, runBy: " user-1 ", another: 5 };
    const h = setup(site("one", odd));
    const saved = await h.save("42");
    const { updatedAt } = saved;
    expect(saved).toEqual({
      ...NEWER, id: "42", name: "Example site", applicationPassword: PASSWORD, providerConfigKey: "cinatra-wordpress",
      connectionId: "42", lastValidatedAt: updatedAt, createdAt: updatedAt, updatedAt, runBy: "user-1", another: 5,
    });
    expect(h.row().instances).toEqual([saved]);
  });

  it("only a save without an id adds a site, in front of what is stored during the save", async () => {
    const added = new Set(["", "one", "two", "three", UNFINISHED.id]);
    for (const id of [undefined, ""]) {
      const h = setup(site("one"));
      const instances = [site("two"), null, site("one"), UNFINISHED, site("three", { siteUrl: NEWER.siteUrl })];
      h.whileTheSiteIsAsked(() => h.setRow({ loggingEnabled: false, instances }));
      const saved = await h.save(id, PASSWORD);
      expect(saved).toMatchObject({ ...NEWER, name: "Example site", applicationPassword: PASSWORD, id: expect.any(String), connectionId: saved.id });
      // The new id has no blanks and is no stored one, and another one each time.
      expect(saved.id).toMatch(/^\S+$/);
      expect(added).not.toContain(saved.id);
      added.add(saved.id);
      expect(h.row()).toEqual({ loggingEnabled: false, instances: [saved, ...instances] });
      const stored = h.row();
      await expect(h.save(id)).rejects.toThrow("Enter an application password to continue.");
      expect(h.row()).toBe(stored);
      expect(stored).toEqual({ loggingEnabled: false, instances: [saved, ...instances] });
    }
  });

  it("a host that cannot change one setting gets an error before anything is asked or stored", async () => {
    for (const id of ["one", undefined]) {
      const h = setup(site("one"));
      const stored = h.row();
      Object.assign(h.impl, { update: undefined });
      await expect(h.save(id, PASSWORD)).rejects.toThrow("cannot change one setting");
      expect(h.row()).toBe(stored);
      expect(stored).toEqual({ loggingEnabled: true, instances: [site("one")] });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(h.nango.getNangoCredentials).not.toHaveBeenCalled();
      expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    }
  });

  it.each([1, 2])("the development setup adds its checked site when try %s succeeds", async (tries) => {
    const h = setup(site("two"));
    for (let failed = 1; failed < tries; failed++) fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 401 }));
    h.nango.getNangoCredentials.mockResolvedValue({ username: "admin", password: PASSWORD } as never);
    const unvalidated = vi.fn();
    const saveInstance = vi.fn(h.client.saveWordPressInstance);
    const outcome = await firstWireWordPressInstance(
      {
        wp: { devSaveInstance: saveInstance, devPersistLocalInstanceUnvalidated: unvalidated, devInvalidateProbeCache: vi.fn() },
        nango: h.nango,
        helpers: { dockerExecCapture: () => ({ code: 0, out: `${PASSWORD}\n` }) },
        log: vi.fn(),
      } as unknown as WordPressDevSetupDeps,
      { maxAttempts: 3, sleep: async () => {} },
    );
    const [added, ...others] = h.row().instances as { id: string }[];
    expect(added).toMatchObject({ siteUrl: "http://localhost:8080", name: "Example site", connectionId: added.id });
    expect(others).toEqual([site("two")]);
    expect(outcome).toMatchObject({ ok: true, instanceId: added.id, reconcile: { working: true } });
    expect(h.nango.getNangoCredentials).toHaveBeenLastCalledWith("cinatra-wordpress", added.id, { forceRefresh: true });
    expect(saveInstance).toHaveBeenCalledTimes(tries);
    expect(unvalidated).not.toHaveBeenCalled();
  });
});

describe("the local-development save in the list as it is stored at that moment", () => {
  const LOCAL = { siteUrl: "http://localhost:8080", username: "admin", applicationPassword: "app-pass-3" };
  const stored = (id: string, more: Record<string, unknown> = {}) => ({
    ...INSTANCE,
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    providerConfigKey: "cinatra-wordpress",
    connectionId: `connection-${id}`,
    ...more,
  });
  const HALF = { id: "half", siteUrl: "https://half.example", another: 1 };
  const REST = { loggingEnabled: false, another: { field: 1 } };

  /** The plain read answers a list without sites; what is stored is only seen by a change. */
  function setup(instances: unknown) {
    const config = buildConfigStore(structuredClone({ wordpress: { ...REST, instances } }));
    const nango = buildNango();
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": { ...config.impl, read: () => ({ instances: [] }) as unknown },
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const client = createWordPressClient(ctx);
    return {
      client,
      nango,
      row: () => config.store.wordpress,
      save: (more: { id?: string; name?: string } = {}) => client.persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, ...more }),
    };
  }

  it.each([undefined, ""])("a save with the id %j adds a site in front and takes the place of every entry at its address", async (id) => {
    const atTheAddress = { ...HALF, siteUrl: LOCAL.siteUrl };
    const h = setup([atTheAddress, stored("two"), null, atTheAddress, HALF, atTheAddress]);
    const saved = await h.save({ id });
    const { id: added, updatedAt } = saved;
    expect(added).toMatch(/^\S+$/);
    expect(["two", HALF.id]).not.toContain(added);
    const next = { ...LOCAL, name: LOCAL.siteUrl, id: added, connectionId: added, providerConfigKey: "cinatra-wordpress", createdAt: updatedAt, updatedAt };
    expect(saved).toEqual(next);
    expect(h.row()).toEqual({ ...REST, instances: [next, stored("two"), null, HALF] });
  });

  it("changes the first site at the address at its place and keeps its other fields and the others, in every order", async () => {
    const more = { siteUrl: `${LOCAL.siteUrl}/`, blogConnectorId: "a-blog", orgId: "org-1", runBy: "user-1", another: 1, lastValidatedAt: "2026-01-02T00:00:00.000Z", providerConfigKey: "another-provider" };
    const one = stored("one", more);
    const three = stored("three", LOCAL);
    for (const [first, second] of [[one, three], [three, one]]) {
      const unlisted = { ...HALF, siteUrl: LOCAL.siteUrl };
      const h = setup([unlisted, stored("two"), first, HALF, second]);
      const saved = await h.save();
      expect(saved).toEqual({ ...first, ...LOCAL, lastValidatedAt: undefined, updatedAt: saved.updatedAt });
      expect(saved.updatedAt).not.toBe(first.updatedAt);
      expect(h.row()).toEqual({ ...REST, instances: [unlisted, stored("two"), saved, HALF, { ...second, siteUrl: LOCAL.siteUrl }] });
      expect(h.nango.importNangoConnection).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          providerConfigKey: first.providerConfigKey,
          connectionId: first.connectionId,
          credentials: { type: "BASIC", username: LOCAL.username, password: LOCAL.applicationPassword },
        }),
      );
    }
  });

  it("is refused when another listed site has the connection that the site has or would get, in every order", async () => {
    for (const [named, own, connectionId] of [["one", "connection-one", "connection-one"], ["one", undefined, "one"]] as const) {
      const site = stored(named, { siteUrl: LOCAL.siteUrl, connectionId: own });
      const others = [stored("two", { connectionId }), stored("two", { connectionId, providerConfigKey: undefined })];
      // Two sites at the address: either one is refused.
      if (own) others.push(stored("two", { connectionId, siteUrl: LOCAL.siteUrl }));
      for (const other of others) {
        for (const instances of [[site, other], [other, site]]) {
          for (const id of [named, undefined]) {
            const h = setup(instances);
            await expect(h.save({ id })).rejects.toThrow("The WordPress site was not saved, because another site in the list has its connection.");
            expect(h.row()).toEqual({ ...REST, instances });
            expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
          }
        }
      }
    }
  });

  it("a stored site at the address whose id has blanks at its ends is not changed: a new site takes its place", async () => {
    const h = setup([stored(" one ", { siteUrl: LOCAL.siteUrl }), stored("two")]);
    const saved = await h.save();
    expect(saved.id).toMatch(/^\S+$/);
    expect(saved).toMatchObject({ ...LOCAL, name: LOCAL.siteUrl, connectionId: saved.id });
    expect(saved.id).not.toBe("one");
    expect(h.row()).toEqual({ ...REST, instances: [saved, stored("two")] });
  });

  it("changes the first site with the id it names, which stays the only listed one with this id, in every order", async () => {
    const one = stored("one", { another: "one" });
    const same = stored("one", { siteUrl: "https://other.example", connectionId: "connection-same", updatedAt: undefined, another: "same" });
    for (const [first, second] of [[one, same], [same, one]]) {
      const h = setup([{ ...HALF, id: "one" }, first, second, stored("two")]);
      const saved = await h.save({ id: "one", name: " Local " });
      const next = { ...first, ...LOCAL, name: "Local", lastValidatedAt: undefined, updatedAt: saved.updatedAt };
      expect(saved).toEqual(next);
      expect(h.row()).toEqual({ ...REST, instances: [{ ...HALF, id: "one" }, next, stored("two")] });
    }
  });

  it("is refused when the list does not have the id it names, and writes nothing", async () => {
    for (const instances of [[stored("two"), null], [{ ...HALF, id: "one" }], { one: stored("one") }, undefined]) {
      const h = setup(instances);
      const row = h.row();
      await expect(h.save({ id: "one" })).rejects.toThrow("The WordPress site was not saved, because it was removed in the meantime.");
      expect(h.row()).toBe(row);
      expect(row).toEqual({ ...REST, instances });
      expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    }
  });

  it("writes the listed sites in the form in which the list is read", async () => {
    const blanks = { username: ` ${INSTANCE.username} `, applicationPassword: ` ${INSTANCE.applicationPassword} `, providerConfigKey: " cinatra-wordpress " };
    const odd = { ...blanks, name: " Site two ", siteUrl: "two.example/", connectionId: 5, createdAt: 5, updatedAt: undefined, blogConnectorId: 5, orgId: 5, runBy: " user-2 ", another: 1 };
    const h = setup([stored("42", { ...odd, id: 42, siteUrl: LOCAL.siteUrl }), stored("two", odd)]);
    const saved = await h.save();
    const { updatedAt } = saved;
    const read = { connectionId: undefined, createdAt: updatedAt, updatedAt, blogConnectorId: undefined, orgId: undefined, runBy: "user-2", another: 1 };
    expect(saved).toEqual({ ...stored("42", { ...LOCAL, ...read }), name: "Site two", connectionId: "42", lastValidatedAt: undefined });
    expect(h.row()).toEqual({ ...REST, instances: [saved, stored("two", read)] });
  });

  it("the development setup adds its site without a check when no try succeeds", async () => {
    const h = setup([stored("two")]);
    fetchMock.mockImplementation(async () => jsonResponse({}, { status: 401 }));
    const checkedSave = vi.fn(h.client.saveWordPressInstance);
    const outcome = await firstWireWordPressInstance(
      {
        wp: { devSaveInstance: checkedSave, devPersistLocalInstanceUnvalidated: h.client.persistLocalDevWordPressInstanceUnvalidated, devInvalidateProbeCache: vi.fn() },
        nango: h.nango,
        helpers: { dockerExecCapture: () => ({ code: 0, out: `${LOCAL.applicationPassword}\n` }) },
        log: vi.fn(),
      } as unknown as WordPressDevSetupDeps,
      { maxAttempts: 2, sleep: async () => {} },
    );
    const [added, ...others] = (h.row() as { instances: { id: string }[] }).instances;
    expect(checkedSave).toHaveBeenCalledTimes(2);
    expect(added).toMatchObject({ siteUrl: LOCAL.siteUrl, connectionId: added.id });
    expect(others).toEqual([stored("two")]);
    expect(outcome).toMatchObject({ ok: true, instanceId: added.id });
  });
});

describe("one setting is changed in the settings as they are stored at that moment", () => {
  const stored = (id: string, more: Record<string, unknown> = {}) => ({
    ...INSTANCE,
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    providerConfigKey: "cinatra-wordpress",
    connectionId: `connection-${id}`,
    ...more,
  });
  const HALF = { id: "one", siteUrl: "https://half.example", another: 1 };

  /** The plain read answers a list without sites; what is stored is only seen by a change. */
  function setup(row: Record<string, unknown>) {
    const config = buildConfigStore(structuredClone({ wordpress: row }));
    const impl = { ...config.impl, read: () => ({ instances: [] }) as unknown };
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": impl,
      "nango-system": buildNango(),
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    return { client: createWordPressClient(ctx), impl, row: () => config.store.wordpress };
  }

  it("the log switch keeps everything else as it is stored, but no password", async () => {
    for (const instances of [[stored("two", { name: " Two " }), null, HALF], { one: 1 }, undefined]) {
      const h = setup({ another: 1, instances, applicationPassword: "app-pass-3" });
      for (const loggingEnabled of [false, true]) {
        await h.client.saveWordPressLoggingSettings(loggingEnabled);
        expect(h.row()).toEqual({ another: 1, instances, loggingEnabled });
        expect(h.row()).not.toHaveProperty("applicationPassword");
      }
    }
  });

  it("the choice of a blog connector changes its site and keeps the rest", () => {
    const h = setup({ another: 1, loggingEnabled: false, applicationPassword: "app-pass-9", instances: [stored("two", { blogConnectorId: "b" }), null, HALF, stored("one", { another: 1 })] });
    for (const [choice, blogConnectorId] of [[" a ", "a"], ["default", undefined], ["c", "c"], ["", undefined]] as const) {
      h.client.setWordPressInstanceBlogConnector("one", choice);
      expect(h.row()).toEqual({
        another: 1,
        loggingEnabled: false,
        instances: [stored("two", { blogConnectorId: "b" }), null, HALF, stored("one", { another: 1, blogConnectorId })],
      });
    }
  });

  it("the choice changes every listed site with the id", () => {
    const [first, second] = [stored("one", { another: 1 }), stored("one", { another: 2, blogConnectorId: "b" })];
    const h = setup({ instances: [first, { ...HALF, id: "one" }, second] });
    h.client.setWordPressInstanceBlogConnector("one", "a");
    expect(h.row()).toEqual({ instances: [{ ...first, blogConnectorId: "a" }, { ...HALF, id: "one" }, { ...second, blogConnectorId: "a" }] });
  });

  it("the choice writes the listed sites in the form in which the list is read", () => {
    const odd = { name: " Site ", siteUrl: "two.example/", connectionId: 5, blogConnectorId: 5, runBy: " user-2 " };
    const read = { name: "Site", siteUrl: "https://two.example", connectionId: undefined, blogConnectorId: undefined, runBy: "user-2" };
    const h = setup({ instances: [stored("two", odd), stored("one", odd)] });
    h.client.setWordPressInstanceBlogConnector("one", "a");
    expect(h.row()).toEqual({ instances: [stored("two", read), stored("one", { ...read, blogConnectorId: "a" })] });
  });

  it("the choice for a site that the list does not have is refused, and writes nothing", () => {
    for (const instances of [[stored("two"), null], [HALF], undefined]) {
      const h = setup({ instances });
      const row = h.row();
      expect(() => h.client.setWordPressInstanceBlogConnector("one", "a")).toThrow('WordPress instance "one" not found.');
      expect(h.row()).toBe(row);
      expect(row).toEqual({ instances });
    }
  });

  it("a host that cannot change one setting gets an error, and nothing is written", async () => {
    const h = setup({ instances: [stored("one")] });
    const row = h.row();
    Object.assign(h.impl, { update: undefined });
    await expect(h.client.saveWordPressLoggingSettings(false)).rejects.toThrow("cannot change one setting");
    expect(() => h.client.setWordPressInstanceBlogConnector("one", "a")).toThrow("cannot change one setting");
    expect(h.row()).toBe(row);
    expect(row).toEqual({ instances: [stored("one")] });
  });
});

describe("removing a site from the list as it is stored at that moment", () => {
  const stored = (id: string, more: Record<string, unknown> = {}) => ({
    ...INSTANCE,
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    providerConfigKey: "cinatra-wordpress",
    connectionId: `connection-${id}`,
    ...more,
  });
  const HALF = { id: "one", siteUrl: "https://half.example", another: 1 };
  const REST = { loggingEnabled: false, another: { field: 1 } };

  /** The plain read answers a list without sites; what is stored is only seen by a change. */
  function setup(instances: unknown) {
    const config = buildConfigStore(structuredClone({ wordpress: { ...REST, instances } }));
    const nango = buildNango();
    const impl = { ...config.impl, read: () => ({ instances: [] }) as unknown };
    const { ctx } = buildCtx({
      "@cinatra-ai/host:connector-config": impl,
      "nango-system": nango,
      "@cinatra-ai/host:instance-connection-gate": buildGate(),
    });
    const client = createWordPressClient(ctx);
    return {
      client,
      impl,
      nango,
      row: () => config.store.wordpress,
      setRow: (next: Record<string, unknown>) => {
        config.store.wordpress = structuredClone(next);
      },
      remove: (id: string) => client.deleteWordPressInstance(id),
      removedConnections: () => nango.deleteNangoConnection.mock.calls as unknown[][],
    };
  }

  it("removes the site and its connection, and keeps the rest of the row as it is stored by then", async () => {
    const h = setup([stored("two"), stored("one")]);
    const instances = [stored("three", { another: 1 }), null, stored("one", { username: "newer" }), HALF, "text"];
    const newer = { loggingEnabled: true, another: { field: 2 }, added: 1 };
    h.nango.deleteNangoConnection.mockImplementationOnce(async () => h.setRow({ ...newer, applicationPassword: "app-pass-9", instances }));
    await h.remove("one");
    // The row itself keeps no password.
    expect(h.row()).toEqual({ ...newer, instances: [stored("three", { another: 1 }), null, HALF, "text"] });
    expect(h.removedConnections()).toEqual([["cinatra-wordpress", "connection-one"]]);
  });

  it("writes the listed sites in the form in which the list is read", async () => {
    const h = setup([stored("one"), stored("two", { name: " Two ", siteUrl: "two.example/", blogConnectorId: 5, runBy: " user-2 ", another: 1 })]);
    await h.remove("one");
    expect(h.row()).toEqual({ ...REST, instances: [stored("two", { name: "Two", blogConnectorId: undefined, runBy: "user-2", another: 1 })] });
  });

  it("an id that the list does not have removes nothing", async () => {
    for (const instances of [[HALF, stored("two")], [stored("two", { connectionId: "one" })]]) {
      for (const id of ["one", ""]) {
        const h = setup(instances);
        await h.remove(id);
        expect(h.row()).toEqual({ ...REST, instances });
        expect(h.removedConnections()).toEqual([]);
      }
    }
  });

  it("keeps a connection that another entry has, in every order", async () => {
    const connectionId = "connection-one";
    const others = [
      stored("two", { connectionId }),
      stored("two", { connectionId, providerConfigKey: undefined }),
      { ...HALF, id: "half", connectionId: ` ${connectionId} ` },
      stored(connectionId, { connectionId: undefined }),
    ];
    for (const other of others) {
      for (const instances of [[stored("one"), other], [other, stored("one")]]) {
        const h = setup(instances);
        await h.remove("one");
        expect(h.row()).toEqual({ ...REST, instances: [other] });
        expect(h.removedConnections()).toEqual([]);
      }
    }
  });

  it("removes a connection when another entry has only its id: under another provider, or as the id of a site that has a connection or is not complete", async () => {
    const connectionId = "connection-one";
    for (const other of [stored("two", { connectionId, providerConfigKey: "another-provider" }), stored(connectionId), { ...HALF, id: connectionId }, stored(connectionId, { connectionId: undefined, providerConfigKey: "another-provider" })]) {
      for (const instances of [[stored("one"), other], [other, stored("one")]]) {
        const h = setup(instances);
        await h.remove("one");
        expect(h.row()).toEqual({ ...REST, instances: [other] });
        expect(h.removedConnections()).toEqual([["cinatra-wordpress", connectionId]]);
      }
    }
  });

  it("a connection is removed under the provider of its site, and stays when another entry has it there, in every order", async () => {
    const connectionId = "connection-one";
    const provider = { providerConfigKey: "another-provider" };
    const removed = [["another-provider", connectionId]];
    const rows = [
      [stored("two"), removed],
      [stored("two", { connectionId }), removed],
      [stored("two", { connectionId, providerConfigKey: undefined }), removed],
      [stored("two", { connectionId, ...provider }), []],
    ] as const;
    for (const [other, connections] of rows) {
      for (const instances of [[stored("one", provider), other], [other, stored("one", provider)]]) {
        const h = setup(instances);
        await h.remove("one");
        expect(h.row()).toEqual({ ...REST, instances: [other] });
        expect(h.removedConnections()).toEqual(connections);
      }
    }
  });

  it("a host that cannot change one setting gets an error before a connection is removed", async () => {
    const h = setup([stored("one")]);
    const row = h.row();
    Object.assign(h.impl, { update: undefined });
    await expect(h.remove("one")).rejects.toThrow("cannot change one setting");
    expect(h.removedConnections()).toEqual([]);
    expect(h.row()).toBe(row);
    expect(row).toEqual({ ...REST, instances: [stored("one")] });
  });

  it("removes every listed site with the id, and each of their connections once", async () => {
    const h = setup([stored("one"), stored("one", { connectionId: "second" }), stored("two"), stored("one"), stored("one", { providerConfigKey: "another-provider" })]);
    await h.remove("one");
    expect(h.row()).toEqual({ ...REST, instances: [stored("two")] });
    expect(h.removedConnections()).toEqual([["cinatra-wordpress", "connection-one"], ["cinatra-wordpress", "second"], ["another-provider", "connection-one"]]);
  });

  it("a site without a stored connection is removed without asking Nango", async () => {
    for (const more of [{ connectionId: undefined }, { providerConfigKey: undefined }]) {
      const other = stored("two", { providerConfigKey: undefined });
      const h = setup([stored("one", more), other]);
      Object.defineProperty(h.nango, "providerConfigKeys", { get: () => { throw new Error("Nango is asked."); } });
      await h.remove("one");
      expect(h.row()).toEqual({ ...REST, instances: [other] });
      expect(h.removedConnections()).toEqual([]);
    }
  });

  it("the site stays when its connection cannot be removed", async () => {
    const instances = [stored("one"), null, HALF];
    const h = setup(instances);
    const row = h.row();
    h.nango.deleteNangoConnection.mockRejectedValueOnce(new Error("Nango does not answer."));
    await expect(h.remove("one")).rejects.toThrow("Nango does not answer.");
    expect(h.row()).toBe(row);
    expect(row).toEqual({ ...REST, instances });
  });

  it("a save through Nango that began before its site was removed and ends after it is refused, and the site stays removed", async () => {
    const h = setup([stored("one"), stored("two")]);
    fetchMock.mockImplementation(async () => {
      await h.remove("one");
      return jsonResponse({ name: "Example user" });
    });
    const save = h.client.saveWordPressInstanceFromNangoConnection({ siteUrl: "https://one.example", providerConfigKey: "cinatra-wordpress", connectionId: "connection-one" });
    await expect(save).rejects.toThrow("The WordPress site was not saved, because it was changed in the meantime. Try again.");
    expect(h.row()).toEqual({ ...REST, instances: [stored("two")] });
  });
});
