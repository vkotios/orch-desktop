import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { handleBridgeCommand } from "../server/bridge.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("orch studio commands", () => {
  it("reads a session brief for this repository through the bridge", { timeout: 30000 }, async () => {
    const brief = await handleBridgeCommand("orch_session_brief", {
      repo: REPO_ROOT,
    });
    expect(brief.ok).toBe(true);
    expect(brief.output).toBeTruthy();
  });

  it("builds a studio overview without starting the Foreman GUI", { timeout: 30000 }, async () => {
    const overview = await handleBridgeCommand("orch_studio_overview", {
      repo: REPO_ROOT,
    });
    expect(overview.output).toHaveProperty("brief");
    expect(overview.output).toHaveProperty("foreman");
    expect(overview.output).toHaveProperty("runs");
    expect(overview.output).toHaveProperty("usage");
    expect(overview.output).toHaveProperty("quota");
    const parts = Object.values(overview.output as Record<string, { ok?: boolean }>);
    expect(parts.every((part) => typeof part.ok === "boolean")).toBe(true);
    expect(overview.ok).toBe(parts.every((part) => part.ok === true));
  });

  it("refuses a resume without handoff text", async () => {
    await expect(
      handleBridgeCommand("orch_resume", { runId: "run-1" }),
    ).rejects.toThrow(/handoff text/);
  });
});
