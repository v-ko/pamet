import { registerEntityClasses } from "@/app/entityRegistrationHack";
import { CardNote } from "@/model/CardNote";
import { Page } from "@/model/Page";
import { PageViewState } from "@/views/page/PageViewState";
import { Point2D } from "sivkit/primitives/Point2D";
import { Rectangle } from "sivkit/primitives/Rectangle";
import {
  TouchCanvasController,
  LONG_PRESS_MS,
  hitTestNoteWithSlop,
} from "./touchCanvasController";

registerEntityClasses();

function makePageVS() {
  const now = "2026-01-01T00:00:00.000Z";
  const page = new Page({
    id: "p1",
    parent_id: "",
    path: "home.canvas.html",
    created: now,
    modified: now,
  });
  const pageVS = new PageViewState(page, [], []);
  pageVS.viewportGeometry = [0, 0, 400, 800];
  pageVS.viewportCenter = new Point2D([0, 0]);
  pageVS.viewportHeight = 20; // 1:1 scale (NO_SCALE_LINE_SPACING = 20)

  const note = CardNote.createNew({
    id: "n1",
    parent_id: page.id,
    geometry: [-50, -30, 100, 60], // centered at (0,0) -> screen rect [150, 370, 100, 60]
    content: { text: "Center card" },
  });
  pageVS.addViewStateForElement(note);
  return { pageVS, note };
}

describe("TouchCanvasController", () => {
  test("1-finger pan, 2-finger pinch-zoom midpoint invariance, hit slop, tap/editor, double-tap create, drag, resize, and connect mode", () => {
    jest.useFakeTimers();
    try {
      const { pageVS } = makePageVS();
      let selectedNoteId: string | null = null;
      let connectMode = false;
      const openedEditors: string[] = [];
      const connectedTargets: string[] = [];
      const doubleTapPoints: Point2D[] = [];
      const committedGeoms: Array<{ id: string; rect: Rectangle }> = [];

      const ctrl = new TouchCanvasController({
        getPageVS: () => pageVS,
        getSelectedNoteId: () => selectedNoteId,
        isConnectMode: () => connectMode,
        isReadOnly: () => false,
        onSelectNote: (id) => {
          selectedNoteId = id;
        },
        onOpenNoteEditor: (id) => openedEditors.push(id),
        onConnectToNote: (id) => connectedTargets.push(id),
        onCancelConnectMode: () => {
          connectMode = false;
        },
        onDoubleTapEmpty: (pt) => doubleTapPoints.push(pt),
        onCommitNoteGeometry: (id, rect) => {
          committedGeoms.push({ id, rect });
        },
      });

      // 1. Generous touch hit-slop hits note even 10px outside its projected border
      expect(hitTestNoteWithSlop(pageVS, new Point2D([142, 400]))?.note().id).toBe("n1");
      expect(hitTestNoteWithSlop(pageVS, new Point2D([10, 10]))).toBeNull();

      // 2. Tap note selects it; tapping again opens note editor
      ctrl.onPointerDown({ pointerId: 1, x: 200, y: 400, timeStamp: 100 });
      ctrl.onPointerUp({ pointerId: 1, x: 200, y: 400, timeStamp: 140 });
      expect(selectedNoteId).toBe("n1");
      expect(openedEditors).toEqual([]);

      ctrl.onPointerDown({ pointerId: 2, x: 200, y: 400, timeStamp: 300 });
      ctrl.onPointerUp({ pointerId: 2, x: 200, y: 400, timeStamp: 340 });
      expect(openedEditors).toEqual(["n1"]);

      // 3. 1-finger drag on already-selected note moves it and commits once on pointerUp
      ctrl.onPointerDown({ pointerId: 3, x: 200, y: 400, timeStamp: 500 });
      ctrl.onPointerMove({ pointerId: 3, x: 240, y: 430, timeStamp: 520 });
      expect(ctrl.currentMode).toBe("dragging-note");
      expect(committedGeoms).toHaveLength(0);
      ctrl.onPointerUp({ pointerId: 3, x: 240, y: 430, timeStamp: 540 });
      expect(committedGeoms).toHaveLength(1);
      expect(committedGeoms[0].rect.data()).toEqual([-10, 0, 100, 60]);

      // 4. Dedicated resize handle drag updates width/height and commits on pointerUp
      ctrl.beginResizeNote("n1", { pointerId: 4, x: 290, y: 460, timeStamp: 600 });
      ctrl.onPointerMove({ pointerId: 4, x: 350, y: 500, timeStamp: 620 });
      ctrl.onPointerUp({ pointerId: 4, x: 350, y: 500, timeStamp: 640 });
      expect(committedGeoms).toHaveLength(2);
      expect(committedGeoms[1].rect.width).toBe(160);
      expect(committedGeoms[1].rect.height).toBe(100);

      // 5. 1-finger pan on empty canvas translates viewportCenter in real coordinates
      const centerBeforePan = pageVS.viewportCenter;
      ctrl.onPointerDown({ pointerId: 5, x: 20, y: 20, timeStamp: 700 });
      ctrl.onPointerMove({ pointerId: 5, x: 120, y: 70, timeStamp: 716 });
      ctrl.onPointerUp({ pointerId: 5, x: 120, y: 70, timeStamp: 732 });
      expect(pageVS.viewportCenter.x).toBeLessThan(centerBeforePan.x);
      expect(pageVS.viewportCenter.y).toBeLessThan(centerBeforePan.y);

      // 6. 2-finger pinch-zoom keeps the real point under the midpoint anchored
      const anchorScreen = new Point2D([200, 300]);
      const realUnderMidBefore = pageVS.viewport.unprojectPoint(anchorScreen);
      const heightBefore = pageVS.viewportHeight;
      ctrl.onPointerDown({ pointerId: 10, x: 150, y: 300, timeStamp: 900 });
      ctrl.onPointerDown({ pointerId: 11, x: 250, y: 300, timeStamp: 905 });
      // Spread fingers 2x wider around the same midpoint -> zoom in 2x (viewportHeight halves)
      ctrl.onPointerMove({ pointerId: 10, x: 100, y: 300, timeStamp: 920 });
      ctrl.onPointerMove({ pointerId: 11, x: 300, y: 300, timeStamp: 920 });
      expect(pageVS.viewportHeight).toBeCloseTo(heightBefore / 2, 3);
      const realUnderMidAfter = pageVS.viewport.unprojectPoint(anchorScreen);
      expect(realUnderMidAfter.x).toBeCloseTo(realUnderMidBefore.x, 1);
      expect(realUnderMidAfter.y).toBeCloseTo(realUnderMidBefore.y, 1);
      ctrl.onPointerUp({ pointerId: 10, x: 100, y: 300, timeStamp: 940 });
      ctrl.onPointerUp({ pointerId: 11, x: 300, y: 300, timeStamp: 945 });

      // 7. Double-tap empty canvas triggers quick-create at unprojected real coordinates
      ctrl.onPointerDown({ pointerId: 12, x: 30, y: 30, timeStamp: 1200 });
      ctrl.onPointerUp({ pointerId: 12, x: 30, y: 30, timeStamp: 1220 });
      ctrl.onPointerDown({ pointerId: 13, x: 34, y: 32, timeStamp: 1350 });
      ctrl.onPointerUp({ pointerId: 13, x: 34, y: 32, timeStamp: 1370 });
      expect(doubleTapPoints).toHaveLength(1);

      // 8. Connect mode routes tap on note to onConnectToNote instead of selection/edit
      connectMode = true;
      const noteScreenCenter = pageVS.viewport.projectPoint(
        pageVS.noteViewStatesById.get("n1")!.note().rect().center(),
      );
      ctrl.onPointerDown({
        pointerId: 14,
        x: noteScreenCenter.x,
        y: noteScreenCenter.y,
        timeStamp: 1600,
      });
      ctrl.onPointerUp({
        pointerId: 14,
        x: noteScreenCenter.x,
        y: noteScreenCenter.y,
        timeStamp: 1620,
      });
      expect(connectedTargets).toEqual(["n1"]);

      // 9. Long-press on unselected note selects & enters drag mode; 2nd finger cancels drag cleanly
      let draggingState = false;
      const ctrl2 = new TouchCanvasController({
        getPageVS: () => pageVS,
        getSelectedNoteId: () => selectedNoteId,
        isConnectMode: () => false,
        isReadOnly: () => false,
        onSelectNote: (id) => {
          selectedNoteId = id;
        },
        onOpenNoteEditor: () => {},
        onConnectToNote: () => {},
        onCancelConnectMode: () => {},
        onDoubleTapEmpty: () => {},
        onCommitNoteGeometry: () => true,
        onDragStateChange: (d) => {
          draggingState = d;
        },
      });
      connectMode = false;
      selectedNoteId = null;
      ctrl2.onPointerDown({
        pointerId: 15,
        x: noteScreenCenter.x,
        y: noteScreenCenter.y,
        timeStamp: 1800,
      });
      jest.advanceTimersByTime(LONG_PRESS_MS + 10);
      expect(selectedNoteId).toBe("n1");
      expect(ctrl2.currentMode).toBe("dragging-note");
      expect(draggingState).toBe(true);
      // 2nd finger lands -> cancels drag (clears draggingState) and upgrades to pinch
      ctrl2.onPointerDown({ pointerId: 16, x: 300, y: 400, timeStamp: 2200 });
      expect(ctrl2.currentMode).toBe("pinching");
      expect(draggingState).toBe(false);
      // 3rd finger lands then 1st lifts -> pinch re-baselines without zoom jump
      ctrl2.onPointerDown({ pointerId: 17, x: 100, y: 400, timeStamp: 2210 });
      const heightBeforeLift = pageVS.viewportHeight;
      ctrl2.onPointerUp({ pointerId: 15, x: noteScreenCenter.x, y: noteScreenCenter.y, timeStamp: 2220 });
      ctrl2.onPointerMove({ pointerId: 16, x: 300, y: 400, timeStamp: 2230 });
      expect(pageVS.viewportHeight).toBeCloseTo(heightBeforeLift, 3);
      ctrl2.onPointerUp({ pointerId: 16, x: 300, y: 400, timeStamp: 2240 });
      ctrl2.onPointerUp({ pointerId: 17, x: 100, y: 400, timeStamp: 2250 });
      ctrl2.dispose();
      ctrl.dispose();
    } finally {
      jest.useRealTimers();
    }
  });
});
