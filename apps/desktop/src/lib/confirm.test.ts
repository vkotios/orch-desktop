import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmAction } from "./confirm";

function stubConfirm(confirm: () => unknown) {
  vi.stubGlobal("window", { confirm });
}

describe("confirmAction", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("follows the browser's synchronous answer", async () => {
    stubConfirm(() => true);
    expect(await confirmAction("go?")).toBe(true);
    stubConfirm(() => false);
    expect(await confirmAction("go?")).toBe(false);
  });

  it("waits for the desktop dialog and respects Cancel", async () => {
    stubConfirm(async () => false);
    expect(await confirmAction("go?")).toBe(false);
    stubConfirm(async () => true);
    expect(await confirmAction("go?")).toBe(true);
  });

  it("refuses when the dialog cannot open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    stubConfirm(async () => { throw new Error("dialog.message not allowed"); });
    expect(await confirmAction("go?")).toBe(false);
  });
});
