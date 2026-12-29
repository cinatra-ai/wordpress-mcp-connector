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

/** The refusals as the host throws them, one for each read. */
const typed = (name: string, message: string) =>
  Object.assign(new Error(`${message}: not_authorized_for_instance`), {
    name,
    reason: "not_authorized_for_instance",
  });
const CONSENT_REFUSAL = typed(
  "WordPressNativeInjectionConsentError",
  "wordpress native-injection consent refused",
);
const TOOL_POLICY_REFUSAL = typed(
  "ConnectorInstanceToolPolicySurfaceError",
  "connector-instance tool policy refused",
);
/** The server list refuses with a plain error that carries no reason. */
const SERVERS_NO_ROLE = new Error("wordpress-mcp server enrollment: org-admin role required");
const SERVERS_OTHER_ORG = new Error(
  "wordpress-mcp server enrollment: instance is not bound to the caller's active organization",
);

const rejects = (error: Error) => () => Promise.reject(error);
const TOOL_POLICY = async () => ({ mode: "restricted", allow: [], deny: [], updatedAt: null, updatedBy: null });
const SERVERS_UNKNOWN = "This could not be loaded.";

describe("a piece of a site that is not there", () => {
  it("an older host: the version is the reason", async () => {
    const page = await renderWith({});
    expect(text(page, "trusted-site-unavailable")).toContain("Not available on this Cinatra version.");
    expect(text(page, "site-tools-selection-unavailable")).toContain("Not available on this Cinatra version.");
    expect(text(page, "site-tools-servers")).toContain("not available on this Cinatra version");
    expect(page.textContent).not.toContain(REFUSED);
    expect(page.textContent).not.toContain(FAILED);
  });

  it("a reader without the role: each piece says who may read it", async () => {
    const page = await renderWith({
      readNativeInjectionPolicy: rejects(CONSENT_REFUSAL),
      explainNativeReadInjection: rejects(CONSENT_REFUSAL),
      readInstanceToolPolicy: rejects(TOOL_POLICY_REFUSAL),
      listInstanceServers: rejects(SERVERS_NO_ROLE),
    });
    for (const id of ["trusted-site-unavailable", "site-tools-selection-unavailable", "site-tools-servers"]) {
      expect(text(page, id), id).toContain(REFUSED);
      expect(text(page, id), id).not.toContain("Cinatra version");
    }
    expect(page.textContent).not.toContain(SERVERS_UNKNOWN);
  });

  it("the reads failed: reload helps, and the version is not blamed", async () => {
    const lost = rejects(new Error("connection lost"));
    const page = await renderWith({
      readNativeInjectionPolicy: lost,
      explainNativeReadInjection: lost,
      readInstanceToolPolicy: lost,
    });
    expect(text(page, "trusted-site-unavailable")).toContain(FAILED);
    expect(text(page, "site-tools-selection-unavailable")).toContain(FAILED);
    expect(page.textContent).not.toContain(REFUSED);
  });

  it.each([
    ["an admin whose active organization is another one", SERVERS_OTHER_ORG],
    ["a failed read", new Error("connection lost")],
  ])("only the server list is missing, %s: it gives no advice", async (_name, error) => {
    const page = await renderWith({
      readInstanceToolPolicy: TOOL_POLICY,
      listInstanceServers: rejects(error),
    });
    const servers = text(page, "site-tools-servers");
    expect(servers).toContain(SERVERS_UNKNOWN);
    expect(servers).not.toContain("Reload");
    expect(servers).not.toContain(REFUSED);
    expect(servers).not.toContain("Cinatra version");
  });

  it("the preview is refused while the setting was read: it says who may read it", async () => {
    const page = await renderWith({
      readNativeInjectionPolicy: async () => ({ mode: "off" }),
      explainNativeReadInjection: rejects(CONSENT_REFUSAL),
    });
    expect(text(page, "trusted-site-preview")).toBe(REFUSED);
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

describe("the card of a connected site (cinatra#8417)", () => {
  const server = (lastStatus: string | null) => ({
    serverId: "s-1",
    source: "default",
    status: "enrolled",
    label: "Default",
    serverVersion: null,
    restPath: "/mcp",
    lastStatus,
    lastStatusAt: null,
  });
  const siteCard = async (servers: unknown[] | null) => {
    const page = await renderWith(servers === null ? {} : { listInstanceServers: async () => servers });
    // The list stands in the tab "Connections"; Radix keeps the panel mounted.
    const heading = [...page.querySelectorAll('[role="heading"]')].find((h) => h.textContent === "Site 0")!;
    const header = heading.closest('[data-slot="card-header"]')!;
    return { heading, header, plug: header.querySelector('[role="img"]') };
  };

  // Catches: a plug on a site with a problem, a lost word, and "Connected" beside its plug.
  it.each([
    ["a host without the server list", null, true, null],
    ["a server that answers", [server("registered")], true, null],
    ["no server", [], true, "No MCP servers enrolled"],
    ["a server not checked yet", [server(null)], true, "Connected — health unverified"],
    ["a server that cannot be reached", [server("unreachable")], false, "Unreachable"],
    ["a refused sign-in", [server("auth_error")], false, "Authentication error"],
  ])("%s: the plug and the words", async (_name, servers, plugged, words) => {
    const { heading, header, plug } = await siteCard(servers);
    // Every plug counts, also one without a name.
    expect(header.querySelectorAll(".lucide-plug-connected")).toHaveLength(plugged ? 1 : 0);
    if (!plugged) expect(plug).toBeNull();
    else expect(plug?.getAttribute("aria-label")).toBe("Connected");
    if (plug) {
      // Right after the name, in one row, and green.
      expect(heading.nextElementSibling).toBe(plug);
      expect([...heading.parentElement!.classList]).toEqual(expect.arrayContaining(["flex", "items-center"]));
      expect(plug.getAttribute("data-variant")).toBe("success");
      expect(plug.querySelector("svg")!.classList).toContain("lucide-plug-connected");
      expect(plug.textContent).toBe("");
    }
    const badges = [...header.querySelectorAll('[data-slot="badge"]')].filter((badge) => badge !== plug);
    expect(badges.map((badge) => badge.textContent)).toEqual(words === null ? [] : [words]);
    if (!plugged) expect(badges[0].getAttribute("data-variant")).toBe("warning");
    // No word repeats the plug.
    expect([...header.querySelectorAll("*")].filter((element) => element.textContent?.trim() === "Connected")).toEqual([]);
    expect(header.querySelector('[data-slot="connection-status-badge"]')).toBeNull();
  });

  // Catches: a missing arrow, or one before the words.
  it("Open admin ends with the arrow for an outside page", async () => {
    const { header } = await siteCard([]);
    const link = [...header.querySelectorAll("a")].find((a) => a.textContent === "Open admin")!;
    expect(link.getAttribute("target")).toBe("_blank");
    const arrow = link.querySelector("svg.lucide-external-link");
    expect(arrow).not.toBeNull();
    // The last node of all, so the words count too.
    expect(link.lastChild).toBe(arrow);
  });
});
