// @vitest-environment jsdom
/**
 * Disconnect asks before it acts. Renders the REAL button with the REAL Radix
 * dialog behind the shared parts (see fixtures/design-primitives.tsx); only
 * the server action is stubbed.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { action } = vi.hoisted(() => ({ action: vi.fn() }));
vi.mock("../setup-actions", () => ({ deleteWordPressInstanceAction: action }));

import { WordPressDisconnectButton } from "../wordpress-disconnect-button";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let trigger: HTMLButtonElement;

const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const inDialog = (label: string) =>
  Array.from(dialog()!.querySelectorAll("button")).find((b) => b.textContent === label)!;

async function click(button: HTMLButtonElement) {
  await act(async () => {
    button.focus();
    button.click();
  });
  // Radix gives the focus back in a timer of its own, after the dialog is gone.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(async () => {
  action.mockReset();
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<WordPressDisconnectButton instanceId="inst-1" />));
  trigger = container.querySelector("button")!;
  await click(trigger);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});

describe("Disconnect", () => {
  it("asks first, in the words of the drawing, and does nothing yet", () => {
    expect(dialog()!.querySelector('[data-slot="alert-dialog-title"]')!.textContent).toBe("Disconnect connection?");
    expect(dialog()!.querySelector('[data-slot="alert-dialog-description"]')!.textContent).toBe(
      "Disconnect this connection? It will stop working until you connect it again.",
    );
    expect(Array.from(dialog()!.querySelectorAll("button"), (b) => b.textContent)).toEqual(["Cancel", "Disconnect"]);
    expect(action).not.toHaveBeenCalled();
  });

  it("Cancel changes nothing and gives the focus back to the button", async () => {
    await click(inDialog("Cancel"));
    expect(dialog()).toBeNull();
    expect(action).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it("Disconnect runs the action once, for this site, and gives the focus back", async () => {
    await click(inDialog("Disconnect"));
    expect(dialog()).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(action.mock.calls[0][0] as FormData)).toEqual({ instanceId: "inst-1" });
    expect(document.activeElement).toBe(trigger);
  });
});
