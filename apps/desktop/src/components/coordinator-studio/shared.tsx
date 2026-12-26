import type { OrchCommandResult } from "../../lib/api";

export type SnapshotPart = OrchCommandResult & { label?: string };
export type Overview = Record<string, SnapshotPart>;

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function asList(value: unknown, key?: string): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
  if (key) {
    const nested = asRecord(value)[key];
    if (Array.isArray(nested)) return nested.filter((item) => item && typeof item === "object") as Array<Record<string, unknown>>;
  }
  return [];
}

export function pretty(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function partOutput(part: SnapshotPart | undefined): unknown {
  return part?.output ?? null;
}

export function pendingDetail(row: Record<string, unknown>): string {
  const request = asRecord(row.request);
  if (request.kind === "override-changes") {
    const findings = Array.isArray(asRecord(request.request).findings) ? asRecord(request.request).findings as unknown[] : [];
    const lines = findings.map((finding, index) => {
      const item = asRecord(finding);
      const scope = item.in_scope === true ? "in scope" : item.in_scope === false ? "out of scope" : "scope unset";
      const detail = String(item.claim || item.text || item.better_way || "");
      const expected = item.expected ? ` Required: ${String(item.expected)}` : "";
      return `${index + 1}. ${String(item.id || "no id")} ${String(item.kind || "finding")} ${String(item.path || "")} (${scope}): ${detail}${expected}`.trim();
    });
    return [`Version: ${pretty(asRecord(request.request).version)}`, ...lines].join("\n");
  }
  if (request.kind === "override-pass") return `Version: ${pretty(asRecord(request.request).version)}\nReason: ${String(asRecord(request.request).reason || "")}`;
  if (request.kind === "plan-review") return `Head: ${String(request.headSha || "")}\nReceipt: ${String(request.receiptHash || "none")}`;
  if (request.kind === "plan-abandon") return `Plan: ${String(request.plan || "")}\nForce: ${request.force === true ? "yes" : "no"}\nReason: ${String(request.reason || "none")}`;
  if (request.kind === "plan-fix-item") return `Plan: ${String(request.plan || "")}\nItem:\n${pretty(request.item)}`;
  if (request.kind === "restricted-launch") {
    const files = asRecord(request.files);
    const fileLines = Object.entries(files).flatMap(([label, value]) => {
      const file = asRecord(value);
      return [
        `${label}: ${String(file.path || "")}`,
        `SHA-256: ${String(file.sha256 || "")}`,
        `Bytes: ${String(file.bytes ?? "")}`,
        String(file.text || file.preview || ""),
      ];
    });
    return [`Tool: ${String(request.tool || "")}`, `Model: ${String(request.model || "recorded")}`, `Run: ${String(request.run || "none")}`, "Input:", pretty(request.input), ...fileLines].join("\n");
  }
  return pretty(request);
}

export type StudioScreenProps = {
  overview: Overview | null;
  loadState: "loading" | "ready" | "failed";
  loadError: string;
  busy: boolean;
  run: (command: string, args?: Record<string, unknown>, announce?: boolean) => Promise<OrchCommandResult | null>;
  mutate: (command: string, args?: Record<string, unknown>) => Promise<void>;
  setError: (message: string) => void;
};

export function partNote(loadState: StudioScreenProps["loadState"], loadError: string, part: SnapshotPart | undefined, label: string): string | null {
  if (loadState === "loading") return `${label} is not loaded.`;
  if (loadState === "failed") return loadError || `${label} failed to load.`;
  if (!part || part.ok === false) return part?.text || `${label} failed to load.`;
  return null;
}

export function mutationLocked(busy: boolean, loadState: StudioScreenProps["loadState"], part: SnapshotPart | undefined): boolean {
  return busy || loadState !== "ready" || !part || part.ok === false;
}
