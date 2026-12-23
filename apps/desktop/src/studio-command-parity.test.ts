import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error The studio mapper is plain JavaScript without a declaration file.
import { STUDIO_COMMANDS, STUDIO_WRITE_COMMANDS } from "../server/orch-studio.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function quoted(source: string, pattern: RegExp): string[] {
  const block = source.match(pattern)?.[1] ?? "";
  return [...block.matchAll(/['"](orch_[a-z0-9_]+)['"]/g)].map((match) => match[1]);
}

describe("studio command admission", () => {
  it("keeps the host, mapper, and native allowlists aligned", () => {
    const host = readFileSync(join(root, "server", "host.mjs"), "utf8");
    const rust = readFileSync(join(root, "src-tauri", "src", "host_runtime.rs"), "utf8");
    const hostStudio = quoted(host, /const ORCH_COMMANDS = \[([\s\S]*?)\];/).filter((name) => STUDIO_COMMANDS.includes(name) || name.startsWith("orch_foreman_") || name.startsWith("orch_studio_") || name === "orch_enqueue" || name === "orch_resume" || name === "orch_eval_report" || name === "orch_session_brief" || name === "orch_gate_mode" || name === "orch_claims" || name === "orch_worktree_list" || name === "orch_run_list" || name === "orch_setup_status" || name === "orch_setup_health");
    const hostWrites = quoted(host, /const STUDIO_WRITE_COMMANDS = new Set\(\[([\s\S]*?)\]\);/);
    const rustStudio = quoted(rust, /const NATIVE_COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/).filter((name) => STUDIO_COMMANDS.includes(name));

    expect(hostStudio).toEqual(STUDIO_COMMANDS);
    expect(hostWrites).toEqual(STUDIO_WRITE_COMMANDS);
    expect(rustStudio).toEqual(STUDIO_COMMANDS);
  });
});
