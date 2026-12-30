// A save of one WordPress setting or site keeps the settings and sites beside
// it as they are stored at that moment, also when they change while the save
// waits for the site or for Nango.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createWordPressClient } from "../lib/wordpress-client";

type Settings = Record<string, unknown>;
type Site = Record<string, unknown> & { id: string };

const site = (id: string, more: Record<string, unknown> = {}): Site => ({
  id,
  name: `Site ${id}`,
  siteUrl: `https://${id}.example`,
  username: "made-up-user",
  applicationPassword: "made-up-password",
  providerConfigKey: "cinatra-wordpress",
  connectionId: id,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  ...more,
});

let stored: Settings;
/** What this process read earlier; reads answer it, a change works on what is stored. */
let read: Settings;
let meanwhile: (() => void) | undefined;
let hasNango = false;

const config = {
  read: () => structuredClone(read),
  write: (_key: string, value: Settings) => {
    stored = JSON.parse(JSON.stringify(value)) as Settings;
  },
  update: (_key: string, change: (now: Settings) => Settings) => {
    if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
    // The host may run a change again when the row changed meanwhile.
    change(structuredClone(read));
    stored = JSON.parse(JSON.stringify(change(structuredClone(stored)))) as Settings;
    read = structuredClone(stored);
  },
};

const deleteNangoConnection = vi.fn(async () => meanwhile?.());
const removeNangoConnectionRecord = vi.fn(async (_connectorKey: string, _connectionId: string) => undefined);
const importNangoConnection = vi.fn(async (_connection: { connectionId: string }) => undefined);
const getNangoCredentials = vi.fn(async () => ({ username: "made-up-user", password: "made-up-password" }));
const getNangoConnection = vi.fn(async () => null);
const askSite = vi.fn(async (url: string | URL) => {
  meanwhile?.();
  return Response.json(decodeURIComponent(String(url)).includes("/settings") ? { title: "Example site" } : { name: "Example user" });
});

function client(settings: unknown = config) {
  const impls: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": settings,
    "nango-system": {
      isNangoConfigured: () => hasNango,
      ensureNangoIntegration: async () => undefined,
      importNangoConnection,
      providerConfigKeys: { wordpress: "cinatra-wordpress" },
      getNangoCredentials,
      getNangoConnection,
      deleteNangoConnection,
      removeNangoConnectionRecord,
    },
  };
  return createWordPressClient({
    capabilities: {
      registerProvider: () => {},
      resolveProviders: (id: string) => (impls[id] ? [{ packageName: "@cinatra-ai/host", impl: impls[id] }] : []),
    },
    logger: { capture: async () => {}, captureDirectory: () => "" },
  } as never);
}

const sites = () => stored.instances as Site[];
/** Settings as the row holds them: a field that is undefined is not there. */
const asStored = (value: unknown) => JSON.parse(JSON.stringify(value)) as Site;
const NEW_SITE = { siteUrl: "https://new.example", username: "made-up-user", applicationPassword: "made-up-password" };
/** A connection as the row notes it. */
const connection = (connectionId: string, providerConfigKey = "cinatra-wordpress") => ({ providerConfigKey, connectionId });
const LOCAL = { siteUrl: "http://localhost:8080", username: "made-up-user", applicationPassword: "made-up-password" };
const CONNECTION = { siteUrl: "https://new.example", providerConfigKey: "cinatra-wordpress", connectionId: "conn-new" };

beforeEach(() => {
  meanwhile = undefined;
  hasNango = false;
  deleteNangoConnection.mockClear();
  removeNangoConnectionRecord.mockReset();
  importNangoConnection.mockReset();
  getNangoCredentials.mockClear();
  getNangoConnection.mockClear();
  askSite.mockClear();
  read = { loggingEnabled: true, instances: [site("one")] };
  stored = structuredClone(read);
  vi.stubGlobal("fetch", askSite);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("saving one WordPress setting or site", () => {
  it("switching the log keeps the sites and settings beside it", async () => {
    stored = { ...stored, another: "setting", instances: [site("one"), site("two"), { id: "unfinished" }] };
    const before = structuredClone(stored);
    await client().saveWordPressLoggingSettings(false);
    expect(stored).toEqual({ ...before, loggingEnabled: false });
  });

  it.each([
    ["by its password", () => client().saveWordPressInstance(NEW_SITE)],
    ["by its connection", () => client().saveWordPressInstanceFromNangoConnection(CONNECTION)],
  ])("adding a site %s keeps a site and a log switch that are stored during the save", async (_way, save) => {
    meanwhile = () => {
      stored = { ...stored, loggingEnabled: false, instances: [site("two"), site("one"), { id: "unfinished" }, null] };
    };
    const saved = await save();
    expect(sites()).toEqual([asStored(saved), site("two"), site("one"), { id: "unfinished" }, null]);
    expect(stored.loggingEnabled).toBe(false);
  });

  it("changing a site keeps the fields of it that are stored during the save", async () => {
    const newer = site("one", {
      blogConnectorId: "a-blog",
      orgId: "org-1",
      runBy: "user-1",
    });
    meanwhile = () => {
      stored = { ...stored, instances: [site("two"), newer] };
    };
    const saved = await client().saveWordPressInstance({ id: " one ", siteUrl: "https://one.example/", username: "another-user" });
    const { name, updatedAt, lastValidatedAt } = saved;
    expect(sites()).toEqual([site("two"), { ...newer, name, username: "another-user", updatedAt, lastValidatedAt }]);
    expect(name).toBe("Example site");
  });

  it.each([
    ["another password", () => [site("two"), site("one", { applicationPassword: "newer-made-up-password" })]],
    ["another address", () => [site("two"), site("one", { siteUrl: "https://moved.example" })]],
    ["no such site any more", () => [site("two")]],
  ])("changing a site without a password is refused when the row has %s by then", async (_what, now) => {
    meanwhile = () => {
      stored = { ...stored, instances: now() };
    };
    const change = { id: "one", siteUrl: "https://one.example", username: "made-up-user" };
    await expect(client().saveWordPressInstance(change)).rejects.toThrow("not saved");
    expect(askSite).toHaveBeenCalled();
    expect(sites()).toEqual(now());
  });

  it("a new address needs the password, and no site is asked without it", async () => {
    const change = { id: "one", siteUrl: "https://moved.example", username: "made-up-user" };
    await expect(client().saveWordPressInstance(change)).rejects.toThrow("Enter the application password");
    expect(askSite).not.toHaveBeenCalled();
    expect(sites()).toEqual([site("one")]);
    await client().saveWordPressInstance({ ...change, applicationPassword: "entered-made-up-password" });
    expect(sites()[0]).toMatchObject({ id: "one", siteUrl: "https://moved.example", applicationPassword: "entered-made-up-password" });
  });

  it.each([
    ["by its password", () => client().saveWordPressInstance({ ...NEW_SITE, id: "one" })],
    ["for local development", () => client().persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, id: "one" })],
  ])("a new address gets a connection of its own %s, and the row changes both together", async (_way, save) => {
    hasNango = true;
    const saved = await save();
    expect(saved.connectionId).toMatch(/\S/);
    expect(saved.connectionId).not.toBe("one");
    expect(sites()).toEqual([asStored(saved)]);
    expect(importNangoConnection.mock.calls.map(([{ connectionId }]) => connectionId)).toEqual([saved.connectionId]);
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-wordpress", "one"]]);
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["wordpress", "one"]]);
  });

  it.each([
    ["by its password", (settings: unknown) => client(settings).saveWordPressInstance({ ...NEW_SITE, id: "one" })],
    ["for local development", (settings: unknown) => client(settings).persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, id: "one" })],
  ])("a site that is saved %s loses its old connection also when the row cannot be changed after the import", async (_way, save) => {
    hasNango = true;
    let failing = false;
    importNangoConnection.mockImplementationOnce(async () => {
      failing = true;
    });
    const update: typeof config.update = (key, change) => {
      if (failing) {
        failing = false;
        throw new Error("made-up failure");
      }
      config.update(key, change);
    };
    const saved = await save({ ...config, update });
    expect(failing).toBe(false);
    expect(sites()).toEqual([asStored(saved)]);
    expect(saved.siteUrl).not.toBe("https://one.example");
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-wordpress", "one"]]);
    expect(stored).not.toHaveProperty("connectionsBeingRemoved");
  });

  it("a failure to remove the old connection does not stop the save", async () => {
    hasNango = true;
    meanwhile = () => {
      if (deleteNangoConnection.mock.calls.length) throw new Error("made-up");
    };
    removeNangoConnectionRecord.mockRejectedValue(new Error("made-up"));
    const saved = await client().saveWordPressInstance({ ...NEW_SITE, id: "one" });
    expect(sites()).toEqual([asStored(saved)]);
    expect(deleteNangoConnection).toHaveBeenCalled();
    expect(removeNangoConnectionRecord).toHaveBeenCalled();
    expect(stored).not.toHaveProperty("connectionsBeingRemoved");
    await client().deleteWordPressInstance("one");
    expect(sites()).toEqual([]);
  });

  it.each([
    ["by its password", () => client().saveWordPressInstance({ ...NEW_SITE, id: "one", siteUrl: "https://one.example" })],
    ["for local development", () => client().persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, id: "one" })],
  ])("a password %s does not go to a connection that another entry has by then", async (way, save) => {
    hasNango = true;
    const one = way === "by its password" ? site("one") : site("one", { siteUrl: LOCAL.siteUrl });
    const half = { id: "half", connectionId: "one" };
    read = { ...read, instances: [one] };
    stored = { ...stored, instances: [one, half] };
    const saved = await save();
    expect(saved.connectionId).not.toBe("one");
    expect(importNangoConnection.mock.calls.map(([{ connectionId }]) => connectionId)).toEqual([saved.connectionId]);
    expect(sites()).toEqual([asStored(saved), half]);
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("no site gets a connection while it is removed", async () => {
    hasNango = true;
    const connect = () => client().saveWordPressInstanceFromNangoConnection({ ...CONNECTION, siteUrl: "https://two.example", connectionId: "one" });
    const refused: unknown[] = [];
    removeNangoConnectionRecord.mockImplementation(async () => {
      refused.push(await connect().catch((error: Error) => error.message));
    });
    const saved = await client().saveWordPressInstance({ ...NEW_SITE, id: "one" });
    expect(refused).toEqual([expect.stringContaining("not saved")]);
    expect(stored).toEqual({ loggingEnabled: true, instances: [asStored(saved)] });
    expect(await connect()).toMatchObject({ connectionId: "one" });
  });

  it("a note of another removal stays until that one is done", async () => {
    stored = { ...stored, instances: [site("one"), site("one")], connectionsBeingRemoved: [connection("one"), connection("another")] };
    await client().deleteWordPressInstance("one");
    expect(stored).toEqual({ loggingEnabled: true, instances: [], connectionsBeingRemoved: [connection("another"), connection("one")] });
  });

  it("a connection that is made for a site which is gone by then is removed again", async () => {
    hasNango = true;
    importNangoConnection.mockImplementation(async () => {
      stored = { ...stored, instances: [site("two")] };
    });
    const { connectionId } = await client().saveWordPressInstance(NEW_SITE);
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-wordpress", connectionId]]);
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["wordpress", connectionId]]);
    expect(stored).toEqual({ loggingEnabled: true, instances: [site("two")] });
  });

  it("the local development save sees that another entry has the id of the site as its connection", async () => {
    hasNango = true;
    const { connectionId: _none, ...local } = site("local", { siteUrl: LOCAL.siteUrl });
    const half = { id: "half", connectionId: "local" };
    stored = { ...stored, instances: [local, half] };
    read = structuredClone(stored);
    const saved = await client().persistLocalDevWordPressInstanceUnvalidated(LOCAL);
    expect(saved.id).toBe("local");
    expect(saved.connectionId).not.toBe("local");
    expect(sites()).toEqual([asStored(saved), half]);
  });

  it("a site keeps its connection when it is saved at the same address", async () => {
    hasNango = true;
    read = { ...read, instances: [site("one", { connectionId: "its-connection" })] };
    stored = structuredClone(read);
    const same = { id: "one", siteUrl: "https://one.example/", username: "made-up-user", applicationPassword: "entered-made-up-password" };
    expect(await client().saveWordPressInstance(same)).toMatchObject({ connectionId: "its-connection" });
    expect(deleteNangoConnection).not.toHaveBeenCalled();
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it.each([
    ["at the same address", "https://one.example"],
    ["at a new address", NEW_SITE.siteUrl],
  ])("a connection that another entry has too stays with that entry %s", async (_what, siteUrl) => {
    hasNango = true;
    const half = { id: "half", connectionId: "one" };
    read = { ...read, instances: [site("one"), half] };
    stored = structuredClone(read);
    const saved = await client().saveWordPressInstance({ ...NEW_SITE, id: "one", siteUrl });
    expect(saved.connectionId).not.toBe("one");
    expect(sites()).toEqual([asStored(saved), half]);
    expect(deleteNangoConnection).not.toHaveBeenCalled();
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    const local = site("one", { siteUrl: LOCAL.siteUrl });
    read = { ...read, instances: [local, half] };
    stored = structuredClone(read);
    expect((await client().persistLocalDevWordPressInstanceUnvalidated(LOCAL)).connectionId).not.toBe("one");
    expect(deleteNangoConnection).not.toHaveBeenCalled();
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it.each([
    ["a site", site("one")],
    ["a site that is not complete", { id: "one", blogConnectorId: "a-blog" }],
  ])("changing %s with a password is refused when it is removed by then", async (_what, known) => {
    read = { ...read, instances: [site("two"), known] };
    stored = structuredClone(read);
    meanwhile = () => {
      stored = { ...stored, instances: [site("two")] };
    };
    await expect(client().saveWordPressInstance({ ...NEW_SITE, id: "one" })).rejects.toThrow("not saved");
    expect(sites()).toEqual([site("two")]);
  });

  it.each([
    ["by its password", NEW_SITE, () => client().saveWordPressInstance({ ...NEW_SITE, id: "one" })],
    ["for local development", LOCAL, () => client().persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, id: "one" })],
  ])("a save that names an id %s is refused when the stored row does not have it", async (_way, { siteUrl }, save) => {
    hasNango = true;
    // What was read earlier does not count, whether it has the site or not.
    read = { ...read, instances: [] };
    stored = { ...stored, instances: [site("one"), site("two")] };
    expect(await save()).toMatchObject({ id: "one", siteUrl });
    expect(sites().map(({ id }) => id)).toEqual(["one", "two"]);
    askSite.mockClear();
    importNangoConnection.mockClear();
    for (const earlier of [[site("one")], []]) {
      read = { ...read, instances: earlier };
      stored = { ...stored, instances: [site("two")] };
      await expect(save()).rejects.toThrow("The WordPress site was not saved, because it was removed in the meantime.");
      expect(sites()).toEqual([site("two")]);
    }
    expect(askSite).not.toHaveBeenCalled();
    expect(importNangoConnection).not.toHaveBeenCalled();
  });

  it("the local development save is refused when the site is removed right before it is stored", async () => {
    const update: typeof config.update = (key, change) => {
      config.update(key, change);
      stored = { ...stored, instances: [site("two")] };
    };
    const save = client({ ...config, update }).persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, id: "one" });
    await expect(save).rejects.toThrow("The WordPress site was not saved, because it was removed in the meantime.");
    expect(sites()).toEqual([site("two")]);
  });

  it("the same connection id under another provider is another connection", async () => {
    hasNango = true;
    const older = site("older", { connectionId: "one", providerConfigKey: "older-provider" });
    stored = { ...stored, instances: [site("one"), older], connectionsBeingRemoved: [connection("one", "third-provider")] };
    const connect = { siteUrl: "https://older.example", providerConfigKey: "cinatra-wordpress", connectionId: "one" };
    await client().deleteWordPressInstance("one");
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-wordpress", "one"]]);
    // Core keeps one saved record for an id, and "older" still has this id.
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    const saved = await client().saveWordPressInstanceFromNangoConnection(connect);
    expect(sites()).toEqual([asStored(saved)]);
    expect(saved).toMatchObject(connect);
    expect(deleteNangoConnection.mock.calls.slice(1)).toEqual([["older-provider", "one"]]);
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(stored.connectionsBeingRemoved).toEqual([connection("one", "third-provider")]);
  });

  it("changing a site with a password stores the password of that save", async () => {
    meanwhile = () => {
      stored = { ...stored, instances: [site("one", { applicationPassword: "newer-made-up-password" })] };
    };
    await client().saveWordPressInstance({ ...NEW_SITE, id: "one", applicationPassword: "entered-made-up-password" });
    expect(sites()).toHaveLength(1);
    expect(sites()[0]).toMatchObject({ siteUrl: NEW_SITE.siteUrl, applicationPassword: "entered-made-up-password" });
  });

  it("connecting a site again keeps its place and its binding as they are stored", async () => {
    const newer = site("one", { connectionId: "conn-new", blogConnectorId: "a-blog", orgId: "org-1", runBy: "user-1" });
    read = { ...stored, instances: [newer] };
    stored = { ...stored, instances: [site("two"), newer] };
    const saved = await client().saveWordPressInstanceFromNangoConnection({ ...CONNECTION, orgId: "org-2", runBy: "user-2" });
    expect(sites()).toEqual([site("two"), asStored(saved)]);
    expect(saved).toMatchObject({ id: "one", createdAt: newer.createdAt, siteUrl: "https://new.example", blogConnectorId: "a-blog", orgId: "org-1", runBy: "user-1" });
  });

  it.each([
    ["a site", site("one", { connectionId: "conn-new" })],
    ["a site that is not complete", { id: "unfinished", connectionId: "conn-new" }],
  ])("connecting %s again is refused when it is removed by then", async (_what, known) => {
    stored = { ...stored, instances: [site("two"), known] };
    meanwhile = () => {
      stored = { ...stored, instances: [site("two")] };
    };
    await expect(client().saveWordPressInstanceFromNangoConnection(CONNECTION)).rejects.toThrow("not saved");
    expect(askSite).toHaveBeenCalled();
    expect(sites()).toEqual([site("two")]);
  });

  it.each([
    ["to another site", [site("one", { connectionId: "conn-new" })], site("another", { connectionId: "conn-new" })],
    ["to a site, and belonged to none before", [site("one")], site("another", { connectionId: "conn-new" })],
    ["to a site that has it as its id", [site("one")], site("conn-new", { connectionId: undefined })],
  ])("connecting a site is refused when its connection belongs %s by then", async (_what, before, owner) => {
    stored = { ...stored, instances: before };
    const now = [site("two"), owner];
    meanwhile = () => {
      stored = { ...stored, instances: now };
    };
    await expect(client().saveWordPressInstanceFromNangoConnection(CONNECTION)).rejects.toThrow("not saved");
    expect(sites()).toEqual(now);
  });

  it.each([
    ["at first", [connection("conn-new")], []],
    ["by then", [], [connection("conn-new")]],
  ])("connecting a site is refused when its connection is being removed %s", async (_when, first, then) => {
    stored = { ...stored, connectionsBeingRemoved: first };
    meanwhile = () => {
      stored = { ...stored, connectionsBeingRemoved: then };
      read = structuredClone(stored);
    };
    await expect(client().saveWordPressInstanceFromNangoConnection(CONNECTION)).rejects.toThrow("not saved");
    expect(sites()).toEqual([site("one")]);
  });

  it("connecting a site that has its id as its connection changes that site", async () => {
    stored = { ...stored, instances: [site("one", { connectionId: undefined, blogConnectorId: "a-blog" })] };
    const saved = await client().saveWordPressInstanceFromNangoConnection({ ...CONNECTION, connectionId: "one" });
    expect(saved).toMatchObject({ id: "one", connectionId: "one", blogConnectorId: "a-blog" });
    expect(sites()).toEqual([asStored(saved)]);
  });

  it("a new connection at a stored address takes the place of the site there with its connection, and keeps one that is not complete", async () => {
    hasNango = true;
    const half = { id: "half", siteUrl: LOCAL.siteUrl, blogConnectorId: "a-blog" };
    stored = { ...stored, instances: [site("one"), site("same", { siteUrl: LOCAL.siteUrl }), half] };
    const saved = await client().saveWordPressInstanceFromNangoConnection({ ...CONNECTION, siteUrl: LOCAL.siteUrl });
    expect(sites()).toEqual([asStored(saved), site("one"), half]);
    expect(saved.siteUrl).toBe(LOCAL.siteUrl);
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-wordpress", "same"]]);
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["wordpress", "same"]]);
  });

  it.each([
    ["by its password", () => client().saveWordPressInstance({ ...NEW_SITE, id: "one" })],
    ["by its connection", () => client().saveWordPressInstanceFromNangoConnection({ ...CONNECTION, connectionId: "one" })],
    ["for local development", () => client().persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, id: " one " })],
  ])("a site without a stored first date gets the time of the save %s", async (_way, save) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    stored = { ...stored, instances: [{ ...site("one"), createdAt: undefined }] };
    const saved = await save();
    expect(saved.createdAt).toBe(saved.updatedAt);
    expect(sites()).toEqual([asStored(saved)]);
  });

  it("connecting a site whose stored entry has no id gives it one", async () => {
    read = { ...stored, instances: [site("two"), { ...site("one", { connectionId: "conn-new" }), id: undefined }] };
    stored = structuredClone(read);
    const saved = await client().saveWordPressInstanceFromNangoConnection(CONNECTION);
    expect(saved.id).toMatch(/\S/);
    expect(sites()[1].id).toBe(saved.id);
    expect(sites()).toEqual([site("two"), asStored(saved)]);
  });

  it("removing a site keeps a site that is stored during the removal", async () => {
    hasNango = true;
    stored = { ...stored, instances: [site("one"), site("two")] };
    meanwhile = () => {
      stored = { ...stored, instances: [...sites(), site("three")] };
    };
    await client().deleteWordPressInstance("one");
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-wordpress", "one"]]);
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["wordpress", "one"]]);
    expect(stored).toEqual({ loggingEnabled: true, instances: [site("two"), site("three")] });
  });

  it("removing a site keeps a connection that another stored entry has too", async () => {
    read = { ...read, instances: [site("one"), { id: "half", connectionId: "one" }] };
    stored = structuredClone(read);
    await client().deleteWordPressInstance("one");
    expect(deleteNangoConnection).not.toHaveBeenCalled();
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(sites()).toEqual([{ id: "half", connectionId: "one" }]);
  });

  it("an empty id names no site", async () => {
    stored = { ...stored, instances: [site("one"), { name: "Unfinished" }] };
    const before = structuredClone(stored);
    await expect(client().deleteWordPressInstance("")).rejects.toThrow("Missing WordPress instance id");
    expect(() => client().setWordPressInstanceBlogConnector("", "a-blog")).toThrow("Missing WordPress instance id");
    expect(stored).toEqual(before);
  });

  it("choosing a blog connector changes only that field of that site", () => {
    read = { ...read, instances: [site("one"), site("two")] };
    stored = { ...stored, instances: [site("one", { name: "Newer name" }), site("two"), site("three")] };
    client().setWordPressInstanceBlogConnector("one", "a-blog");
    expect(sites()).toEqual([site("one", { name: "Newer name", blogConnectorId: "a-blog" }), site("two"), site("three")]);
  });

  it("the local development save keeps the other sites as they are stored", async () => {
    stored = { ...stored, instances: [site("one"), site("two"), site("local", { siteUrl: LOCAL.siteUrl, blogConnectorId: "a-blog" })] };
    read = structuredClone(stored);
    const saved = await client().persistLocalDevWordPressInstanceUnvalidated(LOCAL);
    expect(saved).toMatchObject({ id: "local", connectionId: "local", blogConnectorId: "a-blog" });
    expect(sites()).toEqual([site("one"), site("two"), asStored(saved)]);
  });

  it("the local development save changes the complete site at its address, not one that is not complete", async () => {
    const half = { id: "half", siteUrl: LOCAL.siteUrl };
    stored = { ...stored, instances: [half, site("local", { siteUrl: LOCAL.siteUrl })] };
    const saved = await client().persistLocalDevWordPressInstanceUnvalidated(LOCAL);
    expect(saved.id).toBe("local");
    expect(sites()).toEqual([half, asStored(saved)]);
  });

  it("a host that cannot change one setting gets an error before anything is changed", async () => {
    const older = client({ read: config.read, write: config.write });
    const before = stored;
    await expect(older.saveWordPressLoggingSettings(false)).rejects.toThrow("not saved");
    await expect(older.saveWordPressInstance(NEW_SITE)).rejects.toThrow("not saved");
    await expect(older.saveWordPressInstanceFromNangoConnection(CONNECTION)).rejects.toThrow("not saved");
    await expect(older.deleteWordPressInstance("one")).rejects.toThrow("not saved");
    const local = { ...NEW_SITE, siteUrl: "http://localhost:8080" };
    await expect(older.persistLocalDevWordPressInstanceUnvalidated(local)).rejects.toThrow("not saved");
    expect(() => older.setWordPressInstanceBlogConnector("one", "a-blog")).toThrow("not saved");
    expect(askSite).not.toHaveBeenCalled();
    expect(getNangoCredentials).not.toHaveBeenCalled();
    expect(getNangoConnection).not.toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(stored).toBe(before);
  });
});
