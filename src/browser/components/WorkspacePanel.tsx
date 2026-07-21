import type { WorkspaceFileEntry } from "../workspace/client.js";

export interface WorkspacePanelProps {
  readonly files: readonly WorkspaceFileEntry[];
  readonly activeFilePath: string | null;
  readonly onOpenFile: (path: string) => void;
}

/**
 * Flat, read-only list of the workspace's `.petrinet` files. Paths are POSIX
 * relative to the workspace root and double as display names; there are no
 * create, rename, or delete affordances (the browser never mutates the file
 * tree — only reads and saves file contents).
 */
export function WorkspacePanel({
  files,
  activeFilePath,
  onOpenFile,
}: WorkspacePanelProps) {
  return (
    <section aria-label="Workspace files" className="workspace-file-panel">
      <h2>Files</h2>
      {files.length === 0 ? (
        <p className="empty-copy">No files in workspace.</p>
      ) : (
        <ul className="workspace-file-list">
          {files.map((file) => {
            const active = file.path === activeFilePath;
            return (
              <li key={file.path}>
                <button
                  aria-current={active ? "true" : undefined}
                  className="workspace-file-entry"
                  onClick={() => onOpenFile(file.path)}
                  type="button"
                >
                  {file.path}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
