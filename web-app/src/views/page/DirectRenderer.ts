import { ArrowViewState } from "@/views/arrow/ArrowViewState";
import { Viewport } from "@/views/page/Viewport";
import { ElementViewState } from "@/views/page/ElementViewState";
import { PageMode, PageViewState } from "@/views/page/PageViewState";
import { NoteViewState } from "@/views/note/NoteViewState";
import { AGU, ALIGNMENT_LINE_LENGTH, ARROW_ANCHOR_ON_NOTE_SUGGEST_RADIUS, ARROW_CONTROL_POINT_RADIUS, ARROW_POTENTIAL_CONTROL_POINT_RADIUS, DRAG_SELECT_COLOR, IMAGE_CACHE_PADDING, MAX_HEIGHT_SCALE, MAX_RENDER_TIME, MINIMUM_DENOVO_RENDERED_NOTES_PER_FRAME, NOTE_BORDER_WIDTH, NOTE_DATETIME_MIN_SCALE, PROPOSED_MAX_PAGE_WIDTH, RESIZE_CIRCLE_RADIUS, SELECTION_OVERLAY_COLOR } from "@/app/constants";
import { getLogger } from "sivkit/logging";
import { drawCrossingDiagonals, snapVectorToGrid } from "@/app/util";

import { Rectangle } from "sivkit/primitives/Rectangle";
import { ElementView, getElementView } from "@/views/elementViewLibrary";
import { ArrowCanvasView } from "@/views/arrow/ArrowCanvasView";
import { arrowAnchorPosition, ArrowAnchorOnNoteType } from "@/model/Arrow";
import { Note } from "@/model/Note";
import { pamet } from "@/app/facade";
import { getPageNavigationState, PageAnimation } from "@/views/page/render-utils";
import { Point2D } from "sivkit/primitives/Point2D";
import { drawioRenderService } from "@/extensions/drawio/DrawioRenderService";

let log = getLogger('DirectRenderer');

const MAX_CACHE_IMAGE_DIM = 1024;

export enum DrawMode {
    NONE,
    DENOVO,
    CACHE,
    PATTERN
}


export interface ElementDrawStats {
    total: number,
    reused: number,
    reusedDirty: number,
    deNovoRedraw: number,
    deNovoClean: number,
    deNovoAll: number,
    direct: number,
    pattern: number,
    render_time: number
}

const selectionColor = SELECTION_OVERLAY_COLOR;
const dragSelectRectColor = DRAG_SELECT_COLOR;

function renderPattern(ctx: CanvasRenderingContext2D, noteVS: NoteViewState) {
    let note = noteVS.note();
    ctx.strokeStyle = pamet.themeManager.canvasColor(note.style.color_role);
    let rect = note.rect();
    drawCrossingDiagonals(ctx, rect.x, rect.y, rect.width, rect.height, 20);
}

// We may benefit refactoring the cache system at some point, since generation is not the
// only way we do invalidation currently, so it's not the most readable approach
interface CacheEntry {
    bitmap: ImageBitmap;
    generation: number;
}

export class DirectRenderer {
    private _nvsCache: Map<NoteViewState, CacheEntry> = new Map();
    private _nvsCacheSize: number = 0;
    private _cacheGeneration: number = 0;
    private reqeustAnimationFrameRet: number | null = null;
    private _followupRenderSteps: number = 0;
    private _context: CanvasRenderingContext2D;
    private _pageVS: PageViewState;

    constructor(ctx: CanvasRenderingContext2D, pageVS: PageViewState) {
        this._context = ctx;
        this._pageVS = pageVS;
    }

    // Release resources and cancel any pending renders
    dispose() {
        drawioRenderService.unsubscribeRenderer(this);
        if (this.reqeustAnimationFrameRet !== null) {
            cancelAnimationFrame(this.reqeustAnimationFrameRet);
            this.reqeustAnimationFrameRet = null;
        }
        // Release cached bitmaps
        for (const [, entry] of this._nvsCache) {
            try {
                entry.bitmap.close();
            } catch {
                // ignore errors from closing
            }
        }
        this._nvsCache.clear();
        this._nvsCacheSize = 0;
    }

    get nvsCacheSize(): number {
        return this._nvsCacheSize;
    }

    /** Flush all cached note bitmaps (e.g. after a theme change). */
    clearAllCaches() {
        for (const [, entry] of this._nvsCache) {
            try {
                entry.bitmap.close();
            } catch {
                // ignore
            }
        }
        this._nvsCache.clear();
        this._nvsCacheSize = 0;
    }

    /** Mark all caches as expired without destroying bitmaps.
     * They will be dirty-reused and progressively re-rendered. */
    expireAllCaches() {
        this._cacheGeneration++;
    }

    getImage(src: string): HTMLImageElement | null {
        // console.log('-----------------getImage', src)
        let img = document.querySelector(`img[src="${src}"]`) as HTMLImageElement;
        return img;
    }
    nvsCache(noteViewState: NoteViewState): ImageBitmap | undefined {
        let entry = this._nvsCache.get(noteViewState);
        return entry?.bitmap;
    }

    nvsCacheGeneration(noteViewState: NoteViewState): number {
        let entry = this._nvsCache.get(noteViewState);
        return entry?.generation ?? -1;
    }

    setNvsCache(noteViewState: NoteViewState, imageBitmap: ImageBitmap) {
        if (this._nvsCache.has(noteViewState)) {
            this.deleteNvsCache(noteViewState);
        }

        this._nvsCache.set(noteViewState, { bitmap: imageBitmap, generation: this._cacheGeneration });
        let imageSize = imageBitmap.width * imageBitmap.height * 4;
        this._nvsCacheSize += imageSize;
    }
    deleteNvsCache(noteViewState: NoteViewState) {
        let entry = this._nvsCache.get(noteViewState);
        if (entry !== undefined) {
            this._nvsCache.delete(noteViewState);
            let imageSize = entry.bitmap.width * entry.bitmap.height * 4;
            this._nvsCacheSize -= imageSize;
            entry.bitmap.close();
        }
    }

    displayRect(noteVS: NoteViewState, viewport: Viewport): Rectangle {
        let rect = viewport.projectRect(noteVS.note().rect());
        return rect;
    }

    cacheRectRealSpace(noteVS: NoteViewState, viewport: Viewport): Rectangle {
        /** Returns a rect, expanded to fit the pixel grid */

        // # Drawing on the cache image needs to be
        // # done with an offset = display_rect.x() % 1 otherwise there will be
        // # visual artefats at the boundaries of adjacent notes.
        // # RIP a few more hours of tracing those.
        // 2024: add a few more hours for the DPR correction

        let nvsCacheRectReal = this.cacheRectAfterDPR(noteVS, viewport);
        // Reverse DPR correction
        const dpr = viewport.devicePixelRatio;
        let [x, y, w, h] = nvsCacheRectReal.data();
        nvsCacheRectReal = new Rectangle([x / dpr, y / dpr, w / dpr, h / dpr]);
        return viewport.unprojectRect(nvsCacheRectReal);
    }

    drawElement(context: CanvasRenderingContext2D, elementVS: ElementViewState) {
        let element = elementVS.element();
        let ViewType: ElementView<any>;
        try {
            ViewType = getElementView(element.constructor as any);
        } catch {
            log.error('Skipping drawing for element (no ViewType found)', element);
            return;
        }
        let view
        try {
            view = new ViewType(this, elementVS);
            context.save();
            view.render(context);
        } catch (e) {
            log.error('Error rendering element', element, e);
            pamet.reportEntityProblem(elementVS.element().id, e);
        } finally {
            context.restore();
        }
    }

    cacheRectAfterDPR(noteVS: NoteViewState, viewport: Viewport): Rectangle {
        const dpr = viewport.devicePixelRatio;
        const adjustedPadding = Math.round(IMAGE_CACHE_PADDING * dpr);

        const displayRect = this.displayRect(noteVS, viewport);

        // use floor to round down
        let [x, y, w, h] = displayRect.data();
        x = Math.floor(x * dpr) - adjustedPadding;
        y = Math.floor(y * dpr) - adjustedPadding;
        w = Math.floor(w * dpr) + 2 * adjustedPadding;
        h = Math.floor(h * dpr) + 2 * adjustedPadding;

        return new Rectangle([x, y, w, h]);
    }

    renderNoteView_toCache(mainCtx: CanvasRenderingContext2D, noteVS: NoteViewState, viewport: Viewport, dpr: number): boolean {
        /** Renders the noteView to the cache.
         * @returns false if the operation failed (e.g. note is too big)
         */
        // Setup the projection matrix. We'll scale to the viewport zoom level
        // and translate to top left of the the cache rectangle of the note VS
        // in real coordinates
        let cacheRectReal = this.cacheRectRealSpace(noteVS, viewport)
        let cacheRectAfterDPR = this.cacheRectAfterDPR(noteVS, viewport)

        let [w, h] = cacheRectAfterDPR.size().data();
        if (w > MAX_CACHE_IMAGE_DIM || h > MAX_CACHE_IMAGE_DIM) {
            return false;
        }
        let offscreenCanvas = new OffscreenCanvas(
            cacheRectAfterDPR.width, cacheRectAfterDPR.height);

        let ctx = offscreenCanvas.getContext('2d') as CanvasRenderingContext2D | null;
        if (!ctx) {
            log.error('Could not create offscreen canvas context');
            return false;
        }

        // Prep the projection matrix. We're drawing on a canvas with the same
        // size as the cache rect, and the drawing operations are in real space
        // The note canvasDraw expects a canvas configured with a projection matrix
        // for real space (i.e. the note will be drawn on its coordinates in real
        // space). But we want the viewport to encompass the cache rect.
        // So we'll apply the dpr correction and the viewport scaling,
        // and
        ctx.save()
        ctx.scale(dpr, dpr) // compensate for dpr adjustment in the canvas size

        ctx.scale(viewport.heightScaleFactor(), viewport.heightScaleFactor())
        ctx.translate(-cacheRectReal.x, -cacheRectReal.y)

        // Draw the note
        this.drawElement(ctx, noteVS)

        // Clear projection matrix
        ctx.restore()

        let imageBitmap = offscreenCanvas.transferToImageBitmap();
        if (imageBitmap.width !== cacheRectAfterDPR.width || imageBitmap.height !== cacheRectAfterDPR.height) {
            log.error('Image bitmap size does not match cache rect size', imageBitmap, cacheRectAfterDPR);
        } else {
        }
        this.setNvsCache(noteVS, imageBitmap);
        return true;
    }
    canvasDrawNVS_fromCache(mainCtx: CanvasRenderingContext2D, noteVS: NoteViewState, viewport: Viewport) {
        // Draw the cached image - since the case is pretty specific, and
        // we'll avoid implelmenting a web worker for now - we'll use another
        // canvas element to scale the image data and draw it on the main canvas
        // The rendering canvas will match the viewport size and projection matrix
        // We'll draw the cached image on it and then draw the source region
        // where the imageData was scaled to the main context

        // I shoud try to do it with a changing offscreen canvas size
        // For every render - set the size to the scaled cache rect size
        // (i.e. the projected size for the new viewport) and use the offscr. canvas
        // to scale the cached image data. Then draw the whole offscreen canvas
        // to the main canvas

        const imageBitmap = this.nvsCache(noteVS);
        if (imageBitmap === undefined) {
            log.error('No image bitmap for noteVS', noteVS);
            return;
        }

        // // If size matches - draw directly to save time on scaling
        // const cacheRect = this.cacheRectProjected(noteVS, viewport);
        // if (imageBitmap.width === cacheRect.width() && imageBitmap.height === cacheRect.height()) {
        //     mainCtx.save()
        //     mainCtx.resetTransform()
        //     mainCtx.drawImage(imageBitmap, cacheRect.x, cacheRect.y)
        //     mainCtx.restore()
        //     return;
        // }

        // Draw on the mainCtx
        let cacheRectReal = this.cacheRectRealSpace(noteVS, viewport)
        mainCtx.save()
        // mainCtx.imageSmoothingEnabled = false
        // mainCtx.imageSmoothingQuality = 'low'
        mainCtx.drawImage(
            imageBitmap,
            cacheRectReal.x, cacheRectReal.y, cacheRectReal.width, cacheRectReal.height
        )

        mainCtx.restore()

        // //draw a rectangle outline for debugging
        // mainCtx.save()
        // mainCtx.strokeStyle = 'green'
        // mainCtx.strokeRect(...cacheRectReal.data())
        // mainCtx.restore()
    }



    renderCurrentPage() {
        // Debounce redundant rendering
        if (this.reqeustAnimationFrameRet !== null) {
            return;
        }
        this.reqeustAnimationFrameRet = requestAnimationFrame(() => {
            this.reqeustAnimationFrameRet = null;
            try {
                this._render(this._pageVS);
            } catch (e) {
                log.error('Uncaught error in render:', e);
                pamet.lastRenderError = e instanceof Error ? e : new Error(String(e));
                pamet.renderErrorCount++;
                if (pamet.appViewState) {
                    pamet.appViewState.devErrors = true;
                }
            }
        });
    }

    _applyProjectionMatrix(viewport: Viewport, ctx: CanvasRenderingContext2D) {
        // Apply DPR correction
        let dpr = viewport.devicePixelRatio;
        ctx.scale(dpr, dpr);
        // Scale to the zoom level
        let heightScaleFactor = viewport.heightScaleFactor();
        ctx.scale(heightScaleFactor, heightScaleFactor);
        // Translate
        ctx.translate(-viewport.xReal, -viewport.yReal);
    }

    _handlePageNavigationAnimations(pageId: string, viewport: Viewport): Viewport {
        // Get all active page navigation animations for this page
        const pageNavAnimations = pamet.animationService.getByType('pageNavigation')
            .filter(animation => animation.targetId === pageId)
            .map(animation => animation as PageAnimation);

        if (pageNavAnimations.length === 0) {
            return viewport;
        }

        // For now, we only handle the first active animation
        const animation = pageNavAnimations[0];
        const currentTime = Date.now();

        // Get the interpolated viewport state
        const animatedState = getPageNavigationState(animation, currentTime);

        // Request another frame to continue the animation
        this.requestFollowupRender();

        // Create new viewport with animated parameters using existing geometry but with new center and height
        const animatedViewport = new Viewport(viewport.realBounds.data(), animatedState.viewportHeight);
        animatedViewport.setDevicePixelRatio(viewport.devicePixelRatio);
        animatedViewport.moveRealCenterTo(animatedState.viewportCenter);
        return animatedViewport;
    }

    _render(pageVS: PageViewState) {//) { //
        if (!this._context) {
            log.error('No context set for rendering');
            return;
        }
        let ctx = this._context;

        // Check for active page navigation animations and get effective viewport
        const effectiveViewport = this._handlePageNavigationAnimations(pageVS.page().id, pageVS.viewport);

        // console.log('Rendering at', state.viewport);
        // let rp = pamet.renderProfiler
        // rp.setDirectRendererInvoke(state.renderId!);
        // rp.logTimeSinceMouseMove('DirectRenderer invoked', state.renderId!);
        // rp.clear(state.renderId!);

        // Clear the canvas and fill with surface color
        ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.fillStyle = pamet.themeManager.canvasColor('surface');
        ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.resetTransform(); // may be redundant, but why not

        // Drawing without transformation
        // Draw drag selection rectangle
        if (pageVS.mode === PageMode.DragSelection && pageVS.dragSelectionRectData !== null) {
            ctx.fillStyle = dragSelectRectColor;
            ctx.fillRect(...pageVS.dragSelectionRectData);
        }

        // // draw the mouse with a red circle
        // let tmpMousePos = pamet.appViewState.mouseState.position;
        // if (tmpMousePos) {
        //     ctx.save();
        //     ctx.fillStyle = 'red';
        //     ctx.beginPath();
        //     ctx.arc(tmpMousePos.x, tmpMousePos.y, 5, 0, 2 * Math.PI);
        //     ctx.fill();
        //     ctx.restore();
        // }

        // Draw elements
        let drawStats = this._drawElements(pageVS, ctx, effectiveViewport);
        // Draw stats
        let pixelSpaceRect = pageVS.viewport.projectRect(pageVS.viewport.realBounds);
        ctx.save()
        ctx.resetTransform()
        ctx.fillStyle = 'black';
        ctx.font = '15px sans-serif';
        let xStats = 10;
        let yStats = pixelSpaceRect.height - 10;

        ctx.fillText(`Render stats | total: ${drawStats.total} | reused: ${drawStats.reused} | reusedDirty: ${drawStats.reusedDirty} | deNovoRedraw: ${drawStats.deNovoRedraw} | deNovoClean: ${drawStats.deNovoClean} | pattern: ${drawStats.pattern} | direct: ${drawStats.direct} | render_time: ${drawStats.render_time.toFixed(2)} ms`, xStats, yStats);
        ctx.restore()

        // Draw stuff in real space
        // Setup the projection matrix
        ctx.save()
        this._applyProjectionMatrix(effectiveViewport, ctx);

        // // Draw test rect
        // ctx.fillStyle = 'red';
        // ctx.fillRect(0, 0, 100, 100);

        // Draw viewport boundaries (for debugging)
        if (pamet.debugPaintOperations) {
            ctx.strokeStyle = 'black';
            ctx.lineWidth = 1;
            ctx.strokeRect(...pageVS.viewport.realBounds.data());
        }

        // Draw concentric circles for spatial awareness when zoomed out
        if (pageVS.viewportHeight > MAX_HEIGHT_SCALE * 0.9) {
            ctx.save();
            let heightScaleFactor = pageVS.viewport.heightScaleFactor()
            ctx.lineWidth = 1 / heightScaleFactor;

            const baseRadius = PROPOSED_MAX_PAGE_WIDTH / 2;
            const viewport = pageVS.viewport;
            let viewportStrayDistance = viewport.realBounds.center().distanceTo(new Point2D([0, 0]));
            let realWidth = viewport.realBounds.width;
            viewportStrayDistance += realWidth
            viewportStrayDistance = Math.max(viewportStrayDistance, realWidth * 1000);
            // From max-width/2 add a circle with radius+=max-width/2 for
            // so that it seems they dont end. but with a reasonable x1000 circle bound
            for (let radius = baseRadius; radius < viewportStrayDistance; radius += baseRadius) {
                // Fade larger circles to lighter colors
                const t = Math.log(radius / baseRadius) / Math.log(27);
                const gray = Math.round(221 + t * (245 - 221)); // #dd to #f5

                ctx.strokeStyle = `rgb(${gray}, ${gray}, ${gray})`;
                ctx.beginPath();
                ctx.arc(0, 0, radius, 0, 2 * Math.PI);
                ctx.stroke();
            }

            ctx.restore();
        }
        // Draw selection overlays
        // If drag selection is active - add drag selected children to the selection
        if (pageVS.mode === PageMode.DragSelection) {
            for (const childVS of pageVS.dragSelectedElementsVS) {
                this._drawSelectionOverlay(ctx, childVS);
            }
        }

        // Draw regular selection overlays
        for (const childVS of pageVS.selectedElementsVS) {
            this._drawSelectionOverlay(ctx, childVS);
        }

        // Draw resize circle outline on hover (when idle)
        const mousePos = pamet.appViewState.mouseState.position;
        if (pageVS.hoveredResizeNoteVS) {
            let note = pageVS.hoveredResizeNoteVS.note();
            let bottomRight = note.rect().bottomRight();
            ctx.strokeStyle = pamet.themeManager.canvasColor(note.style.color_role);
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.arc(bottomRight.x, bottomRight.y, RESIZE_CIRCLE_RADIUS, 0, 2 * Math.PI);
            ctx.stroke();
            ctx.closePath();
        }

        // Draw anchor suggestions (when creating an arrow) and new arrow
        if (pageVS.mode === PageMode.CreateArrow && mousePos) {
            // Draw anchor suggestions
            let realMousePos = pageVS.viewport.unprojectPoint(mousePos);
            let anchorSuggestion = pageVS.noteAnchorSuggestionAt(realMousePos);
            if (anchorSuggestion.onAnchor || anchorSuggestion.onNote) {
                let note = anchorSuggestion.noteViewState.note();

                for (let anchorType of
                    [ArrowAnchorOnNoteType.mid_left, ArrowAnchorOnNoteType.top_mid,
                    ArrowAnchorOnNoteType.mid_right, ArrowAnchorOnNoteType.bottom_mid]) {
                    let anchorPosition = arrowAnchorPosition(note, anchorType as ArrowAnchorOnNoteType);

                    // Draw the circle
                    ctx.strokeStyle = pamet.themeManager.canvasColor(note.style.color_role);
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    ctx.arc(anchorPosition.x, anchorPosition.y, ARROW_ANCHOR_ON_NOTE_SUGGEST_RADIUS, 0, 2 * Math.PI);
                    ctx.stroke();
                    ctx.closePath();
                }
            }

            // Draw the currently created arrow
            if (pageVS.newArrowViewState !== null) {
                // Head should be null, and we want to set it to the mouse pos
                let arrow = pageVS.newArrowViewState.arrow()
                arrow.setHead(realMousePos, null, ArrowAnchorOnNoteType.none);
                let newArrowVS = new ArrowViewState(
                    arrow, pageVS)
                let view = new ArrowCanvasView(this, newArrowVS);
                try {
                    ctx.save();
                    view.render(ctx);
                } catch (e) {
                    log.error('Error rendering new arrow', e);
                    pamet.reportEntityProblem(newArrowVS.element().id, e);
                } finally {
                    ctx.restore();
                }
            }
        } else if (pageVS.mode === PageMode.NoteResize || pageVS.mode === PageMode.MoveElements) {
            // Draw note alignment lines
            for (let elementVS of pageVS.selectedElementsVS) {
                if (elementVS instanceof NoteViewState) {
                    // Draw four lines that extend all rect sides with ALIGNM
                    let note = elementVS.note();
                    let rect = note.rect();
                    let leftLine = [
                        rect.x, rect.y - ALIGNMENT_LINE_LENGTH,
                        rect.x, rect.bottom() + ALIGNMENT_LINE_LENGTH,
                    ];
                    let rightLine = [
                        rect.right(), rect.y - ALIGNMENT_LINE_LENGTH,
                        rect.right(), rect.bottom() + ALIGNMENT_LINE_LENGTH,
                    ];
                    let topLine = [
                        rect.x - ALIGNMENT_LINE_LENGTH, rect.y,
                        rect.right() + ALIGNMENT_LINE_LENGTH, rect.y,
                    ];
                    let bottomLine = [
                        rect.x - ALIGNMENT_LINE_LENGTH, rect.bottom(),
                        rect.right() + ALIGNMENT_LINE_LENGTH, rect.bottom(),
                    ];
                    ctx.strokeStyle = pamet.themeManager.canvasColor(note.style.color_role);
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    ctx.moveTo(leftLine[0], leftLine[1]);
                    ctx.lineTo(leftLine[2], leftLine[3]);
                    ctx.moveTo(rightLine[0], rightLine[1]);
                    ctx.lineTo(rightLine[2], rightLine[3]);
                    ctx.moveTo(topLine[0], topLine[1]);
                    ctx.lineTo(topLine[2], topLine[3]);
                    ctx.moveTo(bottomLine[0], bottomLine[1]);
                    ctx.lineTo(bottomLine[2], bottomLine[3]);
                    ctx.stroke();
                    ctx.closePath();
                }
            }
        }

        // When a single arrow is selected - draw the control points for editing it
        let editableArrowVS = pageVS.arrowVS_withVisibleControlPoints();
        if (editableArrowVS !== null) {
            // Display control points and suggested control points
            let arrow = editableArrowVS.arrow();

            ctx.strokeStyle = pamet.themeManager.canvasColor(arrow.colorRole);
            ctx.lineWidth = 1;

            // Display control points
            for (let cpIndex of arrow.controlPointIndices()) {
                let cp = editableArrowVS.controlPointPosition(cpIndex);
                ctx.beginPath();
                ctx.arc(cp.x, cp.y, ARROW_CONTROL_POINT_RADIUS, 0, 2 * Math.PI);
                ctx.stroke();
                ctx.closePath();
            }
            // Display potential control points
            for (let cpIndex of arrow.potentialControlPointIndices()) {
                let cp = editableArrowVS.controlPointPosition(cpIndex);
                ctx.beginPath();
                ctx.arc(cp.x, cp.y, ARROW_POTENTIAL_CONTROL_POINT_RADIUS, 0, 2 * Math.PI);
                ctx.stroke();
                ctx.closePath();
            }
        }

        // Draw clipboard paste preview outlines (when Ctrl is held)
        if (pageVS.showClipboardPreview) {
            const clipboard = pamet.appViewState.clipboard;
            const mousePos = pamet.appViewState.mouseState.position;
            const relativeTo = mousePos
                ? pageVS.viewport.unprojectPoint(mousePos)
                : pageVS.viewport.realCenter();
            const pasteOffset = snapVectorToGrid(relativeTo);

            ctx.save();
            ctx.globalAlpha = 0.6;
            for (const entity of clipboard) {
                if (entity instanceof Note) {
                    const rect = entity.rect();
                    const x = pasteOffset.x + rect.x;
                    const y = pasteOffset.y + rect.y;
                    ctx.strokeStyle = pamet.themeManager.canvasColor(entity.style.color_role);
                    ctx.lineWidth = NOTE_BORDER_WIDTH;
                    ctx.strokeRect(
                        x + NOTE_BORDER_WIDTH / 2,
                        y + NOTE_BORDER_WIDTH / 2,
                        rect.width - NOTE_BORDER_WIDTH,
                        rect.height - NOTE_BORDER_WIDTH
                    );
                }
            }
            ctx.restore();
        }

        // Draw note date/time labels when zoomed in very close
        const heightScale = effectiveViewport.heightScaleFactor();
        if (heightScale >= NOTE_DATETIME_MIN_SCALE) {
            ctx.save();
            ctx.fillStyle = pamet.themeManager.canvasColor('onSurface');
            ctx.globalAlpha = 0.7;
            ctx.textBaseline = 'top';

            const viewBounds = effectiveViewport.realBounds;
            for (const childVS of pageVS.noteViewStatesById.values()) {
                const note = childVS.note();
                const rect = note.rect();
                if (!rect.intersects(viewBounds)) continue;

                const created = note.created;
                const modified = note.modified;
                if (!created && !modified) continue;

                // Font size scales with note (proportional to note height)
                const fontSize = rect.height * 0.06;
                ctx.font = `${fontSize}px sans-serif`;

                const x = rect.x + fontSize * 0.3;
                const y = rect.y - fontSize * 2.4;

                if (created) {
                    ctx.fillText(`Created: ${created.replace('T', ' ').slice(0, 19)}`, x, y);
                }
                if (modified) {
                    ctx.fillText(`Modified: ${modified.replace('T', ' ').slice(0, 19)}`, x, y + fontSize * 1.2);
                }
            }
            ctx.restore();
        }

        ctx.restore()
    }

    _drawElements(state: PageViewState, ctx: CanvasRenderingContext2D, viewport: Viewport) {
        ctx.save()
        this._applyProjectionMatrix(viewport, ctx);

        //Debug: time the rendering
        let paintStartT = performance.now();

        const noTimeLeft = () => {
            let currentT = performance.now();
            let elapsedT = currentT - paintStartT;
            return elapsedT > MAX_RENDER_TIME * 1000;
        }

        // Draw notes
        let viewportRect = viewport.realBounds

        let drawStats: ElementDrawStats = {
            total: 0,
            reused: 0,
            reusedDirty: 0,
            deNovoRedraw: 0,
            deNovoClean: 0,
            deNovoAll: 0,
            direct: 0,
            pattern: 0,
            render_time: 0
        }

        // Plan the drawing
        let withCorrectCache = new Set<NoteViewState>(); // Render all with correct cache
        let withExpiredCache = new Set<NoteViewState>(); // Render all with correct cache
        let withNoCache = new Set<NoteViewState>(); // nvs in the viewport without cache
        for (const noteVS of state.noteViewStatesById.values()) {
            // Skip if the note is outside the viewport
            if (!viewportRect.intersects(new Rectangle(noteVS._elementData.geometry))) {
                continue;
            }

            drawStats.total++;

            // Get cache
            let imageBitmap = this.nvsCache(noteVS);
            let cachePresent: boolean;
            let sizeMatches: boolean;
            let generationMatches: boolean;

            // Prep flags
            const cacheRectAfterDPR = this.cacheRectAfterDPR(noteVS, viewport);
            if (imageBitmap !== undefined) {
                cachePresent = true;
                sizeMatches = imageBitmap.width === cacheRectAfterDPR.width && imageBitmap.height === cacheRectAfterDPR.height;
                generationMatches = this.nvsCacheGeneration(noteVS) === this._cacheGeneration;
            } else {
                cachePresent = false;
                sizeMatches = false;
                generationMatches = false;
            }

            // Plan painting
            if (cachePresent) {
                if (sizeMatches && generationMatches) {
                    withCorrectCache.add(noteVS);
                } else {
                    withExpiredCache.add(noteVS);
                }
            } else { // (no cache)
                withNoCache.add(noteVS);
            }
        }

        // Draw notes with correct cache
        for (const noteVS of withCorrectCache) {
            this.canvasDrawNVS_fromCache(ctx, noteVS, viewport);
            drawStats.reused++;
        }

        // Update the cache while there is time left or for minimum 2 notes
        // Render notes with no cache (with priority)
        let dpr = viewport.devicePixelRatio;
        for (const noteVS of withNoCache) {
            if (noTimeLeft() && drawStats.deNovoAll >= MINIMUM_DENOVO_RENDERED_NOTES_PER_FRAME) {
                renderPattern(ctx, noteVS);
                drawStats.pattern++;
                continue;
            }
            let successful = this.renderNoteView_toCache(ctx, noteVS, viewport, dpr);
            if (successful) {
                this.canvasDrawNVS_fromCache(ctx, noteVS, viewport);
                drawStats.deNovoAll++;
                drawStats.deNovoClean++;
            } else {
                this.drawElement(ctx, noteVS)
                drawStats.direct++;
            }
        }
        // Update those with expired cache or draw them if no time is left
        for (const noteVS of withExpiredCache) {
            if (noTimeLeft() && drawStats.deNovoAll >= 2) {
                this.canvasDrawNVS_fromCache(ctx, noteVS, viewport);
                drawStats.reusedDirty++;
                continue;
            }
            let successful = this.renderNoteView_toCache(ctx, noteVS, viewport, dpr);
            if (successful) {
                this.canvasDrawNVS_fromCache(ctx, noteVS, viewport);
                drawStats.deNovoAll++;
                drawStats.deNovoRedraw++;
            } else {
                this.drawElement(ctx, noteVS)
                drawStats.direct++;
            }
        }


        // Draw arrows
        for (const arrowVS of state.arrowViewStatesById.values()) {
            // Skip if the arrow is outside the viewport | does not really speed up anything
            // if (!arrowVS.intersectsRect(viewportRect)) {
            //     continue;
            // }
            // arrowVS.canvasDraw(ctx);
            try {
                let view = new ArrowCanvasView(this, arrowVS);
                view.render(ctx);
            } catch (e) {
                pamet.reportEntityProblem(arrowVS.element().id, e);
            }
        }

        // Restore the projection matrix
        ctx.restore()

        // Debug: time the rendering
        let end = performance.now();
        let duration = end - paintStartT;
        drawStats.render_time = duration;
        // console.log(`Rendering took ${duration} ms`)

        // Call the next render if some notes have not been fully rendered
        if (drawStats.deNovoAll > 0 || drawStats.pattern > 0) {
            this.requestFollowupRender();
        } else {
            this._followupRenderSteps = 0;
        }
        return drawStats;
    }

    _drawSelectionOverlay(ctx: CanvasRenderingContext2D, childVS: ElementViewState) {
        // Expects the ctx to be in the real space
        if (childVS instanceof NoteViewState) {
            let note = childVS.note();
            let rect = note.rect();
            // Render the note selection overlay as a border
            let selectionBorderWidth = AGU;
            ctx.strokeStyle = selectionColor;
            ctx.lineWidth = selectionBorderWidth;
            ctx.strokeRect(
                rect.x + selectionBorderWidth / 2,
                rect.y + selectionBorderWidth / 2,
                rect.width - selectionBorderWidth,
                rect.height - selectionBorderWidth
            );
            // Draw the resize circles
            ctx.fillStyle = pamet.themeManager.canvasColor(note.style.background_color_role);
            let bottomRight = rect.bottomRight();
            ctx.beginPath();
            ctx.arc(bottomRight.x, bottomRight.y, RESIZE_CIRCLE_RADIUS, 0, 2 * Math.PI);
            ctx.fill();
            ctx.closePath();

        } else if (childVS instanceof ArrowViewState) {
            // Render the arrow selection overlay
            let arrowView = new ArrowCanvasView(this, childVS);
            try {
                ctx.save();
                arrowView.renderSelectionOverlay(ctx);
            } catch (e) {
                pamet.reportEntityProblem(childVS.element().id, e);
            } finally {
                ctx.restore();
            }
        }
    }


    requestFollowupRender() {
        this._followupRenderSteps++;

        // Prevent infinite loop
        if (this._followupRenderSteps > 10000) {
            log.error('Followup render steps exceeded 10000. Interrupting');
            this._followupRenderSteps = 0;
            return;
        }
        this.renderCurrentPage();
    }
}


// a decorator for
