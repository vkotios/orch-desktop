import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CoordinatorStudio } from "./CoordinatorStudio";

describe("CoordinatorStudio", () => {
  it("renders the Foreman control-plane screens", () => {
    const html = renderToStaticMarkup(
      <CoordinatorStudio repoPath="/tmp/repo" onClose={() => undefined} />,
    );
    expect(html).toContain("Coordinator");
    expect(html).toContain("Overview");
    expect(html).toContain("Session brief");
    expect(html).toContain("Queue");
    expect(html).toContain("Plans &amp; Goals");
    expect(html).toContain("Review &amp; Delivery");
    expect(html).toContain("Usage &amp; quota");
    expect(html).toContain("/tmp/repo");
  });
});
