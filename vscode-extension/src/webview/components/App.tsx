import React, { useCallback, useMemo, useRef } from "react";
import { observer } from "mobx-react-lite";
import type { AnchorRegistry } from "@shared/view-bridge/AnchorRegistry";
import { DOCUMENT_PANE_ID } from "@shared/view-bridge/SurfaceContracts";
import type { ReviewReplicaStore } from "../store/ReviewReplicaStore";
import type { LocalReviewViewState } from "../store/LocalReviewViewState";
import type { HostClient } from "../store/HostClient";
import { reviewActions } from "../store/actions";
import { Toolbar } from "./Toolbar";
import { SplitWorkspaceLayout } from "./SplitWorkspaceLayout";
import { DocumentSurface } from "./DocumentSurface";
import { SuggestionsPane } from "./SuggestionsPane";
import { ChatPane } from "./ChatPane";
import { LinkOverlay } from "./LinkOverlay";

export interface AppProps {
  replica: ReviewReplicaStore;
  local: LocalReviewViewState;
  host: HostClient;
  anchorRegistry: AnchorRegistry;
}

export const App: React.FC<AppProps> = observer(
  ({ replica, local, host, anchorRegistry }) => {
    const workspaceRef = useRef<HTMLDivElement | null>(null);

    const handleRevealPrimaryTarget = useCallback(
      (targetKey: string) => {
        anchorRegistry.reveal(DOCUMENT_PANE_ID, targetKey, { flash: true });
      },
      [anchorRegistry],
    );

    // Build stable dependency key so hover/selection changes NEVER recompute visual projections!
    const suggestionsKey = replica.orderedSuggestions
      .map(
        (s) =>
          `${s.publicId}:${s.data.rank}:${s.data.delta_json ?? ""}:${s.data.resolved_json}`,
      )
      .join("|");
    const declinedKey = local.declinedIds.join(",");

    const visuals = useMemo(
      () => replica.computeVisualProjection(local.declinedIds),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [replica, suggestionsKey, declinedKey],
    );

    if (!replica.hydrated || !replica.session) {
      return (
        <div className="pr-loading-shell">
          <div className="pr-loading-spinner" />
          <span>Syncing review session…</span>
          {local.statusError && (
            <span className="pr-status-error" role="alert">
              {local.statusError}
            </span>
          )}
          <button
            type="button"
            className="pr-btn pr-btn-sm"
            onClick={() => void host.call({ command: "ready" }).catch(() => {})}
          >
            Retry
          </button>
        </div>
      );
    }

    return (
      <div className="pr-app">
        <Toolbar replica={replica} local={local} host={host} />
        <SplitWorkspaceLayout
          documentWidthPct={local.documentWidthPct}
          chatHeightPx={local.chatHeightPx}
          chatCollapsed={local.chatCollapsed}
          onResize={(w, h) => reviewActions.setSplitSizes(local, w, h)}
          onResizeCommit={() =>
            host.saveUiState(
              local.toPersistedState(replica.session?.data.session_name),
            )
          }
          anchorRegistry={anchorRegistry}
          containerRef={workspaceRef}
          primary={
            <DocumentSurface
              replica={replica}
              local={local}
              host={host}
              anchorRegistry={anchorRegistry}
              decorations={visuals.docDecorations}
            />
          }
          secondaryTop={
            <SuggestionsPane
              replica={replica}
              local={local}
              host={host}
              anchorRegistry={anchorRegistry}
              cardDecorations={visuals.cardDecorations}
              onRevealTarget={handleRevealPrimaryTarget}
            />
          }
          secondaryBottom={
            <ChatPane replica={replica} local={local} host={host} />
          }
          overlay={
            <LinkOverlay
              registry={anchorRegistry}
              containerRef={workspaceRef}
              links={visuals.overlayLinks}
              activeGroupId={local.activeSuggestionGroupId}
            />
          }
        />
      </div>
    );
  },
);
