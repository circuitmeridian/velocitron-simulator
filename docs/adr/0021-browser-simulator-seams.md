# Browser simulator seams preserve one language, one net, and one Engine

**Status:** Accepted for the standalone browser simulator MVP.

## Context

The simulator needs browser-local `.petrinet` compilation and deterministic
structural exploration, but Graphviz is a Node-only process. Those needs must not
fork the language or weaken the handler and firing contracts. The browser is a
new consumer of the canonical contracts, not a second implementation authority.
This ADR settles eight decisions whose seams would be expensive to move after
URLs, history, and layout responses exist in the wild.

## D1 — Package seams and minimum public interfaces

`implementations/typescript/` is the browser-safe workspace package. The npm
name may be the conservative repo-derived `@velocitron/core`; the filesystem
location and seam matter more than the published name. It owns the TypeScript
grammar target adapter, Contribution IR lowering/resolution, canonical JSON
validation, the one TypeScript `Net` representation, the synchronous Engine,
the handler registry, and a browser-safe default CEL adapter. Its exported
minimum interface is:

```typescript
compilePetrinetText(
  source: string,
  sourceId: string,
  options?: CompileOptions,
): {
  documentKind: "net" | "composition";
  document: unknown;
};
parseNet(json: unknown): Net;
new HandlerRegistry();
new Engine(registry: HandlerRegistry, options?: EngineOptions);
```

`compilePetrinetText` reports a structured `PetrinetDslError` or the separate
operational `PetrinetResourceError`; D2 fixes the resource envelope and D8 fixes
diagnostic fields and span units. A resource limit never asserts that valid DSL
is semantically invalid.
`HandlerRegistry` is required by `Engine`. CEL is
injectable through `EngineOptions`, with the package's browser-safe adapter as
the default. The methods above are a minimum, not an exhaustive Engine surface:
TypeScript also ports synchronous `enabledTransitions`, `fire`, `run`, and the
opt-in `validate(net)`, with policy configuration, journal hooks, deposit
violation behavior, and the failure budget from `spec/firing-semantics.md`.
There is no browser port of asynchronous `Runtime` in this decision.

`apps/simulator/` owns the application. Its browser side owns the editor,
revision reducer, Monaco adapter, structural-simulation adapter, authored-view
selection, normalized rendering, and share-fragment codec. Its Node side alone
owns the layout HTTP route, filesystem/resource reads needed by that route, and
the Graphviz child process. The browser package must not import `fs`, `path`,
`process`, `child_process`, Graphviz, or a runtime schema loader that crosses
this seam.

The canonical schemas are exactly `spec/net.schema.json` and
`spec/composition.schema.json`. They remain the sole source. Build-time
generated or embedded readonly modules and bundler-inline JSON exports are
allowed so the browser can consume them, but exact drift checks must compare
them with those files. Such artifacts are packaging, not schema copies with
independent authority. `parseNet` consumes that shared contract; the app does
not define another validator or net model.

## D2 — The portable DSL pipeline runs locally; composition is rejected after compilation

ADR 0020's amended pipeline is load-bearing in TypeScript: the one action-free
ANTLR 4.13.2 grammar lowers to the ordered JSON-only Contribution IR; unsupported
IR format/version and malformed closed v1 wire shape fail before a handwritten
deterministic resolver; the resolver emits canonical JSON; and the ordinary
shared-schema semantic validator runs last. Generated target code, a resolver,
and an adapter do not constitute a second grammar, IR, schema, or semantic
validator.

A composition is allowed through that complete compile and semantic-validation
pipeline. Only after `compilePetrinetText` returns
`documentKind: "composition"` does `apps/simulator/` return the clear app-level
status: **“Composition documents are not supported by the standalone
simulator.”** It does so before creating a simulation session or making a layout
request. Rejecting at lex/parse time would falsely make valid DSL invalid;
merging and simulating it would expand this MVP into composition behavior. The
Node layout route accepts standalone nets only.

Compilation is local to the browser. Source text and Contribution IR never go
to the Graphviz route. Canonicalization uses the language contract and shared
conformance corpus rather than `JSON.stringify` or a target-specific key order.

The app supplies a conservative `CompileOptions` resource policy. Limits are
checked incrementally before allocation, including before expanding a marking
count:

| Compile resource | Hard limit |
|---|---:|
| source UTF-8 bytes | 262,144 |
| statements / Contributions | 10,000 |
| places + transitions | 500 |
| arcs | 2,000 |
| materialized tokens across initial and named markings | 10,000 |
| JSON value nesting depth | 64 |
| points in one authored route / all authored routes | 256 / 32,768 |

Crossing one of these limits returns `PetrinetResourceError` as an app resource
status, not a PN diagnostic, and leaves the retained snapshot untouched. This is
required because a syntactically valid marking count may be enormous; checking
only source bytes after eagerly materializing tokens would not bound memory.

## D3 — Core firing remains contract-faithful; structural simulation is app-owned

The TypeScript Engine follows ADRs 0001, 0003, 0005, 0009, 0014, and 0015 and
the handler/firing specifications. In particular:

- `enabledTransitions(net, marking, {attempt})` is structural and may include an
  enabled handlerless transition. Handler availability is not enablement.
- `fire` raises the typed unknown-transition error for an undeclared transition.
  A disabled declared transition returns a failed `NotEnabled` record and the
  unchanged marking. An enabled handlerless transition returns a failed
  `HandlerNotFound` record with a no-handler message and the unchanged marking.
  An unresolved declared transition handler has the same failed-record and
  atomic-marking behavior.
- The enablement probe and `fire` in one selection step receive the same required
  `attempt`. `run` retains declaration-order `first-found` by default, opt-in
  policy selection and `validate(net)`, failure-budget behavior, and journal
  ownership of sequence. A TypeScript named result object may replace Python's
  tuple, but it may not change these results.
- Unresolved guards are not enabled; unresolved named predicates and inline CEL
  evaluation failures do not match. Deposit violations, handler failures,
  journal hooks, and optional early registry validation retain their specified
  precedence and atomicity. Literal produce data is usable only after an
  explicitly bound handler completes; it is never a core token factory.

The map's **Structural simulation** mode is a visibly labelled app adapter, not
an Engine fallback. It operates on an in-memory `Net` copy made with the same
`Net` type and explicitly binds every transition to an app-reserved structural
handler. An app-local registry supplies that handler and explicit always-true
adapters for named guards and named predicates; inline CEL remains evaluated by
the core CEL adapter. The structural handler completes without side effects and
returns one token for each produce template, using the template's literal data
when present and `{}` otherwise. Core `enabledTransitions`/`fire` still perform
binding, consume/read/inhibit/timer handling, deposit validation, and atomic
marking changes.

This synthetic registry is never exported, serialized, or described as a real
handler replay. The canvas must disclose that named behavior is simulated. The
alternative—making handler absence fire successfully in the core—was rejected
because it would contradict ADR 0003 and the `HandlerNotFound` contract. A
second app firing algorithm was also rejected; the explicit adapter gives the
existing Engine the behavior it requires without creating another firing
semantics.

## D4 — Graphviz is a bounded Node layout adapter with a normalized protocol

The browser requests automatic layout with a closed JSON message containing a
request ID, source revision, a validated standalone canonical net document, and
one direction (`TB`, `LR`, `BT`, or `RL`). No request member can supply DOT,
an executable, command-line arguments, environment, or renderer attributes.
The server validates the closed request shape and calls `parseNet` again at the
trust boundary. It generates DOT itself from the typed net and invokes the
pinned `dot` executable directly without a shell.

A successful closed response echoes request ID and revision and contains one
`NormalizedGeometry` value: finite CSS-pixel canvas bounds, node boxes whose
positions are centers, and arc routes whose endpoints/control points are
absolute canvas coordinates. Nodes and arcs are returned in canonical semantic
order. Stable opaque IDs are allocated before DOT generation: places and
transitions use kind plus exact semantic name; an arc uses its validated DSL
handle and `{from,to,type,mode}` fingerprint when present, otherwise its core
arc index plus that fingerprint. Graphviz edge ordinals, SVG IDs, and output
order are never identities.

Graphviz point coordinates are converted at exactly $96/72$ CSS pixels per
point, reflected from Graphviz's lower-left axis to top-left/y-down, translated
with 16 CSS pixels of padding, and rounded to 0.001 CSS pixel after conversion.
Node centers, sizes, route endpoints, and route control points all use that one
frame. The server atomically rejects missing, unknown, or duplicate semantic
IDs, missing nodes/arcs, non-finite values, and out-of-bounds geometry; it never
installs a partial response. The browser never parses DOT, Graphviz JSON, or
SVG.

The MVP resource envelope is deliberately conservative:

| Resource | Hard limit |
|---|---:|
| UTF-8 request body | 512 KiB |
| places + transitions | 500 |
| arcs | 2,000 |
| one `dot` execution | 2,000 ms wall time |
| whole request, including queue | 3,000 ms wall time |
| captured stdout / stderr | 8 MiB / 64 KiB |
| concurrent `dot` children per app instance | 2 |
| queued requests per app instance | 8 |
| child/container memory allowance | 256 MiB |
| normalized canvas width or height | 32,768 CSS px |

The request stream is cut off at the body limit before JSON decode, then the
server checks closed request shape, `parseNet`, element counts, queue admission,
process execution, and response normalization, in that order. Stdout and stderr
are counted and cut off while the child is running, not buffered past their
limits.
This establishes deterministic ownership: compiler
`PetrinetDslError` stays in the browser; composition unsupported is an app
status; request/Net/limit errors belong to the layout route; Graphviz timeout,
exit, and malformed output are layout-engine errors. Layout errors are a
separate operation-error union, never PN diagnostics. Responses expose stable
kinds and fixed messages, not source, raw DOT, Graphviz stderr, stack traces,
filesystem paths, or command lines. Server logs contain only request ID,
revision, counts, duration, stable error kind, and the pinned Graphviz version.

Only fixed renderer attributes are emitted. Names and labels are escaped as
text; image, `shapefile`, URL, `href`, and other external-resource attributes
cannot be supplied by a net. The child runs with a minimal environment and
private empty working directory, no shell, and deployment-level network and
256 MiB memory isolation. Queue overflow is `layout-busy`; a missing binary is
`layout-unavailable`; timeout is `layout-timeout`; other nonzero exits or bad
output are `layout-failed`. A disconnected request, exceeded stream cap, or
superseding revision removes a queued job or terminates its child, escalating
from termination to kill after 100 ms; every path drains listeners and reaps the
child. An aborted request emits no replacement diagnostic.

Production therefore requires the Node runtime image to install and pin the
Graphviz `dot` executable and fonts. Startup readiness verifies `dot -V` and a
one-node smoke layout. There is no browser/WASM or heuristic production
fallback: differing layout engines would make geometry and failures vary by
client. The limits favor predictable shared-host behavior over unusually large
nets; raising them later is compatible, while unbounded subprocess behavior is
not.

## D5 — One complete authored view wins; every geometry source normalizes identically

DSL v1 intentionally permits sparse, arbitrarily named views. **Completeness is
only an app layout-eligibility rule**, never a DSL validity amendment. For the
initial view, the app chooses the view named exactly `default` when present;
otherwise it chooses the smallest decoded name under ascending ECMAScript
UTF-16 code-unit order, without locale collation or authored insertion order.
An explicit user-visible named-view selector replaces that choice; selecting
another view for the same installed revision changes only geometry and
preserves the marking, history timeline, and cursor. Editing source—even if
only view facts change—is a new source revision and follows D7's normal atomic
installation and new-session rule.

A selected view is complete exactly when it has a finite authored center
position for every live place and transition. Routes remain optional. If it is
incomplete, the app ignores all of that view's positions and routes, requests
automatic layout for the whole net, and shows one presentation warning. It does
not combine authored and automatic node positions, and it does not turn a valid
sparse view into a PN diagnostic.

For a complete view, authored points are CSS-pixel centers in a top-left/y-down
frame. A validated orthogonal route is used for the arc named by its exact
handle/fingerprint. A missing route is derived deterministically from the two
node boxes with a horizontal-then-vertical orthogonal path. The app computes
styled node sizes, includes route extrema, translates everything together to a
16 CSS pixel origin padding without rescaling, and rounds to 0.001 CSS pixel.
Normalization must produce the same `NormalizedGeometry` interface as D4.
Normalization rejects output wider or taller than 32,768 CSS pixels. Independently
of completeness, an authored coordinate with magnitude greater than 1,000,000
CSS pixels or a route exceeding D2's point budgets is unsafe for the app. Unsafe
authored geometry is ignored, the whole net is auto-laid out, and the app shows
a persistent layout warning.

Whole-view fallback avoids misleading hybrid diagrams and is deterministic.
Accepting sparse views and guessing only missing node positions was rejected:
a later formatter or declaration-order change would move only part of the map
and make authored routes refer to a different coordinate frame.

## D6 — Share URLs are a strict, bounded, browser-only v1 codec

The only v1 share form is:

```text
#petrinet=v1.<payload>
```

`payload` is strict unpadded base64url of raw-DEFLATE bytes for the source's
exact strict UTF-8 bytes. Encoding preserves LF versus CRLF and all other source
bytes represented by the JavaScript string; it performs no semantic or Unicode
normalization. The package pins one codec implementation and raw-deflate level
9, so the same source produces the same fragment. Decoding rejects `=`, the
standard base64 alphabet, non-canonical encodings, trailing compressed data,
invalid UTF-8, and unknown versions; there is no legacy/plain-text fallback.

Hard limits are checked incrementally:

| Resource | Hard limit |
|---|---:|
| source after UTF-8 encoding / inflation | 262,144 bytes |
| compressed bytes | 49,152 bytes |
| base64url payload | 65,536 ASCII characters |
| complete fragment, including prefix | 65,549 ASCII characters |

Inflation stops as soon as the output would exceed 262,144 bytes, rather than
allocating and checking afterward. Stable `ShareFragmentError` kinds distinguish
unsupported version, malformed base64/deflate, invalid UTF-8, compressed limit,
and inflated-source limit. These are codec errors, not PN diagnostics.

Fragments are decoded from `location.hash` entirely in the browser. The app
sets `Referrer-Policy: no-referrer`; it does not put the fragment or decoded
source in HTTP paths, queries, telemetry, server logs, or layout messages.
Automatic layout necessarily sends the validated canonical net from D4, never
the share fragment, source text, or Contribution IR. Server-side short links and
stored pastes were rejected for the MVP because they add retention, abuse, and
privacy policy without improving deterministic reproduction.

The 48 KiB compressed cap means some valid 256 KiB sources cannot be shared.
That is intentional: editor capacity and URL portability are different limits,
and a small copyable URL is safer than an apparently successful oversized one.

## D7 — An ordinary TypeScript reducer owns revisions, markings, rewind, and forks

The app uses ordinary discriminated TypeScript state and pure reducer functions,
with effects for compilation and layout. It does not require Redux, XState, a
mutable Engine singleton, or a second serialized event schema. Every source edit
increments a monotonic safe-integer `sourceRevision`. Every compile, authored
normalization, layout request, and reducer action carries that revision.

State distinguishes the **Current Contribution State** for the exact editor
revision from the **Retained Resolved Snapshot** used by the last successful
installation. Current diagnostics never borrow facts from the retained
snapshot. While current source is invalid or awaiting layout, the old canvas may
remain only with an explicit “last valid revision” label; fire, marking
selection/reset, rewind, and fork controls are disabled. Pan, zoom, and
read-only details remain available. The retained snapshot is never presented as
current.

A valid standalone compile is not installed piecemeal. It starts authored
normalization or an automatic layout request. Only a successful geometry result
for the still-current revision atomically installs `{net, geometry,
simulationSession}` and becomes the retained resolved snapshot. An invalid
compile, unsupported composition, failed layout, cancelled request, or any
result for an older revision cannot mutate the installed session. A newer edit
aborts older work; revision comparison remains the correctness check even when
cancellation races.

A simulation session is bound to exactly one installed net revision and one
validated root marking (an authored `initial` marking, a named marking, or the
empty marking). The marking selector always lists `initial` first; when the Net
omits `initialMarking`, that entry denotes the empty marking. Named markings
follow in the same deterministic lexical order as D5. Its history is an
immutable sequence of snapshots with a cursor:

- the root stores that marking and has no firing record;
- every completed structural fire appends one snapshot whose `before` marking
  equals the cursor snapshot and whose stored marking equals the Engine's
  `after`;
- failed/disabled attempts show their Engine error but neither truncate nor add
  history and do not change the cursor or marking;
- rewind and forward navigation move the cursor to any existing snapshot, so
  future rows remain selectable after a rewind;
- a completed fire from a rewound cursor is the fork operation: it truncates
  the suffix after that cursor and appends the new completed snapshot;
- the displayed marking is always exactly the cursor snapshot's marking, and
  enabled transitions are recomputed from it in canonical transition order.

Installing any new source revision creates a new root and session; history is
not replayed across it, including a source edit that changes only authored view
facts. Only the in-app named-view selector for the same installed revision is
the D5 exception: it replaces geometry without changing the session.
Choosing “latest result to finish” instead of “latest source revision” was
rejected because slow compilation/layout could roll the document and marking
back nondeterministically.

## D8 — Compiler diagnostics stay canonical; the canvas stays accessible and read-only

The DSL compiler alone owns PN codes, messages, primary spans, and ordered
related spans. Spans retain the language contract's relative source ID,
half-open UTF-8 byte offsets, and 1-based Unicode-scalar line and column. The
`apps/simulator/` Monaco adapter owns revision-tagged conversion against the
exact unnormalized source text to Monaco's 1-based UTF-16 line/column ranges.
It preserves the code and message verbatim, maps related spans to related
information, handles zero-width EOF spans, and discards markers whose revision
is no longer current. A recovered partial parse tree is not lowered. Layout,
sharing, cancellation, and unsupported composition remain app operation
statuses and never masquerade as PN codes.

The diagram is a read-only visualization, not a second net editor. Dragging a
node, drawing an arc, or editing a route cannot mutate source, canonical JSON,
marking, or history. Pan, zoom, view selection, and structural-fire controls are
separate app actions. The canvas has an accessible name and a persistent text
alternative/details region listing places, transitions, arcs, the current
marking, enabled transitions, and warnings in semantic order. Fire controls
remain keyboard-focusable when unavailable, use `aria-disabled` plus a visible
reason, and fire exactly once on Enter or Space only when enabled. Focus is
visible and never trapped. Pan/zoom has keyboard controls and a reset action.
Status changes use a polite live region, color is never the sole enabled/error
cue, and animation honors `prefers-reduced-motion`. Monaco remains the primary
editable representation and its marker/Problems accessibility is not replaced
by hover-only graph labels.

Keyboard focus or explicit selection establishes the persistent details target.
Hover may temporarily preview another element, but leaving it restores that
persistent target. The dedicated simulator warning region reports the
structural mode's synthetic-handler and always-true named-condition assumptions;
it does not run `lint_net` or present its opt-in findings. Incomplete/unsafe
authored geometry remains a separate layout status from D5.

An interactive topology editor was rejected for the MVP because round-tripping
drag mutations into progressive source and source spans would create another
authoring semantics. An inaccessible bitmap-only canvas was rejected because a
map that cannot expose structure and simulation state in text is not an
acceptable read-only alternative.

## Cross-document consequences

These decisions add adapters at real seams and keep the deep modules intact:

- one grammar and one ordered Contribution IR (`grammar/` and ADR 0020);
- one canonical net schema and one composition schema (`spec/*.schema.json`);
- one semantic validation contract and one TypeScript `Net` model (`parseNet`);
- one synchronous firing contract (`spec/firing-semantics.md`), with app-owned
  synthetic behavior rather than core structural firing;
- one handler vocabulary (`spec/handler-contract.md`); and
- one PN diagnostic vocabulary (`spec/petrinet-language.md`).

The costs are an explicit Graphviz production dependency, bounded layouts that
reject very large nets, whole-view fallback for sparse authored geometry, and a
share codec that refuses some large sources. In return, the browser remains
safe to bundle, server resource use is predictable, revisions cannot race state
backward, URLs do not create server retention, and neither simulator convenience
nor presentation metadata changes the language or Engine semantics.
