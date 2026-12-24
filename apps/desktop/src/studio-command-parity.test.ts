import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error The studio mapper is plain JavaScript without a declaration file.
import { NATIVE_NON_STUDIO_COMMANDS, STUDIO_COMMANDS, STUDIO_WRITE_COMMANDS } from "../server/studio-commands.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function quoted(source: string, pattern: RegExp): string[] {
  const block = source.match(pattern)?.[1] ?? "";
  return [...block.matchAll(/['"]([a-z0-9_]+)['"]/g)].map((match) => match[1]);
}

describe("studio command admission", () => {
  it("keeps the host, mapper, and native allowlists aligned", () => {
    const host = readFileSync(join(root, "server", "host.mjs"), "utf8");
    const rust = readFileSync(join(root, "src-tauri", "src", "host_runtime.rs"), "utf8");
    const rustCommands = quoted(rust, /const NATIVE_COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/);
    const rustStudio = rustCommands.filter((name) => STUDIO_COMMANDS.includes(name));
    const rustUnknown = rustCommands.filter((name) => !STUDIO_COMMANDS.includes(name) && !NATIVE_NON_STUDIO_COMMANDS.includes(name));

    expect(host.includes("...STUDIO_COMMANDS")).toBe(true);
    expect(host.includes("new Set(STUDIO_WRITE_LIST)")).toBe(true);
    expect(rustStudio).toEqual(STUDIO_COMMANDS);
    expect(rustUnknown).toEqual([]);
    expect(STUDIO_WRITE_COMMANDS.every((name: string) => STUDIO_COMMANDS.includes(name))).toBe(true);
  });
});
