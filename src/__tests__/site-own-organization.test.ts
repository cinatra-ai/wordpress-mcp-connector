import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetWordPressDepsForTests, getWordPressDeps } from "../deps";
import type { WordPressClient, WordPressInstanceSettings } from "../lib/wordpress-client";
import { register } from "../register";
import { deleteWordPressInstanceAction, installCatalogPluginRemoteAction } from "../setup-actions";

vi.mock("@cinatra-ai/sdk-extensions", () => ({
  requireExtensionAction: vi.fn(async () => {}),
}));

afterEach(() => {
  _resetWordPressDepsForTests();
  vi.unstubAllGlobals();
});

function site(id: string): WordPressInstanceSettings {
  return {
    id, name: id, siteUrl: `https://${id}.example.com`,
    orgId: `org-${id}`, runBy: `user-${id}`,
    username: "example", applicationPassword: "example",
    providerConfigKey: "wordpress", connectionId: `connection-${id}`,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };
}

function form(id: string) {
  const data = new FormData();
  data.set("instanceId", id);
  return data;
}

function pause() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  return { waiting, release };
}

function setup(orgId: string | null = "org-a", instances = [site("a"), site("b")]) {
  const store = { wordpress: { instances, loggingEnabled: false } };
  const before = structuredClone(store);
  const write = vi.fn((key: "wordpress", value: typeof store.wordpress) => {
    store[key] = value;
  });
  const resolveTrustedSessionBinding = vi.fn(async () => orgId ? { orgId, runBy: "admin" } : null);
  const deleteNangoConnection = vi.fn(async () => {});
  const getNangoCredentials = vi.fn(async () => ({ username: "example", password: "example" }));
  const request = vi.fn(async (url: string) => {
    const route = new URL(url).searchParams.get("rest_route");
    if (route === "/wp/v2/plugins") return Response.json({}, { status: 201 });
    if (route === "/wp/v2/users/me") return Response.json({});
    if (route === "/wp/v2/settings") return Response.json({ title: "Updated site" });
    throw new Error("Unexpected WordPress request.");
  });
  vi.stubGlobal("fetch", request);
  function holdValidation() {
    const started = pause();
    const validation = pause();
    request.mockImplementationOnce(async () => {
      started.release();
      await validation.waiting;
      return Response.json({});
    });
    return { started: started.waiting, release: validation.release };
  }

  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": { read: (key: "wordpress") => store[key], write },
    "@cinatra-ai/host:instance-connection-gate": {
      resolveTrustedSessionBinding,
      resolveOrSeedInstanceIdentity: async () => {},
      enforceInstanceConnectionUse: async () => ({ gated: true }),
    },
    "nango-system": {
      providerConfigKeys: { wordpress: "wordpress" },
      isNangoConfigured: () => true, deleteNangoConnection, getNangoCredentials,
      ensureNangoIntegration: async () => {}, importNangoConnection: async () => {},
    },
  };
  const resolveProviders = vi.fn((key: string) =>
    services[key] ? [{ packageName: "host", impl: services[key] }] : [],
  );
  const getActor = vi.fn(async () => ({ organizationId: orgId, userId: "admin" }));
  register({
    authSession: { getActor },
    capabilities: {
      registerProvider(key: string, provider: { impl: object }) {
        services[key] = key === "@cinatra-ai/host:wordpress-mcp"
          ? { ...provider.impl, devInvalidateProbeCache: () => {} }
          : provider.impl;
      },
      resolveProviders,
    },
  } as never);

  const provider = services["nango-connection-materializer"] as {
    materialize(input: Record<string, string>): Promise<{ handled: boolean }>;
  };
  const connect = (connectionId: string, siteUrl: string) => provider.materialize({
    connectorKey: "wordpress", providerConfigKey: "wordpress", connectionId, siteUrl,
  });
  function expectUnchanged() {
    expect(store).toStrictEqual(before);
    expect(write).not.toHaveBeenCalled();
    expect(resolveProviders).not.toHaveBeenCalledWith("nango-system");
    expect(deleteNangoConnection).not.toHaveBeenCalled();
    expect(getNangoCredentials).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  }
  const admin = services["@cinatra-ai/host:wordpress-mcp"] as Pick<
    WordPressClient,
    "saveWordPressInstance" | "setWordPressInstanceBlogConnector" | "saveWordPressLoggingSettings"
    | "persistLocalDevWordPressInstanceUnvalidated"
  >;
  return {
    store, connect, resolveTrustedSessionBinding, request, deleteNangoConnection, expectUnchanged,
    admin, getActor, holdValidation, write,
  };
}

describe("A site is changed by its own organization", () => {
  const missing = "This WordPress site was not found in your organization.";
  const unavailable = { outcome: "error", status: 0, wpMessage: missing };

  it.each([["a", "b"], ["b", "a"]])("organization %s removes only its own site", async (own, other) => {
    const { store, deleteNangoConnection } = setup(`org-${own}`);
    await deleteWordPressInstanceAction(form(own));
    expect(store.wordpress.instances).toEqual([site(other)]);
    expect(deleteNangoConnection).toHaveBeenCalledTimes(1);
    expect(deleteNangoConnection).toHaveBeenCalledWith("wordpress", `connection-${own}`);
  });

  it.each(["b", "unknown"])("reports site %s as missing when removing it", async (id) => {
    const { expectUnchanged } = setup();
    await expect(deleteWordPressInstanceAction(form(id))).rejects.toThrow(new Error(missing));
    expectUnchanged();
  });

  it("requires an active organization for a site with an owner", async () => {
    const { expectUnchanged } = setup(null);
    await expect(deleteWordPressInstanceAction(form("a"))).rejects.toThrow(new Error(missing));
    await expect(installCatalogPluginRemoteAction(form("a"))).resolves.toEqual(unavailable);
    expectUnchanged();
  });

  it("leaves the site unchanged when the session lookup fails", async () => {
    const { resolveTrustedSessionBinding, expectUnchanged } = setup();
    resolveTrustedSessionBinding.mockRejectedValue(new Error("Session unavailable."));
    await expect(deleteWordPressInstanceAction(form("a"))).rejects.toThrow("Session unavailable.");
    await expect(installCatalogPluginRemoteAction(form("a"))).resolves.toEqual(unavailable);
    expectUnchanged();
  });

  it("still removes a site without an organization", async () => {
    const { store } = setup(null, [{ ...site("a"), orgId: undefined, runBy: undefined }, site("b")]);
    await deleteWordPressInstanceAction(form("a"));
    expect(store.wordpress.instances).toEqual([site("b")]);
  });

  it("installs the plugin on the organization's own site", async () => {
    const { request } = setup();
    await expect(installCatalogPluginRemoteAction(form("a"))).resolves.toMatchObject({ outcome: "installed" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(new URL(request.mock.calls[0][0]).hostname).toBe("a.example.com");
  });

  it.each(["b", "unknown"])("reports site %s as missing when installing the plugin", async (id) => {
    const { expectUnchanged } = setup();
    await expect(installCatalogPluginRemoteAction(form(id))).resolves.toEqual(unavailable);
    expectUnchanged();
  });

  it("updates the organization's own row on reconnect", async () => {
    const { connect, store } = setup();
    await connect("connection-a", site("a").siteUrl);
    expect(store.wordpress.instances).toEqual([
      expect.objectContaining({ id: "a", orgId: "org-a", runBy: "user-a", name: "Updated site" }),
      site("b"),
    ]);
  });

  it.each(["org-a", null])("requires the site's organization before reading credentials (%s)", async (orgId) => {
    const { connect, expectUnchanged } = setup(orgId);
    await expect(connect("connection-b", site("b").siteUrl)).rejects.toThrow("Only the organization");
    expectUnchanged();
  });

  it("keeps both organizations' connections to the same address", async () => {
    const { connect } = setup();
    const { siteUrl } = site("b");
    await connect("new", siteUrl);
    expect(getWordPressDeps().listMcpInstances()).toEqual([
      expect.objectContaining({ siteUrl, orgId: "org-a", connectionId: "new" }),
      site("a"),
      site("b"),
    ]);
  });

  it("keeps both organizations when they connect the same address at once", async () => {
    const { connect, store, getActor, holdValidation } = setup("org-a", []);
    const { siteUrl } = site("shared");
    const validation = holdValidation();
    const first = connect("connection-a", siteUrl);
    await validation.started;
    getActor.mockResolvedValueOnce({ organizationId: "org-b", userId: "user-b" });
    const second = connect("connection-b", siteUrl);
    validation.release();
    await Promise.all([first, second]);
    expect(store.wordpress.instances).toMatchObject([
      { siteUrl, orgId: "org-b", connectionId: "connection-b" },
      { siteUrl, orgId: "org-a", connectionId: "connection-a" },
    ]);
  });

  it("keeps a new connection when another site is disconnected during validation", async () => {
    const { connect, store, holdValidation } = setup("org-a", [site("a")]);
    const validation = holdValidation();
    const saving = connect("new", site("new").siteUrl);
    await validation.started;
    const removing = deleteWordPressInstanceAction(form("a"));
    validation.release();
    await Promise.all([saving, removing]);
    expect(store.wordpress.instances).toMatchObject([{ connectionId: "new", orgId: "org-a" }]);
  });

  it("finishes a save before disconnecting the same site", async () => {
    const { admin, store, holdValidation, deleteNangoConnection } = setup();
    const validation = holdValidation();
    const saving = admin.saveWordPressInstance(site("a"));
    await validation.started;
    const removing = getWordPressDeps().deleteInstance("a");
    validation.release();
    await Promise.all([saving, removing]);
    expect(deleteNangoConnection).toHaveBeenCalledTimes(1);
    expect(store.wordpress.instances).toEqual([site("b")]);
  });

  it("keeps blog connector changes made while an edit is being validated", async () => {
    const { admin, store, holdValidation } = setup();
    const validation = holdValidation();
    const saving = admin.saveWordPressInstance({ id: "a", siteUrl: site("a").siteUrl, username: "example" });
    await validation.started;
    admin.setWordPressInstanceBlogConnector("a", "first");
    admin.setWordPressInstanceBlogConnector("b", "second");
    validation.release();
    await saving;
    expect(store.wordpress.instances).toMatchObject([
      { id: "a", blogConnectorId: "first", name: "Updated site" },
      { id: "b", blogConnectorId: "second" },
    ]);
  });

  it("keeps a local site and logging changes made while removing a connection", async () => {
    const { admin, store, deleteNangoConnection } = setup();
    const started = pause();
    const removal = pause();
    deleteNangoConnection.mockImplementationOnce(() => {
      started.release();
      return removal.waiting;
    });
    const removing = deleteWordPressInstanceAction(form("a"));
    await started.waiting;
    const local = await admin.persistLocalDevWordPressInstanceUnvalidated({
      ...site("local"), siteUrl: "http://localhost",
    });
    await admin.saveWordPressLoggingSettings(true);
    removal.release();
    await removing;
    expect(store.wordpress).toEqual({ instances: [local, site("b")], loggingEnabled: true });
  });

  it("continues with the next save after a failed reconnect", async () => {
    const { connect, store } = setup();
    const failed = connect("connection-b", site("b").siteUrl);
    const next = connect("connection-a", site("a").siteUrl);
    await expect(failed).rejects.toThrow("Only the organization");
    await next;
    expect(store.wordpress.instances).toMatchObject([{ id: "a", name: "Updated site" }, site("b")]);
  });

  it("refuses a reconnect when the site's organization changes during validation", async () => {
    const { connect, store, holdValidation, write } = setup();
    const validation = holdValidation();
    const saving = connect("connection-a", site("a").siteUrl);
    await validation.started;
    const changed = { ...site("a"), orgId: "org-b", runBy: "user-b" };
    store.wordpress.instances[0] = changed;
    validation.release();
    await expect(saving).rejects.toThrow("Only the organization that owns this site can reconnect it.");
    expect(write).not.toHaveBeenCalled();
    expect(store.wordpress.instances).toEqual([changed, site("b")]);
  });

  it("replaces only the organization's own and unassigned connections at the same address", async () => {
    const { siteUrl } = site("b");
    const { connect } = setup("org-a", [
      { ...site("a"), siteUrl },
      { ...site("old"), siteUrl, orgId: undefined, runBy: undefined },
      site("b"),
    ]);
    await connect("new", siteUrl);
    expect(getWordPressDeps().listMcpInstances()).toEqual([
      expect.objectContaining({ siteUrl, orgId: "org-a", connectionId: "new" }),
      site("b"),
    ]);
  });
});
