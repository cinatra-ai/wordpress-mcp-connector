// Connector-owned dev-setup hook — WordPress app-password reconcile + first
// wire (relocated from the host's dev-auto-setup suite with cinatra#976; the
// assertions are the same discipline, rebased onto the hook's explicit deps):
//   - reuse on a valid probe (no mint, no rotate)
//   - rotate ONLY on a definite 401/403
//   - NEVER rotate on transient/unreachable (no app-password churn)
//   - BOTH halves (connector metadata + Nango) verified after a rotate
//   - URL-keyed probe cache invalidated only on a verified rotate
//   - resilient first wire (#260 Step 7): validation throw → unvalidated
//     complete persist, widget config still pushable
//
// SECRET BOUNDARY: assertions only ever check statuses/booleans/equality —
// never log a credential.

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

import {
  ensureWordPressAppPasswordReconciled,
  firstWireWordPressInstance,
  LOCAL_WORDPRESS,
  runDevSetup,
  type WordPressDevSetupDeps,
} from "../dev-setup";

const FRESH_APP_PW = "abcd EFGH ijkl MNOP";

function stubFetchStatus(status: number) {
  vi.stubGlobal("fetch", vi.fn(async () => ({ status }) as Response));
}

type Deps = {
  deps: WordPressDevSetupDeps;
  docker: ReturnType<typeof vi.fn>;
  getNangoCredentials: ReturnType<typeof vi.fn>;
  devSaveInstance: ReturnType<typeof vi.fn>;
  devPersistLocalInstanceUnvalidated: ReturnType<typeof vi.fn>;
  devInvalidateProbeCache: ReturnType<typeof vi.fn>;
  readInstanceById: ReturnType<typeof vi.fn>;
};

function makeDeps(): Deps {
  const docker = vi.fn(() => ({ code: 0, out: "" }));
  const getNangoCredentials = vi.fn();
  const devSaveInstance = vi.fn(async () => ({ id: "wp-1" }));
  const devPersistLocalInstanceUnvalidated = vi.fn(async () => ({ id: "wp-1" }));
  const devInvalidateProbeCache = vi.fn();
  const readInstanceById = vi.fn(() => null);
  const deps = {
    wp: {
      listInstances: vi.fn(() => []),
      readInstanceById,
      devSaveInstance,
      devPersistLocalInstanceUnvalidated,
      devInvalidateProbeCache,
    },
    widgetAuth: {
      read: vi.fn(() => ({ apiKey: "wp-widget-uuid", generatedAt: "now" })),
      generate: vi.fn(() => ({ apiKey: "wp-widget-uuid", generatedAt: "now" })),
    },
    nango: {
      getNangoCredentials,
      providerConfigKeys: { wordpress: "cinatra-wordpress" },
    },
    helpers: {
      probeDockerContainer: vi.fn(() => true),
      probeHttp: vi.fn(() => true),
      probeHttpAnswered: vi.fn(() => true),
      probeHttpReachableWithRetry: vi.fn(async () => true),
      dockerExecCapture: docker,
      isLocalhostUrl: vi.fn(() => true),
      trimTrailingSlashes: (input: string) => {
        let end = input.length;
        while (end > 0 && input.charCodeAt(end - 1) === 47) end--;
        return input.slice(0, end);
      },
    },
    log: vi.fn(),
  } as unknown as WordPressDevSetupDeps;
  return {
    deps,
    docker,
    getNangoCredentials,
    devSaveInstance,
    devPersistLocalInstanceUnvalidated,
    devInvalidateProbeCache,
    readInstanceById,
  };
}

const wpInput = {
  instanceId: "wp-1",
  siteUrl: "http://localhost:8080",
  username: "admin",
  providerConfigKey: "cinatra-wordpress",
  connectionId: "wp-1",
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("runDevSetup", () => {
  async function start(resolveEnvOverrides: (packageName: string) => Record<string, string>) {
    const t = makeDeps();
    const { deps, docker } = t;
    docker.mockReturnValue({ code: 0, out: "test-password" });
    const resolve = vi.fn(resolveEnvOverrides);
    const providers: Record<string, unknown> = {
      "@cinatra-ai/host:connector-config": { resolveEnvOverrides: resolve },
      "@cinatra-ai/host:wordpress-mcp": deps.wp,
      "@cinatra-ai/host:wordpress-widget-auth": deps.widgetAuth,
      "nango-system": { ...deps.nango, isNangoConfigured: () => true },
    };
    const mintDevConnectCredential = vi.fn(() => null);
    const result = await runDevSetup({
      ...deps,
      browserBaseUrl: "http://localhost:3000",
      mintDevConnectCredential,
      capabilities: { resolveProviders: (id: string) => [{ packageName: "host", impl: providers[id] }] },
    } as unknown as Parameters<typeof runDevSetup>[0]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith("@cinatra-ai/wordpress-mcp-connector");
    return { result, helpers: deps.helpers, docker, save: t.devSaveInstance, mintDevConnectCredential, log: deps.log };
  }

  it("uses the Compose prefix and HTTP port throughout setup", async () => {
    const { result, helpers, docker, save, mintDevConnectCredential, log } = await start(() => ({
      devContainerPrefix: "cinatra-alternate-2",
      devHttpPort: "9180",
    }));
    const siteUrl = "http://localhost:9180";
    expect(result).toMatchObject({ status: "created", siteUrl });
    expect(helpers.probeDockerContainer).toHaveBeenCalledWith("cinatra-alternate-2-1");
    expect(helpers.probeHttp).toHaveBeenCalledWith(siteUrl + "/");
    expect(new Set(docker.mock.calls.map(([container]) => container))).toEqual(new Set(["cinatra-alternate-2-1"]));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ siteUrl }));
    expect(mintDevConnectCredential).toHaveBeenCalledWith("wordpress", siteUrl);
    const calls = [helpers.probeDockerContainer, helpers.probeHttp, docker, save, mintDevConnectCredential, log]
      .map((fn) => JSON.stringify(vi.mocked(fn).mock.calls)).join("\n");
    expect(calls).not.toContain(LOCAL_WORDPRESS.containerName);
    expect(calls).not.toContain(LOCAL_WORDPRESS.siteUrl);
  });

  it.each([
    ["80", "http://localhost"],
    ["0080", "http://localhost"],
    ["9180", "http://localhost:9180"],
  ])("finds the same instance at the second boot with port %s", async (devHttpPort, siteUrl) => {
    const { deps, docker, getNangoCredentials, devSaveInstance } = makeDeps();
    docker.mockReturnValue({ code: 0, out: "test-password" });
    getNangoCredentials.mockResolvedValue({ username: "admin", password: "test-password" });
    stubFetchStatus(200);
    // Keeps an address as the store of the sites does: without a default port.
    const stored: Array<{ id: string; siteUrl: string; username: string }> = [];
    devSaveInstance.mockImplementation(async (input: { id?: string; siteUrl: string; username: string }) => {
      const row = { id: input.id ?? `wp-${stored.length + 1}`, siteUrl: new URL(input.siteUrl).origin, username: input.username };
      stored.push(row);
      return row;
    });
    vi.mocked(deps.wp.listInstances).mockImplementation(() => stored as never);
    const providers: Record<string, unknown> = {
      "@cinatra-ai/host:connector-config": { resolveEnvOverrides: () => ({ devHttpPort }) },
      "@cinatra-ai/host:wordpress-mcp": deps.wp,
      "@cinatra-ai/host:wordpress-widget-auth": deps.widgetAuth,
      "nango-system": { ...deps.nango, isNangoConfigured: () => true },
    };
    const boot = () =>
      runDevSetup({
        ...deps,
        browserBaseUrl: "http://localhost:3000",
        mintDevConnectCredential: () => null,
        capabilities: { resolveProviders: (id: string) => [{ packageName: "host", impl: providers[id] }] },
      } as unknown as Parameters<typeof runDevSetup>[0]);
    const minted = () => docker.mock.calls.filter(([, args]) => (args as string[]).includes("application-password")).length;

    expect(await boot()).toMatchObject({ status: "created", siteUrl });
    expect(minted()).toBe(1);
    const second = await boot();
    expect(second).toMatchObject({ status: "already-wired", siteUrl });
    expect((second as { detail?: string }).detail).toContain("instance wp-1 ");
    expect(stored).toEqual([{ id: "wp-1", siteUrl, username: "admin" }]);
    expect(minted()).toBe(1);
  });

  it.each([
    ["absent", {}],
    ["empty", { devContainerPrefix: "", devHttpPort: "" }],
  ])("uses the defaults when the overrides are %s", async (_what, overrides) => {
    const { result, helpers } = await start(() => overrides as Record<string, string>);
    expect(result).toMatchObject({ status: "created", siteUrl: LOCAL_WORDPRESS.siteUrl });
    expect(helpers.probeDockerContainer).toHaveBeenCalledWith(LOCAL_WORDPRESS.containerName);
  });

  // Another installation may be configured while the default container runs too.
  it.each<[string, (id: string) => unknown]>([
    ["the reading fails", () => [{ packageName: "host", impl: { resolveEnvOverrides: () => { throw new Error("private host error"); } } }]],
    ["the reading gives no answer", () => [{ packageName: "host", impl: { resolveEnvOverrides: () => undefined } }]],
    ["the host has no reader", () => [{ packageName: "host", impl: {} }]],
    ["the host service is missing", () => []],
    ["the host service cannot be looked up", () => { throw new Error("private host error"); }],
  ])("skips the setup and touches no container when %s", async (_what, configProviders) => {
    const { deps, docker, devSaveInstance, devPersistLocalInstanceUnvalidated } = makeDeps();
    docker.mockReturnValue({ code: 0, out: "test-password" });
    const providers: Record<string, unknown> = {
      "@cinatra-ai/host:wordpress-mcp": deps.wp,
      "@cinatra-ai/host:wordpress-widget-auth": deps.widgetAuth,
      "nango-system": { ...deps.nango, isNangoConfigured: () => true },
    };
    const mintDevConnectCredential = vi.fn(() => null);
    const result = await runDevSetup({
      ...deps,
      browserBaseUrl: "http://localhost:3000",
      mintDevConnectCredential,
      capabilities: {
        resolveProviders: (id: string) =>
          id === "@cinatra-ai/host:connector-config" ? configProviders(id) : [{ packageName: "host", impl: providers[id] }],
      },
    } as unknown as Parameters<typeof runDevSetup>[0]);
    expect(result).toEqual({
      status: "skipped",
      reason: "the container prefix and the HTTP port of the development services could not be read",
    });
    for (const call of [deps.helpers.probeDockerContainer, deps.helpers.probeHttp, docker, devSaveInstance, devPersistLocalInstanceUnvalidated, mintDevConnectCredential]) {
      expect(call).not.toHaveBeenCalled();
    }
    expect(vi.mocked(deps.log).mock.calls.flat().join("\n")).not.toContain("private host error");
  });

  it.each(["alternate", "cinatra", "cinatra-", "cinatra-WP", "cinatra_wp", "cinatra--wp", "my-cinatra-wp", "cinatra-wp/x"])("skips the container prefix %s, which the host cannot reach, before probing", async (devContainerPrefix) => {
    const { result, helpers, docker } = await start(() => ({ devContainerPrefix }));
    expect(result).toEqual({
      status: "skipped",
      reason: "Invalid prefix for CINATRA_EXT_CINATRA_HAI_SWORDPRESS_HMCP_HCONNECTOR__DEV_CONTAINER_PREFIX (see cinatra/dev/README.md of the wordpress-mcp-connector folder)",
    });
    expect(helpers.probeDockerContainer).not.toHaveBeenCalled();
    expect(helpers.probeHttp).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
  });

  it("makes a new password for a stored site in the configured container only", async () => {
    const { deps, docker, getNangoCredentials } = makeDeps();
    docker.mockReturnValue({ code: 0, out: "test-password" });
    getNangoCredentials.mockResolvedValue({ username: "admin", password: "test-password" });
    stubFetchStatus(401);
    const site = { id: "wp-7", siteUrl: "http://localhost:9180", username: "admin" };
    vi.mocked(deps.wp.listInstances).mockReturnValue([site] as never);
    const providers: Record<string, unknown> = {
      "@cinatra-ai/host:connector-config": { resolveEnvOverrides: () => ({ devContainerPrefix: "cinatra-alternate", devHttpPort: "9180" }) },
      "@cinatra-ai/host:wordpress-mcp": deps.wp,
      "@cinatra-ai/host:wordpress-widget-auth": deps.widgetAuth,
      "nango-system": { ...deps.nango, isNangoConfigured: () => true },
    };
    const result = await runDevSetup({
      ...deps,
      browserBaseUrl: "http://localhost:3000",
      mintDevConnectCredential: () => null,
      capabilities: { resolveProviders: (id: string) => [{ packageName: "host", impl: providers[id] }] },
    } as unknown as Parameters<typeof runDevSetup>[0]);
    expect(result).toMatchObject({ siteUrl: site.siteUrl });
    expect(docker.mock.calls.filter(([, args]) => (args as string[]).includes("application-password"))).not.toEqual([]);
    expect(new Set(docker.mock.calls.map(([container]) => container))).toEqual(new Set(["cinatra-alternate-1"]));
  });

  it.each(["0", "65536", "1.5", "1e2", "bad"])("skips invalid HTTP port %s before probing", async (devHttpPort) => {
    const { result, helpers, docker } = await start(() => ({ devHttpPort }));
    expect(result).toEqual({
      status: "skipped",
      reason: "Invalid port for CINATRA_EXT_CINATRA_HAI_SWORDPRESS_HMCP_HCONNECTOR__DEV_HTTP_PORT",
    });
    expect(helpers.probeDockerContainer).not.toHaveBeenCalled();
    expect(helpers.probeHttp).not.toHaveBeenCalled();
    expect(docker).not.toHaveBeenCalled();
  });

  it("points to the README when the plugin is missing in the container", async () => {
    const { deps, docker } = makeDeps();
    docker.mockReturnValue({ code: 1, out: "" });
    const capabilities = { resolveProviders: () => [{ packageName: "host", impl: { resolveEnvOverrides: () => ({}) } }] };
    expect(await runDevSetup({ helpers: deps.helpers, capabilities } as unknown as Parameters<typeof runDevSetup>[0])).toEqual({
      status: "skipped",
      reason: "the Cinatra plugin is missing in the WordPress container (see cinatra/dev/README.md of the wordpress-mcp-connector folder)",
    });
  });

  it("points to the connector's development services when the container is stopped", async () => {
    const { deps } = makeDeps();
    vi.mocked(deps.helpers.probeDockerContainer).mockReturnValueOnce(false);
    const capabilities = { resolveProviders: () => [{ packageName: "host", impl: { resolveEnvOverrides: () => ({}) } }] };
    expect(await runDevSetup({ helpers: deps.helpers, capabilities } as unknown as Parameters<typeof runDevSetup>[0])).toEqual({
      status: "skipped",
      reason: "cinatra-wordpress-1 not running (start the development services of the wordpress-mcp-connector folder, see cinatra/dev/README.md there)",
    });
  });
});

describe("ensureWordPressAppPasswordReconciled", () => {
  it("REUSE on a 200 probe — no mint, no rotate, no cache eviction", async () => {
    const t = makeDeps();
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: "good-pw" });
    stubFetchStatus(200);

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r).toMatchObject({ working: true, rotated: false });
    expect(t.docker).not.toHaveBeenCalled(); // no wp-cli mint
    expect(t.devSaveInstance).not.toHaveBeenCalled();
    expect(t.devInvalidateProbeCache).not.toHaveBeenCalled();
  });

  it("ROTATE only on a definite 401 — mints, re-saves, BOTH halves verified, evicts cache", async () => {
    const t = makeDeps();
    t.getNangoCredentials
      .mockResolvedValueOnce({ username: "admin", password: "stale-pw" }) // pre-probe resolve
      .mockResolvedValueOnce({ username: "admin", password: FRESH_APP_PW }); // post-save both-halves readback
    stubFetchStatus(401);
    t.docker.mockReturnValueOnce({ code: 0, out: `${FRESH_APP_PW}\n` });

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r).toMatchObject({ working: true, rotated: true });
    expect(t.devSaveInstance).toHaveBeenCalledWith(
      expect.objectContaining({ id: "wp-1", username: "admin", applicationPassword: FRESH_APP_PW }),
    );
    expect(t.devInvalidateProbeCache).toHaveBeenCalledWith(wpInput.siteUrl);
  });

  it("ROTATE on 403 (also a definite auth failure)", async () => {
    const t = makeDeps();
    t.getNangoCredentials
      .mockResolvedValueOnce({ username: "admin", password: "stale-pw" })
      .mockResolvedValueOnce({ username: "admin", password: FRESH_APP_PW });
    stubFetchStatus(403);
    t.docker.mockReturnValueOnce({ code: 0, out: FRESH_APP_PW });

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r.rotated).toBe(true);
  });

  it("NO rotate on a 5xx (unreachable/transient) — kept-but-UNCONFIRMED (note set), no mint, no churn", async () => {
    const t = makeDeps();
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: "good-pw" });
    stubFetchStatus(503);

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    // working stays true (avoids a false 401 hint + churn) but a note marks it
    // unconfirmed — the caller must NOT label this "valid".
    expect(r).toMatchObject({ working: true, rotated: false });
    expect(r.note).toMatch(/probe-unreachable/);
    expect(t.docker).not.toHaveBeenCalled();
    expect(t.devSaveInstance).not.toHaveBeenCalled();
    expect(t.devInvalidateProbeCache).not.toHaveBeenCalled();
  });

  it("NO rotate on a network error (fetch throws) — treated as unreachable", async () => {
    const t = makeDeps();
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: "good-pw" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r.rotated).toBe(false);
    expect(t.docker).not.toHaveBeenCalled();
  });

  it("NO mint on an unresolved Nango read with NO local credential to repair from (transient) — never litters the app-password list", async () => {
    const t = makeDeps();
    t.getNangoCredentials.mockResolvedValueOnce(null);
    // default readInstanceById → null (no local pw)

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r).toMatchObject({ working: false, rotated: false });
    expect(r.note).toMatch(/credential-unresolved \(kept/);
    expect(t.docker).not.toHaveBeenCalled();
    expect(t.devSaveInstance).not.toHaveBeenCalled();
  });

  it("UNRESOLVED Nango but LOCAL has a usable pw — self-heal: re-sync from local, NO mint", async () => {
    const t = makeDeps();
    // Nango connection went fully missing; local connector-metadata still has the pw.
    t.readInstanceById.mockReturnValueOnce({
      id: "wp-1",
      username: "admin",
      applicationPassword: FRESH_APP_PW,
    } as never);
    t.getNangoCredentials
      .mockResolvedValueOnce(null) // pre-probe resolve → unresolved
      .mockResolvedValueOnce({ username: "admin", password: FRESH_APP_PW }); // post re-sync → now present

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r).toMatchObject({ working: true, rotated: false });
    expect(r.note).toMatch(/nango-resynced-from-local \(was unresolved/);
    expect(t.docker).not.toHaveBeenCalled(); // no mint
    expect(t.devSaveInstance).toHaveBeenCalledWith(
      expect.objectContaining({ applicationPassword: FRESH_APP_PW }),
    );
    expect(t.devInvalidateProbeCache).toHaveBeenCalledWith(wpInput.siteUrl);
  });

  it("BOTH-HALVES: a swallowed Nango-sync failure (readback mismatch) surfaces as not-working", async () => {
    const t = makeDeps();
    // No local pw divergence (readInstanceById → null) → mint path.
    t.getNangoCredentials
      .mockResolvedValueOnce({ username: "admin", password: "stale-pw" }) // pre-probe
      .mockResolvedValueOnce({ username: "admin", password: "stale-pw" }); // post-save STILL stale → Nango didn't sync
    stubFetchStatus(401);
    t.docker.mockReturnValueOnce({ code: 0, out: FRESH_APP_PW });

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r).toMatchObject({ working: false, rotated: false });
    expect(r.note).toMatch(/nango-sync-failed/);
    expect(t.devInvalidateProbeCache).not.toHaveBeenCalled(); // not a verified rotate
  });

  it("CHURN GUARD: when LOCAL holds a fresh pw but Nango is stale (prior rotate's sync failed), RE-SYNC from local — NO new mint", async () => {
    const t = makeDeps();
    t.readInstanceById.mockReturnValueOnce({
      id: "wp-1",
      username: "admin",
      applicationPassword: FRESH_APP_PW,
    } as never);
    t.getNangoCredentials
      .mockResolvedValueOnce({ username: "admin", password: "stale-pw" }) // pre-probe → stale → 401
      .mockResolvedValueOnce({ username: "admin", password: FRESH_APP_PW }); // post re-sync → Nango now matches local
    stubFetchStatus(401);

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r).toMatchObject({ working: true, rotated: false });
    expect(r.note).toMatch(/nango-resynced-from-local/);
    expect(t.docker).not.toHaveBeenCalled(); // CRUCIAL: no new app-password minted (no churn)
    expect(t.devSaveInstance).toHaveBeenCalledWith(
      expect.objectContaining({ applicationPassword: FRESH_APP_PW }), // re-pushes the EXISTING local pw
    );
    expect(t.devInvalidateProbeCache).toHaveBeenCalledWith(wpInput.siteUrl);
  });

  describe.each([
    ["nothing is resolved", null, "local-pw", "local-pw"],
    ["the stored password is a newer one", { username: "admin", password: "stale-pw" }, "local-pw", "local-pw"],
    ["a new password is made", { username: "admin", password: "stale-pw" }, "stale-pw", FRESH_APP_PW],
  ])("the check after the save, when %s", (_when, before, localPw, sent) => {
    it.each([
      [{ providerConfigKey: "another-provider", connectionId: "newer" }, "another-provider/newer"],
      [{ connectionId: "newer" }, "cinatra-wordpress/newer"],
      [{ providerConfigKey: "another-provider" }, "another-provider/wp-1"],
      [{}, "cinatra-wordpress/wp-1"],
    ])("asks the connection in the answer %j, and what it knew for a part that is not in it", async (answer, asked) => {
      for (const lands of [true, false]) {
        const t = makeDeps();
        const held: Record<string, unknown> = { "cinatra-wordpress/wp-1": before };
        t.getNangoCredentials.mockImplementation(async (provider: string, connection: string) => held[`${provider}/${connection}`] ?? null);
        t.readInstanceById.mockReturnValue({ id: "wp-1", username: "admin", applicationPassword: localPw } as never);
        t.docker.mockReturnValue({ code: 0, out: FRESH_APP_PW });
        stubFetchStatus(401);
        t.devSaveInstance.mockImplementation(async () => {
          // The connection that has to be asked has the login only when it landed. The others say the opposite.
          for (const provider of ["cinatra-wordpress", "another-provider", "third-provider"])
            for (const connection of ["wp-1", "newer", "third"]) held[`${provider}/${connection}`] = { username: "admin", password: lands ? "other-pw" : sent };
          held[asked] = { username: "admin", password: lands ? sent : "other-pw" };
          // What is stored by then is another connection again. It is not the one that the save used.
          t.readInstanceById.mockReturnValue({ id: "wp-1", providerConfigKey: "third-provider", connectionId: "third" } as never);
          return { id: "wp-1", ...answer };
        });

        const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

        expect(r.working).toBe(lands);
        expect(t.devSaveInstance).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "wp-1", applicationPassword: sent }));
        expect(t.devInvalidateProbeCache).toHaveBeenCalledTimes(lands ? 1 : 0);
      }
    });
  });

  it("a FAILED mint (wp-cli Error) never overwrites — no re-save", async () => {
    const t = makeDeps();
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: "stale-pw" });
    stubFetchStatus(401);
    t.docker.mockReturnValueOnce({ code: 0, out: "Error: could not create application password" });

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r).toMatchObject({ working: false, rotated: false });
    expect(r.note).toMatch(/mint-failed/);
    expect(t.devSaveInstance).not.toHaveBeenCalled();
  });

  it("a devSaveInstance throw surfaces a FIXED label — no remote response-body text leaks (secret boundary)", async () => {
    const t = makeDeps();
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: "stale-pw" });
    stubFetchStatus(401);
    t.docker.mockReturnValueOnce({ code: 0, out: FRESH_APP_PW });
    t.devSaveInstance.mockRejectedValueOnce(new Error(`WP-BODY-LEAK-${FRESH_APP_PW}`));

    const r = await ensureWordPressAppPasswordReconciled(t.deps, wpInput);

    expect(r).toMatchObject({ working: false, rotated: false });
    expect(r.note).toBe("re-save-failed"); // fixed connector-owned label only
    expect(r.note).not.toContain("WP-BODY-LEAK");
    expect(r.note).not.toContain(FRESH_APP_PW);
  });
});

// ===========================================================================
// WordPress FIRST WIRE (resilient widget config — host #260 Step 7, preserved
// through the cinatra#976 relocation)
// ===========================================================================
describe("firstWireWordPressInstance — resilient first wire", () => {
  const FIRST_WIRE_PW = "wxyz ABCD efgh IJKL";
  // Drive the bounded validated-save retry deterministically + instantly.
  const FAST_RETRY = { maxAttempts: 3, sleep: async () => {} } as const;

  it("HAPPY PATH: validated save + Nango both-halves in sync → working, no fallback", async () => {
    const t = makeDeps();
    t.docker.mockReturnValueOnce({ code: 0, out: `${FIRST_WIRE_PW}\n` }); // mint
    t.devSaveInstance.mockResolvedValueOnce({ id: "validated-1", connectionId: "connection-1", providerConfigKey: "another-provider" } as never);
    // post-save both-halves readback resolves to the minted credential
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: FIRST_WIRE_PW });

    const r = await firstWireWordPressInstance(t.deps, FAST_RETRY);

    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    expect(r.instanceId).toBe("validated-1");
    expect(r.reconcile).toMatchObject({ working: true, rotated: false });
    expect(r.reconcile.note).toMatch(/first-wire minted \+ nango-synced/);
    expect(t.getNangoCredentials).toHaveBeenCalledExactlyOnceWith("another-provider", "connection-1", { forceRefresh: true });
    // A validated first attempt does NOT re-invalidate the probe cache (no retry).
    expect(t.devSaveInstance).toHaveBeenCalledTimes(1);
    expect(t.devInvalidateProbeCache).not.toHaveBeenCalled();
    expect(t.devSaveInstance).toHaveBeenCalledWith(
      expect.objectContaining({
        siteUrl: "http://localhost:8080",
        username: "admin",
        applicationPassword: FIRST_WIRE_PW,
      }),
    );
    // The save adds the site, so it names no id.
    expect(t.devSaveInstance.mock.calls[0][0]).not.toHaveProperty("id");
    expect(t.devPersistLocalInstanceUnvalidated).not.toHaveBeenCalled();
  });

  it("SINGLE-BOOT RETRY (cinatra#1238): a transient first-wire 401 then a validated retry → VALIDATED, no fallback, same minted password", async () => {
    const t = makeDeps();
    t.docker.mockReturnValueOnce({ code: 0, out: `${FIRST_WIRE_PW}\n` }); // mint (once)
    // Attempt 1 throws (transient propagation 401); attempt 2 validates.
    t.devSaveInstance
      .mockRejectedValueOnce(new Error("Nango connected successfully, but WordPress rejected the authenticated API request."))
      .mockResolvedValueOnce({ id: "validated-retry", connectionId: "validated-retry" });
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: FIRST_WIRE_PW });

    const r = await firstWireWordPressInstance(t.deps, FAST_RETRY);

    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    expect(r.instanceId).toBe("validated-retry");
    // A VALIDATED credential in a SINGLE boot — the whole point of #1238.
    expect(r.reconcile).toMatchObject({ working: true, rotated: false });
    expect(r.reconcile.note).toMatch(/first-wire minted \+ nango-synced/);
    // Exactly two validated-save attempts, and NO re-mint (docker exec once).
    expect(t.devSaveInstance).toHaveBeenCalledTimes(2);
    expect(t.docker).toHaveBeenCalledTimes(1);
    // Both attempts used the SAME minted password, and neither names an id: the site is not stored yet.
    const firstPw = t.devSaveInstance.mock.calls[0][0].applicationPassword;
    const secondPw = t.devSaveInstance.mock.calls[1][0].applicationPassword;
    expect(firstPw).toBe(FIRST_WIRE_PW);
    expect(secondPw).toBe(FIRST_WIRE_PW);
    for (const [input] of t.devSaveInstance.mock.calls) expect(input).not.toHaveProperty("id");
    // The probe cache is evicted before the retry so no stale auth_error verdict.
    expect(t.devInvalidateProbeCache).toHaveBeenCalledWith("http://localhost:8080");
    // No fallback to the unvalidated persist.
    expect(t.devPersistLocalInstanceUnvalidated).not.toHaveBeenCalled();
  });

  it("RESILIENCE: validation throws on EVERY attempt → falls back to a COMPLETE local-dev persist + Nango synced; instance still lands", async () => {
    const t = makeDeps();
    t.docker.mockReturnValueOnce({ code: 0, out: FIRST_WIRE_PW }); // mint
    t.devSaveInstance.mockRejectedValue(new Error("Unable to retrieve the WordPress site title."));
    t.devPersistLocalInstanceUnvalidated.mockResolvedValueOnce({
      id: "fallback-1",
      connectionId: "connection-1",
    });
    // post-persist both-halves readback resolves to the minted credential
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: FIRST_WIRE_PW });

    const r = await firstWireWordPressInstance(t.deps, FAST_RETRY);

    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    // All attempts exhausted before the fallback, and none of them names an id.
    expect(t.devSaveInstance).toHaveBeenCalledTimes(3);
    for (const [input] of t.devSaveInstance.mock.calls) expect(input).not.toHaveProperty("id");
    // The fallback's persisted id is the source of truth for the widget config.
    expect(r.instanceId).toBe("fallback-1");
    // Credential unconfirmed (validation never passed) but the instance is
    // persisted + Nango synced — so the widget config WILL be pushed.
    expect(r.reconcile).toMatchObject({ working: false, rotated: false });
    expect(r.reconcile.note).toMatch(/instance persisted \+ nango-synced/);
    expect(t.getNangoCredentials).toHaveBeenCalledExactlyOnceWith("cinatra-wordpress", "connection-1", { forceRefresh: true });
    // The unvalidated fallback received the SAME minted credential.
    expect(t.devPersistLocalInstanceUnvalidated).toHaveBeenCalledWith(
      expect.objectContaining({
        siteUrl: "http://localhost:8080",
        username: "admin",
        applicationPassword: FIRST_WIRE_PW,
      }),
    );
    // It adds the site, so it names no id either; the answer has it.
    expect(t.devPersistLocalInstanceUnvalidated.mock.calls[0][0]).not.toHaveProperty("id");
  });

  it.each([true, false])("after the save without a check, asks the provider and the connection in its answer (login there: %s)", async (lands) => {
    const t = makeDeps();
    t.docker.mockReturnValueOnce({ code: 0, out: FIRST_WIRE_PW });
    t.devSaveInstance.mockRejectedValue(new Error("Unable to retrieve the WordPress site title."));
    t.devPersistLocalInstanceUnvalidated.mockResolvedValueOnce({ id: "stored-1", providerConfigKey: "another-provider", connectionId: "connection-1" } as never);
    t.getNangoCredentials.mockImplementation(async (provider: string, connection: string) => {
      const asked = provider === "another-provider" && connection === "connection-1";
      return { username: "admin", password: asked === lands ? FIRST_WIRE_PW : "other-pw" };
    });

    const r = await firstWireWordPressInstance(t.deps, FAST_RETRY);

    expect(r).toMatchObject({ ok: true, instanceId: "stored-1" });
    if (!r.ok) throw new Error("expected ok");
    expect(r.reconcile.note).toMatch(lands ? /instance persisted \+ nango-synced/ : /nango sync unconfirmed/);
    expect(t.getNangoCredentials).toHaveBeenCalledExactlyOnceWith("another-provider", "connection-1", { forceRefresh: true });
  });

  it("SECRET BOUNDARY: a save throw whose message embeds the app-password never leaks into the surfaced note", async () => {
    const t = makeDeps();
    t.docker.mockReturnValueOnce({ code: 0, out: FIRST_WIRE_PW });
    t.devSaveInstance.mockRejectedValue(new Error(`remote-leak-${FIRST_WIRE_PW}`));
    t.devPersistLocalInstanceUnvalidated.mockResolvedValueOnce({
      id: "fallback-2",
      connectionId: "fallback-2",
    });
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: FIRST_WIRE_PW });

    const r = await firstWireWordPressInstance(t.deps, FAST_RETRY);

    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    expect(r.reconcile.note ?? "").not.toContain("remote-leak");
    expect(r.reconcile.note ?? "").not.toContain(FIRST_WIRE_PW);
  });

  it("WRITER UNAVAILABLE (older host): devSaveInstance returns falsy → NO retry, immediate unvalidated fallback", async () => {
    const t = makeDeps();
    t.docker.mockReturnValueOnce({ code: 0, out: FIRST_WIRE_PW });
    // Returns undefined (member not published) — retrying cannot help.
    t.devSaveInstance.mockResolvedValue(undefined);
    t.devPersistLocalInstanceUnvalidated.mockResolvedValueOnce({ id: "fallback-3", connectionId: "fallback-3" });
    t.getNangoCredentials.mockResolvedValueOnce({ username: "admin", password: FIRST_WIRE_PW });

    const r = await firstWireWordPressInstance(t.deps, FAST_RETRY);

    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("expected ok");
    // Exactly ONE attempt — a falsy return is terminal, not retried.
    expect(t.devSaveInstance).toHaveBeenCalledTimes(1);
    expect(t.devInvalidateProbeCache).not.toHaveBeenCalled();
    expect(r.instanceId).toBe("fallback-3");
  });

  it("HARD ERROR: an app-password MINT failure → {ok:false} with a fixed reason — caller hard-errors, no persist attempted", async () => {
    const t = makeDeps();
    // wp-cli returns an Error line → mintWordPressAppPassword() → null
    t.docker.mockReturnValueOnce({ code: 0, out: "Error: could not create application password" });

    const r = await firstWireWordPressInstance(t.deps, FAST_RETRY);

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected not-ok");
    expect(r.reason).toBe("wp user application-password create failed (no porcelain output)");
    expect(t.devSaveInstance).not.toHaveBeenCalled();
    expect(t.devPersistLocalInstanceUnvalidated).not.toHaveBeenCalled();
  });

  it("UNRECOVERABLE: both validated save AND the unvalidated fallback throw → {ok:false} with a FIXED reason (no secret leak)", async () => {
    const t = makeDeps();
    t.docker.mockReturnValueOnce({ code: 0, out: FIRST_WIRE_PW });
    t.devSaveInstance.mockRejectedValue(new Error("validate-throw"));
    t.devPersistLocalInstanceUnvalidated.mockRejectedValueOnce(new Error(`persist-leak-${FIRST_WIRE_PW}`));

    const r = await firstWireWordPressInstance(t.deps, FAST_RETRY);

    expect(r.ok).toBe(false);
    if (r.ok) throw new Error("expected not-ok");
    // Fixed connector-owned reason — the caller does NOT push the widget
    // config for an unpersisted instance.
    expect(r.reason).toBe("saveWordPressInstance failed (first wire)");
    expect(r.reason).not.toContain(FIRST_WIRE_PW);
  });
});
