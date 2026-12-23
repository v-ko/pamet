import { entityType, getEntityId } from "sivkit/model/Entity";
import { currentTime, timestamp } from "sivkit/util/base";
import { Note, NoteData } from "@/model/Note";
import {
    DEFAULT_BACKGROUND_COLOR_ROLE,
    DEFAULT_TEXT_COLOR_ROLE,
} from "@/app/constants";

export const DEFAULT_DRAWIO_NOTE_WIDTH = 400;
export const DEFAULT_DRAWIO_NOTE_HEIGHT = 300;

/**
 * Standalone content schema for DrawioNote.
 * `path` and `hash` stay nested inside `content` so they never collide with
 * top-level `Page.path` uniqueness indexes.
 */
export interface DrawioContent {
    path: string;
    hash: string;
    text?: string;
}

export interface DrawioNoteData extends NoteData {
    content: DrawioContent;
}

@entityType('DrawioNote')
export class DrawioNote extends Note {
    declare _data: DrawioNoteData;

    static createNew(
        props: Partial<DrawioNoteData> & { pageId: string; content: DrawioContent }
    ): DrawioNote {
        const { pageId, content, ...overrides } = props;
        const now = timestamp(currentTime());
        const data: DrawioNoteData = {
            id: getEntityId(),
            parent_id: pageId,
            content,
            geometry: [0, 0, DEFAULT_DRAWIO_NOTE_WIDTH, DEFAULT_DRAWIO_NOTE_HEIGHT],
            style: {
                background_color_role: DEFAULT_BACKGROUND_COLOR_ROLE,
                color_role: DEFAULT_TEXT_COLOR_ROLE,
            },
            created: now,
            modified: now,
            metadata: {},
        };
        return new DrawioNote(Object.assign(data, overrides));
    }

    get content(): DrawioContent {
        return this._data.content;
    }

    get diagramPath(): string {
        return this._data.content.path ?? '';
    }

    set diagramPath(value: string) {
        this._data.content.path = value;
    }

    get diagramHash(): string {
        return this._data.content.hash ?? '';
    }

    set diagramHash(value: string) {
        this._data.content.hash = value;
    }
}
