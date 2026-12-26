import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { handleStudioCommand } from "../server/orch-studio.mjs";
import { Store } from "../../../orch/src/foreman/store.mjs";
import { addProject, submitPlan } from "../../../orch/src/foreman/api.mjs";
import { listPending } from "../../../orch/src/foreman/operator-pending.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("desktop plan abandon", () => {
  it("abandons a plan without recording a pending owner action", async () => {
    const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cho-abandon-"));
    const previous = process.env.ORCH_STATE_ROOT;
    process.env.ORCH_STATE_ROOT = stateRoot;
    try {
      const store = Store.open(stateRoot);
      let planId = "";
      try {
        addProject(store, { id: "alpha", repo: REPO_ROOT }, "test");
        const submitted = submitPlan(store, {
          project: "alpha",
          goal: { id: "g-plan", text: "Plan batch goal" },
          items: [{
            id: "s1",
            title: "plan batch item",
            handoff: "TASK: plan step",
            allowlist: ["src/b.js"],
            task: { version: 1, type: "helper", class: "C2", size: "XS", risk: "standard", tools: [], modalities: ["text"], contextTokens: 1024, capability: "coding" },
            acceptance: [{ kind: "command", argv: ["node", "--version"] }],
          }],
        }, "test");
        planId = submitted.plan.id;
        store.q("UPDATE plans SET state = 'plan-review' WHERE id = ?").run(planId);
      } finally {
        store.close();
      }
      const abandoned = await handleStudioCommand("orch_foreman_plan_abandon", {
        plan: planId,
        reason: "abandoned from the desktop test",
        force: false,
      });
      expect(abandoned.ok).toBe(true);
      const after = Store.open(stateRoot);
      try {
        expect(after.getPlan(planId)?.state).toBe("failed");
        expect(listPending(after)).toEqual([]);
      } finally {
        after.close();
      }
    } finally {
      if (previous === undefined) delete process.env.ORCH_STATE_ROOT;
      else process.env.ORCH_STATE_ROOT = previous;
      fs.rmSync(stateRoot, { recursive: true, force: true });
    }
  }, 30000);
});
