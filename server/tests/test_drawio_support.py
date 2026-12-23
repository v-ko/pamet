"""Backend tests for DrawioNote, lazy blob watching, and desktop xdg file opening."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from sivkit.libs.model import dump_to_dict, load_from_dict
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta

import pamet
from pamet.model.card_note import CardNote
from pamet.model.drawio_note import DrawioNote
from pamet.model.page import Page
from pamet.services.desktop_storage_service import DesktopStorageService
from pamet.services.project_sync.project_folder_manager import (
    ProjectFolderManager,
    scan_project,
)
from pamet.services.rest_api.desktop_server import DesktopServer
from pamet.storage.canvas_html import dump_canvas_html
from pamet.storage.canvas_html import read_canvas_file as read_raw_canvas_html
from pamet.storage.file_index import content_hash
from pamet.storage.file_storage_adapter import entity_file_refs
from pamet.storage.folder_watcher import check_disk

SAMPLE_XML_V1 = b"<mxfile><diagram id='d1' name='P1'><mxGraphModel><root><mxCell id='0'/></root></mxGraphModel></diagram></mxfile>"
SAMPLE_XML_V2 = b"<mxfile><diagram id='d1' name='P1-edited'><mxGraphModel><root><mxCell id='0'/><mxCell id='1' parent='0'/></root></mxGraphModel></diagram></mxfile>"
SAMPLE_XML_V3 = b"<mxfile><diagram id='d1' name='P1-v3'><mxGraphModel><root><mxCell id='0'/><mxCell id='2' parent='0'/></root></mxGraphModel></diagram></mxfile>"


def _write_page(
    path: Path,
    page: Page,
    notes: list | None = None,
    *,
    extra_page_fields: dict | None = None,
    extra_note_fields: dict[str, dict] | None = None,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = dump_to_dict(page)
    data.pop("path", None)
    if extra_page_fields:
        data.update(extra_page_fields)
    dumped_notes = []
    for n in notes or []:
        nd = dump_to_dict(n)
        if extra_note_fields and n.id in extra_note_fields:
            nd.update(extra_note_fields[n.id])
        dumped_notes.append(nd)
    data["notes"] = dumped_notes
    data["arrows"] = []
    path.write_text(dump_canvas_html(data), encoding="utf-8")


async def _run_check(
    pfm: ProjectFolderManager,
    *,
    file_paths: set[str] | None = None,
    full: bool = False,
    retry_paths: set[str] | None = None,
) -> set[str]:
    diff = check_disk(
        pfm.repo_root,
        pfm.fs_watcher.fingerprints,
        file_paths=file_paths,
        full=full,
        retry_paths=retry_paths,
        file_filter=pfm.fs_watcher._file_filter,
        dir_filter=pfm.fs_watcher._dir_filter,
    )
    if not diff.root_missing:
        for rel, fp in diff.changed.items():
            pfm.fs_watcher.fingerprints[rel] = fp
        for rel in diff.deleted:
            pfm.fs_watcher.fingerprints.pop(rel, None)
    if diff.has_updates() or diff.full:
        return await pfm._on_folder_diff(diff)
    return set()


def test_drawio_note_roundtrip_and_file_refs(tmp_path):
    """DrawioNote round-trips via sivkit model registry and exposes file refs."""
    page = Page(id="page0001", path="Home.canvas.html")
    note = DrawioNote(
        id="draw0001",
        parent_id=page.id,
        content={
            "path": "diagrams/arch.drawio",
            "hash": content_hash(SAMPLE_XML_V1),
            "text": "arch",
        },
    )
    dumped = dump_to_dict(note)
    assert dumped["type_name"] == "DrawioNote"
    assert dumped["content"]["path"] == "diagrams/arch.drawio"
    assert "path" not in dumped  # nested in content, never top-level

    reloaded = load_from_dict(dumped)
    assert isinstance(reloaded, DrawioNote)
    assert reloaded.diagram_path == "diagrams/arch.drawio"
    assert reloaded.diagram_hash == content_hash(SAMPLE_XML_V1)
    assert reloaded.text == "arch"
    assert entity_file_refs(reloaded) == ["diagrams/arch.drawio"]

    card = CardNote(
        id="card0001",
        parent_id=page.id,
        content={
            "image": {
                "path": "images/pic.png",
                "hash": "abc",
                "width": 10,
                "height": 10,
            }
        },
    )
    assert entity_file_refs(card) == ["images/pic.png"]

    # Round-trip through canvas HTML + scan_project + FileIndex
    diagram_file = tmp_path / "diagrams" / "arch.drawio"
    diagram_file.parent.mkdir(parents=True)
    diagram_file.write_bytes(SAMPLE_XML_V1)
    unreferenced = tmp_path / "diagrams" / "ignored.drawio"
    unreferenced.write_bytes(SAMPLE_XML_V2)
    _write_page(tmp_path / page.path, page, [note])

    snap = scan_project("proj1", tmp_path)
    pfm = ProjectFolderManager("proj1", tmp_path, snap)
    try:
        assert pfm.file_storage.get_hash("diagrams/arch.drawio") == content_hash(
            SAMPLE_XML_V1
        )
        assert pfm.file_storage.get_hash("diagrams/ignored.drawio") is None
        assert pfm._tracked_blob_paths == frozenset({"diagrams/arch.drawio"})
    finally:
        pfm.close()


def test_watcher_updates_shared_diagram_across_two_pages_without_loop(tmp_path):
    """Editing a .drawio referenced by two pages updates both, preserves unknown fields,
    emits one combined delta, and produces zero writes/deltas on a subsequent check."""

    async def scenario():
        diag = tmp_path / "diagrams" / "shared.drawio"
        diag.parent.mkdir(parents=True)
        diag.write_bytes(SAMPLE_XML_V1)
        h1 = content_hash(SAMPLE_XML_V1)

        p1 = Page(id="page0001", path="One.canvas.html")
        p2 = Page(id="page0002", path="Two.canvas.html")
        n1 = DrawioNote(
            id="draw0001",
            parent_id=p1.id,
            content={"path": "diagrams/shared.drawio", "hash": h1, "text": "shared"},
        )
        n2 = DrawioNote(
            id="draw0002",
            parent_id=p2.id,
            content={"path": "diagrams/shared.drawio", "hash": h1, "text": "shared"},
        )
        _write_page(
            tmp_path / p1.path,
            p1,
            [n1],
            extra_page_fields={"custom_flag": 42},
            extra_note_fields={n1.id: {"extra_meta": "keep"}},
        )
        _write_page(tmp_path / p2.path, p2, [n2])

        snap = scan_project("proj1", tmp_path)
        pfm = ProjectFolderManager("proj1", tmp_path, snap)
        received: list[dict] = []

        async def _consume():
            async for d in pfm.deltas_stream():
                received.append(d)

        consumer = asyncio.create_task(_consume())
        await asyncio.sleep(0)  # let deltas_stream subscribe

        try:
            # Initial check: hash already matches -> no deltas emitted
            await _run_check(pfm, full=True)
            await asyncio.sleep(0)
            assert received == []

            # Edit the .drawio file externally
            diag.write_bytes(SAMPLE_XML_V2)
            h2 = content_hash(SAMPLE_XML_V2)
            await _run_check(pfm, file_paths={"diagrams/shared.drawio"})
            await asyncio.sleep(0)

            # Both notes updated in store and on disk
            assert pfm.store.find_one(id=n1.id).diagram_hash == h2
            assert pfm.store.find_one(id=n2.id).diagram_hash == h2
            raw1 = read_raw_canvas_html(tmp_path / p1.path)
            raw2 = read_raw_canvas_html(tmp_path / p2.path)
            assert raw1["custom_flag"] == 42
            assert raw1["notes"][0]["extra_meta"] == "keep"
            assert raw1["notes"][0]["content"]["hash"] == h2
            assert raw2["notes"][0]["content"]["hash"] == h2

            # One combined SSE delta containing both note updates
            assert len(received) == 1
            emitted_delta = Delta.from_data(received[0])
            updated_ids = {
                c.entity_id for c in emitted_delta.changes() if c.is_update()
            }
            assert updated_ids == {n1.id, n2.id}

            # Loop check: running a full check right after must emit ZERO deltas
            mtime1_before = (tmp_path / p1.path).stat().st_mtime_ns
            await _run_check(pfm, full=True)
            await asyncio.sleep(0)
            assert len(received) == 1
            assert (tmp_path / p1.path).stat().st_mtime_ns == mtime1_before
        finally:
            await pfm.stop()
            consumer.cancel()
            try:
                await consumer
            except asyncio.CancelledError:
                pass
            pfm.close()

    asyncio.run(scenario())


def test_startup_offline_edit_deferred_until_sse_subscribe(tmp_path):
    """Offline .drawio edits must not mutate store before deltas_stream() subscribes
    (preserving IndexedDB VCS integrity on initial snapshot), then land via SSE."""

    async def scenario():
        diag = tmp_path / "diagrams" / "offline.drawio"
        diag.parent.mkdir(parents=True)
        h1 = content_hash(SAMPLE_XML_V1)
        # Disk already has V2 while canvas still stores h1 (edited while Pamet was closed)
        diag.write_bytes(SAMPLE_XML_V2)
        h2 = content_hash(SAMPLE_XML_V2)

        p1 = Page(id="page0001", path="Home.canvas.html")
        n1 = DrawioNote(
            id="draw0001",
            parent_id=p1.id,
            content={"path": "diagrams/offline.drawio", "hash": h1, "text": "offline"},
        )
        _write_page(tmp_path / p1.path, p1, [n1])

        snap = scan_project("proj1", tmp_path)
        pfm = ProjectFolderManager("proj1", tmp_path, snap)
        try:
            # Even if startup full check runs BEFORE SSE subscribe, store retains h1!
            await _run_check(pfm, full=True)
            assert pfm.store.find_one(id=n1.id).diagram_hash == h1

            # Now subscribe to SSE (as RestSyncedStore does AFTER GET /entities + VCS check)
            received: list[dict] = []

            async def _consume():
                async for d in pfm.deltas_stream():
                    received.append(d)

            consumer = asyncio.create_task(_consume())
            await asyncio.sleep(0)
            # Trigger check on invalidated deferred blob
            await _run_check(
                pfm,
                file_paths={"diagrams/offline.drawio"},
                retry_paths={"diagrams/offline.drawio"},
            )
            await asyncio.sleep(0)

            assert pfm.store.find_one(id=n1.id).diagram_hash == h2
            assert len(received) == 1
            emitted_delta = Delta.from_data(received[0])
            assert any(
                c.entity_id == n1.id and c.is_update() for c in emitted_delta.changes()
            )

            consumer.cancel()
            try:
                await consumer
            except asyncio.CancelledError:
                pass
        finally:
            await pfm.stop()
            pfm.close()

    asyncio.run(scenario())


def test_blob_update_skips_unreadable_and_externally_modified_canvas(tmp_path):
    """Blob hash updates must never overwrite an unreadable or externally modified canvas."""

    async def scenario():
        diag = tmp_path / "diagrams" / "safe.drawio"
        diag.parent.mkdir(parents=True)
        diag.write_bytes(SAMPLE_XML_V1)
        h1 = content_hash(SAMPLE_XML_V1)

        p1 = Page(id="page0001", path="Good.canvas.html")
        p2 = Page(id="page0002", path="Corrupt.canvas.html")
        n1 = DrawioNote(
            id="draw0001",
            parent_id=p1.id,
            content={"path": "diagrams/safe.drawio", "hash": h1, "text": "safe"},
        )
        n2 = DrawioNote(
            id="draw0002",
            parent_id=p2.id,
            content={"path": "diagrams/safe.drawio", "hash": h1, "text": "safe"},
        )
        _write_page(tmp_path / p1.path, p1, [n1])
        _write_page(tmp_path / p2.path, p2, [n2])

        snap = scan_project("proj1", tmp_path)
        pfm = ProjectFolderManager("proj1", tmp_path, snap)
        pfm._blob_updates_enabled = True
        try:
            # Corrupt p2 on disk and reconcile so p2 has read_error
            corrupt_text = "<html>not a valid pamet canvas</html>"
            (tmp_path / p2.path).write_text(corrupt_text, encoding="utf-8")
            await _run_check(pfm, file_paths={p2.path})
            assert pfm.disk_index[p2.path].read_error is not None

            # Externally modify p1 on disk WITHOUT notifying watcher yet (simulating race)
            external_note = CardNote(
                id="card9999", parent_id=p1.id, content={"text": "from external editor"}
            )
            _write_page(tmp_path / p1.path, p1, [n1, external_note])

            # Now update the .drawio file and run blob-only check
            diag.write_bytes(SAMPLE_XML_V2)
            await _run_check(pfm, file_paths={"diagrams/safe.drawio"})

            # Corrupt p2 was NOT overwritten!
            assert (tmp_path / p2.path).read_text(encoding="utf-8") == corrupt_text
            # Externally edited p1 was NOT overwritten (still has external_note)!
            raw1 = read_raw_canvas_html(tmp_path / p1.path)
            assert any(n["id"] == "card9999" for n in raw1["notes"])

            # Once p1 is reconciled, both external_note AND the new diagram hash land cleanly!
            await _run_check(pfm, file_paths={p1.path, "diagrams/safe.drawio"})
            assert pfm.store.find_one(id="card9999") is not None
            assert pfm.store.find_one(id=n1.id).diagram_hash == content_hash(
                SAMPLE_XML_V2
            )
        finally:
            await pfm.stop()
            pfm.close()

    asyncio.run(scenario())


def test_blob_delete_reappear_and_reference_removal(tmp_path):
    """Deleting a .drawio keeps note intact; reappearing updates hash; deleting note prunes watch."""

    async def scenario():
        diag = tmp_path / "diagrams" / "temp.drawio"
        diag.parent.mkdir(parents=True)
        diag.write_bytes(SAMPLE_XML_V1)
        h1 = content_hash(SAMPLE_XML_V1)

        p1 = Page(id="page0001", path="Home.canvas.html")
        n1 = DrawioNote(
            id="draw0001",
            parent_id=p1.id,
            content={"path": "diagrams/temp.drawio", "hash": h1, "text": "temp"},
        )
        _write_page(tmp_path / p1.path, p1, [n1])

        snap = scan_project("proj1", tmp_path)
        pfm = ProjectFolderManager("proj1", tmp_path, snap)
        pfm._blob_updates_enabled = True
        try:
            await _run_check(pfm, full=True)
            assert "diagrams/temp.drawio" in pfm.fs_watcher.fingerprints

            # Delete file on disk: note keeps path & hash intact
            diag.unlink()
            await _run_check(pfm, file_paths={"diagrams/temp.drawio"})
            kept = pfm.store.find_one(id=n1.id)
            assert kept.diagram_path == "diagrams/temp.drawio"
            assert kept.diagram_hash == h1

            # Reappear with V3: note updates to h3
            diag.write_bytes(SAMPLE_XML_V3)
            h3 = content_hash(SAMPLE_XML_V3)
            await _run_check(pfm, file_paths={"diagrams/temp.drawio"})
            assert pfm.store.find_one(id=n1.id).diagram_hash == h3

            # Delete the DrawioNote via save(): path pruned from tracked set and fingerprints
            del_delta = Delta.from_changes(
                [Change.delete(pfm.store.find_one(id=n1.id))]
            )
            await pfm.save(del_delta.asdict())
            assert "diagrams/temp.drawio" not in pfm._tracked_blob_paths
            assert "diagrams/temp.drawio" not in pfm.fs_watcher.fingerprints
        finally:
            await pfm.stop()
            pfm.close()

    asyncio.run(scenario())


def test_open_project_file_endpoint_security_and_xdg_launch(tmp_path, monkeypatch):
    """POST /desktop/projects/{project_id}/files/open enforces auth, path safety,
    .drawio allowlist, 404/503 errors, and shell-free xdg-open launch."""
    repo = tmp_path / "proj"
    repo.mkdir()
    diag = repo / "diagrams" / "arch.drawio"
    diag.parent.mkdir()
    diag.write_bytes(SAMPLE_XML_V1)
    script = repo / "evil.sh"
    script.write_text("#!/bin/sh\necho hi\n", encoding="utf-8")
    outside = tmp_path / "secret.drawio"
    outside.write_bytes(SAMPLE_XML_V1)
    symlink = repo / "diagrams" / "link.drawio"
    symlink.symlink_to(outside)

    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir()
    server = DesktopServer(config_dir=cfg_dir, port=0)
    token = server.desktop_access_token
    headers = {"Authorization": f"Bearer {token}"}

    with TestClient(server.app) as client:
        # Load the project via the bridge route
        res = client.put(
            "/desktop/projects/proj1/bridge",
            json={"uri": repo.as_uri()},
            headers=headers,
        )
        assert res.status_code == 200

        # Unauthenticated -> 401
        res = client.post(
            "/desktop/projects/proj1/files/open", json={"path": "diagrams/arch.drawio"}
        )
        assert res.status_code == 401

        # Path traversal -> 400
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "../secret.drawio"},
            headers=headers,
        )
        assert res.status_code == 400

        # Symlink escaping root -> 400
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "diagrams/link.drawio"},
            headers=headers,
        )
        assert res.status_code == 400

        # Non-allowlisted extension (.sh) -> 400
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "evil.sh"},
            headers=headers,
        )
        assert res.status_code == 400

        # Pamet metadata path -> 400
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": ".pamet/foo.drawio"},
            headers=headers,
        )
        assert res.status_code == 400

        # Missing file -> 404
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "diagrams/missing.drawio"},
            headers=headers,
        )
        assert res.status_code == 404

        # Missing launcher -> 503
        monkeypatch.setattr(shutil, "which", lambda _name: None)
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "diagrams/arch.drawio"},
            headers=headers,
        )
        assert res.status_code == 503

        # Valid launch -> 200, shell-free Popen with absolute path
        popen_mock = MagicMock()
        monkeypatch.setattr(shutil, "which", lambda _name: "/usr/bin/xdg-open")
        monkeypatch.setattr(subprocess, "Popen", popen_mock)
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "diagrams/arch.drawio"},
            headers=headers,
        )
        assert res.status_code == 200
        assert res.json() == {"ok": True}
        popen_mock.assert_called_once()
        args, kwargs = popen_mock.call_args
        assert args[0] == ["/usr/bin/xdg-open", str(diag)]
        assert not kwargs.get("shell")
        assert kwargs.get("start_new_session") is True

        # Cookie-only auth (no Bearer header) -> 401
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "diagrams/arch.drawio"},
            cookies={"pamet_desktop_token": token},
        )
        assert res.status_code == 401

        # Disallowed Origin with valid Bearer -> 403
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "diagrams/arch.drawio"},
            headers={**headers, "Origin": "http://evil.localhost:9999"},
        )
        assert res.status_code == 403

        # Non-XML binary masquerading as .drawio -> 400
        fake_pe = repo / "diagrams" / "payload.drawio"
        fake_pe.write_bytes(b"MZ\x90\x00\x03\x00not a drawio file")
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "diagrams/payload.drawio"},
            headers=headers,
        )
        assert res.status_code == 400

        # Canvas file -> 400
        res = client.post(
            "/desktop/projects/proj1/files/open",
            json={"path": "Home.canvas.html"},
            headers=headers,
        )
        assert res.status_code == 400


def test_external_canvas_edit_does_not_write_back_stale_hash(tmp_path):
    """M1: External canvas edit introducing a different hash must NOT trigger an
    automatic write-back (prevents cross-machine sync loops / dirty git trees)."""

    async def scenario():
        diag = tmp_path / "diagrams" / "synced.drawio"
        diag.parent.mkdir(parents=True)
        diag.write_bytes(SAMPLE_XML_V1)
        h1 = content_hash(SAMPLE_XML_V1)
        h2 = content_hash(SAMPLE_XML_V2)

        p1 = Page(id="page0001", path="Home.canvas.html")
        n1 = DrawioNote(
            id="draw0001",
            parent_id=p1.id,
            content={"path": "diagrams/synced.drawio", "hash": h1, "text": "synced"},
        )
        _write_page(tmp_path / p1.path, p1, [n1])

        snap = scan_project("proj1", tmp_path)
        pfm = ProjectFolderManager("proj1", tmp_path, snap)
        pfm._blob_updates_enabled = True
        try:
            await _run_check(pfm, full=True)

            # External tool writes canvas claiming h2 before synced.drawio arrives at v2
            n1_v2 = DrawioNote(
                id="draw0001",
                parent_id=p1.id,
                content={
                    "path": "diagrams/synced.drawio",
                    "hash": h2,
                    "text": "synced",
                },
            )
            _write_page(tmp_path / p1.path, p1, [n1_v2])
            mtime_after_ext = (tmp_path / p1.path).stat().st_mtime_ns

            await _run_check(pfm, file_paths={p1.path})

            # Canvas was NOT rewritten back to h1!
            assert (tmp_path / p1.path).stat().st_mtime_ns == mtime_after_ext
            assert pfm.store.find_one(id=n1.id).diagram_hash == h2
        finally:
            await pfm.stop()
            pfm.close()

    asyncio.run(scenario())


def test_mid_batch_error_still_emits_committed_delta_and_truncated_blob_skips_commit(
    tmp_path, monkeypatch
):
    """M3 & Minor #2: Mid-batch error on b.drawio still emits a.drawio's delta,
    and truncated/empty .drawio files are treated as transient concurrent writes."""

    async def scenario():
        diag_a = tmp_path / "diagrams" / "a.drawio"
        diag_b = tmp_path / "diagrams" / "b.drawio"
        diag_a.parent.mkdir(parents=True)
        diag_a.write_bytes(SAMPLE_XML_V1)
        diag_b.write_bytes(SAMPLE_XML_V1)
        h1 = content_hash(SAMPLE_XML_V1)

        p1 = Page(id="page0001", path="Home.canvas.html")
        na = DrawioNote(
            id="draw000a",
            parent_id=p1.id,
            content={"path": "diagrams/a.drawio", "hash": h1, "text": "a"},
        )
        nb = DrawioNote(
            id="draw000b",
            parent_id=p1.id,
            content={"path": "diagrams/b.drawio", "hash": h1, "text": "b"},
        )
        _write_page(tmp_path / p1.path, p1, [na, nb])

        snap = scan_project("proj1", tmp_path)
        pfm = ProjectFolderManager("proj1", tmp_path, snap)
        received: list[dict] = []

        async def _consume():
            async for d in pfm.deltas_stream():
                received.append(d)

        consumer = asyncio.create_task(_consume())
        await asyncio.sleep(0)
        try:
            await _run_check(pfm, full=True)
            assert received == []

            # Truncated / empty write to a.drawio must NOT commit hash(b"")
            diag_a.write_bytes(b"")
            await _run_check(pfm, file_paths={"diagrams/a.drawio"})
            assert pfm.store.find_one(id=na.id).diagram_hash == h1
            assert received == []

            # Valid edit on a.drawio + unexpected RuntimeError on b.drawio in same batch
            diag_a.write_bytes(SAMPLE_XML_V2)
            diag_b.write_bytes(SAMPLE_XML_V2)
            orig_refresh = pfm.file_storage.refresh_file

            async def flaky_refresh(rel: str):
                if rel == "diagrams/b.drawio":
                    raise RuntimeError("simulated sqlite operational error")
                return await orig_refresh(rel)

            monkeypatch.setattr(pfm.file_storage, "refresh_file", flaky_refresh)
            await _run_check(pfm, file_paths={"diagrams/a.drawio", "diagrams/b.drawio"})
            await asyncio.sleep(0)

            # a.drawio committed and emitted its SSE delta despite b.drawio failing!
            assert pfm.store.find_one(id=na.id).diagram_hash == content_hash(
                SAMPLE_XML_V2
            )
            assert len(received) == 1
            emitted = Delta.from_data(received[0])
            assert any(c.entity_id == na.id for c in emitted.changes())
        finally:
            await pfm.stop()
            consumer.cancel()
            try:
                await consumer
            except asyncio.CancelledError:
                pass
            pfm.close()

    asyncio.run(scenario())


def test_stashed_blob_update_survives_external_page_rename(tmp_path):
    """Minor #1: Stashed blob updates keyed by page_id still drain after an external page rename."""

    async def scenario():
        diag = tmp_path / "diagrams" / "ren.drawio"
        diag.parent.mkdir(parents=True)
        diag.write_bytes(SAMPLE_XML_V1)
        h1 = content_hash(SAMPLE_XML_V1)

        p1 = Page(id="page0001", path="OldName.canvas.html")
        n1 = DrawioNote(
            id="draw0001",
            parent_id=p1.id,
            content={"path": "diagrams/ren.drawio", "hash": h1, "text": "ren"},
        )
        _write_page(tmp_path / p1.path, p1, [n1])

        snap = scan_project("proj1", tmp_path)
        pfm = ProjectFolderManager("proj1", tmp_path, snap)
        pfm._blob_updates_enabled = True
        try:
            await _run_check(pfm, full=True)

            # Externally rename OldName.canvas.html -> NewName.canvas.html before watcher sees it
            (tmp_path / "OldName.canvas.html").rename(tmp_path / "NewName.canvas.html")
            diag.write_bytes(SAMPLE_XML_V2)

            # Blob check hits CAS Conflict (OldName gone) -> stashes under page_id
            await _run_check(pfm, file_paths={"diagrams/ren.drawio"})
            assert pfm.store.find_one(id=n1.id).diagram_hash == h1
            assert "diagrams/ren.drawio" in pfm._retry_blobs_after_page.get(
                p1.id, set()
            )

            # Reconcile renamed canvas -> stashed blob drains and updates hash on NewName!
            await _run_check(
                pfm, file_paths={"OldName.canvas.html", "NewName.canvas.html"}
            )
            assert pfm.store.find_one(id=n1.id).diagram_hash == content_hash(
                SAMPLE_XML_V2
            )
            assert p1.id not in pfm._retry_blobs_after_page
        finally:
            await pfm.stop()
            pfm.close()

    asyncio.run(scenario())
