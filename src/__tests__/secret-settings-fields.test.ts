import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetWordPressDepsForTests } from "../deps";
import { createWordPressClient } from "../lib/wordpress-client";
import { register } from "../register";

vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  randomUUID: () => "dummy-key",
  randomBytes: () => Buffer.from("dummy-secret"),
}));

function buildHost() {
  const store: Record<string, unknown> = {};
  const impls: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: <T,>(id: string, fallback: T): T => (id in store ? (store[id] as T) : fallback),
      write: (id: string, value: unknown) => {
        store[id] = value;
      },
      update: (id: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
        store[id] = change({ ...(store[id] as Record<string, unknown> | undefined) });
      },
    },
    "nango-system": {
      isNangoConfigured: vi.fn(() => false),
      providerConfigKeys: { wordpress: "cinatra-wordpress" },
    },
  };
  const registerProvider = vi.fn();
  const resolveProviders = vi.fn((id: string) =>
    impls[id] ? [{ packageName: "@cinatra-ai/host", impl: impls[id] }] : [],
  );
  const ctx = {
    capabilities: { registerProvider, resolveProviders },
    logger: { capture: vi.fn(async () => {}), captureDirectory: vi.fn(() => "/dummy") },
  } as never;
  return { ctx, store, registerProvider };
}

afterEach(() => {
  vi.unstubAllGlobals();
  _resetWordPressDepsForTests();
});

describe("WordPress secret settings fields", () => {
  // red-first-expect: The manifest declares exactly the WordPress secret settings fields
  it("declares the instance password and widget credentials", () => {
    const manifest = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8"));
    expect(
      manifest.cinatra.secretSettingsFields,
      "The manifest declares exactly the WordPress secret settings fields",
    ).toStrictEqual({
      wordpress: ["instances[].applicationPassword"],
      wordpress_widget_auth: ["apiKey", "webhookSecret"],
    });
  });

  it("saves the application password on the WordPress instance", async () => {
    const { ctx, store } = buildHost();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({ title: "Dummy site" })));

    await createWordPressClient(ctx).saveWordPressInstance({
      siteUrl: "https://site.example",
      username: "dummy-user",
      applicationPassword: "dummy-password",
    });

    expect(store.wordpress).toMatchObject({
      instances: [{ id: expect.stringMatching(/\S/), siteUrl: "https://site.example", applicationPassword: "dummy-password" }],
    });
  });

  it("saves both widget credentials at the top level of wordpress_widget_auth", () => {
    const { ctx, store, registerProvider } = buildHost();
    register(ctx);
    const registration = registerProvider.mock.calls.find(
      ([id]) => id === "@cinatra-ai/host:wordpress-widget-auth",
    );
    expect(registration).toBeDefined();
    registration![1].impl.generate();

    expect(store.wordpress_widget_auth).toMatchObject({
      apiKey: "dummy-key-dummy-key",
      webhookSecret: Buffer.from("dummy-secret").toString("hex"),
    });
  });
});
