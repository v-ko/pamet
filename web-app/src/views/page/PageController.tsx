import { appActions } from '@/actions/app';
import { arrowActions } from '@/actions/arrow';
import { noteActions } from '@/actions/note';
import { pageActions } from '@/actions/page';
import { DirectRenderer } from '@/views/page/DirectRenderer';
import { ElementViewState } from '@/views/page/ElementViewState';
import { NavigationDeviceAutoSwitcher, NavigationDevice } from '@/views/page/NavigationDeviceAutoSwitcher';
import { PageViewState, PageMode } from '@/views/page/PageViewState';
import { MouseState } from '@/views/AppViewState';
import { MIN_HEIGHT_SCALE, MAX_HEIGHT_SCALE, DEFAULT_VIEW_HEIGHT, ZOOM_SPEED, TOUCHPAD_PINCH_ZOOM_SPEED } from '@/app/constants';
import { pamet } from '@/app/facade';
import { commands } from '@/app/commands';
import { HISTORY_MODIFY_MSG } from '@/services/ReplayService';
import { CardNote } from '@/model/CardNote';
import { Viewport } from '@/views/page/Viewport';
import { PametRoute } from '@/services/routing/PametRoute';
import { navigateReplayToPage } from '@/procedures/replay';
import { Point2D } from 'sivkit/primitives/Point2D';
import { reaction } from 'mobx';
import { getLogger } from 'sivkit/logging';
import React from 'react';
import type { MenuItem } from '@/views/menu/Menu';
import {
  collectExtensionContextMenuItems,
  dispatchNoteDoubleClick,
} from '@/extensions/registry';
import { DrawioNote } from '@/extensions/drawio/DrawioNote';

const log = getLogger('PageController');



export class PageController {
  navDeviceAutoSwitcher: NavigationDeviceAutoSwitcher = new NavigationDeviceAutoSwitcher();
  private pageVS: PageViewState;
  private mouseState: MouseState;
  private superContainerRef: React.RefObject<HTMLDivElement>;
  private mobxReactionRegistration?: () => void;
  private _renderer?: DirectRenderer;
  private resizeObserver?: ResizeObserver;
  private _viewportSettleTimeout: ReturnType<typeof setTimeout> | null = null;

  // Touch / pinch state
  private pinchStartDistance: number = 0;
  private pinchInProgress: boolean = false;
  private pinchStartViewportHeight: number = DEFAULT_VIEW_HEIGHT;
  private initialPinchCenter: Point2D = new Point2D([0, 0]);
  private setContextMenu?: (state: { x: number, y: number, items: MenuItem[] } | null) => void;
  private onRequestContextMenu?: (x: number, y: number) => void;

  // Clipboard preview handlers (bound in constructor for stable references)
  private handleClipboardPreviewKeyDown: (e: KeyboardEvent) => void;
  private handleClipboardPreviewKeyUp: (e: KeyboardEvent) => void;

  public get renderer(): DirectRenderer | undefined {
    return this._renderer;
  }

  constructor(
    state: PageViewState,
    mouseState: MouseState,
    superContainerRef: React.RefObject<HTMLDivElement>,
    setContextMenu?: (state: { x: number, y: number, items: MenuItem[] } | null) => void,
  ) {
    this.pageVS = state;
    this.mouseState = mouseState;
    this.superContainerRef = superContainerRef;
    this.setContextMenu = setContextMenu;

    this.handleClipboardPreviewKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Control' && !this.pageVS.showClipboardPreview
          && pamet.appViewState.clipboard.length > 0) {
        pageActions.setClipboardPreview(this.pageVS, true);
      }
    };
    this.handleClipboardPreviewKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control' && this.pageVS.showClipboardPreview) {
        pageActions.setClipboardPreview(this.pageVS, false);
      }
    };
  }

  private get isReplay(): boolean {
    return this.pageVS.isReplay;
  }

  private _replayAlertShown = false;
  private showReplayAlert() {
    if (!this._replayAlertShown) {
      this._replayAlertShown = true;
      setTimeout(() => { this._replayAlertShown = false; }, 2000);
      window.alert(HISTORY_MODIFY_MSG);
    }
    // The blocking alert swallows mouseUp, leaving stale press state.
    // Clear it so drag selection doesn't start on the next mouse move.
    appActions.updateMouseState(pamet.appViewState, {
      buttons: 0,
      positionOnPress: null,
    });
  }

  public setupResizeObserver(canvas: HTMLCanvasElement) {
    const container = this.superContainerRef.current;
    if (!container) {
      throw new Error('superContainerRef is null');
    }

    const compute = () => {
      let boundingRect = container.getBoundingClientRect();

      // Adjust for device pixel ratio
      let dpr = window.devicePixelRatio || 1;
      canvas.width = boundingRect.width * dpr;
      canvas.height = boundingRect.height * dpr;

      // Update viewport geometry
      pageActions.updateGeometry(
        this.pageVS,
        [boundingRect.left, boundingRect.top, boundingRect.width, boundingRect.height]
      );
    };

    this.resizeObserver = new ResizeObserver(() => {
      compute();
    });

    // Initialize immediately so canvas and viewport are correct before first resize callback
    compute();

    this.resizeObserver.observe(container);
  }

  handleMouseLeave = (event: MouseEvent) => {
    // Clear the mode (for most modes), to avoid weird behavior
    // currently those are not implemented actually
    appActions.updateMouseState(pamet.appViewState, {
      position: null,
      buttonsOnLeave: event.buttons,
    });
    if (this.pageVS.hoveredResizeNoteVS !== null) {
      pageActions.updateResizeCircleOutline(this.pageVS, null);
    }
  };

  handleMouseEnter = (event: MouseEvent) => {
    // If the mouse is not pressed and we're in some mode, then
    // in most cases the user has moved the mouse out of the page and back
    // and if the button was released outside of the page - we won't know.
    // So we need to infer what to do on reentry.
    // Currently only dragging navigation/selection can be resumed on reentry.
    // Everything else should be cancelled on mouseleave
    // Update the mouse position in the state
    appActions.updateMouseState(pamet.appViewState, {
      position: new Point2D([event.clientX, event.clientY]),
    });

    // If the mouse was released outside of the page, we need to clear the mode
    if (this.mouseState.buttonsOnLeave > event.buttons) {
      log.info('Mouse buttons released off-window. Clearing mode');
      pageActions.clearMode(this.pageVS);
      appActions.updateMouseState(pamet.appViewState, {
        buttons: 0
      });
    }
  };

  handleMouseDown = (event: MouseEvent) => {
    // let mousePos = mapClientPointToSuperContainer(new Point2D(event.clientX, event.clientY));
    let mousePos = new Point2D([event.clientX, event.clientY]);
    // mouseState.applyPressEvent(event);
    appActions.updateMouseState(pamet.appViewState, {
      positionOnPress: mousePos,
      buttons: event.buttons
    });

    if (event.button === 0) { // left mouse
      if (this.pageVS.mode === PageMode.None) {
        let realClickPos = this.pageVS.viewport.unprojectPoint(mousePos);
        // Resize related
        // Get noteVS whose riseze circle is clicked if any
        let resizedNoteVS = this.pageVS.resizeCircleAt(realClickPos);
        if (resizedNoteVS) {
          if (this.isReplay) { this.showReplayAlert(); return; }
          // If the note is not selected - deselect all and select it
          if (!this.pageVS.selectedElementsVS.has(resizedNoteVS)) {
            pageActions.clearSelection(this.pageVS);
            pageActions.updateSelection(this.pageVS, new Map([[resizedNoteVS, true]]));
          }
          // Start resize mode
          noteActions.startNotesResize(this.pageVS, resizedNoteVS, mousePos);
        }
      } else if (this.pageVS.mode === PageMode.CreateArrow) {
        if (this.isReplay) { this.showReplayAlert(); return; }
        arrowActions.arrowCreationClick(this.pageVS, mousePos);
      }
    } else if (event.button === 2) { // right mouse
      // no-op here; drag navigation will start on move while pressed
    }
    log.info('[handleMouseDown] Mouse down: ', mousePos.x, mousePos.y);
  };

  handleMouseUp = (event: MouseEvent) => {
    let mousePos = new Point2D([event.clientX, event.clientY]);

    let pressPos = this.mouseState.positionOnPress;
    let realPos = this.pageVS.viewport.unprojectPoint(mousePos);
    let ctrlPressed = event.ctrlKey;
    let shiftPressed = event.shiftKey;

    let elementUnderMouse: ElementViewState | null = this.pageVS.arrowViewStateAt(realPos);
    let noteVS_underMouse = this.pageVS.noteViewStateAt(realPos);
    if (noteVS_underMouse !== null) {
      elementUnderMouse = noteVS_underMouse;
    }

    console.log('Mouse up', PageMode[this.pageVS.mode], 'button', event.button, elementUnderMouse);

    appActions.updateMouseState(pamet.appViewState, {
      buttons: event.buttons
    });

    if (event.button === 0) { // Left press (different from the .buttons left button index, because fu)
      console.log();
      if (this.pageVS.mode === PageMode.None) {
        if (ctrlPressed && !shiftPressed) { // Toggle selection
          if (elementUnderMouse !== null) {
            let nvs_selected = this.pageVS.selectedElementsVS.has(elementUnderMouse);
            pageActions.updateSelection(this.pageVS, new Map([[elementUnderMouse, !nvs_selected]]));
          }
        } else if (shiftPressed || (ctrlPressed && shiftPressed)) { // Add to selection
          if (elementUnderMouse !== null) {
            let nvs_selected = this.pageVS.selectedElementsVS.has(elementUnderMouse);
            if (!nvs_selected) {
              pageActions.updateSelection(this.pageVS, new Map([[elementUnderMouse, true]]));

            }
          }
        }

        if (!ctrlPressed && !shiftPressed) {
          // Clear selection (or reduce it to the note under the mouse)
          pageActions.clearSelection(this.pageVS);
          if (elementUnderMouse !== null) {
            let selectionMap = new Map([[elementUnderMouse, true]]);
            pageActions.updateSelection(this.pageVS, selectionMap);

            if (pamet.debug) {
              log.info('Selected element on mouse up:', elementUnderMouse.element().data());
            }
          }
        }
      }

      else if (this.pageVS.mode === PageMode.DragNavigation) {
        pageActions.endDragNavigation(this.pageVS);
      } else if (this.pageVS.mode === PageMode.DragSelection) {
        pageActions.endDragSelection(this.pageVS);
      } else if (this.pageVS.mode === PageMode.DraggingEditWindow) {
        pageActions.endEditWindowDrag(this.pageVS);
      } else if (this.pageVS.mode === PageMode.ArrowControlPointDrag) {
        arrowActions.endControlPointDrag(this.pageVS, mousePos);
      } else if (this.pageVS.mode === PageMode.NoteResize) {
        noteActions.endNotesResize(this.pageVS, mousePos);
      } else if (this.pageVS.mode === PageMode.MoveElements) {
        noteActions.endElementsMove(this.pageVS, mousePos);
      }
    }
    if (event.button === 2) { // Right press
      if (this.pageVS.mode === PageMode.DragNavigation) {
        pageActions.endDragNavigation(this.pageVS);
      }

      // If it's a click - show context menu
      if (pressPos && mousePos.equals(pressPos)) {
        // If over a note that's not selected, select it (single select)
        const realPos = this.pageVS.viewport.unprojectPoint(mousePos);
        const noteVS_underMouse = this.pageVS.noteViewStateAt(realPos);
        if (noteVS_underMouse && !this.pageVS.selectedElementsVS.has(noteVS_underMouse)) {
          pageActions.clearSelection(this.pageVS);
          pageActions.updateSelection(this.pageVS, new Map([[noteVS_underMouse, true]]));
        }
        const items = this.buildContextMenuItems(event.clientX, event.clientY);
        this.setContextMenu?.({ x: event.clientX, y: event.clientY, items });
      }
    }
    if (event.button === 1) { // Middle click - open link in new tab
      if (noteVS_underMouse !== null) {
        pageActions.openNoteLinkInNewTab(
          noteVS_underMouse,
          pamet.appViewState.userId,
          pamet.appViewState.currentProjectId ?? undefined,
        );
      }
    }
    // Clear press position after handling mouse up to avoid stale deltas
    appActions.updateMouseState(pamet.appViewState, {
      positionOnPress: null,
    });
  };

  private buildContextMenuItems(clientX: number, clientY: number): MenuItem[] {
    const getShortcut = (commandName: string): string | undefined => pamet.keybindingService?.getShortcutForCommand(commandName) || undefined;
    const items: MenuItem[] = [];

    if (this.isReplay) {
      // In replay mode only allow Copy
      const hasSelection = this.pageVS.selectedElementsVS.size > 0;
      items.push(
        { label: 'Copy', onClick: () => commands.copySelectedElements(), shortcut: getShortcut(commands.copySelectedElements.name), disabled: !hasSelection },
      );
      return items;
    }

    // If right-clicked over a note, prefer Edit Note (or extension action) as the first item
    try {
      const realPos = this.pageVS.viewport.unprojectPoint(new Point2D([clientX, clientY]));
      const noteVS_underMouse = this.pageVS.noteViewStateAt(realPos);
      const noteUnderMouse = noteVS_underMouse ? noteVS_underMouse.note() : null;
      const extItems = collectExtensionContextMenuItems({
        pageVS: this.pageVS,
        realPos,
        noteUnderMouse,
      });
      if (noteUnderMouse) {
        if (!(noteUnderMouse instanceof DrawioNote)) {
          items.push({ label: 'Edit Note', onClick: () => pageActions.startEditingNote(this.pageVS, noteUnderMouse), shortcut: getShortcut(commands.editSelectedNote.name) });
        }
        items.push(...extItems);
      } else {
        items.push({ label: 'New Note', onClick: () => commands.createNewNote(), shortcut: getShortcut(commands.createNewNote.name) });
        items.push(...extItems);
      }
    } catch { }

    items.push({ label: 'Create Arrow', onClick: () => commands.createArrow(), shortcut: getShortcut(commands.createArrow.name) });

    // Auto-size selected (always available command; we keep it enabled regardless of selection)
    items.push({ label: 'Auto-size Selected', onClick: () => commands.autoSizeSelectedNotes(), shortcut: getShortcut(commands.autoSizeSelectedNotes.name) });

    try {
      const realPos = this.pageVS.viewport.unprojectPoint(new Point2D([clientX, clientY]));
      const editableArrowVS = this.pageVS.arrowVS_withVisibleControlPoints();
      if (editableArrowVS) {
        const cpIndex = editableArrowVS.controlPointAt(realPos);
        if (cpIndex !== null && cpIndex % 1 === 0) {
          items.push({ type: 'separator', label: '' });
          items.push({ label: 'Delete Control Point', onClick: () => arrowActions.deleteControlPoint(editableArrowVS, cpIndex), shortcut: 'Double-click' });
        }
      }
    } catch { }

    items.push({ type: 'separator', label: '' });
    const hasSelection = this.pageVS.selectedElementsVS.size > 0;
    const hasClipboard = pamet.appViewState.clipboard.length > 0;
    items.push(
      { label: 'Copy', onClick: () => commands.copySelectedElements(), shortcut: getShortcut(commands.copySelectedElements.name), disabled: !hasSelection },
      { label: 'Cut', onClick: () => commands.cutSelectedElements(), shortcut: getShortcut(commands.cutSelectedElements.name), disabled: !hasSelection },
      { label: 'Paste', onClick: () => commands.paste(), shortcut: getShortcut(commands.paste.name), disabled: !hasClipboard },
      { label: 'Paste Special', onClick: () => commands.pasteSpecial(), shortcut: getShortcut(commands.pasteSpecial.name) },
    );

    items.push({ type: 'separator', label: '' });
    items.push(
      { label: 'New Page…', onClick: () => commands.createNewPage(), shortcut: getShortcut(commands.createNewPage.name) },
      { label: 'Page Properties…', onClick: () => appActions.openPageProperties(pamet.appViewState), shortcut: getShortcut(commands.openPageProperties.name) },
    );

    return items;
  }

  handleMouseMove = (event: MouseEvent) => {
    let mousePos = new Point2D([event.clientX, event.clientY]);
    let pressPos = this.mouseState.positionOnPress;
    let delta = new Point2D([0, 0]); // This is for type safety mostly. When the delta is used surely the pressPos will be defined
    if (pressPos) {
      delta = pressPos.subtract(mousePos);
    }
    // state.renderId++;
    // pamet.renderProfiler.addRenderId(state.renderId)
    // log.info('[handleMouseMove] Mouse move: ', mousePos.x, mousePos.y, 'delta:', delta.x, delta.y)
    appActions.updateMouseState(pamet.appViewState, {
      position: mousePos,
    });

    if (this.pageVS.mode === PageMode.None) {
      if (this.mouseState.rightIsPressed) {
        pageActions.startDragNavigation(this.pageVS);
        pageActions.dragNavigationMove(this.pageVS, delta);
        this.navDeviceAutoSwitcher.registerRightMouseDrag(new Point2D([event.movementX, event.movementY]));
      } else if (this.mouseState.leftIsPressed) {
        console.log('Mouse move', PageMode[this.pageVS.mode], 'left button');
        if (!pressPos) {
          throw Error('Button pressed, but press pos not defined. This should not happen');
        }

        if (!this.isReplay) {
          // If a single arrow is selected - its control points are visible
          // If the user drags a suggested control point - we create it
          // In any case - we start the arrow control point drag
          let editableArrow = this.pageVS.arrowVS_withVisibleControlPoints();
          if (editableArrow !== null) {
            // Check if we've clicked on an arrow control point
            // Go through all arrows
            let realPressPos = this.pageVS.viewport.unprojectPoint(pressPos);
            let controlPointIndex = editableArrow.controlPointAt(realPressPos);
            if (controlPointIndex !== null) {
              if (controlPointIndex % 1 !== 0) {
                // Whole indices are control points (.5 are suggested ones)
                arrowActions.createControlPointAndStartDrag(this.pageVS, realPressPos, controlPointIndex);
              } else {
                // Dragging an existing control point
                arrowActions.startControlPointDrag(this.pageVS, controlPointIndex);
              }
              // Update the drag position
              arrowActions.controlPointDragMove(this.pageVS, mousePos);
              return; // If user clicked on a control point - don't do anythin else
            }
          }

          // If there was a note on the initial position - select and move it
          let noteVS_underMouse = this.pageVS.noteViewStateAt(this.pageVS.viewport.unprojectPoint(pressPos));
          let arrowVS_underMouse = this.pageVS.arrowViewStateAt(this.pageVS.viewport.unprojectPoint(pressPos));
          let elementUnderMouse = noteVS_underMouse || arrowVS_underMouse;
          if (elementUnderMouse !== null) {
            if (!this.pageVS.selectedElementsVS.has(elementUnderMouse)) {
              pageActions.clearSelection(this.pageVS);
              pageActions.updateSelection(this.pageVS, new Map([[elementUnderMouse, true]]));
            }
            noteActions.startMovingElements(this.pageVS, pressPos);
            noteActions.elementsMoveUpdate(this.pageVS, mousePos);
            return;
          }
        }

        // Drag selection (allowed in replay)
        pageActions.clearSelection(this.pageVS);
        pageActions.startDragSelection(this.pageVS, pressPos);
        pageActions.updateDragSelection(this.pageVS, mousePos);
      } else {
        // No button pressed - update resize circle hover
        if (!this.isReplay) {
          let realMousePos = this.pageVS.viewport.unprojectPoint(mousePos);
          let hoveredNoteVS = this.pageVS.resizeCircleAt(realMousePos);
          if (hoveredNoteVS !== this.pageVS.hoveredResizeNoteVS) {
            pageActions.updateResizeCircleOutline(this.pageVS, hoveredNoteVS);
          }
        }
      }
    } else if (this.pageVS.mode === PageMode.DragNavigation) {
      pageActions.dragNavigationMove(this.pageVS, delta);
    } else if (this.pageVS.mode === PageMode.DragSelection) {
      pageActions.updateDragSelection(this.pageVS, mousePos);
    } else if (this.pageVS.mode === PageMode.DraggingEditWindow) {
      pageActions.updateEditWindowDrag(this.pageVS, mousePos);
    } else if (this.pageVS.mode === PageMode.ArrowControlPointDrag) {
      arrowActions.controlPointDragMove(this.pageVS, mousePos);
    } else if (this.pageVS.mode === PageMode.NoteResize) {
      noteActions.notesResizeMove(this.pageVS, mousePos);
    } else if (this.pageVS.mode === PageMode.MoveElements) {
      noteActions.elementsMoveUpdate(this.pageVS, mousePos);
    }
  };

  handleDoubleClick = (event: MouseEvent) => {
    let mousePos = new Point2D([event.clientX, event.clientY]);
    let realPos = this.pageVS.viewport.unprojectPoint(mousePos);

    if (this.isReplay) {
      // In replay mode only allow link following on double-click
      let noteVS_underMouse = this.pageVS.noteViewStateAt(realPos);
      if (noteVS_underMouse !== null) {
        let note = noteVS_underMouse.note();
        if (note instanceof CardNote && note.content.page_ref) {
          let targetPage = pamet.page(note.content.page_ref.id);
          if (targetPage !== undefined) {
            navigateReplayToPage(targetPage.id)
              .catch((e) => console.error('Error navigating replay to linked page', e));
            return;
          }
        }
        if (note instanceof CardNote && note.hasExternalLink) {
          let url = note.content.url;
          if (!url?.startsWith('http://') && !url?.startsWith('https://')) {
            url = '//' + url;
          }
          window.open(url, '_blank');
          return;
        }
      }
      this.showReplayAlert();
      return;
    }

    // If an arrow is selected and a control point is under the mouse - delete it
    let editableArrowVS = this.pageVS.arrowVS_withVisibleControlPoints();
    if (editableArrowVS !== null) {
      let controlPointIndex = editableArrowVS.controlPointAt(realPos);
      // Whole indices are control points (.5 are suggested ones)
      if (controlPointIndex !== null && controlPointIndex % 1 === 0) {
        arrowActions.deleteControlPoint(editableArrowVS, controlPointIndex);
        return;
      }
    }

    let noteVS_underMouse = this.pageVS.noteViewStateAt(realPos);
    if (noteVS_underMouse !== null) {
      // If it's a link note - open the link
      let note = noteVS_underMouse.note();
      // Let registered extensions handle subtype double-click first
      if (dispatchNoteDoubleClick(note, this.pageVS)) {
        return;
      }
      // If it's a project index header - generate missing links
      if (note.metadata?.is_project_index_header === true) {
        try {
          const created = pageActions.generateProjectIndexMissingLinks(this.pageVS, note);
          window.alert(`Added ${created} link(s).`);
        } catch (e) {
          log.error('Error generating project links index:', e);
        }
        return;
      }
      // For an internal link - follow it
      if (note instanceof CardNote && note.content.page_ref) {
        let targetPage = pamet.page(note.content.page_ref.id);
        if (targetPage !== undefined) {
          pamet.navigateTo(new PametRoute({
            userId: pamet.appViewState.userId,
            projectId: pamet.appViewState.currentProjectId ?? undefined,
            pageId: targetPage.id,
          })).catch((e) => console.error('Error navigating to linked page', e));
          return;
        }
      }
      // For an external link - open in new tab
      if (note instanceof CardNote && note.hasExternalLink) {
        log.info('Opening external link note:', note.content.url);
        let url = note.content.url;
        if (!url?.startsWith('http://') && !url?.startsWith('https://')) {
          url = '//' + url;
        }
        window.open(url, '_blank');
        return;
      }
      pageActions.startEditingNote(this.pageVS, noteVS_underMouse.note());
    } else {
      let realMousePos = this.pageVS.viewport.unprojectPoint(mousePos);
      pageActions.startNoteCreation(this.pageVS, realMousePos);
    }
  };

  handleContextMenu = (event: MouseEvent) => {
    // Prevent native menu. The right-button release still triggers handleMouseUp
    // which opens our context menu if there was no movement.
    event.preventDefault();
  }
  handleWheel = (event: WheelEvent) => {
    // If the event is happening in a scrollable element that is not the page view,
    // don't do anything.. There's probably a more elegant way, but ok.
    let target = event.target as HTMLElement;
    if (target.closest('.page-view') !== this.superContainerRef.current) {
      return;
    }

    event.preventDefault();
    this.navDeviceAutoSwitcher.registerScrollEvent(new Point2D([event.deltaX, event.deltaY]));

    // Normalize deltaY: mouse wheel gives ~120 per tick, touchpad pinch gives small pixel values with ctrlKey
    let zoomDelta: number;
    if (event.ctrlKey) {
      // Pinch-to-zoom on touchpad (browser synthesizes ctrl+wheel with small deltas)
      zoomDelta = event.deltaY * ZOOM_SPEED * TOUCHPAD_PINCH_ZOOM_SPEED;
    } else {
      zoomDelta = (event.deltaY / 120) * ZOOM_SPEED;
    }

    let new_height = this.pageVS.viewportHeight * Math.exp(zoomDelta);
    new_height = Math.max(
      MIN_HEIGHT_SCALE,
      Math.min(new_height, MAX_HEIGHT_SCALE));

    let mousePos = new Point2D([event.clientX, event.clientY]);

    // console.log(mouse_pos)
    let mouse_pos_unproj = this.pageVS.viewport.unprojectPoint(mousePos);

    if (this.navDeviceAutoSwitcher.device === NavigationDevice.MOUSE || event.ctrlKey) {
      // Mouse wheel zoom, or touchpad pinch-to-zoom (ctrl+wheel)
      let new_center = this.pageVS.viewportCenter.add(
        mouse_pos_unproj.subtract(this.pageVS.viewportCenter).multiply(
          1 - new_height / this.pageVS.viewportHeight));

      pamet.updateViewportUrl(this.pageVS, new_center, new_height);
    } else if (this.navDeviceAutoSwitcher.device === NavigationDevice.TOUCHPAD) {
      let delta = new Point2D([event.deltaX, event.deltaY]);
      let newViewportCenter = this.pageVS.viewportCenter.add(delta.divide(this.pageVS.viewport.heightScaleFactor()));
      pamet.updateViewportUrl(this.pageVS, newViewportCenter, this.pageVS.viewportHeight);
    }
  };

  // Touch handlers (ported from PageView)
  handleTouchStart = (event: TouchEvent) => {
    if (event.touches.length === 1) {
      const touchPos = new Point2D([event.touches[0].clientX, event.touches[0].clientY]);
      appActions.updateMouseState(pamet.appViewState, { positionOnPress: touchPos });
      pageActions.startDragSelection(this.pageVS, touchPos);
    } else if (event.touches.length === 2) {
      const touch1 = new Point2D([event.touches[0].clientX, event.touches[0].clientY]);
      const touch2 = new Point2D([event.touches[1].clientX, event.touches[1].clientY]);
      const distance = touch1.distanceTo(touch2);
      const initPinchCenter = touch1.add(touch2).divide(2);

      this.pinchStartDistance = distance;
      this.pinchStartViewportHeight = this.pageVS.viewportHeight;
      this.pinchInProgress = true;
      this.initialPinchCenter = initPinchCenter;

      pageActions.startDragNavigation(this.pageVS);
    }
  };

  handleTouchMove = (event: TouchEvent) => {
    if (event.touches.length === 1) {
      const newTouchPos = new Point2D([event.touches[0].clientX, event.touches[0].clientY]);
      pageActions.updateDragSelection(this.pageVS, newTouchPos);
    } else if (event.touches.length === 2) {
      const touch1 = new Point2D([event.touches[0].clientX, event.touches[0].clientY]);
      const touch2 = new Point2D([event.touches[1].clientX, event.touches[1].clientY]);

      if (this.pinchInProgress) {
        const distance = touch1.distanceTo(touch2);
        const newPinchCenter = touch1.add(touch2).divide(2);
        let new_height = this.pinchStartViewportHeight * (this.pinchStartDistance / distance);
        new_height = Math.max(MIN_HEIGHT_SCALE, Math.min(new_height, MAX_HEIGHT_SCALE));

        // Move the center according to the pinch center
        const delta = this.initialPinchCenter.subtract(newPinchCenter);
        const delta_unproj = delta.divide(this.pageVS.viewport.heightScaleFactor());
        let new_center = this.pageVS.viewportCenterOnModeStart.add(delta_unproj);

        // Apply correction to focus zoom at pinch center
        const old_viewport = new Viewport(this.pageVS.viewportGeometry, this.pinchStartViewportHeight);
        old_viewport.moveRealCenterTo(this.pageVS.viewportCenterOnModeStart);
        const unprInitPinchCenter = old_viewport.unprojectPoint(this.initialPinchCenter);
        const focusDelta = unprInitPinchCenter.subtract(this.pageVS.viewportCenterOnModeStart);
        const correction = focusDelta.multiply(1 - new_height / this.pinchStartViewportHeight);
        new_center = new_center.add(correction);

        pageActions.updateViewport(this.pageVS, new_center, new_height);
      }
    }
  };

  handleTouchEnd = (_event: TouchEvent) => {
    if (this.pageVS.mode === PageMode.DragNavigation) {
      pageActions.endDragNavigation(this.pageVS);
    }
    this.pinchInProgress = false;
  };
  bindEvents(canvas: HTMLCanvasElement) {
    log.info('Binding events to PageViewController');
    this.setupResizeObserver(canvas);
    const el = this.superContainerRef.current;
    if (!el) {
      throw new Error('superContainerRef is null');
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not get 2d context from canvas');
    }
    this._renderer = new DirectRenderer(ctx, this.pageVS);


    this.mobxReactionRegistration = reaction(() => {
      // For creating notes - we need to list them to detect the change in references
      // Manual testing shows this to have minimal overhead
      let notes = Array.from(this.pageVS.noteViewStatesById.values());
      let arrows = Array.from(this.pageVS.arrowViewStatesById.values());

      // Trigger rendering if the mouse pos has changed AND it's
      // in a mode where that's significant.
      let mousePosIfRelevant: Point2D | null = null;
      if ([PageMode.DragNavigation,
      PageMode.DragSelection,
      PageMode.ArrowControlPointDrag,
      PageMode.MoveElements,
      PageMode.NoteResize,
      PageMode.CreateArrow].includes(this.pageVS.mode)
        || this.pageVS.showClipboardPreview) {
        mousePosIfRelevant = this.mouseState.position;
      } else {
        mousePosIfRelevant = null;
      }

      // pamet.renderProfiler.setMobxReaction(this.state.renderId!);
      // pamet.renderProfiler.logTimeSinceMouseMove('Mobx reaction', this.state.renderId!)
      // Trigger on changes in all of the below
      return {
        viewport: this.pageVS.viewportCenter,
        viewportHeight: this.pageVS.viewportHeight,
        viewportGeometry: this.pageVS.viewportGeometry,
        selectedElements: this.pageVS.selectedElementsVS.values(),
        dragSelectionRectData: this.pageVS.dragSelectionRectData,
        mode: this.pageVS.mode,
        dragSelectedElements: this.pageVS.dragSelectedElementsVS,
        notes: notes,
        arrows: arrows,
        mousePosIfRelevant: mousePosIfRelevant,
        showClipboardPreview: this.pageVS.showClipboardPreview,
        hoveredResizeNoteVS: this.pageVS.hoveredResizeNoteVS,
        themeMode: pamet.appViewState.themeResolvedMode,
        renderIdx: this.pageVS.renderIdx,
      };
    },
      (cur, prev) => {
        try {
          // Flush bitmap cache when theme/palette changes (cached images have baked-in colors)
          if (cur.themeMode !== prev.themeMode || cur.renderIdx !== prev.renderIdx) {
            this._renderer?.clearAllCaches();
          }
          this._renderer?.renderCurrentPage();

          // Workaround: flush caches after viewport stops changing.
          // The cache validity check only compares bitmap dimensions (which depend
          // on note_size * scale * dpr). But the sub-pixel offset baked into each
          // cached bitmap depends on the viewport position (via
          // floor((note.x - viewport.xReal) * hsf * dpr)). During zoom-to-cursor
          // the viewport center shifts slightly each tick. If two consecutive
          // viewport states produce the same floored bitmap dimensions but
          // different fractional pixel offsets, the stale cache is incorrectly
          // reused — causing 1px border artifacts between adjacent notes.
          // A proper fix would store the cache rect origin alongside the bitmap
          // and invalidate on position change, but that would also invalidate on
          // every pan frame (hurting pan performance). For now, a settle timeout
          // ensures pixel-perfect rendering once interaction stops.
          if (cur.viewport !== prev.viewport || cur.viewportHeight !== prev.viewportHeight) {
            if (this._viewportSettleTimeout) clearTimeout(this._viewportSettleTimeout);
            this._viewportSettleTimeout = setTimeout(() => {
              this._renderer?.expireAllCaches();
              this._renderer?.renderCurrentPage();
            }, 150);
          }
        } catch (e) {
          log.error('Error rendering page:', e);
        }
      }
    );

    // Mouse events
    el.addEventListener('mouseleave', this.handleMouseLeave);
    el.addEventListener('mouseenter', this.handleMouseEnter);
    el.addEventListener('mousedown', this.handleMouseDown);
    el.addEventListener('mouseup', this.handleMouseUp);
    el.addEventListener('mousemove', this.handleMouseMove);
    el.addEventListener('dblclick', this.handleDoubleClick);
    el.addEventListener('wheel', this.handleWheel, { passive: false });
    el.addEventListener('contextmenu', this.handleContextMenu);

    // Touch events (pinch + drag-selection)
    el.addEventListener('touchstart', this.handleTouchStart, { passive: true });
    el.addEventListener('touchmove', this.handleTouchMove, { passive: true });
    el.addEventListener('touchend', this.handleTouchEnd);

    // Clipboard preview (Ctrl held)
    window.addEventListener('keydown', this.handleClipboardPreviewKeyDown);
    window.addEventListener('keyup', this.handleClipboardPreviewKeyUp);
  }

  unbindEvents() {
    this.resizeObserver?.disconnect();
    log.info('Unbinding events from PageViewController');

    // Always dispose reaction and renderer, even if element is already gone
    if (this._viewportSettleTimeout) {
      clearTimeout(this._viewportSettleTimeout);
      this._viewportSettleTimeout = null;
    }
    if (this.mobxReactionRegistration) {
      this.mobxReactionRegistration();
      this.mobxReactionRegistration = undefined;
    }
    this._renderer?.dispose();
    this._renderer = undefined;

    // Window-level listeners must be removed regardless of element state
    window.removeEventListener('keydown', this.handleClipboardPreviewKeyDown);
    window.removeEventListener('keyup', this.handleClipboardPreviewKeyUp);

    const el = this.superContainerRef.current;
    if (!el) {
      // If the element is gone, its element-scoped events are also gone
      return;
    }

    // Mouse
    el.removeEventListener('mouseleave', this.handleMouseLeave);
    el.removeEventListener('mouseenter', this.handleMouseEnter);
    el.removeEventListener('mousedown', this.handleMouseDown);
    el.removeEventListener('mouseup', this.handleMouseUp);
    el.removeEventListener('mousemove', this.handleMouseMove);
    el.removeEventListener('dblclick', this.handleDoubleClick);
    el.removeEventListener('wheel', this.handleWheel);
    el.removeEventListener('contextmenu', this.handleContextMenu);

    // Touch
    el.removeEventListener('touchstart', this.handleTouchStart);
    el.removeEventListener('touchmove', this.handleTouchMove);
    el.removeEventListener('touchend', this.handleTouchEnd);
  }
}
