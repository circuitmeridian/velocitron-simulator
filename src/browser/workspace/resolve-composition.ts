import {
  mergeComposition,
  parseNet,
  type CompiledPetrinetDocument,
  type CompositionDocument,
  type Net,
} from "@velocitron/core";

/**
 * Browser-side composition resolver: turns a shape-validated composition
 * document into a single merged {@link Net} by resolving each `nets[].ref`
 * against the composition file's directory, reading the referenced source
 * through an injected workspace `readFile`, compiling it, and merging via the
 * place-fusion engine (`@velocitron/core` `mergeComposition`).
 *
 * Node-seam-safe: it never touches the filesystem itself. Path resolution is
 * pure POSIX string math (no `node:path`); byte reads come from the injected
 * `readFile`; compilation and merge stay in the browser (ADR 0021 D1/D2).
 */

export type ResolveCompositionErrorKind =
  | "invalid-ref-path"
  | "ref-read-failed"
  | "ref-compile-failed"
  | "nested-composition-unsupported"
  | "duplicate-alias"
  | "merge-failed";

export interface ResolveCompositionError {
  readonly kind: ResolveCompositionErrorKind;
  readonly message: string;
  /** The offending `nets[].ref` value, when the failure is ref-scoped. */
  readonly ref?: string;
}

export type ResolveCompositionResult =
  | {readonly net: Net; readonly error?: undefined}
  | {readonly net?: undefined; readonly error: ResolveCompositionError};

export interface ResolveCompositionArgs {
  readonly document: CompositionDocument;
  /** POSIX workspace-relative path of the composition file being resolved. */
  readonly sourcePath: string;
  /** Injected workspace reader; `path` is a POSIX workspace-relative path. */
  readonly readFile: (path: string) => Promise<{readonly source: string}>;
  /** The DSL compiler (`compilePetrinetText`); injected for testability. */
  readonly compile: (source: string, sourceId: string) => CompiledPetrinetDocument;
}

/**
 * Resolve a `nets[].ref` (source-relative) against the composition file's
 * directory into a normalized POSIX workspace-relative path. Returns `null` if
 * the ref is absolute or escapes the workspace root via `..`.
 */
function resolveRefPath(sourcePath: string, ref: string): string | null {
  if (ref.startsWith("/")) return null;
  const lastSlash = sourcePath.lastIndexOf("/");
  const directory = lastSlash === -1 ? "" : sourcePath.slice(0, lastSlash);
  const combined = directory === "" ? ref : `${directory}/${ref}`;
  const stack: string[] = [];
  for (const segment of combined.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  if (stack.length === 0) return null;
  return stack.join("/");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function resolveComposition(
  args: ResolveCompositionArgs,
): Promise<ResolveCompositionResult> {
  const {document, sourcePath, readFile, compile} = args;
  const aliasToNet = new Map<string, Net>();
  // Each ref is read + compiled once per resolve, even if referenced twice.
  const parsedByPath = new Map<string, Net>();

  for (const netRef of document.nets) {
    const resolvedPath = resolveRefPath(sourcePath, netRef.ref);
    if (resolvedPath === null) {
      return {
        error: {
          kind: "invalid-ref-path",
          message: `Composition reference ${JSON.stringify(netRef.ref)} must be a relative path inside the workspace; it is absolute or escapes the workspace root.`,
          ref: netRef.ref,
        },
      };
    }

    let parsed = parsedByPath.get(resolvedPath);
    if (parsed === undefined) {
      let source: string;
      try {
        ({source} = await readFile(resolvedPath));
      } catch (error) {
        return {
          error: {
            kind: "ref-read-failed",
            message: `Could not read composition reference ${JSON.stringify(netRef.ref)} (resolved to ${JSON.stringify(resolvedPath)}): ${messageOf(error)}`,
            ref: netRef.ref,
          },
        };
      }

      let compiled: CompiledPetrinetDocument;
      try {
        compiled = compile(source, resolvedPath);
      } catch (error) {
        return {
          error: {
            kind: "ref-compile-failed",
            message: `Could not compile composition reference ${JSON.stringify(netRef.ref)} (resolved to ${JSON.stringify(resolvedPath)}): ${messageOf(error)}`,
            ref: netRef.ref,
          },
        };
      }

      if (compiled.documentKind !== "net") {
        return {
          error: {
            kind: "nested-composition-unsupported",
            message: `Composition reference ${JSON.stringify(netRef.ref)} is itself a composition; nested compositions are not supported.`,
            ref: netRef.ref,
          },
        };
      }

      try {
        parsed = parseNet(compiled.document);
      } catch (error) {
        return {
          error: {
            kind: "ref-compile-failed",
            message: `Composition reference ${JSON.stringify(netRef.ref)} (resolved to ${JSON.stringify(resolvedPath)}) is not a valid net: ${messageOf(error)}`,
            ref: netRef.ref,
          },
        };
      }
      parsedByPath.set(resolvedPath, parsed);
    }

    // Default-alias rule: an omitted alias defaults to the referenced net's
    // `name` (the schema-bypassing default; see AGENTS.md parser/validator).
    const alias = netRef.alias ?? parsed.name;
    if (aliasToNet.has(alias)) {
      return {
        error: {
          kind: "duplicate-alias",
          message: `Duplicate net alias ${JSON.stringify(alias)} in composition (reference ${JSON.stringify(netRef.ref)}).`,
          ref: netRef.ref,
        },
      };
    }
    aliasToNet.set(alias, parsed);
  }

  try {
    return {net: mergeComposition(document, aliasToNet)};
  } catch (error) {
    return {
      error: {
        kind: "merge-failed",
        message: `Composition could not be merged into a single net: ${messageOf(error)}`,
      },
    };
  }
}
