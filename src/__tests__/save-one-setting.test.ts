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
  },
};

const deleteNangoConnection = vi.fn(async () => meanwhile?.());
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
      isNangoConfigured: () => false,
      providerConfigKeys: { wordpress: "cinatra-wordpress" },
      getNangoCredentials,
      getNangoConnection,
      deleteNangoConnection,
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
const LOCAL = { siteUrl: "http://localhost:8080", username: "made-up-user", applicationPassword: "made-up-password" };
const CONNECTION = { siteUrl: "https://new.example", providerConfigKey: "cinatra-wordpress", connectionId: "conn-new" };

beforeEach(() => {
  meanwhile = undefined;
  deleteNangoConnection.mockClear();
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
    ["a site", site("one")],
    ["a site that is not complete", { id: "one", blogConnectorId: "a-blog" }],
  ])("changing %s with a password is refused when it is removed by then", async (_what, known) => {
    read = { ...read, instances: [site("two"), known] };
    meanwhile = () => {
      stored = { ...stored, instances: [site("two")] };
    };
    await expect(client().saveWordPressInstance({ ...NEW_SITE, id: "one" })).rejects.toThrow("not saved");
    expect(sites()).toEqual([site("two")]);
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
    stored = { ...stored, instances: [site("two"), newer] };
    const saved = await client().saveWordPressInstanceFromNangoConnection({ ...CONNECTION, orgId: "org-2", runBy: "user-2" });
    expect(sites()).toEqual([site("two"), asStored(saved)]);
    expect(saved).toMatchObject({ id: "one", createdAt: newer.createdAt, siteUrl: "https://new.example", blogConnectorId: "a-blog", orgId: "org-1", runBy: "user-1" });
  });

  it.each([
    ["a site", site("one", { connectionId: "conn-new" })],
    ["a site that is not complete", { id: "unfinished", connectionId: "conn-new" }],
  ])("connecting %s again is refused when it is removed by then", async (_what, known) => {
    read = { ...read, instances: [site("two"), known] };
    meanwhile = () => {
      stored = { ...stored, instances: [site("two")] };
    };
    await expect(client().saveWordPressInstanceFromNangoConnection(CONNECTION)).rejects.toThrow("not saved");
    expect(askSite).toHaveBeenCalled();
    expect(sites()).toEqual([site("two")]);
  });

  it.each([
    ["a new connection", () => client().saveWordPressInstanceFromNangoConnection({ ...CONNECTION, siteUrl: LOCAL.siteUrl })],
    ["the local development save", () => client().persistLocalDevWordPressInstanceUnvalidated({ ...LOCAL, id: "new" })],
  ])("%s at a stored address takes the place of the site there, and keeps one that is not complete", async (_way, save) => {
    const half = { id: "half", siteUrl: LOCAL.siteUrl, blogConnectorId: "a-blog" };
    stored = { ...stored, instances: [site("one"), site("same", { siteUrl: LOCAL.siteUrl }), half] };
    const saved = await save();
    expect(sites()).toEqual([asStored(saved), site("one"), half]);
    expect(saved.siteUrl).toBe(LOCAL.siteUrl);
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
    stored = { ...stored, instances: [site("two"), { ...site("one", { connectionId: "conn-new" }), id: undefined }] };
    const saved = await client().saveWordPressInstanceFromNangoConnection(CONNECTION);
    expect(saved.id).toMatch(/\S/);
    expect(sites()[1].id).toBe(saved.id);
    expect(sites()).toEqual([site("two"), asStored(saved)]);
  });

  it("removing a site keeps a site that is stored during the removal", async () => {
    meanwhile = () => {
      stored = { ...stored, instances: [site("one"), site("two")] };
    };
    await client().deleteWordPressInstance("one");
    expect(deleteNangoConnection).toHaveBeenCalledWith("cinatra-wordpress", "one");
    expect(sites()).toEqual([site("two")]);
  });

  it("choosing a blog connector changes only that field of that site", () => {
    read = { ...read, instances: [site("one"), site("two")] };
    stored = { ...stored, instances: [site("one", { name: "Newer name" }), site("two"), site("three")] };
    client().setWordPressInstanceBlogConnector("one", "a-blog");
    expect(sites()).toEqual([site("one", { name: "Newer name", blogConnectorId: "a-blog" }), site("two"), site("three")]);
  });

  it("the local development save keeps the other sites as they are stored", async () => {
    stored = { ...stored, instances: [site("one"), site("two"), site("local", { siteUrl: LOCAL.siteUrl, blogConnectorId: "a-blog" })] };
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
    expect(stored).toBe(before);
  });
});
