import React, { useMemo, useState } from "react";
import type { LocalHtmlEmbedInfo } from "@shared/model/types";

export interface HtmlEmbedBlockProps {
  embed: LocalHtmlEmbedInfo;
}

function buildSandboxedSrcDoc(content: string, baseUri?: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: blob: ${baseUri ? baseUri : ""}; style-src 'self' 'unsafe-inline' ${baseUri ? baseUri : ""}; script-src 'self' 'unsafe-inline' ${baseUri ? baseUri : ""}; font-src 'self' data: ${baseUri ? baseUri : ""};" />`;
  const baseTag = baseUri
    ? `<base href="${baseUri.replace(/"/g, "&quot;")}" />`
    : "";
  if (/<head[\s>]/i.test(content)) {
    return content.replace(/<head([^>]*)>/i, `<head$1>${cspMeta}${baseTag}`);
  }
  return `<!DOCTYPE html><html><head>${cspMeta}${baseTag}</head><body>${content}</body></html>`;
}

/**
 * Memoized sandboxed `review-html` interactive embed.
 */
export const HtmlEmbedBlock: React.FC<HtmlEmbedBlockProps> = React.memo(
  ({ embed }) => {
    const [reloadKey, setReloadKey] = useState(0);

    const srcDoc = useMemo(() => {
      if (!embed.content) return "";
      return buildSandboxedSrcDoc(embed.content, embed.baseUri);
    }, [embed.content, embed.baseUri]);

    return (
      <div className="pr-embed-card">
        <div className="pr-embed-header">
          <span className="pr-embed-title" title={embed.src}>
            {embed.title}
          </span>
          {!embed.error && (
            <button
              type="button"
              className="pr-btn pr-btn-ghost pr-btn-sm"
              onClick={() => setReloadKey((k) => k + 1)}
            >
              Reload
            </button>
          )}
        </div>
        {embed.error ? (
          <div className="pr-embed-error">{embed.error}</div>
        ) : (
          <iframe
            key={reloadKey}
            className="pr-embed-frame"
            title={embed.title}
            sandbox="allow-scripts"
            srcDoc={srcDoc}
            style={{ height: `${embed.height ?? 320}px` }}
          />
        )}
      </div>
    );
  },
);
