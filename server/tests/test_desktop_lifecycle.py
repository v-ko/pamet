"""Project loading, closing, and shutdown integration."""

import asyncio
import json
import os
import threading
from io import BytesIO
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile
from PySide6.QtWidgets import QApplication
from sivkit.libs.model import dump_to_dict, get_schema_version, load_from_dict
from sivkit.storage.change import Change
from sivkit.storage.commit import Commit
from sivkit.storage.delta import Delta
from sivkit.storage.fs import changes as file_changes
from sivkit.storage.store_sync_service import SCHEMA_VERSION_HEADER

import pamet
from pamet.model.card_note import CardNote
from pamet.model.config import ProjectProperties, UserSettings
from pamet.model.page import Page
from pamet.model.service_state import ProjectStorageState
from pamet.services import (
    config_file_manager as config,
    desktop_storage_service as storage,
)
from pamet.services.project_sync.project_folder_manager import (
    ProjectSnapshot,
    scan_project,
)
from pamet.services.rest_api.routes import desktop as routes
from pamet.storage import file_storage_adapter as media
from pamet.storage.canvas_html import (
    dump_canvas_html,
    read_canvas_file as read_raw_canvas_html,
)
from pamet.storage.canvas_writes import SaveRejected
from pamet.storage.service_utils import read_canvas_file


@pytest.fixture
def dss(monkeypatch):
    monkeypatch.setenv("QT_QPA_PLATFORM", "offscreen")
    app = QApplication.instance() or QApplication([])
    monkeypatch.setattr(storage.ConfigFileManager, "_app_config_files", lambda _: [])
    monkeypatch.setattr(storage, "scan_project", lambda *_: ProjectSnapshot())
    service = storage.DesktopStorageService()
    monkeypatch.setattr(pamet, "desktop_storage_service", lambda: service)
    yield service
    assert app is not None


class WorkerGate:
    def __init__(self):
        self.loop = asyncio.get_running_loop()
        self.started = asyncio.Event()
        self.release = threading.Event()

    def wait(self):
        self.loop.call_soon_threadsafe(self.started.set)
        assert self.release.wait(5), "worker gate timed out"


def run(coro):
    async def bounded():
        await asyncio.wait_for(coro, 10)

    asyncio.run(bounded())


def test_project_loading(dss, tmp_path, monkeypatch):
    async def check():
        gate = WorkerGate()
        scans = []

        def scan(*args):
            scans.append(args)
            gate.wait()
            return ProjectSnapshot()

        # Concurrent callers share initialization even if one disconnects.
        monkeypatch.setattr(storage, "scan_project", scan)
        first = asyncio.create_task(dss.load_project("p", tmp_path))
        await gate.started.wait()
        assert (
            dss.config_store.find_one(id="project-storage-state-p").phase == "loading"
        )
        second = asyncio.create_task(dss.load_project("p", tmp_path))
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        gate.release.set()
        await second
        assert len(scans) == 1
        assert dss.project_folder_manager("p").repo_root == tmp_path
        assert dss.config_store.find_one(id="project-storage-state-p").phase == "open"
        await dss.unload_project("p")
        assert dss.config_store.find_one(id="project-storage-state-p") is None

        # A failed initialization must leave the project usable after repair.
        properties = tmp_path / ".pamet" / "properties.json"
        saved = properties.read_text()
        properties.write_text("invalid json")
        with pytest.raises(ValueError):
            await dss.load_project("p", tmp_path)
        properties.write_text(saved)
        await dss.load_project("p", tmp_path)
        assert dss.project_folder_manager("p").repo_root == tmp_path
        await dss.close()

    run(check())


def test_config_write_order_and_close(dss, tmp_path, monkeypatch):
    async def check():
        await dss.load_project("p", tmp_path)
        manager = dss._config_file_manager
        await manager.flush()
        path = tmp_path / ".pamet" / "properties.json"
        previous = path.read_bytes()
        props = dss.config_store.find_one(id=ProjectProperties.id_for_project("p"))
        gate = WorkerGate()
        write = config.write_config_file
        writes = []

        def blocked_write(target, data):
            writes.append(json.loads(data)["title"])
            if len(writes) == 1:
                gate.wait()
            write(target, data)

        monkeypatch.setattr(config, "write_config_file", blocked_write)
        props.title = "first"
        dss.config_store.update_one(props)
        await gate.started.wait()
        props.title = "last"
        dss.config_store.update_one(props)
        closing = asyncio.create_task(dss.unload_project("p"))
        await asyncio.sleep(0)
        assert not closing.done()
        assert path.read_bytes() == previous
        gate.release.set()
        await closing
        assert writes == ["first", "last"]
        assert json.loads(path.read_bytes())["title"] == "last"
        await dss.close()

    run(check())


def write_canvas(path, page, notes, mtime=None):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({**dump_to_dict(page), "notes": notes, "arrows": []}))
    if mtime is not None:
        os.utime(path, (mtime, mtime))


def test_content_boundaries(dss, tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "scan_project", scan_project)
    visible = Page()
    write_canvas(tmp_path / ".private" / "note.canvas.html", visible, [])
    for folder in (".pamet", ".PAMET", ".git"):
        write_canvas(tmp_path / folder / "hidden.canvas.html", Page(), [])

    async def check():
        await dss.load_project("p", tmp_path)
        pfm = dss.project_folder_manager("p")
        assert {e.id for e in pfm.store.find()} == {visible.id}
        # Ordinary dot-folder attachments are not discovery permissions.
        path = ".git/image.png"
        result = await routes.upload_file("u", "p", path, UploadFile(BytesIO(b"image")))
        assert result["hash"] == pfm.file_storage.get_hash(path)
        assert (await routes.get_file("u", "p", path)).path == tmp_path / path
        await routes.delete_file("u", "p", path)
        assert not (tmp_path / path).exists()

        for path in (".pamet/properties.json", ".private/note.canvas.html"):
            target = tmp_path / path
            before = target.read_bytes() if target.exists() else None
            with pytest.raises(HTTPException) as get_error:
                await routes.get_file("u", "p", path)
            assert get_error.value.status_code == 404
            with pytest.raises(HTTPException) as upload_error:
                await routes.upload_file("u", "p", path, UploadFile(BytesIO(b"bad")))
            assert upload_error.value.status_code == 400
            with pytest.raises(HTTPException) as delete_error:
                await routes.delete_file("u", "p", path)
            assert delete_error.value.status_code == 400
            assert (target.read_bytes() if target.exists() else None) == before

        page = Page(path=".PAMET/new.canvas.html")
        with pytest.raises(SaveRejected):
            await dss.save_changes(
                "p", Delta.from_changes([Change.create(page)]).asdict()
            )
        assert pfm.store.find_one(id=page.id) is None
        props = dss.config_store.find_one(id=ProjectProperties.id_for_project("p"))
        props.files_exclude = {".private": True}
        props.canvas_palette = {"dark": {"background": "#123456"}}
        dss.config_store.update_one(props)
        # The explicit map replaces the default, and survives entity persistence.
        await dss.unload_project("p")
        await dss.load_project("p", tmp_path)
        props = dss.config_store.find_one(id=ProjectProperties.id_for_project("p"))
        assert props.files_exclude == {".private": True}
        assert props.canvas_palette == {"dark": {"background": "#123456"}}
        assert (
            load_from_dict(
                dump_to_dict(ProjectProperties(files_exclude={}))
            ).files_exclude
            == {}
        )
        pages = list(dss.project_folder_manager("p").store.find(type=Page))
        assert [page.path for page in pages] == [".git/hidden.canvas.html"]
        user = UserSettings(id="user-settings", themePreference="dark")
        assert load_from_dict(dump_to_dict(user)).themePreference == "dark"
        await dss.close()

    run(check())


def test_media_drains_after_cancelled_request(dss, tmp_path, monkeypatch):
    async def check():
        await dss.load_project("p", tmp_path)
        gate = WorkerGate()
        write_new = media._write_new

        def blocked_write(*args):
            gate.wait()
            return write_new(*args)

        monkeypatch.setattr(media, "_write_new", blocked_write)
        upload = asyncio.create_task(dss.add_file("p", "images/a.png", b"image"))
        await gate.started.wait()
        upload.cancel()
        with pytest.raises(asyncio.CancelledError):
            await upload
        deletion = asyncio.create_task(dss.remove_file("p", "images/a.png"))
        await asyncio.sleep(0)
        assert not deletion.done()
        closing = asyncio.create_task(dss.unload_project("p"))
        await asyncio.sleep(0)
        assert not closing.done()
        with pytest.raises(storage.StorageClosingError):
            await dss.add_file("p", "late.png", b"late")
        gate.release.set()
        assert await deletion
        await closing
        assert not (tmp_path / "images/a.png").exists()
        await dss.close()

    run(check())


def _schema_request(version: int | str | None = None):
    if version is None:
        headers = {SCHEMA_VERSION_HEADER: str(get_schema_version())}
    elif version == "":
        headers = {}
    else:
        headers = {SCHEMA_VERSION_HEADER: str(version)}
    return SimpleNamespace(headers=headers)


def test_save_validation_and_conflicts(dss, tmp_path):
    async def save(*changes, request=None):
        return await routes.apply_changes(
            "p",
            request or _schema_request(),
            {"delta": Delta.from_changes(changes).asdict()},
        )

    async def check():
        await dss.load_project("p", tmp_path)
        pfm = dss.project_folder_manager("p")
        store = pfm.store
        page = Page(path="page.canvas.html")

        # Missing or mismatched schema version header returns 426.
        for bad_req in (_schema_request(""), _schema_request(get_schema_version() + 1)):
            with pytest.raises(HTTPException) as error:
                await save(Change.create(page), request=bad_req)
            assert error.value.status_code == 426
            with pytest.raises(HTTPException) as error:
                await routes.find_entities("p", bad_req)
            assert error.value.status_code == 426

        result = await save(Change.create(page))
        assert result["accepted"] is True
        assert page.id in result["delta"]
        original = (tmp_path / page.path).read_bytes()
        invalid = [
            [Page(path=f"{name}.canvas.html")]
            for name in ("a:b", "CON", "cafe\u0301", "../escape", "/absolute")
        ]
        invalid.append([Page(path="Notes.canvas.html"), Page(path="notes.canvas.html")])
        for pages in invalid:
            edited = page.copy()
            edited.modified = "rejected"
            with pytest.raises(HTTPException) as error:
                await save(
                    Change.update(page, edited), *(Change.create(p) for p in pages)
                )
            assert error.value.status_code == 400
            assert error.value.detail["accepted"] is False
            assert error.value.detail["code"] == "rejected"
            assert store.find_one(id=page.id).modified == page.modified
            assert all(store.find_one(id=p.id) is None for p in pages)
            assert (tmp_path / page.path).read_bytes() == original

        for filename, status in (
            ("foreign.canvas.html", 409),
            ("FOREIGN.canvas.html", 400),
        ):
            foreign = tmp_path / filename
            foreign.write_bytes(b"not a Pamet page")
            refused = Page(path="foreign.canvas.html")
            current = store.find_one(id=page.id)
            edited = current.copy()
            edited.modified = filename
            pfm.backup_service._changed_page_ids.clear()
            with pytest.raises(HTTPException) as error:
                await save(Change.create(refused), Change.update(current, edited))
            assert error.value.status_code == status
            assert error.value.detail["accepted"] is False
            assert error.value.detail["code"] == "file_save_error"
            assert "reported" not in error.value.detail
            failed_state = dss.config_store.find_one(
                id=ProjectStorageState.id_for_project("p")
            )
            assert list(failed_state.filesystem["errors"]) == [refused.id]
            assert foreign.read_bytes() == b"not a Pamet page"
            # PFM.store rolled back on FileSaveError; only the clean write is marked for backup.
            assert store.find_one(id=refused.id) is None
            assert store.find_one(id=page.id).modified == current.modified
            assert pfm.backup_service._changed_page_ids == {page.id}
            assert (
                read_canvas_file(tmp_path / page.path, tmp_path)[page.id].modified
                == filename
            )
            # Retrying with the same colliding path still refuses to overwrite foreign.
            with pytest.raises(HTTPException):
                await save(Change.create(refused))
            assert foreign.read_bytes() == b"not a Pamet page"
            # Fixing the path succeeds and clears the page's filesystem error.
            fixed = refused.copy()
            fixed.path = "fixed.canvas.html"
            ok_result = await save(Change.create(fixed))
            assert ok_result["accepted"] is True
            assert (await routes.get_status())["projects"]["p"]["filesystem"][
                "errors"
            ] == {}
            # Publication takes a snapshot, rather than sharing the mutable runtime dict.
            assert list(failed_state.filesystem["errors"]) == [refused.id]
            await save(Change.delete(store.find_one(id=fixed.id)))
            assert foreign.exists()
            foreign.unlink()

        with pytest.raises(HTTPException) as error:
            await routes.upload_file("u", "p", "a:b.png", UploadFile(BytesIO(b"image")))
        assert error.value.status_code == 400
        assert not (tmp_path / "a:b.png").exists()
        await dss.close()

    run(check())


def test_save_moves_swaps_and_partial_failures(dss, tmp_path, monkeypatch):
    async def save(*changes):
        return await routes.apply_changes(
            "p",
            _schema_request(),
            {"delta": Delta.from_changes(changes).asdict()},
        )

    async def check():
        await dss.load_project("p", tmp_path)
        pfm = dss.project_folder_manager("p")
        store = pfm.store
        first, second = Page(path="first.canvas.html"), Page(path="second.canvas.html")
        await save(Change.create(first), Change.create(second))
        moved = first.copy()
        moved.path = "new/folder/moved.canvas.html"
        await save(Change.update(first, moved))
        assert not (tmp_path / first.path).exists()
        assert moved.id in read_canvas_file(tmp_path / moved.path, tmp_path)

        swapped_first, swapped_second = moved.copy(), second.copy()
        swapped_first.path, swapped_second.path = second.path, moved.path
        await save(
            Change.update(moved, swapped_first), Change.update(second, swapped_second)
        )
        assert first.id in read_canvas_file(tmp_path / swapped_first.path, tmp_path)
        assert second.id in read_canvas_file(tmp_path / swapped_second.path, tmp_path)

        # Fail before and after a rename publishes its new file.
        for after_publish in (False, True):
            current = store.find_one(id=first.id)
            renamed = current.copy()
            renamed.path = f"renamed-{after_publish}.canvas.html"
            other = store.find_one(id=second.id)
            edited = other.copy()
            edited.modified = str(after_publish)
            function = "delete" if after_publish else "create_new"
            original = getattr(file_changes, function)
            failing_path = tmp_path / (current.path if after_publish else renamed.path)

            def fail(path, *args, **kwargs):
                if path == failing_path:
                    raise OSError("write denied")
                return original(path, *args, **kwargs)

            pfm.backup_service._changed_page_ids.clear()
            with monkeypatch.context() as patch:
                patch.setattr(file_changes, function, fail)
                with pytest.raises(HTTPException) as error:
                    await save(
                        Change.update(current, renamed), Change.update(other, edited)
                    )
                assert error.value.status_code == 500
                assert error.value.detail["accepted"] is False
                assert error.value.detail["code"] == "file_save_error"
            # Store rolled back; backups only marked for the page that wrote cleanly.
            assert store.find_one(id=first.id).path == current.path
            assert store.find_one(id=second.id).modified == other.modified
            assert pfm.backup_service._changed_page_ids == {second.id}
            assert list(
                (await routes.get_status())["projects"]["p"]["filesystem"]["errors"]
            ) == [first.id]
            assert (
                read_canvas_file(tmp_path / edited.path, tmp_path)[second.id].modified
                == edited.modified
            )
            assert (tmp_path / current.path).exists()
            assert (tmp_path / renamed.path).exists() == after_publish

            # Retry from the rolled-back store state succeeds and clears the error.
            retry = renamed.copy()
            retry.modified = f"retry-{after_publish}"
            await save(Change.update(current, retry))
            assert (await routes.get_status())["projects"]["p"]["filesystem"][
                "errors"
            ] == {}
            assert (
                read_canvas_file(tmp_path / retry.path, tmp_path)[first.id].modified
                == retry.modified
            )
            assert (tmp_path / current.path).exists() == after_publish
        await dss.close()

    run(check())


@pytest.mark.skipif(os.geteuid() == 0, reason="root can list any folder")
def test_loading_with_problems(dss, tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "scan_project", scan_project)
    page = Page()
    note = dump_to_dict(CardNote(parent_id=page.id, content={"text": "original"}))
    newer = {**note, "content": {"text": "newer"}}
    # A copy saved later wins; older files sharing its page or
    # note id are listed.
    write_canvas(tmp_path / "page.canvas.html", page, [], mtime=2000)
    write_canvas(tmp_path / "page-copy.canvas.html", page, [newer], 3000)
    write_canvas(tmp_path / "other.canvas.html", Page(), [note], mtime=1000)
    write_canvas(tmp_path / "null-notes.canvas.html", Page(), None)
    untyped = dump_to_dict(CardNote(parent_id=page.id))
    del untyped["type_name"]
    write_canvas(tmp_path / "untyped.canvas.html", Page(), [untyped])
    write_canvas(tmp_path / "locked" / "hidden.canvas.html", Page(), [])
    (tmp_path / "locked").chmod(0)
    leftover = tmp_path / ".page.canvas.html.0123456789abcdef.tmp"
    leftover.write_text("interrupted write")

    async def check():
        await dss.load_project("p", tmp_path)
        pfm = dss.project_folder_manager("p")
        assert {e.id for e in pfm.store.find()} == {page.id, note["id"]}
        assert pfm.store.find_one(id=note["id"]).text == "newer"
        status = await routes.get_status()
        problems = {
            p["path"]: p["kind"]
            for p in status["projects"]["p"]["filesystem"]["problems"].values()
        }
        assert problems == {
            "page.canvas.html": "duplicate_id",
            "other.canvas.html": "duplicate_id",
            "null-notes.canvas.html": "unreadable_file",
            "untyped.canvas.html": "unreadable_file",
            "locked": "unlisted_folder",
        }
        assert leftover.exists()
        await dss.close()

    try:
        run(check())
    finally:
        (tmp_path / "locked").chmod(0o755)


@pytest.mark.parametrize("shutdown", [False, True], ids=["unload", "shutdown"])
def test_closing_during_load(dss, tmp_path, monkeypatch, shutdown):
    async def check():
        gate = WorkerGate()

        def scan(*_):
            gate.wait()
            return ProjectSnapshot()

        monkeypatch.setattr(storage, "scan_project", scan)
        loading = asyncio.create_task(dss.load_project("p", tmp_path))
        await gate.started.wait()
        closing = asyncio.create_task(
            dss.close() if shutdown else dss.unload_project("p")
        )
        await asyncio.sleep(0)
        assert not closing.done()
        with pytest.raises(storage.StorageClosingError):
            await dss.load_project("p", tmp_path)
        gate.release.set()
        with pytest.raises(storage.StorageClosingError):
            await loading
        await closing
        with pytest.raises(
            (storage.StorageClosingError, storage.ProjectNotLoadedError)
        ):
            dss.project_folder_manager("p")
        await dss.close()

    run(check())


@pytest.mark.parametrize(
    "backup_fails", [False, True], ids=["backup", "backup-failure"]
)
def test_project_teardown(dss, tmp_path, monkeypatch, backup_fails):
    page = Page(path="page.canvas.html")
    monkeypatch.setattr(
        storage, "scan_project", lambda *_: ProjectSnapshot(entities=[page])
    )

    async def check():
        await dss.load_project("p", tmp_path)
        pfm = dss.project_folder_manager("p")
        backup = pfm.backup_service
        # Stop periodic work so only teardown can flush this pending page.
        await backup.close()
        backup.mark_pages_changed({page.id})
        assert not backup.recent_backups_for_page("page")
        if backup_fails:

            async def failed_flush():
                raise OSError("backup denied")

            monkeypatch.setattr(backup, "close", failed_flush)

        gate = WorkerGate()
        history = dss.change_history_service("p")
        append = history._append

        def gated_append(commits):
            gate.wait()
            return append(commits)

        monkeypatch.setattr(history, "_append", gated_append)
        changes = await routes.project_changes_stream("p")
        stream = asyncio.create_task(anext(changes.body_iterator))
        appending = asyncio.create_task(
            history.append([Commit("c1", "", "", 0, "test", {})])
        )
        await gate.started.wait()

        unloading = asyncio.create_task(dss.unload_project("p"))
        with pytest.raises(StopAsyncIteration):
            await stream
        # The stream ends promptly; the runtime stays alive until history finishes.
        assert not unloading.done()
        assert pfm.store.find_one(id=page.id) is not None
        gate.release.set()
        await unloading
        assert await appending == "c1"
        assert list(pfm.store.find()) == []
        if not backup_fails:
            assert len(backup.recent_backups_for_page("page")) == 1
        await dss.close()

    run(check())


def test_backend_state_is_read_only_and_not_persisted(dss, tmp_path):
    class _FakeWebSocket:
        def __init__(self) -> None:
            self.sent: asyncio.Queue[dict] = asyncio.Queue()
            self.incoming: asyncio.Queue[dict] = asyncio.Queue()

        async def accept(self, subprotocol=None) -> None:
            pass

        async def send_json(self, data: dict) -> None:
            self.sent.put_nowait(data)

        async def receive_json(self) -> dict:
            return await self.incoming.get()

        async def close(self, code: int = 1000, reason: str = "") -> None:
            pass

    async def check():
        await dss.load_project("p", tmp_path)
        try:
            dss._projects["p"].backup_error = "backup denied"
            dss._publish_project_state("p")
            state = dss.config_store.find_one(id="project-storage-state-p")
            assert state.backup["error"] == "backup denied"
            forged = state.copy()
            forged.backup = {**state.backup, "error": None}
            forged_delta = Delta.from_changes([Change.update(state, forged)])

            # A client connected through the multi-client config endpoint cannot
            # overwrite backend service state; the store rolls back and keeps it.
            ws = _FakeWebSocket()
            serve_task = asyncio.create_task(dss.config_sync_endpoint.serve(ws))
            full_state = await asyncio.wait_for(ws.sent.get(), timeout=2)
            assert full_state["type"] == "full_state"
            ws.incoming.put_nowait(
                {
                    "type": "delta",
                    "seq": 1,
                    "base_seq": full_state["seq"],
                    "delta": forged_delta.asdict(),
                }
            )
            with pytest.raises(ValueError, match="read-only"):
                await asyncio.wait_for(serve_task, timeout=2)
            assert dss.config_sync_endpoint.active_session_count == 0
            assert (
                dss.config_store.find_one(id=state.id).backup["error"]
                == "backup denied"
            )
            await dss._config_file_manager.flush()
            # Only actual configuration is persisted; no service state files.
            assert sorted(
                path.name for path in (tmp_path / ".pamet").glob("*.json")
            ) == ["properties.json"]
        finally:
            await dss.close()

    run(check())


def test_config_error_state_clears_only_the_recovered_entity(
    dss, tmp_path, monkeypatch
):
    async def check():
        await dss.load_project("p", tmp_path)
        manager = dss._config_file_manager
        await manager.flush()
        write = config.write_config_file

        def fail(*_):
            raise OSError("disk refused")

        monkeypatch.setattr(config, "write_config_file", fail)
        props = dss.config_store.find_one(id="project-props-p")
        props.title = "unsaved"
        dss.config_store.update_one(props)
        await manager.flush()
        state = dss.config_store.find_one(id="desktop-storage-state")
        assert "disk refused" in state.config_errors["project-props-p"]
        monkeypatch.setattr(config, "write_config_file", write)
        await dss.load_project("other", tmp_path / "other")
        await manager.flush()
        assert (
            "project-props-p"
            in dss.config_store.find_one(id="desktop-storage-state").config_errors
        )
        props.title = "recovered"
        dss.config_store.update_one(props)
        await manager.flush()
        assert dss.config_store.find_one(id="desktop-storage-state").config_errors == {}
        await dss.close()

    run(check())


def test_unknown_fields_preserved_across_canvas_and_config_round_trips(
    dss, tmp_path, monkeypatch
):
    monkeypatch.setattr(storage, "scan_project", scan_project)
    page = Page(path="page.canvas.html")
    note = CardNote(parent_id=page.id, content={"text": "hello"})

    # Write a canvas file with extra unknown top-level keys on both page and note,
    # plus a properties.json with an extra unknown key.
    page_dict = {**dump_to_dict(page), "plugin_page_flag": True}
    page_dict.pop("path", None)
    page_dict["notes"] = [{**dump_to_dict(note), "plugin_note_tag": "ext-v2"}]
    page_dict["arrows"] = []
    (tmp_path / "page.canvas.html").write_text(
        dump_canvas_html(page_dict),
        encoding="utf-8",
    )
    (tmp_path / ".pamet").mkdir()
    (tmp_path / ".pamet" / "properties.json").write_text(
        json.dumps({"title": "My Proj", "future_setting": 42}),
        encoding="utf-8",
    )

    async def check():
        await dss.load_project("p", tmp_path)
        pfm = dss.project_folder_manager("p")

        # Unknown fields are buffered at the boundary, not inside the strict store.
        loaded_note = pfm.store.find_one(id=note.id)
        assert loaded_note is not None
        assert "plugin_note_tag" not in dump_to_dict(loaded_note)

        # Editing and saving preserves unknown keys on both page and note.
        edited = loaded_note.copy()
        edited.content = {**edited.content, "text": "updated"}
        await routes.apply_changes(
            "p",
            _schema_request(),
            {
                "delta": Delta.from_changes(
                    [Change.update(loaded_note, edited)]
                ).asdict()
            },
        )
        raw_canvas = read_raw_canvas_html(tmp_path / "page.canvas.html")
        assert raw_canvas["plugin_page_flag"] is True
        assert raw_canvas["notes"][0]["content"]["text"] == "updated"
        assert raw_canvas["notes"][0]["plugin_note_tag"] == "ext-v2"

        # Editing ProjectProperties preserves unknown keys in properties.json.
        props = dss.config_store.find_one(id="project-props-p")
        props.title = "Renamed"
        dss.config_store.update_one(props)
        await dss._config_file_manager.flush()
        raw_props = json.loads(
            (tmp_path / ".pamet" / "properties.json").read_text(encoding="utf-8")
        )
        assert raw_props["title"] == "Renamed"
        assert raw_props["future_setting"] == 42

        # Deleting the note drops its buffered unknown fields.
        await routes.apply_changes(
            "p",
            _schema_request(),
            {"delta": Delta.from_changes([Change.delete(edited)]).asdict()},
        )
        assert pfm.unknown_fields.get(note.id) == {}
        await dss.close()

    run(check())
