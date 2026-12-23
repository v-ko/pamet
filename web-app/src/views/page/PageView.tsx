import { useState, useEffect, useRef, useMemo } from 'react';
import { observer } from 'mobx-react-lite';

import { PametTabIndex } from "@/app/constants";
import { Point2D } from 'sivkit/primitives/Point2D';
import { PageMode, PageViewState } from "@/views/page/PageViewState";
import { getLogger } from 'sivkit/logging';
import React from 'react';
import "@/views/page/PageView.css";

import { createNoteWithImageFromBlob } from '@/procedures/page';
import {
  canAnyExtensionAcceptFile,
  dispatchExtensionFileDrop,
} from '@/extensions/registry';
import { MouseState } from '@/views/AppViewState';
import { NoteVirtualComponent } from '../note/NoteVirtualComponent';
import { PageController } from '@/views/page/PageController';
import Menu, { MenuItem } from '@/views/menu/Menu';
import { pamet } from '@/app/facade';
import { ArrowVirtualComponent } from '@/views/arrow/ArrowVirtualComponent';


export let log = getLogger('Page.tsx')


export const PageView = observer(({ state, mouseState }: { state: PageViewState, mouseState: MouseState }) => {
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [isDropAllowed, setIsDropAllowed] = useState(false);


  const superContainerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // Controller instance tied to current PageViewState
  type CtxMenuState = { x: number, y: number, items: MenuItem[] } | null;
  const [contextMenu, setContextMenu] = useState<CtxMenuState>(null);

  const controller = useMemo(
    () => new PageController(state, mouseState, superContainerRef, setContextMenu),
    [state]
  );

  // Define effects

  // Focus the canvas when the component mounts
  useEffect(() => {
    if (!superContainerRef.current) {
      log.error('superContainerRef is null')
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) {
      log.error('canvasRef is null');
      return;
    }

    superContainerRef.current.focus()
    controller.bindEvents(canvas);

    return () => {
      controller.unbindEvents();
    }
  }, [controller]);



  const handleDragEnter = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (state.isReplay) {
      setIsDraggingOver(false);
      setIsDropAllowed(false);
      return;
    }
    setIsDraggingOver(true);

    // Check if the dragged items are files and if they are of a supported type.
    // Browsers often report empty or generic MIME types for `.drawio` at dragenter,
    // so accept those tentatively and validate filenames at drop time.
    const items = event.dataTransfer.items;
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (
          item.kind === 'file' &&
          (item.type.startsWith('image/') ||
            item.type === '' ||
            item.type === 'application/octet-stream' ||
            item.type === 'application/xml' ||
            item.type === 'text/xml')
        ) {
          setIsDropAllowed(true);
          return;
        }
      }
    }
    setIsDropAllowed(false);
  };

  const handleDragLeave = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDraggingOver(false);
    setIsDropAllowed(false);
  };

  const handleDragOver = (event: React.DragEvent) => {
    event.preventDefault(); // This is necessary to allow dropping
  };

  const handleDrop = async (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDraggingOver(false);

    if (state.isReplay) {
      setIsDropAllowed(false);
      return;
    }

    const files = event.dataTransfer.files;
    if (files && files.length > 0) {
      let position = state.viewport.unprojectPoint(new Point2D([event.clientX, event.clientY]));
      const droppedFiles = Array.from(files);

      for (const file of droppedFiles) {
        try {
          if (canAnyExtensionAcceptFile(file)) {
            const nextPos = await dispatchExtensionFileDrop(file, state.page().id, position);
            if (nextPos !== null) {
              position = nextPos;
            }
          } else if (file.type.startsWith('image/')) {
            position = await createNoteWithImageFromBlob(state.page().id, position, file);
          }
        } catch (error) {
          log.error('Error creating note from dropped file:', error);
        }
      }
    }
    setIsDropAllowed(false);
  };


  // Rendering related

  // let rp = pamet.renderProfiler;
  // rp.setReactRender(state.renderId!);
  // rp.logTimeSinceMouseMove('React render', state.renderId!)

  const noteViewStates = Array.from(state.noteViewStatesById.values());
  const arrowViewStates = Array.from(state.arrowViewStatesById.values());

  return (
    <>
    <main
      className='page-view'  // index.css
      // Set cursor to cross if we're in arrow creation mode
      style={{ cursor: state.mode === PageMode.CreateArrow ? 'crosshair' : 'default' }}
      ref={superContainerRef}
      tabIndex={PametTabIndex.Page}  // To make the page focusable
      autoFocus={true}
      // onWheel={handleWheel} << this is added with useEffect in order to use passve: false
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {/* Mock components to register mobx reactions for cache invalidation and arrow updates */}
      {noteViewStates.map(nvs =>
        <NoteVirtualComponent
          key={nvs._elementData.id}
          noteViewState={nvs}
          controller={controller}
        />)
      }
      {arrowViewStates.map(avs =>
        <ArrowVirtualComponent
          key={avs._elementData.id}
          arrowViewState={avs}
          controller={controller}
        />)
      }
      {isDraggingOver &&
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            height: '100%',
            backgroundColor: isDropAllowed ? 'rgba(0, 255, 0, 0.1)' : 'rgba(255, 0, 0, 0.1)',
            zIndex: 10000,
            pointerEvents: 'none' // Make sure it doesn't interfere with drop events
          }}
        />
      }

      {/* Old pamet-canvas element rendering */}
      {/* <CanvasReactComponent state={state} /> */}

      {state.isReplay && (
        <div
          className="history-overlay-badge"
          onClick={() => {
            pamet.appViewState.deselectHistoryItem();
          }}
        >
          History ✕
        </div>
      )}

      {/* Canvas to do the direct rendering on */}
      <canvas
        id="render-canvas"
        style={{
          position: 'fixed',
          left: `0vw`,
          top: `0vh`,
          width: `100vw`,
          height: `100vh`,
          pointerEvents: 'none',
          zIndex: 'var(--z-render-canvas)',
        }}
        ref={canvasRef}
      />

    </main>
      {contextMenu && (
        <Menu
          items={contextMenu.items}
          x={contextMenu.x}
          y={contextMenu.y}
          variant='context'
          onDismiss={() => setContextMenu(null)}
        />
      )}
    </>
  );
});
