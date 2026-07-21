import { useMemo } from "react";
import type { IRange } from "monaco-editor";

import { sourceSpanToMonacoRange } from "../diagnostics/monaco.js";
import type { CompilerDiagnostic } from "../diagnostics/types.js";

export interface DiagnosticListProps {
  readonly sourceId: string;
  readonly source: string;
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly onNavigate: (range: IRange) => void;
}

interface DiagnosticItem {
  readonly diagnostic: CompilerDiagnostic;
  readonly range: IRange | null;
  readonly related: readonly {
    readonly message: string;
    readonly range: IRange | null;
  }[];
}

export function DiagnosticList({
  sourceId,
  source,
  diagnostics,
  onNavigate,
}: DiagnosticListProps) {
  const items = useMemo<readonly DiagnosticItem[]>(
    () => {
      const toRange = (span: CompilerDiagnostic["span"]): IRange | null => {
        if (span.source !== sourceId) return null;
        try {
          return sourceSpanToMonacoRange(source, span);
        } catch {
          return null;
        }
      };
      return diagnostics.map((diagnostic) => ({
        diagnostic,
        range: toRange(diagnostic.span),
        related: (diagnostic.related ?? []).map((related) => ({
          message: related.message,
          range: toRange(related.span),
        })),
      }));
    },
    [diagnostics, source, sourceId],
  );

  return (
    <section aria-labelledby="diagnostics-heading" className="diagnostics-region">
      <div className="region-heading-row">
        <h2 id="diagnostics-heading">Diagnostics</h2>
        <span>{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p className="empty-copy">No compiler diagnostics for this revision.</p>
      ) : (
        <ol className="diagnostic-list">
          {items.map(({ diagnostic, range, related }, index) => (
            <li key={`${diagnostic.code}-${index}`}>
              <button
                aria-label={`Go to ${diagnostic.code}: ${diagnostic.message}`}
                className="diagnostic-link"
                disabled={range === null}
                onClick={() => {
                  if (range !== null) onNavigate(range);
                }}
                type="button"
              >
                <strong>{diagnostic.code}</strong>
                <span>{diagnostic.message}</span>
              </button>
              {diagnostic.help === undefined ? null : (
                <p className="diagnostic-help">{diagnostic.help}</p>
              )}
              {related.length === 0 ? null : (
                <ul className="related-diagnostics">
                  {related.map((item, relatedIndex) => (
                    <li key={`${item.message}-${relatedIndex}`}>
                      <button
                        aria-label={`Go to related location: ${item.message}`}
                        className="related-diagnostic-link"
                        disabled={item.range === null}
                        onClick={() => {
                          if (item.range !== null) onNavigate(item.range);
                        }}
                        type="button"
                      >
                        {item.message}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
