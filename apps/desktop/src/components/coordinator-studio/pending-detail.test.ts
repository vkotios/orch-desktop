import { describe, expect, it } from "vitest";
import { pendingDetail } from "./shared";

describe("pendingDetail", () => {
  it("shows the captured restricted-launch handoff", () => {
    const text = pendingDetail({
      request: {
        kind: "restricted-launch",
        tool: "run",
        model: "gpt-6-astra",
        input: { handoff: "/tmp/handoff.txt" },
        files: {
          handoff: {
            path: "/tmp/handoff.txt",
            sha256: "abc",
            bytes: 24,
            text: "full handoff text here",
          },
        },
      },
    });
    expect(text).toContain("/tmp/handoff.txt");
    expect(text).toContain("abc");
    expect(text).toContain("Bytes: 24");
    expect(text).toContain("full handoff text here");
  });
});
