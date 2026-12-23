import { dumpToDict, loadFromDict } from "sivkit/model/Entity";
import { Point2D } from "sivkit/primitives/Point2D";
import { Rectangle } from "sivkit/primitives/Rectangle";
import { registerModelEntities } from "@/app/entityRegistrationHack";
import { pamet } from "@/app/facade";
import { AppViewState } from "@/views/AppViewState";
import { pageActions } from "@/actions/page";
import { minimalNonelidedSize } from "@/views/note/note-dependent-utils";
import { DrawioNote, DEFAULT_DRAWIO_NOTE_WIDTH, DEFAULT_DRAWIO_NOTE_HEIGHT } from "@/extensions/drawio/DrawioNote";
import { sanitizeDrawioSvg, computeContentHashHex } from "@/extensions/drawio/svgSanitizer";
import { DrawioRenderService } from "@/extensions/drawio/DrawioRenderService";
import { addDrawioFileUnique, diagramCaptionFromPath, isDrawioFilename } from "@/extensions/drawio/drawioProcedures";
import { drawioExtension } from "@/extensions/drawio";
import {
    _resetExtensionsForTest,
    canAnyExtensionAcceptFile,
    collectExtensionContextMenuItems,
    dispatchNoteDoubleClick,
    dispatchNoteEdit,
    registerExtension,
} from "@/extensions/registry";

beforeAll(() => {
    registerModelEntities();
    pamet.setAppViewState(new AppViewState({ userId: "test-user" }));
});

beforeEach(() => {
    _resetExtensionsForTest();
});

describe("DrawioNote model & sizing", () => {
    it("round-trips via sivkit entity serialization without top-level path", () => {
        const note = DrawioNote.createNew({
            pageId: "page0001",
            content: { path: "diagrams/arch.drawio", hash: "a".repeat(32), text: "arch" },
        });
        const dumped = dumpToDict(note) as unknown as Record<string, unknown>;
        expect(dumped.type_name).toBe("DrawioNote");
        expect("path" in dumped).toBe(false);

        const restored = loadFromDict(dumped as any) as DrawioNote;
        expect(restored).toBeInstanceOf(DrawioNote);
        expect(restored.diagramPath).toBe("diagrams/arch.drawio");
        expect(restored.diagramHash).toBe("a".repeat(32));
        expect(restored.text).toBe("arch");
    });

    it("preserves diagram size in minimalNonelidedSize", () => {
        const note = DrawioNote.createNew({
            pageId: "page0001",
            content: { path: "diagrams/arch.drawio", hash: "a".repeat(32), text: "tiny" },
        });
        note.setRect(new Rectangle([0, 0, 520, 360]));
        const sz = minimalNonelidedSize(note);
        expect(sz.x).toBe(520);
        expect(sz.y).toBe(360);
    });
});

describe("sanitizeDrawioSvg", () => {
    it("strips scripts, event handlers, and external URLs while keeping internal refs", () => {
        const hostile = `
            <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="50">
                <defs><linearGradient id="g1"/></defs>
                <script>alert(1)</script>
                <iframe src="https://evil.example"/>
                <style>@import url("https://evil.example/a.css"); .a { fill: url(#g1); background: url(https://evil.example/bg.png); }</style>
                <rect x="0" y="0" width="100" height="50" fill="url(#g1)" onclick="evil()" style="background:url('http://evil.example/x.png')"/>
                <a href="javascript:alert(2)"><text>Hi</text></a>
                <image xlink:href="https://evil.example/tracker.png" width="10" height="10"/>
                <image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"/>
            </svg>
        `;
        const cleaned = sanitizeDrawioSvg(hostile);
        expect(cleaned).not.toContain("<script");
        expect(cleaned).not.toContain("<iframe");
        expect(cleaned).not.toContain("onclick");
        expect(cleaned).not.toContain("javascript:");
        expect(cleaned).not.toContain("evil.example");
        expect(cleaned).not.toContain("@import");
        expect(cleaned).toContain("url(#g1)");
        expect(cleaned).toContain("data:image/png;base64,iVBORw0KGgo=");
    });
});

describe("Extension registry & edit guards", () => {
    it("dispatches draw.io menu items, file drops, and prevents generic NoteEditView", () => {
        const alertSpy = jest.spyOn(window, "alert").mockImplementation(() => {});
        const note = DrawioNote.createNew({
            pageId: "page0001",
            content: { path: "diagrams/arch.drawio", hash: "a".repeat(32), text: "arch" },
        });
        const fakePageVS: any = {
            isReplay: false,
            noteEditWindowState: null,
            viewport: { projectPoint: () => new Point2D([0, 0]) },
        };

        // Even with NO extensions registered, startEditingNote refuses DrawioNote
        pageActions.startEditingNote(fakePageVS, note);
        expect(fakePageVS.noteEditWindowState).toBeNull();

        // Register extension (idempotent)
        registerExtension(drawioExtension);
        registerExtension(drawioExtension);

        const noteItems = collectExtensionContextMenuItems({
            pageVS: fakePageVS,
            realPos: new Point2D([0, 0]),
            noteUnderMouse: note,
        });
        expect(noteItems.map((i) => i.label)).toEqual(["Open in Draw.io"]);

        const canvasItems = collectExtensionContextMenuItems({
            pageVS: fakePageVS,
            realPos: new Point2D([0, 0]),
            noteUnderMouse: null,
        });
        expect(canvasItems.map((i) => i.label)).toEqual(["New Draw.io Diagram"]);

        // Replay mode suppresses menu items
        const replayItems = collectExtensionContextMenuItems({
            pageVS: { ...fakePageVS, isReplay: true },
            realPos: new Point2D([0, 0]),
            noteUnderMouse: null,
        });
        expect(replayItems).toEqual([]);

        // Edit & double-click dispatch return true for DrawioNote
        expect(dispatchNoteEdit(note, fakePageVS)).toBe(true);
        expect(dispatchNoteDoubleClick(note, fakePageVS)).toBe(true);

        // File drop acceptance
        expect(isDrawioFilename("Arch.DRAWIO")).toBe(true);
        expect(isDrawioFilename("notes.md")).toBe(false);
        expect(diagramCaptionFromPath("diagrams/my-arch.drawio")).toBe("my-arch");
        expect(canAnyExtensionAcceptFile(new File(["<mxfile/>"], "test.drawio"))).toBe(true);
        expect(canAnyExtensionAcceptFile(new File(["hi"], "photo.png"))).toBe(false);

        alertSpy.mockRestore();
    });
});

describe("addDrawioFileUnique", () => {
    it("retries on 409 conflict with numbered suffixes and avoids existing store paths", async () => {
        const prevProjectId = pamet.appViewState.currentProjectId;
        pamet.appViewState.currentProjectId = "proj-unique";
        const calls: string[] = [];
        const addSpy = jest.spyOn(pamet, "addFile").mockImplementation(async (_blob, path) => {
            calls.push(path);
            if (calls.length === 1) {
                throw new Error("HTTP 409: A file is already at " + path);
            }
            return { path, hash: "b".repeat(32) };
        });

        const res = await addDrawioFileUnique(new Blob(["<mxfile/>"]), "My Diagram");
        expect(calls).toEqual(["diagrams/My-Diagram.drawio", "diagrams/My-Diagram-2.drawio"]);
        expect(res.path).toBe("diagrams/My-Diagram-2.drawio");
        expect(res.hash).toBe("b".repeat(32));
        addSpy.mockRestore();
        pamet.appViewState.currentProjectId = prevProjectId;
    });
});

describe("DrawioRenderService", () => {
    it("deduplicates concurrent renders, notifies all subscribers, and guards replay hash mismatch", async () => {
        const xmlBytes = new TextEncoder().encode("<mxfile/>");
        const realHash = (await computeContentHashHex(xmlBytes)) || "c".repeat(32);

        const convertMock = jest.fn(async () => ({
            svg: `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100"/></svg>`,
            width: 200,
            height: 100,
        }));
        const decodeMock = jest.fn(async (_svg: string, w: number, h: number) => {
            return { naturalWidth: w, naturalHeight: h } as unknown as HTMLImageElement;
        });
        const fetchMock = jest.fn(async () => {
            return { arrayBuffer: async () => xmlBytes.buffer.slice(0) } as unknown as Blob;
        });

        const prevProjectId = pamet.appViewState.currentProjectId;
        pamet.appViewState.currentProjectId = "proj-test";

        const service = new DrawioRenderService({
            fetchBlob: fetchMock,
            convertXml: convertMock,
            decodeSvg: decodeMock,
        });

        const renderer1: any = { deleteNvsCache: jest.fn(), renderCurrentPage: jest.fn() };
        const renderer2: any = { deleteNvsCache: jest.fn(), renderCurrentPage: jest.fn() };
        const nvs1: any = { pageViewState: { isReplay: false } };
        const nvs2: any = { pageViewState: { isReplay: false } };

        const note = DrawioNote.createNew({
            pageId: "page0001",
            content: { path: "diagrams/a.drawio", hash: realHash, text: "a" },
        });

        const e1 = service.getOrRequest(note, "light", nvs1, renderer1);
        const e2 = service.getOrRequest(note, "light", nvs2, renderer2);
        expect(e1.status).toBe("pending");
        expect(e2.status).toBe("pending");

        // Wait for async render pipeline to settle
        await new Promise((r) => setTimeout(r, 30));

        expect(convertMock).toHaveBeenCalledTimes(1);
        expect(renderer1.deleteNvsCache).toHaveBeenCalledWith(nvs1);
        expect(renderer2.deleteNvsCache).toHaveBeenCalledWith(nvs2);

        const ready = service.getOrRequest(note, "light", nvs1, renderer1);
        expect(ready.status).toBe("ready");
        expect(ready.width).toBe(200);
        expect(ready.height).toBe(100);

        // Replay mode with mismatched hash does NOT invoke converter
        if (await computeContentHashHex(xmlBytes)) {
            const oldNote = DrawioNote.createNew({
                pageId: "page0001",
                content: { path: "diagrams/a.drawio", hash: "0".repeat(32), text: "old" },
            });
            const replayNvs: any = { pageViewState: { isReplay: true } };
            service.getOrRequest(oldNote, "light", replayNvs, renderer1);
            await new Promise((r) => setTimeout(r, 30));
            const replayEntry = service.getOrRequest(oldNote, "light", replayNvs, renderer1);
            expect(replayEntry.status).toBe("replay-unavailable");
            expect(convertMock).toHaveBeenCalledTimes(1);
        }

        service.dispose();
        pamet.appViewState.currentProjectId = prevProjectId;
    });

    it("returns missing status when file fetch fails", async () => {
        const prevProjectId = pamet.appViewState.currentProjectId;
        pamet.appViewState.currentProjectId = "proj-test";
        const service = new DrawioRenderService({
            fetchBlob: async () => {
                throw new Error("404 File not found");
            },
        });
        const renderer: any = { deleteNvsCache: jest.fn(), renderCurrentPage: jest.fn() };
        const nvs: any = { pageViewState: { isReplay: false } };
        const note = DrawioNote.createNew({
            pageId: "page0001",
            content: { path: "diagrams/gone.drawio", hash: "d".repeat(32), text: "gone" },
        });

        service.getOrRequest(note, "light", nvs, renderer);
        await new Promise((r) => setTimeout(r, 30));
        expect(service.getOrRequest(note, "light", nvs, renderer).status).toBe("missing");

        service.dispose();
        pamet.appViewState.currentProjectId = prevProjectId;
    });

    it("isolates live mismatched fallback from replay, scopes failures per project, and recovers after cooldown", async () => {
        const prevProjectId = pamet.appViewState.currentProjectId;
        const xmlBytes = new TextEncoder().encode("<mxfile/>");
        let missingInProjA = true;

        const convertMock = jest.fn(async () => ({
            svg: `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80"/></svg>`,
            width: 120,
            height: 80,
        }));
        const decodeMock = jest.fn(async (_svg: string, w: number, h: number) => {
            return { naturalWidth: w, naturalHeight: h } as unknown as HTMLImageElement;
        });
        const fetchMock = jest.fn(async (projectId: string) => {
            if (projectId === "proj-A" && missingInProjA) {
                throw new Error("404 File not found");
            }
            return { arrayBuffer: async () => xmlBytes.buffer.slice(0) } as unknown as Blob;
        });

        const service = new DrawioRenderService({
            fetchBlob: fetchMock,
            convertXml: convertMock,
            decodeSvg: decodeMock,
            negativeCooldownMs: 25,
        });

        const renderer: any = { deleteNvsCache: jest.fn(), renderCurrentPage: jest.fn() };
        const liveNvs: any = { pageViewState: { isReplay: false } };
        const replayNvs: any = { pageViewState: { isReplay: true } };
        const staleHash = "f".repeat(32);
        const note = DrawioNote.createNew({
            pageId: "page0001",
            content: { path: "diagrams/shared.drawio", hash: staleHash, text: "shared" },
        });

        // 1. Missing in proj-A does NOT suppress proj-B
        pamet.appViewState.currentProjectId = "proj-A";
        service.getOrRequest(note, "light", liveNvs, renderer);
        await new Promise((r) => setTimeout(r, 20));
        expect(service.getOrRequest(note, "light", liveNvs, renderer).status).toBe("missing");

        pamet.appViewState.currentProjectId = "proj-B";
        service.getOrRequest(note, "light", liveNvs, renderer);
        await new Promise((r) => setTimeout(r, 20));
        expect(service.getOrRequest(note, "light", liveNvs, renderer).status).toBe("ready");

        // 2. Live mismatched fallback MUST NOT be returned in replay mode
        service.getOrRequest(note, "light", replayNvs, renderer);
        await new Promise((r) => setTimeout(r, 20));
        expect(service.getOrRequest(note, "light", replayNvs, renderer).status).toBe("replay-unavailable");

        // 3. Restoring file in proj-A recovers after cooldown
        missingInProjA = false;
        pamet.appViewState.currentProjectId = "proj-A";
        await new Promise((r) => setTimeout(r, 35));
        service.getOrRequest(note, "light", liveNvs, renderer);
        await new Promise((r) => setTimeout(r, 20));
        expect(service.getOrRequest(note, "light", liveNvs, renderer).status).toBe("ready");

        // 4. Unsubscribing renderer prevents callbacks after teardown
        const tornRenderer: any = { deleteNvsCache: jest.fn(), renderCurrentPage: jest.fn() };
        const slowNote = DrawioNote.createNew({
            pageId: "page0001",
            content: { path: "diagrams/slow.drawio", hash: "e".repeat(32), text: "slow" },
        });
        service.getOrRequest(slowNote, "dark", liveNvs, tornRenderer);
        service.unsubscribeRenderer(tornRenderer);
        await new Promise((r) => setTimeout(r, 20));
        expect(tornRenderer.deleteNvsCache).not.toHaveBeenCalled();

        service.dispose();
        pamet.appViewState.currentProjectId = prevProjectId;
    });

    it("has expected default diagram note dimensions", () => {
        expect(DEFAULT_DRAWIO_NOTE_WIDTH).toBe(400);
        expect(DEFAULT_DRAWIO_NOTE_HEIGHT).toBe(300);
    });
});
