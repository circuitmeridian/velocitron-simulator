# Opt-in file-backed workspace mode for the browser simulator

**Status:** Accepted for the standalone browser simulator.

## Context

ADR 0021 makes the browser the sole authority for `.petrinet` source, compilation, diagnostics, and simulation; ADR 0022 deliberately excludes filesystem paths, file persistence, and project discovery from the Node process and the MCP surface. Editing real files on disk — including compositions whose `use` refs name sibling files — therefore had no supported path: the single editor persisted only through the URL-hash share fragment, and composition documents were compiled then rejected before simulation.

We want the simulator to open a directory of `.petrinet` files, edit them with automatic persistence, follow external filesystem changes live, and simulate compositions by resolving their refs — without forking the ADR 0021 seam or reopening ADR 0022's exclusions.

## Decision

**Workspace mode is a separate, explicitly opted-in server capability, not a change to the defaults.** The server takes an optional workspace root (CLI argument, `VELOCITRON_WORKSPACE` env fallback; the term is the `CONTEXT.md` "Workspace Root"). Without it, nothing changes: the single editor, hash-fragment persistence, source-control bridge, and MCP surface behave exactly as before, and every workspace endpoint except the config probe is absent.

**With a root, Node becomes a bytes-only file authority and nothing more.** A private browser bridge under `/api/workspace/` (loopback, same-origin — the source-control gating precedent) lists `*.petrinet` files recursively, reads and saves complete file contents, and long-polls filesystem change events. Node never compiles, parses, validates, or interprets file contents — including composition refs, which are resolved in the browser by fetching referenced files as opaque text through the same read endpoint. This is the ADR 0021 seam applied to files: interpretation stays in the browser even though the bytes live beside the server.

**ADR 0022's MCP exclusions stand.** Workspace routes are browser/server application protocol, not MCP tools or resources; the MCP surface gains no filesystem capability. An agent that wants to edit workspace files uses ordinary repository tools; the watcher reflects those edits into the page.

**Change detection is snapshot-diff, not event trust.** `fs.watch` (recursive) is only a trigger; on each debounced trigger the hub rescans the tree and diffs sha256 snapshots to classify created/modified/deleted. Watch event payloads are too platform-inconsistent to interpret. Events carry a monotonic cursor over a bounded ring; a client that falls off the ring is told to reset and refetch rather than being replayed unbounded history.

**Persistence is debounced complete-file overwrite with last-write-wins.** The editor autosaves the whole file after a short debounce, distinct from the compile debounce. Saves refuse to create files (the app offers no file creation; a save racing an external delete must not resurrect the file). Concurrent external edits are not merged: the newer write wins, and self-writes are suppressed from the event stream by sha comparison. For a loopback single-developer tool the simplicity is worth the narrow, visible data-loss window; optimistic version preconditions like ADR 0022's remain available as a later hardening if it stops being acceptable.

**Multi-file semantics ride the existing composition spec.** The place-fusion merge engine specified in `spec/composition.md` (previously implemented only in Python) is ported to `@velocitron/core` as a pure, browser-safe transform. In workspace mode the browser resolves a composition's refs source-relative against the open file, compiles each referenced net, merges, and simulates the result as a standalone net — so layout and the engine need no composition concept. Nested compositions are rejected in v1. Without a workspace (no filesystem to resolve refs against), the pre-existing composition rejection is unchanged.

**The listing is flat and project-blind.** Files display as root-relative paths; there is no tree UI, no manifest discovery, and no `CONTEXT.md` "Petri-net Project" semantics. The workspace root is a boundary for loose DSL source files, and the multi-file unit remains the composition document. Project/manifest discovery would be a separate decision.

## Consequences

A developer can point the simulator at a directory, edit files with automatic persistence, watch external changes appear live, and simulate compositions — while the browser remains the only component that understands `.petrinet` content. The costs: the server gains real filesystem read/write authority inside one directory (bounded by path normalization, symlink refusal, size and count caps, and loopback/same-origin gating); autosave makes the editor a writer with no undo outside editor history; and last-write-wins can drop one side of a simultaneous internal/external edit. Composition simulation now exists in TypeScript and must track `spec/composition.md` alongside the Python reference implementation.
