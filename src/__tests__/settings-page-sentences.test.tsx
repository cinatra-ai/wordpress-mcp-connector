// @vitest-environment jsdom
/**
 * The settings page says why a piece of a site is not there (cinatra#7116).
 * An older host, a refusal and a failed read are three different things, and
 * each has its own sentence. Renders the REAL page with its REAL cards; only
 * the host's reads and the server actions are stubbed.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions";

const { getWordPressDeps, listInstancesSorted } = vi.hoisted(() => ({
  getWordPressDeps: vi.fn(),
  listInstancesSorted: vi.fn(),
}));

vi.mock("../deps", () => ({ getWordPressDeps, listInstancesSorted }));
vi.mock("../setup-actions", () => ({
  deleteWordPressInstanceAction: vi.fn(),
  installCatalogPluginRemoteAction: vi.fn(),
  setWordPressInstanceToolPolicyAction: vi.fn(),
  setWordPressTrustedSiteModeAction: vi.fn(),
}));
vi.mock("../wordpress-nango-connect-card", () => ({ WordPressNangoConnectCard: () => null }));

import { WordPressSettingsPage } from "../settings-page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REFUSED = "You need to be an admin of the organization that owns this site.";
const FAILED = "This could not be loaded. Reload the page to try again.";

const ctx = {
  nango: {
    getFrontendConfig: async () => ({}),
    getStatus: async () => ({ status: "connected" as const }),
  },
} as unknown as ExtensionHostContext;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

async function renderWith(deps: Record<string, unknown>, instances = 1): Promise<HTMLElement> {
  getWordPressDeps.mockReturnValue(deps);
  listInstancesSorted.mockReturnValue(
    Array.from({ length: instances }, (_, i) => ({
      id: `inst-${i}`,
      name: `Site ${i}`,
      siteUrl: `https://site-${i}.example.com`,
      username: "editor",
    })),
  );
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const page = await WordPressSettingsPage({ ctx });
  await act(async () => root.render(page));
  return container;
}

const text = (container: HTMLElement, testId: string) =>
  container.querySelector(`[data-testid="${testId}"]`)?.textContent ?? "";

const readsThat = (read: () => Promise<unknown>) => ({
  readNativeInjectionPolicy: read,
  explainNativeReadInjection: read,
  readInstanceToolPolicy: read,
  listInstanceServers: read,
});

describe("a piece of a site that is not there", () => {
  it("an older host: the version is the reason", async () => {
    const page = await renderWith({});
    expect(text(page, "trusted-site-unavailable")).toContain("Not available on this Cinatra version.");
    expect(text(page, "site-tools-selection-unavailable")).toContain("Not available on this Cinatra version.");
    expect(text(page, "site-tools-servers")).toContain("not available on this Cinatra version");
    expect(page.textContent).not.toContain(REFUSED);
    expect(page.textContent).not.toContain(FAILED);
  });

  it.each([
    ["a refusal", Object.assign(new Error("refused"), { reason: "not_authorized_for_instance" }), REFUSED],
    ["a failed read", new Error("connection lost"), FAILED],
    ["another typed error", Object.assign(new Error("no"), { reason: "invalid_input" }), FAILED],
  ])("%s has its own sentence, and the version is not blamed", async (_name, error, sentence) => {
    const page = await renderWith(readsThat(() => Promise.reject(error)));
    for (const id of ["trusted-site-unavailable", "site-tools-selection-unavailable", "site-tools-servers"]) {
      expect(text(page, id), id).toContain(sentence);
      expect(text(page, id), id).not.toContain("Cinatra version");
    }
  });

  const policy = async () => ({ mode: "off" });
  it.each([
    [
      "the host could not read the catalog",
      async () => ({
        mode: "off",
        consentStale: false,
        verifiedNames: [],
        ejected: [],
        previewUnavailableReason: "acquire_failed",
      }),
      "The preview could not be loaded. No tools are injected.",
    ],
    [
      "the read failed",
      () => Promise.reject(new Error("connection lost")),
      "The preview could not be loaded. Reload the page to try again.",
    ],
  ])("the preview, when %s", async (_name, explainNativeReadInjection, sentence) => {
    const page = await renderWith({ readNativeInjectionPolicy: policy, explainNativeReadInjection });
    expect(text(page, "trusted-site-preview")).toBe(sentence);
  });
});

describe("the connections", () => {
  it('"All connections" opens the Connections tab', async () => {
    const page = await renderWith({}, 2);
    const status = page.querySelector('[data-slot="connection-status-card"]')!;
    expect(status.textContent).toContain("2 Connected");
    const tab = Array.from(page.querySelectorAll('[role="tab"]')).find((t) => t.textContent === "Connections")!;
    expect(tab.getAttribute("aria-selected")).toBe("false");
    await act(async () => status.querySelector("button")!.click());
    expect(tab.getAttribute("aria-selected")).toBe("true");
  });

  it("no connection: the list says so and the status card has no link", async () => {
    const page = await renderWith({}, 0);
    const list = page.querySelector('[data-conformance-id="connector-connections"]')!;
    expect(list.getAttribute("data-state")).toBe("empty");
    expect(list.textContent).toBe("No WordPress instances configured yet. Add one from the Setup tab.");
    expect(page.querySelector('[data-slot="connection-status-card"] button')).toBeNull();
  });
});
