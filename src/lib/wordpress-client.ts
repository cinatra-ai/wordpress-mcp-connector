// The WordPress REST vendor client — RELOCATED out of cinatra core
// (`src/lib/wordpress-api.ts`, cinatra#975 Wave 3: the vendor-publish-direction
// inversion, epic #978). This connector now OWNS the client; `register(ctx)`
// registers it back under the SAME host capability ids core publishes today
// (`@cinatra-ai/host:wordpress-content` + `@cinatra-ai/host:wordpress-mcp` —
// the provider FLIP), so the follow-up core-eviction PR can delete the core
// module and lazily resolve this provider at every former import site (the
// Wave-2 widget-auth precedent, wordpress-mcp-connector#56 / cinatra#1066).
//
// BEHAVIOR IS A FAITHFUL PORT of the core module. Host-only imports map to
// published capabilities / host ports, resolved LAZILY at call time
// (fail-loud when unresolved — never a silent no-op):
//   - `@/lib/database` connector-config blob      -> `@cinatra-ai/host:connector-config`
//   - `@/lib/nango-system` (credentials/import/…) -> the `nango-system` capability
//     (a RESERVED system capability — resolvable because this connector is
//     first-party; `CINATRA_NANGO_PROVIDER_CONFIG_KEYS` becomes the surface's
//     `providerConfigKeys` member)
//   - `@/lib/instance-connection-actor` seam      -> `@cinatra-ai/host:instance-connection-gate`
//     (cinatra#1077 — gate decision/audit/actor/identity storage STAY host-side;
//     authz stays core). The audit `source: "wordpress-api"` label is PRESERVED
//     EXACTLY (audit-source label parity).
//   - `node:fs` request/response log files        -> `ctx.logger.capture(...)`
//     (cinatra#981; extensions may not import `node:fs`, cinatra#979). The
//     capture CHANNEL is "wordpress-api"; the enabled/disabled gate stays the
//     same persisted `loggingEnabled` flag; string bodies keep the `{ raw }`
//     normalization. On a pre-#981 host (no `capture` member) an entry is
//     skipped — the same degradation as the flag being off, never a blocked
//     API call.
//   - `@/lib/fetch-with-timeout`                  -> the PURE COPY in
//     `./fetch-with-timeout` (no host state).
//
// EXPLICIT NON-MEMBERS kept host-side (this slice relocates ONLY
// `wordpress-api.ts`): the mcp-adapter probes/endpoint resolution
// (`@/lib/wordpress-mcp-connection`), the neutral `url-policy`, the
// actor-scoped instance listers + write authority (`@/lib/authz` — authz stays
// core), and the actor-gated credential-resolver path (`ActorContext` never
// crosses the extension boundary — see the #1077 contract note).
//
// SECRET BOUNDARY unchanged: application passwords / Nango credentials are
// never written to a log entry (the port keeps the core module's exact log
// bodies, which already excluded them).

import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";

import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";
import { fetchWithTimeout } from "./fetch-with-timeout";

const PACKAGE_NAME = "@cinatra-ai/wordpress-mcp-connector";

/** The `ctx.logger.capture` channel the relocated client logs under (the
 * pre-relocation on-disk name `data/logs/wordpress-api` — the host's #981
 * capture layout nests it under the extension data root instead). */
export const WORDPRESS_API_CAPTURE_CHANNEL = "wordpress-api";

// ---------------------------------------------------------------------------
// Relocated public types (byte-identical to the core module's exports).
// ---------------------------------------------------------------------------

export type WordPressInstanceSettings = {
  id: string;
  name: string;
  siteUrl: string;
  username: string;
  applicationPassword: string;
  providerConfigKey?: string;
  connectionId?: string;
  lastValidatedAt?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Opt-in site-specific blog-connector binding. When unset, the
   * @cinatra-ai/blog-connector facade routes WordPress publishes
   * through the generic `defaultBlogConnector`. When set, the facade routes
   * through the named connector — the bundled site connector that registered
   * under that id (e.g. one carrying a site-specific page-builder layout).
   *
   * Persisted as part of the `connector_config:wordpress` JSON blob — no
   * schema migration. Both `saveWordPressInstance` and
   * `saveWordPressInstanceFromNangoConnection` preserve this field across
   * edit + reconnect-via-Nango flows.
   */
  blogConnectorId?: string;
  /**
   * Multi-tenant install→org binding (cinatra#274). Captured from the
   * configuring admin's session at save time:
   *   • orgId — the admin's active organization id,
   *   • runBy — the admin's user id (the OBO write actor for this install).
   * Resolved by `resolveContentEditorIdentityForInstance` so a host-initiated
   * content-editor write executes as THIS install's org/user instead of the
   * single-tenant default. Persisted as part of the wordpress
   * connector_config JSON blob — no schema migration. Both
   * `saveWordPressInstance` and `saveWordPressInstanceFromNangoConnection`
   * preserve these across edit + reconnect-via-Nango flows. Undefined on rows
   * saved before this change (pre-binding) and on session-less dev-auto-setup
   * persists — the resolver then falls back to single-tenant identity.
   */
  orgId?: string;
  runBy?: string;
};

/** A connection in Nango: always the provider and the id together. */
type SiteConnection = { providerConfigKey: string; connectionId: string };

type WordPressAPISettings = {
  instances: WordPressInstanceSettings[];
  loggingEnabled?: boolean;
  /** Connections that no site has any more, while they are removed. No site gets one of them. */
  connectionsBeingRemoved?: SiteConnection[];
};

type WordPressPostRecord = {
  id: number;
  link?: string;
  slug?: string;
  author?: number;
  comment_status?: "open" | "closed";
  ping_status?: "open" | "closed";
  format?: string;
  sticky?: boolean;
  template?: string;
  categories?: number[];
  tags?: number[];
  meta?: Record<string, unknown>;
  featured_media?: number;
  date?: string;
  title?: {
    raw?: string;
    rendered?: string;
  };
  content?: {
    raw?: string;
    rendered?: string;
  };
  excerpt?: {
    raw?: string;
    rendered?: string;
  };
  status?: string;
};

export type WordPressPostStatusRecord = {
  id: number;
  status: string;
  adminUrl: string;
  publicUrl?: string;
};

export type WordPressWritablePostPayload = {
  title: string;
  content: string;
  excerpt: string;
  status: "draft";
  slug?: string;
  author?: number;
  comment_status?: "open" | "closed";
  ping_status?: "open" | "closed";
  format?: string;
  sticky?: boolean;
  template?: string;
  categories?: number[];
  tags?: number[];
  meta?: Record<string, unknown>;
  featured_media?: number;
};

export type WordPressWebhookSubscription = {
  id: string;
  event_type: string;
  target_url: string;
  post_types: string[];
  created_at: string;
};

// cinatra#2021 S6/delta — remote-assist catalog-plugin install. This
// constant is this client's OWN copy of the SAME hardcoded slug
// `../deps.ts`'s `REMOTE_ASSIST_CATALOG_PLUGIN_SLUG` names (this client
// stays leaf-only / does not import `../deps.ts` — the same boundary every
// other type pair across that seam already keeps, e.g.
// `WordPressInstanceSettings` vs `WordPressMcpInstance`). A unit test
// asserts the two literals stay equal so this never silently drifts. There
// is NO slug/URL parameter anywhere on the install call below — this is the
// only plugin identifier that can ever reach it.
export const REMOTE_ASSIST_CATALOG_PLUGIN_SLUG = "enable-abilities-for-mcp";

/** Outcome of `installCatalogPluginRemote` — see the identically-shaped
 * `InstallCatalogPluginOutcome` doc in `../deps.ts` for the full
 * authority/never-retry contract (WordPress's OWN `install_plugins` REST
 * check is the sole authority; `forbidden` IS that 403, never a guess). */
export type InstallCatalogPluginOutcome =
  | { outcome: "installed"; status: number; plugin: string }
  | { outcome: "forbidden"; status: 403 }
  | { outcome: "error"; status: number; wpCode?: string; wpMessage: string };

// ---------------------------------------------------------------------------
// Local STRUCTURAL shapes of the host services this client resolves (the
// host-peer value-import ban: host services arrive as DATA through
// `ctx.capabilities`; the shapes are local so the connector compiles against
// ANY host SDK it can meet during skew).
// ---------------------------------------------------------------------------

/** The generic host connector-config KV service (`@cinatra-ai/host:connector-config`).
 * `update` applies a change to the row as it is stored at that moment and may run
 * it more than once, so a change only computes. Without `update` a save fails. */
type HostConnectorConfigShape = {
  read<T>(connectorId: string, fallback: T): T;
  update?(connectorId: string, change: (stored: Record<string, unknown>) => Record<string, unknown>): void;
};

/** The members of the `nango-system` capability surface this client uses
 * (structural subset of the SDK `NangoSystemSurface`). */
type NangoSystemShape = {
  isNangoConfigured(): boolean;
  /** The connector-authored provider-config key map (the former
   * `CINATRA_NANGO_PROVIDER_CONFIG_KEYS` const import). */
  providerConfigKeys: Readonly<Record<string, string>>;
  ensureNangoIntegration(input: {
    provider: string;
    providerConfigKey: string;
    displayName: string;
  }): Promise<unknown>;
  importNangoConnection(input: {
    connectorKey?: string;
    providerConfigKey: string;
    connectionId: string;
    credentials: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    endUser?: { id: string; email?: string; display_name?: string };
    tags?: Record<string, string>;
  }): Promise<unknown>;
  getNangoConnection(
    providerConfigKey: string,
    connectionId: string,
    options?: { forceRefresh?: boolean; refreshToken?: boolean },
  ): Promise<unknown>;
  getNangoCredentials(
    providerConfigKey: string,
    connectionId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<unknown>;
  deleteNangoConnection(providerConfigKey: string, connectionId: string): Promise<void>;
  removeNangoConnectionRecord(connectorKey: string, connectionId: string): Promise<void>;
};

/** The per-instance connection use-gate seam
 * (`@cinatra-ai/host:instance-connection-gate`, cinatra#1077). Gate decision,
 * audit rows, actor construction and identity storage stay HOST-side. */
type InstanceConnectionGateShape = {
  resolveOrSeedInstanceIdentity(input: {
    connectorKey: string;
    connectionId: string;
    binding?: { orgId?: string; runBy?: string };
  }): Promise<{ identityResolved: boolean }>;
  enforceInstanceConnectionUse(input: {
    connectorKey: string;
    connectionId: string;
    binding?: { orgId?: string; runBy?: string };
    source: string;
    runId?: string;
  }): Promise<{ gated: boolean }>;
};

// ---------------------------------------------------------------------------
// The client surface. Member names are EXACTLY the core module's export names
// so the follow-up core-eviction PR re-points mechanically.
// ---------------------------------------------------------------------------

/** What is known after one file was sent to a site's media library (cinatra#4893). */
export type WordPressMediaAnswer =
  | { state: "done"; mediaId: number; sourceUrl?: string }
  | { state: "refused"; reason: string }
  | { state: "not-known"; reason: string };

/** The statuses that refuse a request before it is carried out. Any other one leaves it open what was done: 408 and
 *  499, for example, end the wait for a request that may still be running. */
const MEDIA_REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 405, 406, 410, 411, 413, 414, 415, 422, 429, 431, 451]);

/** A file of 25 MiB takes longer than the other calls. */
const MEDIA_TIMEOUT_MS = 120_000;

function reasonOf(error: unknown): string {
  try {
    const reason = error instanceof Error ? error.message : String(error);
    if (typeof reason === "string" && reason.trim()) return reason;
  } catch {
    // Reading or converting the rejection can itself throw.
  }
  return "No error details were available.";
}

export type WordPressClient = {
  getWordPressAPISettings(): WordPressAPISettings;
  getWordPressLoggingSettings(): { enabled: boolean; directory: string };
  getWordPressAPIStatus(): { status: "connected" | "not_connected"; detail: string };
  readWordPressInstanceById(instanceId: string): WordPressInstanceSettings | null;
  validateWordPressInstanceConnection(input: {
    siteUrl: string;
    username: string;
    applicationPassword: string;
  }): Promise<{ siteUrl: string; detectedSiteTitle?: string; detectedUserName?: string }>;
  saveWordPressInstance(input: {
    id?: string;
    siteUrl: string;
    username: string;
    applicationPassword?: string;
    blogConnectorId?: string;
    orgId?: string;
    runBy?: string;
  }): Promise<WordPressInstanceSettings>;
  persistLocalDevWordPressInstanceUnvalidated(input: {
    id?: string;
    siteUrl: string;
    username: string;
    applicationPassword: string;
    name?: string;
  }): Promise<WordPressInstanceSettings>;
  saveWordPressInstanceFromNangoConnection(input: {
    siteUrl: string;
    providerConfigKey: string;
    connectionId: string;
    orgId?: string;
    runBy?: string;
  }): Promise<WordPressInstanceSettings>;
  deleteWordPressInstance(instanceId: string): Promise<void>;
  setWordPressInstanceBlogConnector(instanceId: string, connectorId: string): void;
  saveWordPressLoggingSettings(enabled: boolean): Promise<void>;
  listWordPressInstances(): Promise<WordPressInstanceSettings[]>;
  readLatestPublishedWordPressPost(instance: WordPressInstanceSettings): Promise<{
    apiResponse: WordPressPostRecord;
    writableTemplate: WordPressWritablePostPayload;
  } | null>;
  readWordPressPostStatus(input: {
    instance: WordPressInstanceSettings;
    wordpressPostId: number;
    postType?: string;
  }): Promise<WordPressPostStatusRecord>;
  deleteWordPressPost(input: {
    instance: WordPressInstanceSettings;
    wordpressPostId: number;
    postType?: string;
  }): Promise<{ deleted: boolean; previousStatus?: string }>;
  /**
   * Resolve the Application-Password Basic auth for an instance (Nango
   * credential + the #1077 instance-connection use-gate + audit
   * `source:"wordpress-api"`). Exposed for the in-admin MCP content client's
   * auth seam (cinatra#1214 S1, bound as `buildWordPressBasicAuthHeader`) so the
   * in-admin get/update authenticate the MCP content server with the SAME
   * credential + use-gate + audit the direct REST client used. The carve-out
   * REST members call the same internal resolver.
   *
   * NOTE (cinatra#1214 S1): the direct-REST `readWordPressPost` /
   * `updateWordPressPost` helpers were DELETED — the in-admin get/update reroute
   * to the site's MCP integration (`callWordPressMcp`). No production caller
   * used those helpers outside the two in-admin primitives (org-wide grep).
   */
  resolveWordPressBasicAuth(instance: WordPressInstanceSettings): Promise<{
    username: string;
    applicationPassword: string;
    authHeader: string;
  }>;
  uploadWordPressMedia(input: {
    instance: WordPressInstanceSettings;
    imageBase64: string;
    imageMimeType: string;
    title: string;
  }): Promise<{ mediaId: number; sourceUrl?: string }>;
  sendWordPressMedia(input: {
    instance: WordPressInstanceSettings;
    bytes: Uint8Array;
    mimeType: string;
    title: string;
  }): Promise<WordPressMediaAnswer>;
  listWordPressWebhookSubscriptions(
    instance: Pick<WordPressInstanceSettings, "siteUrl" | "username" | "applicationPassword">,
  ): Promise<WordPressWebhookSubscription[]>;
  registerWordPressWebhookSubscription(
    instance: Pick<WordPressInstanceSettings, "siteUrl" | "username" | "applicationPassword">,
    subscription: { event_type: string; target_url: string; post_types?: string[] },
  ): Promise<WordPressWebhookSubscription>;
  deleteWordPressWebhookSubscription(
    instance: Pick<WordPressInstanceSettings, "siteUrl" | "username" | "applicationPassword">,
    subscriptionId: string,
  ): Promise<void>;
  /**
   * REMOTE-ASSIST catalog-plugin install (cinatra#2021 S6/delta) — see
   * `InstallCatalogPluginOutcome` above for the full contract.
   */
  installCatalogPluginRemote(instanceId: string): Promise<InstallCatalogPluginOutcome>;
};

/**
 * Build the connector-owned WordPress client. Construction does NO host-service
 * resolution and NO I/O (probe-safe — the loader's hot-update probe may build
 * it); every member resolves its host capability LAZILY at call time and
 * FAILS LOUD when one is unresolved (a missing host service must surface as a
 * descriptive error, never a silent fallback).
 */
export function createWordPressClient(ctx: ExtensionHostContext): WordPressClient {
  const CHANGED_MEANWHILE =
    "The WordPress site was not saved, because it was changed or removed in the meantime. Try again.";
  const REMOVED_MEANWHILE = "The WordPress site was not saved, because it was removed in the meantime.";
  const NEW_ADDRESS_NEEDS_PASSWORD = "Enter the application password to change the address of the WordPress site.";

  function hostService<T>(capability: string): T {
    // Prefer a provider registered by ANOTHER package (the host / the nango
    // gateway). This connector registers ITSELF under the wordpress ids in
    // `register(ctx)`, so a bare `[0]` could self-resolve; the client's own
    // upstream services are never self-registered, but keep the filter for
    // uniformity with `register.ts`'s hardened resolver.
    const providers = ctx.capabilities.resolveProviders(capability);
    const provider = providers.find((p) => p.packageName !== PACKAGE_NAME) ?? providers[0];
    if (!provider) {
      throw new Error(
        `${PACKAGE_NAME}: host service "${capability}" is not registered — ` +
          `the host boot wiring / owning system extension must activate before WordPress client calls.`,
      );
    }
    return provider.impl as T;
  }

  const connectorConfig = () =>
    hostService<HostConnectorConfigShape>("@cinatra-ai/host:connector-config");
  const nango = () => hostService<NangoSystemShape>("nango-system");
  const connectionGate = () =>
    hostService<InstanceConnectionGateShape>("@cinatra-ai/host:instance-connection-gate");

  function readSettings() {
    return connectorConfig().read<WordPressAPISettings>("wordpress", { instances: [] });
  }

  /**
   * Answers how to change settings on the row as it is stored at that moment;
   * the settings and sites beside the changed ones stay as they are. A save that
   * calls the site or Nango takes this first, so a host without `update` refuses
   * it at once.
   */
  function settingsChanger() {
    const config = connectorConfig();
    if (typeof config.update !== "function") {
      throw new Error(
        "The WordPress settings were not saved: this version of Cinatra cannot change one setting. Update Cinatra.",
      );
    }
    return (change: (instances: WordPressInstanceSettings[], beingRemoved: SiteConnection[]) => Partial<WordPressAPISettings>) =>
      config.update?.("wordpress", (stored) => ({
        ...stored,
        ...change(
          Array.isArray(stored.instances) ? (stored.instances as WordPressInstanceSettings[]) : [],
          Array.isArray(stored.connectionsBeingRemoved) ? (stored.connectionsBeingRemoved as SiteConnection[]) : [],
        ),
      }));
  }

  /** The sites as they are stored at this moment, complete or not; a plain read may answer an earlier row. */
  function storedSites(changeSettings: ReturnType<typeof settingsChanger>): WordPressInstanceSettings[] {
    let sites: WordPressInstanceSettings[] = [];
    changeSettings((instances) => {
      sites = instances.map((instance) => parseInstance(instance));
      return {};
    });
    return sites;
  }

  /** The connection of an entry: always its provider and its id. An entry without a connection has its id as one. */
  function connectionOf(instance: WordPressInstanceSettings): SiteConnection {
    return {
      providerConfigKey: instance.providerConfigKey ?? nango().providerConfigKeys.wordpress,
      connectionId: instance.connectionId ?? instance.id,
    };
  }

  function isSameConnection(one: SiteConnection, other: SiteConnection) {
    return one.connectionId === other.connectionId && one.providerConfigKey === other.providerConfigKey;
  }

  /**
   * Changes the list of sites, and answers the connections that no entry has afterwards. The same change of the
   * row notes them, so no site gets one before `removeConnections` is done. `made` is the connection of an entry
   * that was made outside the row.
   */
  function changeSites(
    changeSettings: ReturnType<typeof settingsChanger>,
    change: (instances: WordPressInstanceSettings[], beingRemoved: SiteConnection[]) => WordPressInstanceSettings[],
    made: SiteConnection[] = [],
  ) {
    let unused: SiteConnection[] = [];
    changeSettings((stored, beingRemoved) => {
      const instances = change(stored, beingRemoved);
      const used = instances.map((instance) => connectionOf(parseInstance(instance)));
      unused = [...stored.map((instance) => connectionOf(parseInstance(instance))), ...made].filter(
        (connection) => connection.connectionId && !used.some((other) => isSameConnection(other, connection)),
      );
      return { instances, ...noted([...beingRemoved, ...unused]) };
    });
    return unused;
  }

  function noted(connections: SiteConnection[]) {
    return { connectionsBeingRemoved: connections.length ? connections : undefined };
  }

  /**
   * Removes the connections that `changeSites` answered, and then their notes. Core's saved record of a connection
   * knows only its id, so it stays while an entry has this id. With `made`, it first looks once more whether the
   * connection of that site still has an entry.
   */
  async function removeConnections(
    changeSettings: ReturnType<typeof settingsChanger>,
    unused: SiteConnection[],
    made?: WordPressInstanceSettings,
  ) {
    const all = [...unused];
    if (made) {
      try {
        all.push(...changeSites(changeSettings, (instances) => instances, [connectionOf(made)]));
      } catch (err) {
        warnNotRemoved(err);
      }
    }
    if (!all.length) return;
    try {
      for (const { providerConfigKey, connectionId } of all) {
        if (!storedSites(changeSettings).some((site) => connectionOf(site).connectionId === connectionId)) {
          await nango().removeNangoConnectionRecord("wordpress", connectionId).catch(warnNotRemoved);
        }
        if (!nango().isNangoConfigured()) continue;
        await nango().deleteNangoConnection(providerConfigKey, connectionId).catch(warnNotRemoved);
      }
      changeSettings((_instances, beingRemoved) => {
        const left = [...beingRemoved];
        for (const connection of all) {
          const place = left.findIndex((note) => isSameConnection(note, connection));
          if (place >= 0) left.splice(place, 1);
        }
        return noted(left);
      });
    } catch (err) {
      warnNotRemoved(err);
    }
  }

  /** Puts one site into the stored list, at its place or in front, and answers it. */
  function storeInstance(
    changeSettings: ReturnType<typeof settingsChanger>,
    input: {
      now: string;
      isThisSite: (instance: WordPressInstanceSettings) => boolean;
      /** A new site takes the place of a complete one with the same address. */
      replacesSameAddress: boolean;
      build: (
        existing: WordPressInstanceSettings | undefined,
        row: { isShared: (connection: SiteConnection) => boolean; beingRemoved: SiteConnection[] },
      ) => WordPressInstanceSettings;
    },
  ): { saved: WordPressInstanceSettings; unused: SiteConnection[] } {
    let saved: WordPressInstanceSettings | undefined;
    const unused = changeSites(changeSettings, (instances, beingRemoved) => {
      const parsed = instances.map((instance) => parseInstance(instance, input.now));
      const place = parsed.findIndex(input.isThisSite);
      const next = input.build(parsed[place], {
        isShared: (connection) =>
          parsed.some((other, index) => index !== place && isSameConnection(connectionOf(other), connection)),
        beingRemoved,
      });
      saved = next;
      return place >= 0
        ? instances.with(place, next)
        : [
            next,
            ...instances.filter(
              (_, index) =>
                !input.replacesSameAddress || !isComplete(parsed[index]) || parsed[index].siteUrl !== next.siteUrl,
            ),
          ];
    });
    if (!saved) throw new Error("The WordPress site was not saved.");
    return { saved, unused };
  }

  function isWordPressLoggingEnabled() {
    return readSettings().loggingEnabled !== false;
  }

  /**
   * Request/response capture — the port of the core module's
   * `writeWordPressLogFile` (`data/logs/wordpress-api/<ts>__<label>__<kind>.json`)
   * onto the #981 host capture channel. Same enabled gate (the persisted
   * `loggingEnabled` flag), same `{ raw }` normalization for string bodies,
   * same label/kind filename semantics (the host builds the identical
   * `<timestamp>__<label>__<kind>.json` name and owns rotation/retention).
   * Entry bodies are already secret-free (the core module never logged
   * passwords/credentials); a pre-#981 host without `capture` skips the entry.
   */
  async function writeWordPressLogFile(input: {
    label: string;
    kind: "request" | "response";
    body: unknown;
  }) {
    if (!isWordPressLoggingEnabled()) {
      return;
    }
    const capture = ctx.logger.capture;
    if (!capture) {
      return;
    }
    const content = typeof input.body === "string" ? { raw: input.body } : input.body;
    await capture.call(ctx.logger, WORDPRESS_API_CAPTURE_CHANNEL, {
      label: input.label,
      kind: input.kind,
      body: content,
    });
  }

  function normalizeSiteUrl(value: string) {
    const trimmed = value.trim();
    if (!trimmed) {
      return "";
    }

    const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

    try {
      const url = new URL(withProtocol);
      url.pathname = url.pathname.replace(/\/+$/, "");
      url.hash = "";
      url.search = "";
      return url.toString().replace(/\/$/, "");
    } catch {
      return withProtocol.replace(/\/+$/, "");
    }
  }

  function buildAuthHeader(
    instance: Pick<WordPressInstanceSettings, "username" | "applicationPassword">,
  ) {
    return `Basic ${Buffer.from(`${instance.username}:${instance.applicationPassword}`).toString("base64")}`;
  }

  async function resolveWordPressBasicAuth(instance: WordPressInstanceSettings) {
    if (!nango().isNangoConfigured()) {
      throw new Error("Configure Nango first so WordPress API requests can authenticate through Nango.");
    }

    if (!instance.providerConfigKey || !instance.connectionId) {
      throw new Error("This WordPress instance is missing its Nango connection.");
    }

    // Owner-aware resolver routing (cinatra#967, W3 residue of #952/#953):
    // resolve (self-heal seeding when absent) the instance's identity row and
    // gate + audit this credential use through the W2 use-gate, with the
    // configuring admin (or an org-bound InternalWorker) threaded as the
    // acting actor. An instance whose identity cannot be resolved/seeded at
    // all (no {orgId, runBy} binding and no single-tenant default) falls back
    // to the pre-#967 ungated read — never a new regression. Across the
    // #1077 capability the semantics are IDENTICAL: a deny THROWS fail-closed
    // (awaited here), `{ gated: false }` is the import-era `null` fallback.
    // The audit `source` label stays EXACTLY "wordpress-api" (label parity).
    await connectionGate().enforceInstanceConnectionUse({
      connectorKey: "wordpress",
      connectionId: instance.connectionId,
      binding: { orgId: instance.orgId, runBy: instance.runBy },
      source: "wordpress-api",
    });

    const credentials = await resolveWordPressNangoCredentials(
      instance.providerConfigKey,
      instance.connectionId,
    );
    if (!credentials) {
      throw new Error("Unable to load the WordPress credentials from Nango.");
    }

    return {
      username: credentials.username,
      applicationPassword: credentials.password,
      authHeader: buildAuthHeader({
        username: credentials.username,
        applicationPassword: credentials.password,
      }),
    };
  }

  async function resolveWordPressNangoCredentials(providerConfigKey: string, connectionId: string) {
    const tokenCredentials = await nango().getNangoCredentials(providerConfigKey, connectionId);
    if (
      tokenCredentials &&
      typeof tokenCredentials === "object" &&
      "username" in tokenCredentials &&
      typeof tokenCredentials.username === "string" &&
      "password" in tokenCredentials &&
      typeof tokenCredentials.password === "string"
    ) {
      return {
        username: tokenCredentials.username,
        password: tokenCredentials.password,
      };
    }

    const connection = await nango().getNangoConnection(providerConfigKey, connectionId, {
      forceRefresh: false,
      refreshToken: false,
    });
    const connectionCredentials = (connection as
      | {
          credentials?: {
            type?: string;
            username?: string;
            password?: string;
          };
        }
      | null)?.credentials;

    if (
      connectionCredentials?.type === "BASIC" &&
      typeof connectionCredentials.username === "string" &&
      typeof connectionCredentials.password === "string"
    ) {
      return {
        username: connectionCredentials.username,
        password: connectionCredentials.password,
      };
    }

    return null;
  }

  function buildRESTBase(siteUrl: string) {
    const normalized = normalizeSiteUrl(siteUrl);
    return `${normalized}/index.php?rest_route=/wp/v2`;
  }

  function buildRESTEndpoint(siteUrl: string, route: string, params?: URLSearchParams) {
    const endpoint = new URL(buildRESTBase(siteUrl));
    const normalizedRoute = route.startsWith("/") ? route : `/${route}`;
    endpoint.searchParams.set("rest_route", `/wp/v2${normalizedRoute}`);

    if (params) {
      for (const [key, value] of params.entries()) {
        endpoint.searchParams.set(key, value);
      }
    }

    return endpoint.toString();
  }

  function extractRenderedText(value?: { raw?: string; rendered?: string }) {
    return value?.raw?.trim() || value?.rendered?.trim() || "";
  }

  /** `now` stands for a date that is not stored. */
  function parseInstance(entry: WordPressInstanceSettings | null, now = new Date().toISOString()) {
    const instance: Partial<WordPressInstanceSettings> = entry ?? {};
    return {
      id: String(instance.id ?? ""),
      name: String(instance.name ?? "").trim(),
      siteUrl: normalizeSiteUrl(String(instance.siteUrl ?? "")),
      username: String(instance.username ?? "").trim(),
      applicationPassword: String(instance.applicationPassword ?? "").trim(),
      providerConfigKey: typeof instance.providerConfigKey === "string" ? instance.providerConfigKey.trim() || undefined : undefined,
      connectionId: typeof instance.connectionId === "string" ? instance.connectionId.trim() || undefined : undefined,
      lastValidatedAt: typeof instance.lastValidatedAt === "string" ? instance.lastValidatedAt : undefined,
      createdAt: typeof instance.createdAt === "string" ? instance.createdAt : now,
      updatedAt: typeof instance.updatedAt === "string" ? instance.updatedAt : now,
      // Optional vendor-scoped blog-connector binding.
      // Persisted as part of the wordpress connector_config JSON blob.
      blogConnectorId: typeof instance.blogConnectorId === "string" ? instance.blogConnectorId.trim() || undefined : undefined,
      // Optional multi-tenant install→org binding (cinatra#274).
      orgId: typeof instance.orgId === "string" ? instance.orgId.trim() || undefined : undefined,
      runBy: typeof instance.runBy === "string" ? instance.runBy.trim() || undefined : undefined,
    } satisfies WordPressInstanceSettings;
  }

  /** A site that is not complete is not listed. */
  function isComplete(instance: WordPressInstanceSettings) {
    return Boolean(
      instance.id && instance.name && instance.siteUrl && instance.username && instance.applicationPassword,
    );
  }

  /** Such a site as the row has it now, complete or not. */
  /** A failure to remove a connection does not stop the save. */
  function warnNotRemoved(err: unknown) {
    console.warn(
      "[wordpress-api] A connection that no site has any more was not removed:",
      err instanceof Error ? err.message : String(err),
    );
  }

  /** An entry without an id counts as an entry with an empty one, so an empty id names no site. */
  function requireInstanceId(instanceId: string) {
    if (!instanceId) throw new Error("Missing WordPress instance id.");
  }

  function getWordPressAPISettings() {
    const settings = readSettings();
    return {
      instances: Array.isArray(settings.instances)
        ? settings.instances
            .map((instance) => parseInstance(instance))
            .filter(isComplete)
        : [],
      loggingEnabled: settings.loggingEnabled ?? true,
    } satisfies WordPressAPISettings;
  }

  function getWordPressLoggingSettings() {
    const settings = getWordPressAPISettings();
    return {
      enabled: settings.loggingEnabled !== false,
      // The former `WORDPRESS_API_LOG_DIRECTORY` (`data/logs/wordpress-api`
      // under the host cwd). Post-#981 the HOST owns the capture directory;
      // this is the read-only display value. "" on a pre-#981 host.
      directory: ctx.logger.captureDirectory?.(WORDPRESS_API_CAPTURE_CHANNEL) ?? "",
    };
  }

  function getWordPressAPIStatus() {
    const settings = getWordPressAPISettings();
    if (settings.instances.length > 0) {
      return {
        status: "connected" as const,
        detail:
          settings.instances.length === 1
            ? "1 WordPress instance is configured."
            : `${settings.instances.length} WordPress instances are configured.`,
      };
    }

    return {
      status: "not_connected" as const,
      detail: "Add one or more WordPress instances to publish blog post drafts.",
    };
  }

  function readWordPressInstanceById(instanceId: string) {
    return getWordPressAPISettings().instances.find((instance) => instance.id === instanceId) ?? null;
  }

  async function validateWordPressInstanceConnection(input: {
    siteUrl: string;
    username: string;
    applicationPassword: string;
  }) {
    const siteUrl = normalizeSiteUrl(input.siteUrl);
    const authHeader = buildAuthHeader({
      username: input.username,
      applicationPassword: input.applicationPassword,
    });

    await writeWordPressLogFile({
      label: "wordpress-users-me",
      kind: "request",
      body: {
        endpoint: buildRESTEndpoint(siteUrl, "/users/me", new URLSearchParams({ context: "edit" })),
        method: "GET",
        siteUrl,
        username: input.username,
      },
    });
    const userResponse = await fetchWithTimeout(buildRESTEndpoint(siteUrl, "/users/me", new URLSearchParams({ context: "edit" })), {
      method: "GET",
      headers: {
        Authorization: authHeader,
        Accept: "application/json",
      },
      cache: "no-store",
    });

    const userPayload = (await userResponse.json().catch(() => null)) as { name?: string; error?: { message?: string }; message?: string } | null;
    await writeWordPressLogFile({
      label: "wordpress-users-me",
      kind: "response",
      body: {
        status: userResponse.status,
        body: userPayload,
      },
    });
    if (!userResponse.ok) {
      const code =
        userPayload && typeof userPayload === "object" && "code" in userPayload && typeof userPayload.code === "string"
          ? userPayload.code
          : undefined;

      if (userResponse.status === 401 && code === "rest_not_logged_in") {
        throw new Error(
          "Nango connected successfully, but WordPress rejected the authenticated API request. Check that the WordPress username and application password are correct and that the server forwards the Authorization header to WordPress.",
        );
      }

      throw new Error(userPayload?.message || userPayload?.error?.message || "Unable to validate the WordPress connection.");
    }

    // Second probe: the core `wp/v2/settings` route. This proves the
    // application-password authenticates with `manage_options` (the route's
    // permission_callback) AND yields the real site title for `detectedSiteTitle`
    // — preserving the validation INTENT (reachable AND authenticates AND the
    // right WP instance). The earlier `wp/v2/administration` route this replaced
    // is registered by neither WordPress core nor the cinatra plugin, so it 404'd
    // in every environment and broke the save. We request `_fields=title` so the
    // response carries ONLY the title; `wp/v2/settings` otherwise returns site
    // PII (e.g. the admin email), and this validation logs response bodies.
    const settingsParams = new URLSearchParams({ _fields: "title" });
    await writeWordPressLogFile({
      label: "wordpress-settings",
      kind: "request",
      body: {
        // PII boundary: do not record the username in the diagnostic log.
        endpoint: buildRESTEndpoint(siteUrl, "/settings", settingsParams),
        method: "GET",
        siteUrl,
      },
    });
    const settingsResponse = await fetchWithTimeout(buildRESTEndpoint(siteUrl, "/settings", settingsParams), {
      method: "GET",
      headers: {
        Authorization: authHeader,
        Accept: "application/json",
      },
      cache: "no-store",
    });

    const settingsPayload = (await settingsResponse.json().catch(() => null)) as { title?: string; error?: { message?: string }; message?: string } | null;
    await writeWordPressLogFile({
      label: "wordpress-settings",
      kind: "response",
      body: {
        status: settingsResponse.status,
        // Log ONLY the title; `wp/v2/settings` returns site PII (admin email,
        // etc.) even though we requested `_fields=title`, so never persist the
        // raw body into the diagnostic log.
        body: { title: typeof settingsPayload?.title === "string" ? settingsPayload.title : undefined },
      },
    });
    if (!settingsResponse.ok) {
      if (settingsResponse.status === 401 || settingsResponse.status === 403) {
        throw new Error(
          "WordPress authenticated the user but rejected the site-settings request. The application password must belong to a user with administrator (manage_options) capability.",
        );
      }
      throw new Error(settingsPayload?.message || settingsPayload?.error?.message || "Unable to retrieve the WordPress site title.");
    }

    return {
      siteUrl,
      detectedSiteTitle:
        typeof settingsPayload?.title === "string" && settingsPayload.title.trim() ? settingsPayload.title.trim() : undefined,
      detectedUserName: typeof userPayload?.name === "string" && userPayload.name.trim() ? userPayload.name.trim() : undefined,
    };
  }

  function completeBinding(binding?: { orgId?: string; runBy?: string }) {
    const orgId = binding?.orgId?.trim();
    const runBy = binding?.runBy?.trim();
    return orgId && runBy ? { orgId, runBy } : undefined;
  }

  async function saveWordPressInstance(input: {
    id?: string;
    siteUrl: string;
    username: string;
    applicationPassword?: string;
    /**
     * Optional override for the site-specific blog-connector binding. When
     * omitted, the existing instance's value is preserved (the
     * field round-trips through edit-save without callers having to re-pass it).
     */
    blogConnectorId?: string;
    /**
     * Multi-tenant install→org binding (cinatra#274), captured from the
     * configuring admin's session by `saveWordPressInstanceAction`. When omitted
     * (e.g. session-less dev-auto-setup), the existing instance's values are
     * preserved on edit, and left undefined on a new row — the resolver then
     * falls back to single-tenant identity. NEVER overwrites an existing binding
     * with undefined.
     */
    orgId?: string;
    runBy?: string;
  }) {
    const changeSettings = settingsChanger();
    const enteredPassword = input.applicationPassword?.trim();
    const givenId = input.id?.trim();
    const isThisSite = (instance: WordPressInstanceSettings) => Boolean(givenId) && instance.id === givenId;
    // An id that is given has to be in the stored row, now and when the site is stored.
    const known = givenId ? storedSites(changeSettings).find(isThisSite) : undefined;
    if (givenId && !known) throw new Error(REMOVED_MEANWHILE);
    const applicationPassword = enteredPassword || known?.applicationPassword || "";
    // A stored password belongs to the stored address.
    if (!enteredPassword && known && known.siteUrl !== normalizeSiteUrl(input.siteUrl)) {
      throw new Error(NEW_ADDRESS_NEEDS_PASSWORD);
    }

    if (!applicationPassword) {
      throw new Error("Enter an application password to continue.");
    }

    const validated = await validateWordPressInstanceConnection({
      siteUrl: input.siteUrl,
      username: input.username.trim(),
      applicationPassword,
    });

    const timestamp = new Date().toISOString();
    const instanceId = givenId || randomUUID();
    // A new address gets a connection of its own, and the row switches both together.
    const ownConnectionId = givenId ? randomUUID() : instanceId;
    // Multi-tenant install→org binding (cinatra#274). Treat {orgId, runBy} as an
    // ATOMIC unit: only adopt the supplied binding when BOTH are present (never
    // mix a new runBy with a stale orgId, e.g. a session with no active org);
    // otherwise preserve the existing pair unchanged. A new row with an
    // incomplete supplied binding simply has no binding.
    const suppliedBinding = completeBinding(input);
    const { saved: nextInstance, unused } = storeInstance(changeSettings, {
      now: timestamp,
      isThisSite,
      replacesSameAddress: false,
      build: (existing, { isShared }) => {
        if (givenId && !existing) throw new Error(REMOVED_MEANWHILE);
        // Only what was checked is saved: without a new password the site has the same address and password.
        if (
          !enteredPassword &&
          (existing?.siteUrl !== validated.siteUrl || existing.applicationPassword !== applicationPassword)
        ) {
          throw new Error(CHANGED_MEANWHILE);
        }
        return {
          id: instanceId,
          name: validated.detectedSiteTitle || validated.siteUrl,
          siteUrl: validated.siteUrl,
          username: input.username.trim(),
          applicationPassword,
          providerConfigKey: existing?.providerConfigKey ?? nango().providerConfigKeys.wordpress,
          connectionId:
            existing?.siteUrl === validated.siteUrl && !isShared(connectionOf(existing))
              ? connectionOf(existing).connectionId
              : ownConnectionId,
          lastValidatedAt: timestamp,
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
          // Preserve site-specific blog-connector binding across edit-save (when
          // caller doesn't pass an override, inherit from existing). Without this,
          // the JSON-blob save path would silently drop the field on every edit.
          blogConnectorId:
            input.blogConnectorId !== undefined ? input.blogConnectorId.trim() || undefined : existing?.blogConnectorId,
          // Multi-tenant install→org binding (cinatra#274), persisted atomically (see
          // suppliedBinding above): a complete supplied pair sets it; otherwise the
          // existing pair is inherited unchanged so an edit-without-session never
          // drops — nor half-overwrites — a captured binding.
          orgId: suppliedBinding?.orgId ?? existing?.orgId,
          runBy: suppliedBinding?.runBy ?? existing?.runBy,
        };
      },
    });

    await syncWordPressInstanceToNango(nextInstance).catch((err) => {
      // Best-effort Nango sync — the local instance row + the browser→cinatra
      // widget path do not depend on it, so a sync failure must not block the
      // save. But do NOT swallow SILENTLY: a Nango auth/format failure (e.g. a
      // `401 invalid_secret_key_format` from a misconfigured dev secret) would
      // otherwise surface only as a generic "credential unavailable" at write
      // time, masking the real cause. Log a host-owned label + the error message
      // (Axios messages are status-only — NEVER the credential).
      console.warn(
        "[wordpress-api] Nango credential sync failed — WordPress MCP writes will 401 until the credential is stored:",
        err instanceof Error ? err.message : String(err),
      );
      return null;
    });
    // The import may have made a connection again whose site was changed or removed meanwhile.
    await removeConnections(changeSettings, unused, nextInstance);

    return nextInstance;
  }

  /**
   * LOCAL-DEV-ONLY recovery persist for `dev-auto-setup`.
   *
   * `saveWordPressInstance` re-validates over the network before it persists —
   * it `GET`s `wp/v2/users/me` AND `wp/v2/settings`. The validation can still
   * throw on a local dev first wire (e.g. the credential is not yet propagated),
   * so the FIRST wire never lands a configured instance row,
   * which in turn blocks `dev-auto-setup` from pushing the browser widget config
   * (`cinatra_url`/`cinatra_api_key`/`cinatra_instance_id`). The browser→cinatra
   * widget direction does NOT depend on the cinatra→WP application-password being
   * fully validated, so this helper lets `dev-auto-setup` persist a COMPLETE
   * instance row from a locally minted application password WITHOUT the network
   * validation, then best-effort syncs Nango. The reuse-boot reconcile
   * (`ensureWordPressAppPasswordReconciled`) re-probes + re-validates on the next
   * boot, so `lastValidatedAt` is intentionally left unset here (no false
   * attribution).
   *
   * HARD-GATED to localhost: this NON-VALIDATING persist refuses any non-local
   * site URL. It must never become a general production affordance. (The host's
   * published `devPersistLocalInstanceUnvalidated` member ADDITIONALLY refuses
   * outside development mode — that host-side defense-in-depth stays with the
   * host publication.)
   *
   * SECRET BOUNDARY: never logs the username/application password.
   */
  async function persistLocalDevWordPressInstanceUnvalidated(input: {
    id?: string;
    siteUrl: string;
    username: string;
    applicationPassword: string;
    name?: string;
  }): Promise<WordPressInstanceSettings> {
    const siteUrl = normalizeSiteUrl(input.siteUrl);
    const host = (() => {
      try {
        return new URL(siteUrl).hostname.toLowerCase();
      } catch {
        return "";
      }
    })();
    if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
      throw new Error("Unvalidated WordPress instance persistence is local-dev only.");
    }

    const applicationPassword = input.applicationPassword.trim();
    if (!applicationPassword) {
      throw new Error("Enter an application password to continue.");
    }
    const username = input.username.trim();
    if (!username) {
      throw new Error("Enter a WordPress username to continue.");
    }

    const timestamp = new Date().toISOString();
    const givenId = input.id?.trim();
    const newId = givenId || randomUUID();
    const ownConnectionId = givenId ? randomUUID() : newId;
    const isThisSite = (instance: WordPressInstanceSettings) =>
      givenId ? instance.id === givenId : isComplete(instance) && instance.siteUrl === siteUrl;
    const changeSettings = settingsChanger();
    // An id that is given has to be in the stored row, now and when the site is stored.
    if (givenId && !storedSites(changeSettings).some(isThisSite)) throw new Error(REMOVED_MEANWHILE);
    const { saved: nextInstance, unused } = storeInstance(changeSettings, {
      now: timestamp,
      isThisSite,
      replacesSameAddress: false,
      build: (existing, { isShared }) => {
        if (givenId && !existing) throw new Error(REMOVED_MEANWHILE);
        return {
          id: existing?.id || newId,
          name: input.name?.trim() || existing?.name || siteUrl,
          siteUrl,
          username,
          applicationPassword,
          providerConfigKey: existing?.providerConfigKey ?? nango().providerConfigKeys.wordpress,
          connectionId:
            existing?.siteUrl === siteUrl && !isShared(connectionOf(existing))
              ? connectionOf(existing).connectionId
              : ownConnectionId,
          // lastValidatedAt intentionally omitted — this row was NOT network-validated.
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
          blogConnectorId: existing?.blogConnectorId,
          // Preserve any existing multi-tenant install→org binding (cinatra#274).
          // This recovery persist has no session, so it never sets a new binding.
          orgId: existing?.orgId,
          runBy: existing?.runBy,
        };
      },
    });

    // Best-effort: let content writes resolve auth through Nango. Never throws.
    await syncWordPressInstanceToNango(nextInstance).catch((err) => {
      // Best-effort Nango sync — the local instance row + the browser→cinatra
      // widget path do not depend on it, so a sync failure must not block the
      // save. But do NOT swallow SILENTLY: a Nango auth/format failure (e.g. a
      // `401 invalid_secret_key_format` from a misconfigured dev secret) would
      // otherwise surface only as a generic "credential unavailable" at write
      // time, masking the real cause. Log a host-owned label + the error message
      // (Axios messages are status-only — NEVER the credential).
      console.warn(
        "[wordpress-api] Nango credential sync failed — WordPress MCP writes will 401 until the credential is stored:",
        err instanceof Error ? err.message : String(err),
      );
      return null;
    });
    // The import may have made a connection again whose site was changed or removed meanwhile.
    await removeConnections(changeSettings, unused, nextInstance);

    return nextInstance;
  }

  async function saveWordPressInstanceFromNangoConnection(input: {
    siteUrl: string;
    providerConfigKey: string;
    connectionId: string;
    orgId?: string;
    runBy?: string;
  }) {
    const changeSettings = settingsChanger();
    const connection = { providerConfigKey: input.providerConfigKey, connectionId: input.connectionId };
    const isThisSite = (instance: WordPressInstanceSettings) => isSameConnection(connectionOf(instance), connection);
    const isBeingRemoved = (notes: SiteConnection[]) => notes.some((note) => isSameConnection(note, connection));
    let known: WordPressInstanceSettings | undefined;
    // Asked of the row as it is stored now; a plain read may answer an earlier one.
    changeSettings((instances, beingRemoved) => {
      if (isBeingRemoved(beingRemoved)) throw new Error(CHANGED_MEANWHILE);
      known = instances.map((instance) => parseInstance(instance)).find(isThisSite);
      return {};
    });

    // NOT gated here (codex round-1 finding, reverting an earlier round-0
    // over-fix). The WordPress materializer calls this function while the
    // generic `/api/nango/connections/save` route runs
    // `handleNangoConnectionSaveRequest`, BEFORE that route's own POST-save
    // `registerSavedConnectionIdentity` call registers the REAL session
    // {userId, activeOrganizationId} (and its PRE-save foreign-identity guard
    // already rejects a request that targets a connection registered to a
    // DIFFERENT owner/org). Gating here — even threading `existing`'s binding —
    // would self-heal-seed an identity from the single-tenant FALLBACK owner
    // whenever no identity row exists yet (a brand-new connection, or an old
    // pre-cinatra#274 row with no captured binding), racing the route's own
    // real-session registration that runs right after and conflicting with it
    // (a spurious 409 on a legitimate first save/reconnect). This call path is
    // ALREADY fully authorized by that surrounding route machinery — it is not
    // part of the w3-residue this module exists to close. Only
    // `resolveWordPressBasicAuth` (the content-editor read/write flows, which
    // genuinely bypass that route) gates in this file.
    const credentials = await resolveWordPressNangoCredentials(input.providerConfigKey, input.connectionId);

    if (!credentials) {
      throw new Error("Unable to load the WordPress credentials from Nango.");
    }

    const validated = await validateWordPressInstanceConnection({
      siteUrl: input.siteUrl,
      username: credentials.username,
      applicationPassword: credentials.password,
    });
    const timestamp = new Date().toISOString();
    const newId = randomUUID();
    const { saved, unused } = storeInstance(changeSettings, {
      now: timestamp,
      isThisSite,
      replacesSameAddress: true,
      build: (existing, { beingRemoved }) => {
        // The connection still belongs to the site it belonged to when it was checked.
        if (existing?.id !== known?.id || isBeingRemoved(beingRemoved)) throw new Error(CHANGED_MEANWHILE);
        return {
          id: existing?.id || newId,
          name: validated.detectedSiteTitle || validated.siteUrl,
          siteUrl: validated.siteUrl,
          username: credentials.username,
          applicationPassword: credentials.password,
          providerConfigKey: input.providerConfigKey,
          connectionId: input.connectionId,
          lastValidatedAt: timestamp,
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
          // Nango re-save path NEVER receives blogConnectorId (Nango knows nothing
          // about Cinatra's connector bindings). Preserve the existing value
          // unconditionally; otherwise a disconnect→reconnect flow would silently
          // drop the operator's site-connector binding and re-route the live site to
          // the generic path.
          blogConnectorId: existing?.blogConnectorId,
          ...(completeBinding(existing) ?? completeBinding(input)),
        };
      },
    });
    await removeConnections(changeSettings, unused);
    return saved;
  }

  async function deleteWordPressInstance(instanceId: string) {
    requireInstanceId(instanceId);
    const changeSettings = settingsChanger();
    const unused = changeSites(changeSettings, (instances) =>
      instances.filter((instance) => parseInstance(instance).id !== instanceId),
    );
    await removeConnections(changeSettings, unused);
  }

  /**
   * Focused setter for the per-instance blog-connector binding. The full
   * `saveWordPressInstance` requires the
   * application password (and re-validates the connection over the network),
   * so the WordPress connection UI's connector-selector cannot reuse it.
   * This changes one field of one stored site (no network call).
   * Pass `connectorId === ""` (or "default") to clear the binding back to
   * the generic path.
   */
  function setWordPressInstanceBlogConnector(instanceId: string, connectorId: string): void {
    requireInstanceId(instanceId);
    const normalized = connectorId.trim();
    const next =
      normalized && normalized !== "default" ? normalized : undefined;
    settingsChanger()((instances) => {
      const place = instances.findIndex((instance) => parseInstance(instance).id === instanceId);
      if (place < 0) {
        throw new Error(`WordPress instance "${instanceId}" not found.`);
      }
      return { instances: instances.with(place, { ...instances[place], blogConnectorId: next }) };
    });
  }

  async function saveWordPressLoggingSettings(enabled: boolean) {
    settingsChanger()(() => ({ loggingEnabled: enabled }));
  }

  async function listWordPressInstances() {
    return getWordPressAPISettings().instances.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async function readLatestPublishedWordPressPost(instance: WordPressInstanceSettings) {
    const auth = await resolveWordPressBasicAuth(instance);
    const params = new URLSearchParams({
      context: "edit",
      status: "publish",
      per_page: "1",
      orderby: "date",
      order: "desc",
    });
    await writeWordPressLogFile({
      label: "wordpress-latest-post",
      kind: "request",
      body: {
        endpoint: buildRESTEndpoint(instance.siteUrl, "/posts", params),
        method: "GET",
        siteUrl: instance.siteUrl,
        username: auth.username,
      },
    });
    const response = await fetchWithTimeout(buildRESTEndpoint(instance.siteUrl, "/posts", params), {
      method: "GET",
      headers: {
        Authorization: auth.authHeader,
        Accept: "application/json",
      },
      cache: "no-store",
    });

    const payload = (await response.json().catch(() => null)) as Array<WordPressPostRecord> | { message?: string } | null;
    await writeWordPressLogFile({
      label: "wordpress-latest-post",
      kind: "response",
      body: {
        status: response.status,
        body: payload,
      },
    });
    if (!response.ok) {
      const message = !Array.isArray(payload) && payload?.message ? payload.message : "Unable to load the latest published WordPress post.";
      throw new Error(message);
    }

    const post = Array.isArray(payload) ? payload[0] : undefined;
    if (!post) {
      return null;
    }

    return {
      apiResponse: post,
      writableTemplate: buildWritableWordPressPostPayload(post),
    };
  }

  function buildWritableWordPressPostPayload(post?: WordPressPostRecord | null): WordPressWritablePostPayload {
    return {
      title: extractRenderedText(post?.title),
      content: extractRenderedText(post?.content),
      excerpt: extractRenderedText(post?.excerpt),
      status: "draft",
      slug: typeof post?.slug === "string" && post.slug.trim() ? post.slug : undefined,
      author: typeof post?.author === "number" ? post.author : undefined,
      comment_status: post?.comment_status,
      ping_status: post?.ping_status,
      format: typeof post?.format === "string" && post.format.trim() ? post.format : undefined,
      sticky: typeof post?.sticky === "boolean" ? post.sticky : undefined,
      template: typeof post?.template === "string" && post.template.trim() ? post.template : undefined,
      categories: Array.isArray(post?.categories) ? post.categories.filter((value): value is number => typeof value === "number") : undefined,
      tags: Array.isArray(post?.tags) ? post.tags.filter((value): value is number => typeof value === "number") : undefined,
      meta: post?.meta && typeof post.meta === "object" ? post.meta : undefined,
      featured_media: typeof post?.featured_media === "number" ? post.featured_media : undefined,
    };
  }

  async function readWordPressPostStatus(input: {
    instance: WordPressInstanceSettings;
    wordpressPostId: number;
    postType?: string;
  }) {
    const auth = await resolveWordPressBasicAuth(input.instance);
    // Pages live under /pages/{id}; posts under /posts/{id} (mirror the
    // read/update post-type routing so status is correct for pages).
    const restPath = input.postType === "page"
      ? `/pages/${input.wordpressPostId}`
      : `/posts/${input.wordpressPostId}`;
    await writeWordPressLogFile({
      label: "wordpress-post-status",
      kind: "request",
      body: {
        endpoint: buildRESTEndpoint(input.instance.siteUrl, restPath, new URLSearchParams({ context: "edit" })),
        method: "GET",
        siteUrl: input.instance.siteUrl,
        username: auth.username,
      },
    });

    const response = await fetchWithTimeout(
      buildRESTEndpoint(input.instance.siteUrl, restPath, new URLSearchParams({ context: "edit" })),
      {
        method: "GET",
        headers: {
          Authorization: auth.authHeader,
          Accept: "application/json",
        },
        cache: "no-store",
      },
    );

    const payload = (await response.json().catch(() => null)) as (WordPressPostRecord & { message?: string; code?: string }) | null;
    await writeWordPressLogFile({
      label: "wordpress-post-status",
      kind: "response",
      body: {
        status: response.status,
        body: payload,
      },
    });

    if (response.status === 404 || payload?.code === "rest_post_invalid_id") {
      return {
        id: input.wordpressPostId,
        status: "deleted",
        adminUrl: `${normalizeSiteUrl(input.instance.siteUrl)}/wp-admin/post.php?post=${input.wordpressPostId}&action=edit`,
        publicUrl: undefined,
      } satisfies WordPressPostStatusRecord;
    }

    if (!response.ok || !payload?.id) {
      throw new Error(payload?.message || "Unable to check the WordPress post status.");
    }

    return {
      id: payload.id,
      status: typeof payload.status === "string" && payload.status.trim() ? payload.status : "unknown",
      adminUrl: `${normalizeSiteUrl(input.instance.siteUrl)}/wp-admin/post.php?post=${payload.id}&action=edit`,
      publicUrl: payload.status === "publish" && typeof payload.link === "string" && payload.link.trim() ? payload.link : undefined,
    } satisfies WordPressPostStatusRecord;
  }

  async function deleteWordPressPost(input: {
    instance: WordPressInstanceSettings;
    wordpressPostId: number;
    postType?: string;
  }) {
    const auth = await resolveWordPressBasicAuth(input.instance);
    // Pages live under /pages/{id}; posts under /posts/{id} (mirror the
    // read/update post-type routing so the delete targets the right collection).
    const restPath = input.postType === "page"
      ? `/pages/${input.wordpressPostId}`
      : `/posts/${input.wordpressPostId}`;
    await writeWordPressLogFile({
      label: "wordpress-delete-post",
      kind: "request",
      body: {
        endpoint: buildRESTEndpoint(input.instance.siteUrl, restPath),
        method: "DELETE",
        siteUrl: input.instance.siteUrl,
        username: auth.username,
      },
    });

    const response = await fetchWithTimeout(buildRESTEndpoint(input.instance.siteUrl, restPath), {
      method: "DELETE",
      headers: {
        Authorization: auth.authHeader,
        Accept: "application/json",
      },
      cache: "no-store",
    });

    const payload = (await response.json().catch(() => null)) as { deleted?: boolean; previous?: WordPressPostRecord; message?: string } | null;
    await writeWordPressLogFile({
      label: "wordpress-delete-post",
      kind: "response",
      body: {
        status: response.status,
        body: payload,
      },
    });

    if (!response.ok) {
      throw new Error(payload?.message || "Unable to delete the WordPress post.");
    }

    return {
      deleted: payload?.deleted === true,
      previousStatus: typeof payload?.previous?.status === "string" ? payload.previous.status : undefined,
    };
  }

  // cinatra#1214 S1 — the direct-REST in-admin get/update helpers
  // (`updateWordPressPost` → `POST /wp/v2/(posts|pages)/{id}` and
  // `readWordPressPost` → `GET /wp/v2/(posts|pages)/{id}?context=edit`) were
  // DELETED. The two in-admin editing tool names that replaced them (the
  // dedicated post-read + post-update pair) were themselves later deleted
  // (cinatra-ai/cinatra#2022 PR-θ) after their transport was retargeted onto
  // the governed connector-instance invoker (`ewpa/get-post` /
  // `ewpa/update-post`, PR-τ) — no direct `/wp/v2/*` egress with a stored
  // credential ever came back on the in-admin path. The remaining carve-out
  // members (uploadMedia / deletePost / readPostStatus) keep their direct-REST
  // path per the design §C carve-out; `createDraft` / `updateDraftMeta` /
  // `listPublished*` were retired alongside them (cinatra#2022 S7 — those
  // three legs re-pointed onto the governed invoker from cinatra core's
  // blog-publish path, PR-β, leaving no caller for the direct-REST versions;
  // `readLatestPublishedWordPressPost` stays even though its OWN blog-publish
  // call site also moved to the invoker — it remains a required member of the
  // `@cinatra-ai/host:wordpress-mcp` capability's structural guard in cinatra
  // core, `connector-client-providers.ts`'s `isWordPressInstanceAdminClient`).
  // `resolveWordPressBasicAuth` is now ALSO exposed (below, in the return) as
  // the MCP client's Basic-auth seam.

  function inferFileExtension(mimeType: string) {
    switch (mimeType) {
      case "image/png":
        return "png";
      case "image/webp":
        return "webp";
      case "image/gif":
        return "gif";
      case "image/jpeg":
        return "jpg";
      default:
        return undefined;
    }
  }

  async function uploadWordPressMedia(input: {
    instance: WordPressInstanceSettings;
    imageBase64: string;
    imageMimeType: string;
    title: string;
  }) {
    const auth = await resolveWordPressBasicAuth(input.instance);
    const filenameBase = input.title.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "blog-post-image";
    const filename = `${filenameBase}.${inferFileExtension(input.imageMimeType) ?? "jpg"}`;
    await writeWordPressLogFile({
      label: "wordpress-upload-media",
      kind: "request",
      body: {
        endpoint: buildRESTEndpoint(input.instance.siteUrl, "/media"),
        method: "POST",
        siteUrl: input.instance.siteUrl,
        username: auth.username,
        fileName: filename,
        mimeType: input.imageMimeType,
      },
    });
    const response = await fetchWithTimeout(buildRESTEndpoint(input.instance.siteUrl, "/media"), {
      method: "POST",
      headers: {
        Authorization: auth.authHeader,
        "Content-Type": input.imageMimeType,
        "Content-Disposition": `attachment; filename="${filename}"`,
        Accept: "application/json",
      },
      body: Buffer.from(input.imageBase64, "base64"),
      cache: "no-store",
    });

    const payload = (await response.json().catch(() => null)) as { id?: number; source_url?: string; message?: string } | null;
    await writeWordPressLogFile({
      label: "wordpress-upload-media",
      kind: "response",
      body: {
        status: response.status,
        body: payload,
      },
    });
    if (!response.ok || !payload?.id) {
      throw new Error(payload?.message || "Unable to upload the featured image to WordPress.");
    }

    return {
      mediaId: payload.id,
      sourceUrl: payload.source_url,
    };
  }

  function matchesImageSignature(bytes: Buffer, mimeType: string) {
    switch (mimeType) {
      case "image/png":
        return bytes.toString("hex", 0, 8) === "89504e470d0a1a0a";
      case "image/jpeg":
        return bytes.toString("hex", 0, 3) === "ffd8ff";
      case "image/gif": {
        const version = bytes.toString("latin1", 0, 6);
        return version === "GIF87a" || version === "GIF89a";
      }
      case "image/webp":
        return bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";
      default:
        return false;
    }
  }

  /**
   * Send one file to the site's media library and say what is known afterwards
   * (cinatra#4893). It sends the file once, never repeats it and never throws:
   *   - `done`: the site answered with the id of the new media item;
   *   - `refused`: it is known that no media item was made. Nothing was sent, or
   *     the address the file was sent to refused it (`MEDIA_REFUSED_STATUSES`);
   *   - `not-known`: every other end. The file may be on the site.
   *
   * Before reading credentials or logging, it refuses unsupported types and files
   * whose first bytes do not match the given type. It only checks the signature.
   *
   * A redirect is not followed. The answer of another page would say nothing about
   * the file: a site can take the file and then redirect to a page that is missing.
   *
   * `uploadWordPressMedia` above keeps its own contract for its caller.
   */
  async function sendWordPressMedia(input: {
    instance: WordPressInstanceSettings;
    bytes: Uint8Array;
    mimeType: string;
    title: string;
  }): Promise<WordPressMediaAnswer> {
    const { instance, mimeType } = input;
    const extension = inferFileExtension(mimeType);
    if (!extension) {
      return { state: "refused", reason: `Unsupported image type: ${mimeType || "(empty)"}.` };
    }
    // Start each log entry in order without waiting for capture.
    const log = (kind: "request" | "response", body: unknown) => {
      void writeWordPressLogFile({ label: "wordpress-send-media", kind, body }).catch(() => undefined);
    };
    let endpoint: string;
    let init: RequestInit;
    try {
      const bytes = Buffer.from(input.bytes);
      if (!matchesImageSignature(bytes, mimeType)) {
        return { state: "refused", reason: `The file's first bytes do not match ${mimeType}.` };
      }
      const auth = await resolveWordPressBasicAuth(instance);
      const name = input.title.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "image";
      const filename = `${name}.${extension}`;
      endpoint = buildRESTEndpoint(instance.siteUrl, "/media");
      init = {
        method: "POST",
        headers: {
          Authorization: auth.authHeader,
          "Content-Type": mimeType,
          "Content-Disposition": `attachment; filename="${filename}"`,
          Accept: "application/json",
        },
        body: bytes,
        cache: "no-store",
        redirect: "manual",
      };
      log("request", {
        endpoint, method: "POST", siteUrl: instance.siteUrl, username: auth.username, fileName: filename, mimeType,
        sizeBytes: bytes.byteLength,
      });
    } catch (error) {
      return { state: "refused", reason: reasonOf(error) };
    }

    // From here on the file may have reached the site.
    try {
      const response = await fetchWithTimeout(endpoint, init, { timeoutMs: MEDIA_TIMEOUT_MS });
      const { status } = response;
      const payload: unknown = await response.json().catch(() => null);
      const { id, source_url: sourceUrl, message } = (payload ?? {}) as Record<string, unknown>;
      log("response", { status, body: payload });
      const said = typeof message === "string" && message.trim() !== "" ? `: ${message.trim().slice(0, 300)}` : ".";
      if (MEDIA_REFUSED_STATUSES.has(status)) {
        return { state: "refused", reason: `The site answered with status ${status}${said}` };
      }
      if (status >= 300 && status < 400) {
        return { state: "not-known", reason: `The site answered with a redirect (status ${status}), which was not followed.` };
      }
      if (status !== 200 && status !== 201) {
        return { state: "not-known", reason: `The site answered with status ${status}${said}` };
      }
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
        return { state: "not-known", reason: "The site's answer names no media item." };
      }
      return { state: "done", mediaId: id, ...(typeof sourceUrl === "string" && sourceUrl !== "" ? { sourceUrl } : {}) };
    } catch (error) {
      return { state: "not-known", reason: reasonOf(error) };
    }
  }

  async function syncWordPressInstanceToNango(instance: WordPressInstanceSettings) {
    if (!nango().isNangoConfigured()) {
      return;
    }

    await nango().ensureNangoIntegration({
      provider: "private-api-basic",
      providerConfigKey: instance.providerConfigKey ?? nango().providerConfigKeys.wordpress,
      displayName: "WordPress API",
    });

    await nango().importNangoConnection({
      connectorKey: "wordpress",
      providerConfigKey: instance.providerConfigKey ?? nango().providerConfigKeys.wordpress,
      connectionId: instance.connectionId ?? instance.id,
      credentials: {
        type: "BASIC",
        username: instance.username,
        password: instance.applicationPassword,
      },
      metadata: {
        siteUrl: instance.siteUrl,
      },
      endUser: {
        id: instance.id,
        display_name: instance.name,
      },
      tags: {
        site_url: instance.siteUrl,
      },
    });

    // Instance-import seam (cinatra#967, W3 residue): seed the connection's
    // identity row NOW, at save time, so a new/reconnected instance is never
    // left to rely solely on the read-time self-heal in
    // `resolveWordPressBasicAuth`. Best-effort — a seeding failure (e.g. no
    // resolvable owner) must never block the save; the read-time gate
    // self-heals or falls back to the ungated legacy path exactly the same way.
    await connectionGate()
      .resolveOrSeedInstanceIdentity({
        connectorKey: "wordpress",
        connectionId: instance.connectionId ?? instance.id,
        binding: { orgId: instance.orgId, runBy: instance.runBy },
      })
      .catch((err) => {
        console.warn(
          "[wordpress-api] instance identity seeding failed (non-blocking):",
          err instanceof Error ? err.message : String(err),
        );
        return null;
      });
  }

  // ---------------------------------------------------------------------------
  // cinatra/v1/webhooks subscription client
  // Uses DIRECT Basic auth (instance.username + instance.applicationPassword),
  // NOT resolveWordPressBasicAuth(), because this must work in environments
  // without Nango configured.
  // URL form uses index.php?rest_route= so it works without pretty permalinks
  // (Pitfall 3).
  // ---------------------------------------------------------------------------

  // Builds the endpoint URL in index.php?rest_route=/cinatra/v1/webhooks form
  // (and /cinatra/v1/webhooks/{id} for single subscriptions) so it works on
  // WordPress sites without pretty permalinks enabled.
  function buildCinatraWebhooksEndpoint(siteUrl: string, subscriptionId?: string) {
    const normalized = normalizeSiteUrl(siteUrl);
    const route = subscriptionId
      ? `/cinatra/v1/webhooks/${encodeURIComponent(subscriptionId)}`
      : `/cinatra/v1/webhooks`;
    return `${normalized}/index.php?rest_route=${route}`;
  }

  function buildDirectBasicAuthHeader(
    instance: Pick<WordPressInstanceSettings, "username" | "applicationPassword">,
  ) {
    return `Basic ${Buffer.from(`${instance.username}:${instance.applicationPassword}`).toString("base64")}`;
  }

  async function listWordPressWebhookSubscriptions(
    instance: Pick<WordPressInstanceSettings, "siteUrl" | "username" | "applicationPassword">,
  ): Promise<WordPressWebhookSubscription[]> {
    const endpoint = buildCinatraWebhooksEndpoint(instance.siteUrl);
    const response = await fetchWithTimeout(endpoint, {
      method: "GET",
      headers: {
        Authorization: buildDirectBasicAuthHeader(instance),
        Accept: "application/json",
      },
      cache: "no-store",
    });

    const payload = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      const message =
        payload && typeof payload === "object" && "error" in payload && typeof (payload as { error: unknown }).error === "string"
          ? (payload as { error: string }).error
          : `WordPress returned HTTP ${response.status} while listing webhook subscriptions.`;
      throw new Error(message);
    }

    if (!Array.isArray(payload)) {
      return [];
    }
    return payload.filter(
      (item): item is WordPressWebhookSubscription =>
        !!item &&
        typeof item === "object" &&
        typeof (item as { id?: unknown }).id === "string" &&
        typeof (item as { event_type?: unknown }).event_type === "string" &&
        typeof (item as { target_url?: unknown }).target_url === "string",
    );
  }

  async function registerWordPressWebhookSubscription(
    instance: Pick<WordPressInstanceSettings, "siteUrl" | "username" | "applicationPassword">,
    subscription: {
      event_type: string;
      target_url: string;
      post_types?: string[];
    },
  ): Promise<WordPressWebhookSubscription> {
    const endpoint = buildCinatraWebhooksEndpoint(instance.siteUrl);
    const response = await fetchWithTimeout(endpoint, {
      method: "POST",
      headers: {
        Authorization: buildDirectBasicAuthHeader(instance),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        event_type: subscription.event_type,
        target_url: subscription.target_url,
        post_types: subscription.post_types ?? [],
      }),
      cache: "no-store",
    });

    const payload = (await response.json().catch(() => null)) as unknown;

    // 201 = newly created, 409 = already existed — both are "success" from Cinatra's POV.
    if (response.status === 201 || response.status === 409) {
      if (
        payload &&
        typeof payload === "object" &&
        typeof (payload as { id?: unknown }).id === "string"
      ) {
        return payload as WordPressWebhookSubscription;
      }
      throw new Error("WordPress accepted the subscription but returned an unexpected body.");
    }

    const message =
      payload && typeof payload === "object" && "error" in payload && typeof (payload as { error: unknown }).error === "string"
        ? (payload as { error: string }).error
        : `WordPress returned HTTP ${response.status} while registering the webhook subscription.`;
    throw new Error(message);
  }

  async function deleteWordPressWebhookSubscription(
    instance: Pick<WordPressInstanceSettings, "siteUrl" | "username" | "applicationPassword">,
    subscriptionId: string,
  ): Promise<void> {
    const endpoint = buildCinatraWebhooksEndpoint(instance.siteUrl, subscriptionId);
    const response = await fetchWithTimeout(endpoint, {
      method: "DELETE",
      headers: {
        Authorization: buildDirectBasicAuthHeader(instance),
        Accept: "application/json",
      },
      cache: "no-store",
    });

    if (response.status === 404) {
      // Idempotent — treat already-gone as success.
      return;
    }
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as unknown;
      const message =
        payload && typeof payload === "object" && "error" in payload && typeof (payload as { error: unknown }).error === "string"
          ? (payload as { error: string }).error
          : `WordPress returned HTTP ${response.status} while deleting the webhook subscription.`;
      throw new Error(message);
    }
  }

  /**
   * REMOTE-ASSIST catalog-plugin install (cinatra#2021 S6/delta). A
   * `POST /wp/v2/plugins` call requesting ONLY
   * `REMOTE_ASSIST_CATALOG_PLUGIN_SLUG` with `status:"inactive"` (never
   * defaulting to active — WordPress additionally requires
   * `activate_plugins` whenever the requested status is not `"inactive"`, so
   * this call only ever needs `install_plugins`), through the SAME
   * `resolveWordPressBasicAuth` credential path every other writer in this
   * client uses (Nango + the #1077 use-gate + request/response audit
   * capture below) — no new credential handling. WordPress's own REST
   * capability check is the SOLE authority: a `403` is returned as its own
   * `forbidden` outcome, never retried, never treated as grounds to resolve
   * a different credential or re-authenticate as someone else. Any other
   * non-2xx response, timeout, or transport failure returns `error` with the
   * WordPress REST message VERBATIM when one was returned. Never throws —
   * every path (missing instance, credential-resolution failure, network
   * failure, non-2xx response) resolves a typed outcome so a caller can
   * render it without an uncaught rejection.
   */
  async function installCatalogPluginRemote(instanceId: string): Promise<InstallCatalogPluginOutcome> {
    const instance = readWordPressInstanceById(instanceId);
    if (!instance) {
      return {
        outcome: "error",
        status: 0,
        wpMessage: "This WordPress instance is no longer configured.",
      };
    }

    let auth: { username: string; authHeader: string };
    try {
      auth = await resolveWordPressBasicAuth(instance);
    } catch (err) {
      return {
        outcome: "error",
        status: 0,
        wpMessage:
          err instanceof Error ? err.message : "Could not resolve this site's connection credential.",
      };
    }

    const endpoint = buildRESTEndpoint(instance.siteUrl, "/plugins");
    const requestBody = { slug: REMOTE_ASSIST_CATALOG_PLUGIN_SLUG, status: "inactive" as const };

    // No-throw audit wrapper: `writeWordPressLogFile` awaits the host capture
    // surface unguarded, which is fine for this client's throw-on-error
    // members but would let a capture failure reject PAST this member's
    // typed-outcome contract — including after WordPress already responded. A
    // failed audit write must never change the install outcome.
    const logInstallEvent = async (kind: "request" | "response", body: unknown) => {
      try {
        await writeWordPressLogFile({
          label: "wordpress-install-catalog-plugin-remote",
          kind,
          body,
        });
      } catch {
        // Swallowed by design — the capture channel is best-effort here.
      }
    };

    await logInstallEvent("request", {
      endpoint,
      method: "POST",
      siteUrl: instance.siteUrl,
      username: auth.username,
      body: requestBody,
    });

    let response: Response;
    try {
      response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: {
          Authorization: auth.authHeader,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(requestBody),
        cache: "no-store",
      });
    } catch (err) {
      const wpMessage = err instanceof Error ? err.message : "Could not reach this site.";
      await logInstallEvent("response", { status: 0, error: wpMessage });
      return { outcome: "error", status: 0, wpMessage };
    }

    const payload = (await response.json().catch(() => null)) as
      | { plugin?: string; status?: string; code?: string; message?: string }
      | null;

    await logInstallEvent("response", { status: response.status, body: payload });

    if (response.status === 403) {
      return { outcome: "forbidden", status: 403 };
    }
    if (response.ok) {
      return {
        outcome: "installed",
        status: response.status,
        plugin: payload?.plugin ?? REMOTE_ASSIST_CATALOG_PLUGIN_SLUG,
      };
    }

    return {
      outcome: "error",
      status: response.status,
      wpCode: payload?.code,
      wpMessage:
        payload?.message ||
        `WordPress returned HTTP ${response.status} while installing ${REMOTE_ASSIST_CATALOG_PLUGIN_SLUG}.`,
    };
  }

  return {
    getWordPressAPISettings,
    getWordPressLoggingSettings,
    getWordPressAPIStatus,
    readWordPressInstanceById,
    validateWordPressInstanceConnection,
    saveWordPressInstance,
    persistLocalDevWordPressInstanceUnvalidated,
    saveWordPressInstanceFromNangoConnection,
    deleteWordPressInstance,
    setWordPressInstanceBlogConnector,
    saveWordPressLoggingSettings,
    listWordPressInstances,
    readLatestPublishedWordPressPost,
    readWordPressPostStatus,
    deleteWordPressPost,
    resolveWordPressBasicAuth,
    uploadWordPressMedia,
    sendWordPressMedia,
    listWordPressWebhookSubscriptions,
    registerWordPressWebhookSubscription,
    deleteWordPressWebhookSubscription,
    installCatalogPluginRemote,
  };
}
