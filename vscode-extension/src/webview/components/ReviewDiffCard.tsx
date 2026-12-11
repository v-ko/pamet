/**
 * Declarative inline `review-diff` code review block.
 *
 * Subscribes granularly to a single `ReviewBlockViewState` so Git changes
 * only re-render the affected diff card — never the whole Markdown document!
 */

import React from "react";
import { observer } from "mobx-react-lite";
import type { ReviewBlockViewState } from "../store/ReviewReplicaStore";
import type { LocalReviewViewState } from "../store/LocalReviewViewState";
import type { HostClient } from "../store/HostClient";
import { runHostProcedure } from "../store/actions";
import type { DiffLineView } from "@shared/model/types";

export interface ReviewDiffCardProps {
  block: ReviewBlockViewState;
  local: LocalReviewViewState;
  host: HostClient;
  docDirty: boolean;
}

const DiffCodeLine: React.FC<{ line: DiffLineView }> = React.memo(({ line }) => {
  if (!line.tokens?.length) {
    return (
      <code className="pr-diff-code">
        <span className="pr-diff-sign">{line.kind}</span>
        {line.text}
      </code>
    );
  }
  return (
    <code className="pr-diff-code">
      <span className="pr-diff-sign">{line.kind}</span>
      {line.tokens.map((tok, i) => {
        const style: React.CSSProperties = {};
        if (tok.color) style.color = tok.color;
        if (tok.italic) style.fontStyle = "italic";
        if (tok.bold) style.fontWeight = "bold";
        const dec = [
          tok.underline ? "underline" : "",
          tok.strikethrough ? "line-through" : "",
        ]
          .filter(Boolean)
          .join(" ");
        if (dec) style.textDecoration = dec;
        return (
          <span key={i} style={style}>
            {tok.text}
          </span>
        );
      })}
    </code>
  );
});

export const ReviewDiffCard: React.FC<ReviewDiffCardProps> = observer(
  ({ block, local, host, docDirty }) => {
    const { data, problems, notes, hunks } = block;
    const busyKey = `block:${data.block_id}`;
    const isBusy = local.isBusy(busyKey);

    const statusBadge = (() => {
      if (!data.approved) return null;
      if (data.staged_status === "staged")
        return <span className="pr-diff-badge staged">✓ Approved & staged</span>;
      if (data.staged_status === "unstaged")
        return <span className="pr-diff-badge unstaged">Approved · Not staged</span>;
      return <span className="pr-diff-badge unverified">Approved · Unverified</span>;
    })();

    return (
      <section
        className={`pr-diff-card${data.approved ? " approved" : ""}${problems.length || data.invalid_reason ? " stale" : ""}`}
        data-block-id={data.block_id}
      >
        <div className="pr-diff-header">
          <div className="pr-diff-file-meta">
            <span className="pr-diff-block-id">{data.block_id}</span>
            <span className="pr-diff-file" title={`${data.repo}/${data.file}`}>
              {data.file || "Invalid review-diff"}
            </span>
          </div>

          <div className="pr-diff-actions">
            {statusBadge}
            {!data.approved && !data.invalid_reason && problems.length === 0 && (
              <button
                type="button"
                className="pr-btn pr-btn-success pr-btn-sm"
                disabled={isBusy || docDirty}
                title={
                  docDirty
                    ? "Save unsaved Markdown edits first"
                    : "Approve and stage only this block's changed lines"
                }
                onClick={() =>
                  void runHostProcedure(local, busyKey, () =>
                    host.call({
                      command: "approveBlock",
                      blockId: data.block_id,
                      fingerprint: data.fingerprint,
                    }),
                  )
                }
              >
                {isBusy ? "Staging…" : "Approve & stage"}
              </button>
            )}
            {data.approved && (
              <button
                type="button"
                className="pr-btn pr-btn-ghost pr-btn-sm"
                disabled={isBusy || docDirty}
                onClick={() =>
                  void runHostProcedure(local, busyKey, () =>
                    host.call({
                      command: "unapproveBlock",
                      blockId: data.block_id,
                    }),
                  )
                }
              >
                Remove approval
              </button>
            )}
          </div>
        </div>

        {data.invalid_reason && (
          <div className="pr-diff-banner error">{data.invalid_reason}</div>
        )}
        {problems.length > 0 && (
          <div className="pr-diff-banner error">
            {problems.map((p, i) => (
              <div key={i}>{p}</div>
            ))}
          </div>
        )}
        {notes.length > 0 && (
          <div className="pr-diff-banner note">
            {notes.map((n, i) => (
              <div key={i}>{n}</div>
            ))}
          </div>
        )}

        <div className="pr-diff-hunks">
          {hunks.map((hunk, hi) => (
            <div key={hi} className="pr-diff-hunk">
              <div className="pr-diff-hunk-bar">
                <span className="pr-diff-hunk-header">
                  {hunk.symbolLabel ? `${hunk.symbolLabel} · ` : ""}
                  {hunk.header}
                </span>
                {hunk.target && (
                  <div className="pr-diff-nav">
                    <button
                      type="button"
                      className="pr-link-btn"
                      onClick={() =>
                        void runHostProcedure(local, `nav:${data.block_id}`, () =>
                          host.call({
                            command: "openBlockSource",
                            blockId: data.block_id,
                            targetId: hunk.target!.id,
                          }),
                        )
                      }
                    >
                      Open source
                    </button>
                    <button
                      type="button"
                      className="pr-link-btn"
                      onClick={() =>
                        void runHostProcedure(local, `nav:${data.block_id}`, () =>
                          host.call({
                            command: "openBlockDiff",
                            blockId: data.block_id,
                            targetId: hunk.target!.id,
                          }),
                        )
                      }
                    >
                      Open diff
                    </button>
                  </div>
                )}
              </div>

              <div className="pr-diff-lines">
                {hunk.lines.map((line, li) => {
                  const rowKind =
                    line.kind === "+"
                      ? "added"
                      : line.kind === "-"
                        ? "removed"
                        : "context";
                  return (
                    <div
                      key={li}
                      className={`pr-diff-line ${rowKind}`}
                      onDoubleClick={() => {
                        const targetLine = line.new ?? line.old;
                        if (targetLine === undefined) return;
                        void host.call({
                          command: "openBlockLine",
                          blockId: data.block_id,
                          side: line.new !== undefined ? "new" : "old",
                          line: targetLine,
                        });
                      }}
                    >
                      <span className="pr-diff-gutter">
                        <button
                          type="button"
                          className="pr-ln"
                          disabled={line.old === undefined}
                          onClick={() => {
                            if (line.old === undefined) return;
                            void host.call({
                              command: "openBlockLine",
                              blockId: data.block_id,
                              side: "old",
                              line: line.old,
                            });
                          }}
                        >
                          {line.old ?? ""}
                        </button>
                        <button
                          type="button"
                          className="pr-ln"
                          disabled={line.new === undefined}
                          onClick={() => {
                            if (line.new === undefined) return;
                            void host.call({
                              command: "openBlockLine",
                              blockId: data.block_id,
                              side: "new",
                              line: line.new,
                            });
                          }}
                        >
                          {line.new ?? ""}
                        </button>
                      </span>
                      <DiffCodeLine line={line} />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </section>
    );
  },
);
