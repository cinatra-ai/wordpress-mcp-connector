// @vitest-environment jsdom
/**
 * WordPressNangoConnectCard toast migration (wordpress-mcp-connector#59,
 * cinatra-ai/cinatra#1107 S11).
 *
 * The connect-card used to render an inline destructive banner from local
 * `errorMessage` state on a failed Nango authorization. That banner is now
 * deleted outright and every transient failure (validation, save failure,
 * Nango "error" event, session-open failure) routes through the canonical
 * `@cinatra-ai/sdk-ui/toast` wrapper instead — no flash params are involved,
 * this is a pure client-state → toast conversion.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useConnectWindow, type ConnectWindowInput } from "@cinatra-ai/sdk-ui/connect-window";

const { toastError, routerPush, routerRefresh } = vi.hoisted(() => ({
  toastError: vi.fn(),
  routerPush: vi.fn(),
  routerRefresh: vi.fn(),
}));
const connect = { setSessionToken: vi.fn(), close: vi.fn() };
const open = vi.fn(async (_input: ConnectWindowInput) => connect);
const windowInput = () => open.mock.calls[0][0];

vi.mock("@cinatra-ai/sdk-ui/toast", () => ({
  toast: {
    error: toastError,
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    message: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, refresh: routerRefresh }),
}));

vi.mock("@cinatra-ai/sdk-ui/connect-window", () => ({ useConnectWindow: vi.fn() }));

import { WordPressNangoConnectCard } from "../wordpress-nango-connect-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const mountedRoots: Root[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useConnectWindow).mockReturnValue(open);
  globalThis.fetch = vi.fn(async (url: string) => {
    if (String(url).includes("/api/nango/connect/session")) {
      return {
        ok: true,
        json: async () => ({ sessionToken: "session-token" }),
      } as Response;
    }
    if (String(url).includes("/api/nango/connections/save")) {
      return { ok: true, json: async () => ({}) } as Response;
    }
    return { ok: false, json: async () => ({ error: "unexpected" }) } as Response;
  }) as unknown as typeof fetch;
});

afterEach(() => {
  for (const root of mountedRoots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  document.body.innerHTML = "";
});

async function render(container: HTMLDivElement) {
  const root = createRoot(container);
  mountedRoots.push(root);
  await act(async () => {
    root.render(
      <WordPressNangoConnectCard
        connectionServiceReady
        nangoFrontendConfig={{ baseURL: "https://connect.example.com", apiURL: "https://api.nango.dev" }}
      />,
    );
  });
  return root;
}

// React tracks the native input value setter to detect a real change; setting
// `.value` directly and dispatching a bare "input" event is invisible to it
// (React's synthetic change never fires), so go through the native setter
// descriptor the same way user-event / RTL's fireEvent does.
const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
  window.HTMLInputElement.prototype,
  "value",
)!.set!;

function typeSiteUrl(container: HTMLDivElement, value: string) {
  const input = container.querySelector("input") as HTMLInputElement;
  act(() => {
    nativeInputValueSetter.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

function clickConnect(container: HTMLDivElement) {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    /connect site/i.test(b.textContent ?? ""),
  ) as HTMLButtonElement;
  return act(async () => {
    // `.click()` (not a raw dispatchEvent) so jsdom runs the full default-action
    // pipeline React's delegated listener expects.
    button.click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("WordPressNangoConnectCard place of the button (cinatra#8417)", () => {
  // Catches: the button at the left end.
  it("ends the form with Connect site at the right end", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);
    const row = container.firstElementChild!.lastElementChild!;
    expect([...row.classList]).toEqual(expect.arrayContaining(["flex", "justify-end"]));
    expect([...row.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Connect site"]);
  });
});

describe("WordPressNangoConnectCard connect window", () => {
  it("passes the settings, applies the session token and saves the connected site", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);
    typeSiteUrl(container, "https://example.com");
    await clickConnect(container);

    expect(windowInput().settings).toEqual({
      baseURL: "https://connect.example.com",
      apiURL: "https://api.nango.dev",
    });
    expect(open).toHaveBeenCalledBefore(vi.mocked(fetch));
    expect(fetch).toHaveBeenCalledWith("/api/nango/connect/session", expect.objectContaining({
      method: "POST", body: JSON.stringify({ connectorKey: "wordpress" }),
    }));
    expect(connect.setSessionToken).toHaveBeenCalledWith("session-token");

    const connection = { providerConfigKey: "wp", connectionId: "conn_1" };
    await act(async () => { await windowInput().onConnected(connection); });
    expect(fetch).toHaveBeenCalledWith("/api/nango/connections/save", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ connectorKey: "wordpress", ...connection, siteUrl: "https://example.com" }),
    }));
    expect(routerRefresh).toHaveBeenCalledOnce();
    expect(container.querySelector("input")!.value).toBe("");
    expect(connect.close).not.toHaveBeenCalled();
  });

  it("clears pending without saving when the window closes", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);
    typeSiteUrl(container, "https://example.com");
    await clickConnect(container);
    expect(container.querySelector("button")!.disabled).toBe(true);
    act(() => windowInput().onClosed());
    expect(container.querySelector("button")!.disabled).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    expect(toastError).not.toHaveBeenCalled();
    expect(connect.close).not.toHaveBeenCalled();
  });

  it("offers connection service configuration without a window", async () => {
    vi.mocked(useConnectWindow).mockReturnValue(null);
    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Configure connection service");
    act(() => button.click());
    expect(routerPush).toHaveBeenCalledWith("/configuration/environment?tab=connections");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("WordPressNangoConnectCard — flash-code-equivalent error path", () => {
  it("toasts (not banners) on the Nango connect 'error' event — codes-only flash-protocol adjacent, client-state path", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);

    typeSiteUrl(container, "https://example.com");
    await clickConnect(container);

    expect(open).toHaveBeenCalledOnce();
    await act(async () => {
      windowInput().onError("redirect_uri mismatch");
    });

    expect(toastError).toHaveBeenCalledWith("redirect_uri mismatch");
  });

  it("falls back to a generic 'Authorization failed.' toast when the Nango error carries no message", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);

    typeSiteUrl(container, "https://example.com");
    await clickConnect(container);

    await act(async () => {
      windowInput().onError(undefined);
    });

    expect(toastError).toHaveBeenCalledWith("Authorization failed.");
  });

  it("toasts the validation message instead of the deleted inline banner", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);

    await clickConnect(container);

    expect(toastError).toHaveBeenCalledWith("Enter the WordPress site domain first.");
    expect(open).not.toHaveBeenCalled();
  });
});

describe("WordPressNangoConnectCard — DOM render of the toast state", () => {
  it("renders no inline destructive banner element after a failed authorization", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);

    typeSiteUrl(container, "https://example.com");
    await clickConnect(container);

    await act(async () => {
      windowInput().onError("Authorization failed.");
    });

    expect(toastError).toHaveBeenCalledWith("Authorization failed.");
    // The legacy `errorMessage` banner markup is deleted outright — no
    // destructive-styled element should exist in the rendered card.
    expect(container.querySelector(".text-destructive")).toBeNull();
    expect(container.textContent).not.toContain("Authorization failed.");
  });

  it("renders no inline destructive banner on a connection-save failure", async () => {
    globalThis.fetch = vi.fn(async (url: string) => {
      if (String(url).includes("/api/nango/connect/session")) {
        return { ok: true, json: async () => ({ sessionToken: "session-token" }) } as Response;
      }
      if (String(url).includes("/api/nango/connections/save")) {
        return { ok: false, json: async () => ({ error: "Unable to save the WordPress connection." }) } as Response;
      }
      return { ok: false, json: async () => ({}) } as Response;
    }) as unknown as typeof fetch;

    const container = document.createElement("div");
    document.body.appendChild(container);
    await render(container);

    typeSiteUrl(container, "https://example.com");
    await clickConnect(container);

    await act(async () => {
      await windowInput().onConnected({ providerConfigKey: "wordpress", connectionId: "conn_1" });
      await Promise.resolve();
    });

    expect(toastError).toHaveBeenCalledWith("Unable to save the WordPress connection.");
    expect(container.querySelector(".text-destructive")).toBeNull();
  });
});
