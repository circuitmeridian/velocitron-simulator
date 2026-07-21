import "@testing-library/jest-dom/vitest";

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WorkspacePanel } from "../../../src/browser/components/WorkspacePanel.js";

afterEach(cleanup);

describe("WorkspacePanel", () => {
  it("renders relative paths as display names and highlights the active file", () => {
    // given: a workspace listing with one active file
    const onOpenFile = vi.fn();

    // when: the panel renders
    render(
      <WorkspacePanel
        activeFilePath="sub/dir/b.petrinet"
        files={[
          { path: "a.petrinet", sha256: "sha-a" },
          { path: "sub/dir/b.petrinet", sha256: "sha-b" },
        ]}
        onOpenFile={onOpenFile}
      />,
    );

    // then: each relative path is a plain open button with no edit affordances
    const panel = screen.getByRole("region", { name: "Workspace files" });
    expect(within(panel).getByRole("button", { name: "a.petrinet" }))
      .not.toHaveAttribute("aria-current");
    expect(within(panel).getByRole("button", { name: "sub/dir/b.petrinet" }))
      .toHaveAttribute("aria-current", "true");
    expect(within(panel).queryByRole("button", { name: /new|rename|delete/iu }))
      .toBeNull();

    // and: activating an entry requests that path be opened
    fireEvent.click(within(panel).getByRole("button", { name: "a.petrinet" }));
    expect(onOpenFile).toHaveBeenCalledWith("a.petrinet");
  });

  it("shows the empty placeholder when the workspace has no files", () => {
    // given/when: an empty workspace listing
    render(
      <WorkspacePanel activeFilePath={null} files={[]} onOpenFile={vi.fn()} />,
    );

    // then: the no-files placeholder is shown and no file buttons exist
    expect(screen.getByText("No files in workspace.")).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
