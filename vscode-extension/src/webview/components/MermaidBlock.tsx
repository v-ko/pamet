import React, { useEffect, useId, useState } from "react";

let mermaidPromise: Promise<typeof import("mermaid")> | null = null;
function loadMermaid() {
  return (mermaidPromise ??= import("mermaid"));
}

function isDarkTheme(): boolean {
  return (
    document.body.classList.contains("vscode-dark") ||
    document.body.classList.contains("vscode-high-contrast")
  );
}

export interface MermaidBlockProps {
  source: string;
}

/**
 * Memoized declarative Mermaid diagram block.
 * Preserves its rendered SVG across unrelated document updates!
 */
export const MermaidBlock: React.FC<MermaidBlockProps> = React.memo(
  ({ source }) => {
    const reactId = useId().replace(/:/g, "");
    const [svg, setSvg] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [themeTick, setThemeTick] = useState(0);

    useEffect(() => {
      const obs = new MutationObserver(() => setThemeTick((t) => t + 1));
      obs.observe(document.body, {
        attributes: true,
        attributeFilter: ["class"],
      });
      return () => obs.disconnect();
    }, []);

    useEffect(() => {
      let cancelled = false;
      const trimmed = source.trim();
      if (/^\s*(?:%%\{|---)/.test(trimmed)) {
        setError("Mermaid config directives (%%{ / ---) are disallowed for safety.");
        setSvg(null);
        return;
      }

      void loadMermaid()
        .then(async (mod) => {
          const mermaid = mod.default;
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: isDarkTheme() ? "dark" : "default",
            fontFamily: "var(--vscode-font-family, sans-serif)",
          });
          const renderId = `pr-mmd-${reactId}-${themeTick}`;
          const res = await mermaid.render(renderId, trimmed);
          if (!cancelled) {
            setSvg(res.svg);
            setError(null);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err));
            setSvg(null);
          }
        });

      return () => {
        cancelled = true;
      };
    }, [source, reactId, themeTick]);

    if (error) {
      return (
        <div className="pr-mermaid-error">
          <div className="pr-mermaid-error-label">Mermaid diagram error</div>
          <pre>{error}</pre>
        </div>
      );
    }

    if (!svg) {
      return <div className="pr-mermaid-loading">Rendering diagram…</div>;
    }

    return (
      <div
        className="pr-mermaid-diagram"
        // Mermaid runs in securityLevel: "strict" returning sanitized SVG.
        dangerouslySetInnerHTML={{ __html: svg }}
      />
    );
  },
);
