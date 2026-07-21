# Browser-authoritative live source control over MCP

**Status:** Accepted for the standalone browser simulator.

## Context

ADR 0021 makes the browser the owner of `.petrinet` source, compilation,
diagnostics, reducer revisions, and simulation installation. The Node side owns only
bounded server adapters such as Graphviz layout. An MCP client nevertheless needs a
way to inspect and replace the source currently open in a simulator page without
turning the Node process into a second compiler, editor, or filesystem authority.

The integration must also tolerate the normal editing state in which a complete
source replacement is temporarily invalid. Treating tool success as compile success
would prevent an agent from making multi-step edits and would contradict ADR 0021's
separation between exact current source and the last successfully installed net.

## Decision

### The browser remains authoritative

Each simulator page creates an explicit, opaque `sessionId`. The page owns the live
source text, applies accepted replacements to its editor, compiles locally through the
browser-safe TypeScript pipeline, and reports the resulting compile observation. The
identifier names a page lifetime, not a file, project, MCP transport session, or durable
server object.

The Node process keeps only an ephemeral in-memory mirror keyed by `sessionId`. The
mirror exists so independently connected MCP clients and the browser can rendezvous.
It is lost on server restart and is removed when the page expires or disconnects. It
never reads or writes `.petrinet` files, discovers projects, or claims recovery or
persistence semantics.

Node does not compile, parse, semantically validate, lay out, or simulate source on
behalf of MCP. In particular, MCP source text does not enter the Node Graphviz adapter,
and the Node process does not call `compilePetrinetText`. Compilation and diagnostics
remain browser-local as required by ADR 0021.

### MCP and browser bridge are separate transports

The public integration is an MCP Streamable HTTP endpoint at `/mcp`, implemented with
`@modelcontextprotocol/sdk` 1.29.0. The v1 server uses the SDK's stateless Streamable
HTTP mode: it does not assign an MCP `Mcp-Session-Id`, retain per-client protocol
sessions, offer resumable streams, or depend on one client connection remaining open.
POST operations use per-request SSE response framing from the stable SDK so response
socket closure cancels pending work; this does not create a subscription or resumable
stream. Every operation identifies the simulator page explicitly by `sessionId`.

A separate private HTTP long-poll bridge connects the browser page to the ephemeral
mirror. The browser publishes its current source and compile observation, waits for a
new accepted replacement, applies that complete replacement, and publishes the next
observation. On unmount or page close it sends an idempotent disconnect request so the
mirror can remove the page immediately; idle expiry remains the crash/network fallback. The bridge is an application protocol, not an MCP resource, tool, or
notification channel. MCP clients must not call it directly.

Keeping these transports separate prevents browser lifecycle and compile state from
leaking into MCP transport-session state. It also allows v1 to remain useful to clients
that support ordinary request/response Streamable HTTP but not subscriptions.

### Versions identify exact accepted source

Every mirrored source version has exactly this identity:

```json
{
  "sessionId": "opaque page session id",
  "revision": 1,
  "sha256": "sha256 of the exact UTF-8 source bytes"
}
```

`revision` is monotonic within one page session. `sha256` detects accidental or stale
same-revision content and makes logs and conflict responses comparable without exposing
source. Including `sessionId` prevents a version read from one page from being used as a
precondition for another.

Source mutation is complete-source optimistic replacement, never a patch. A caller
submits the entire desired `.petrinet` text and the complete version it read. Node queues
the command only when all version fields match the mirrored source and checks the
precondition again before delivery. The browser remains the revision authority: it
applies the complete command against the expected revision, allocates the next revision,
and publishes the exact result. Node computes the SHA-256 from that publication and
resolves the MCP operation only after the browser acknowledges the command. On mismatch
it returns a conflict with the current version; it never guesses a merge, applies a
partial change, or silently overwrites newer source.

Conflict recovery is deliberately explicit: re-read the current source, reconcile the
caller's intended complete document with it, and retry against the newly read version.
This is the same compare-and-replace rule whether the competing writer was a person in
the editor or another MCP client.

### Acceptance and compilation are separate facts

An accepted replacement becomes the page's exact current source even when it does not
compile. Tool success therefore means only that the complete source passed the
optimistic version check and was accepted. It does not mean that the DSL is valid, a
standalone net was installed, layout succeeded, or structural simulation is available.

Compile state is a later browser observation associated with an exact source version.
Clients can read that observation through the structured MCP read tool. Pending, successful,
and failed compilation are distinct from source-replacement acceptance. Diagnostics
remain the canonical browser compiler diagnostics from ADR 0021; Node neither creates
nor rewrites PN diagnostic codes or messages.

This preserves ADR 0021's Current Contribution State / Retained Resolved Snapshot
boundary. An invalid accepted source may coexist with the simulator's visibly labelled
last valid canvas, but MCP always reports the current accepted source as current and
reports compile success separately.

### The v1 MCP surface is narrow

The MCP server exposes one dynamic read resource for each live page's exact source
text. It exposes tools for live-page discovery, structured source reads, and
complete-source optimistic replacement. Resource URIs and tool arguments carry
`sessionId` explicitly; no operation relies on an ambient “current page.” The
application README records the concrete v1 names and schemas.

The source resource and structured read tool overlap intentionally. The resource is
plain source text for clients that prefer browsable context; the tool adds the complete
version identity, source ID, byte count, and build observation needed for a guarded
replacement. Both derive from the same ephemeral mirror.

The following are outside v1:

- stdio transport;
- MCP resource subscriptions or server-initiated change notifications;
- filesystem paths, project discovery, file persistence, save operations, or git
  operations;
- Node-side DSL compilation, validation, diagnostics, or retained snapshots;
- patches, ranges, line edits, or server-side merge;
- simulation controls, marking selection, firing, rewind, layout, or view selection;
- durable session recovery across a Node restart; and
- multi-user or remote-network hosting.

These exclusions are boundaries, not missing fallbacks. Filesystem control would create
a second authoring authority; Node compilation would fork ADR 0021's compiler seam;
simulation tools would require a separate versioned control protocol; and subscriptions
would add connection and replay state that the stateless v1 contract does not need.

### Local bearer authentication is mandatory

The MCP listener is loopback-only. It must not bind to a routable interface. Every MCP
request must carry `Authorization: Bearer <token>`, where the server token comes from
`VELOCITRON_MCP_TOKEN`. The server compares the bearer value without logging it and
rejects missing or incorrect credentials.

This is defense in depth for a local developer tool: loopback binding limits network
reachability, the bearer token prevents arbitrary local processes or browser pages from
using the MCP capability, and normal Streamable HTTP origin validation prevents DNS
rebinding. Plain HTTP is acceptable only because the endpoint is confined to loopback;
a future remotely reachable deployment would require a different authentication and
TLS decision rather than weakening this one.

The private browser bridge is not advertised as an MCP endpoint and does not replace
MCP authentication. Source text, bearer tokens, and full diagnostics are not written to
server logs.

## Consequences

An MCP client can safely perform read → calculate complete replacement → compare-and-
replace against a live simulator page, including through temporarily invalid source.
Concurrent edits fail visibly instead of being lost. Browser compilation and simulation
semantics remain unchanged, and the Node process gains neither filesystem authority nor
a second language implementation.

The trade-off is that the feature is intentionally ephemeral and requires a live page.
A server restart, page close, or page-session expiry removes the MCP-visible source.
Clients must poll or re-read rather than subscribe, must resolve conflicts themselves,
and cannot use this interface as a general repository editor or headless simulator.
