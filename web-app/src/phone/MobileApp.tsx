/**
 * Top-level Pamet Mobile application shell.
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { observer } from "mobx-react-lite";
import { runInAction } from "mobx";
import type { Point2D } from "sivkit/primitives/Point2D";
import { PhoneViewState } from "./phoneViewState";
import { MobileSyncController } from "./mobileSync";
import { MobileCanvasView } from "./components/MobileCanvasView";
import { TopBar } from "./components/TopBar";
import { BottomBar } from "./components/BottomBar";
import { NoteEditorSheet } from "./components/NoteEditorSheet";
import { QuickCaptureSheet } from "./components/QuickCaptureSheet";
import {
  PagesAndProjectsSheet,
  SearchSheet,
} from "./components/NavigationSheets";
import { PairingView } from "./components/PairingView";
import { SettingsSheet } from "./components/SettingsSheet";

export const MobileApp: React.FC = observer(() => {
  const { sync, state } = useMemo(() => {
    const viewState = new PhoneViewState();
    const controller = new MobileSyncController(viewState);
    return { sync: controller, state: viewState };
  }, []);

  const [quickCaptureTarget, setQuickCaptureTarget] = useState<Point2D | null>(null);

  useEffect(() => {
    void sync.boot();
    return () => sync.dispose();
  }, [sync]);

  // Keep bottom sheets above the mobile virtual keyboard on iOS/Android
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const updateViewportHeight = () => {
      document.documentElement.style.setProperty("--mobile-vvh", `${Math.round(vv.height)}px`);
    };
    updateViewportHeight();
    vv.addEventListener("resize", updateViewportHeight);
    vv.addEventListener("scroll", updateViewportHeight);
    return () => {
      vv.removeEventListener("resize", updateViewportHeight);
      vv.removeEventListener("scroll", updateViewportHeight);
      document.documentElement.style.removeProperty("--mobile-vvh");
    };
  }, []);

  const handleRequestQuickCreateAt = useCallback(
    (realPos: Point2D) => {
      setQuickCaptureTarget(realPos);
      runInAction(() => {
        state.activeSheet = "quick-capture";
      });
    },
    [state],
  );

  const handleOpenQuickCaptureCenter = useCallback(() => {
    setQuickCaptureTarget(null);
    runInAction(() => {
      state.activeSheet = "quick-capture";
    });
  }, [state]);

  if (!state.pairing) {
    return <PairingView sync={sync} />;
  }

  return (
    <div className="pamet-mobile-shell">
      <MobileCanvasView
        sync={sync}
        onRequestQuickCreateAt={handleRequestQuickCreateAt}
      />

      <TopBar sync={sync} />

      <BottomBar sync={sync} onOpenQuickCapture={handleOpenQuickCaptureCenter} />

      <NoteEditorSheet sync={sync} />
      <QuickCaptureSheet
        sync={sync}
        targetRealPos={quickCaptureTarget}
        onClearTarget={() => setQuickCaptureTarget(null)}
      />
      <PagesAndProjectsSheet sync={sync} />
      <SearchSheet sync={sync} />
      <SettingsSheet sync={sync} />

      {state.toastMessage && (
        <div className="pamet-toast" role="status" aria-live="polite">
          {state.toastMessage}
        </div>
      )}
    </div>
  );
});
