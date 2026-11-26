"""Workflow tests for generic FolderWatcher and PFM disk reconciliation."""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

from sivkit.libs.model import dump_to_dict
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta

from pamet.model.card_note import CardNote
from pamet.model.page import Page
from pamet.services.project_sync.project_folder_manager import (
    WATCHER_PROBLEM_KEY,
    ProjectFolderManager,
    scan_project,
)
from pamet.storage.canvas_html import (
    dump_canvas_html,
    read_canvas_file as read_raw_canvas_html,
)
from pamet.storage.canvas_reconciler import ParsedBatch
from pamet.storage.disk_index import file_fingerprint
from pamet.storage.folder_watcher import FolderDiff, FolderWatcher, check_disk


def _write_page(
    path: Path,
    page: Page,
    notes: list[CardNote] | None = None,
    *,
    extra_page_fields: dict | None = None,
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = dump_to_dict(page)
    data.pop("path", None)
    if extra_page_fields:
        data.update(extra_page_fields)
    data["notes"] = [dump_to_dict(n) for n in (notes or [])]
    data["arrows"] = []
    path.write_text(dump_canvas_html(data), encoding="utf-8")


async def _run_check_and_reconcile(
    pfm: ProjectFolderManager,
    *,
    file_paths: set[str] | None = None,
    dir_paths: set[str] | None = None,
    full: bool = False,
    retry_paths: set[str] | None = None,
    max_entries: int = 50_000,
) -> set[str]:
    """Run check_disk + commit fingerprints + PFM._on_folder_diff synchronously."""
    diff = check_disk(
        pfm.repo_root,
        pfm.fs_watcher.fingerprints,
        file_paths=file_paths,
        dir_paths=dir_paths,
        full=full,
        retry_paths=retry_paths,
        file_filter=pfm._is_canvas_file_allowed,
        dir_filter=pfm._is_dir_allowed,
        max_entries=max_entries,
    )
    if not diff.root_missing:
        for rel, fp in diff.changed.items():
            pfm.fs_watcher.fingerprints[rel] = fp
        for rel in diff.deleted:
            pfm.fs_watcher.fingerprints.pop(rel, None)
    return await pfm._on_folder_diff(diff)


def test_generic_folder_watcher_fast_path_excludes_and_moved_in_dir(tmp_path):
    """Generic FolderWatcher workflow: file-hint stat() fast path without parent iterdir,
    excluded/symlink filtering, self-write suppression, and moved-in folder edits.
    """

    async def _run():
        (tmp_path / "a.txt").write_text("v1", encoding="utf-8")
        (tmp_path / "sub").mkdir()
        (tmp_path / "sub" / "b.txt").write_text("v1", encoding="utf-8")
        (tmp_path / "ignored").mkdir()
        (tmp_path / "ignored" / "x.txt").write_text("x", encoding="utf-8")

        outside = tmp_path.parent / "outside_dir"
        outside.mkdir(exist_ok=True)
        (outside / "moved.txt").write_text("m1", encoding="utf-8")

        diffs: list[FolderDiff] = []

        async def _on_diff(diff: FolderDiff) -> set[str]:
            diffs.append(diff)
            return set()

        watcher = FolderWatcher(
            tmp_path,
            on_diff=_on_diff,
            file_filter=lambda rel: rel.endswith(".txt"),
            dir_filter=lambda name, _rel: name != "ignored",
            debounce_s=0.05,
            health_check_interval_s=0,
        )
        watcher.start_watching()
        try:
            if watcher._check_task is not None:
                await watcher._check_task
            assert set(watcher.fingerprints) == {"a.txt", "sub/b.txt"}
            diffs.clear()

            # 1. File-hint edit: detects change via stat() without listing parent dir.
            (tmp_path / "a.txt").write_text("v2-longer", encoding="utf-8")
            for _ in range(40):
                if any("a.txt" in d.changed for d in diffs):
                    break
                await asyncio.sleep(0.05)
            file_diff = next(d for d in diffs if "a.txt" in d.changed)
            assert not file_diff.complete_dirs  # O(1) stat(), no parent iterdir()

            # 2. Self-write recorded via record_write produces no diff.
            diffs.clear()
            target_file = tmp_path / "self.txt"
            target_file.write_text("mine", encoding="utf-8")
            watcher.record_write("self.txt", file_fingerprint(target_file))
            await asyncio.sleep(0.2)
            assert not any("self.txt" in d.changed for d in diffs)

            # 3. Dir moved in from outside is detected AND later edits inside it are watched.
            moved_dest = tmp_path / "moved_in"
            outside.rename(moved_dest)
            for _ in range(40):
                if "moved_in/moved.txt" in watcher.fingerprints:
                    break
                await asyncio.sleep(0.05)
            assert "moved_in/moved.txt" in watcher.fingerprints

            if sys.platform.startswith("linux"):
                diffs.clear()
                (moved_dest / "moved.txt").write_text("m2-edited", encoding="utf-8")
                for _ in range(40):
                    if any("moved_in/moved.txt" in d.changed for d in diffs):
                        break
                    await asyncio.sleep(0.05)
                assert any("moved_in/moved.txt" in d.changed for d in diffs)
        finally:
            await watcher.stop_watching()

    asyncio.run(_run())


def test_pfm_reconcile_crud_moves_unknown_fields_self_writes_and_foreign(tmp_path):
    """PFM reconciliation: create, in-place edit, scoped dir non-recursion, moves,
    self-write protection, folder delete, unknown-field preservation, and foreign overwrite.
    """

    async def _run():
        p1 = Page(path="p1.canvas.html")
        n1 = CardNote(parent_id=p1.id, content={"text": "v1"})
        _write_page(tmp_path / p1.path, p1, [n1], extra_page_fields={"ext_key": "keep"})

        outside = tmp_path.parent / "outside.canvas.html"
        _write_page(outside, Page(path="outside.canvas.html"))
        (tmp_path / "linked.canvas.html").symlink_to(outside)

        snap = scan_project("p", tmp_path)
        pfm = ProjectFolderManager("p", tmp_path, snap)
        try:
            assert pfm.store.find_one(id=p1.id) is not None
            assert len(list(pfm.store.find(type=Page))) == 1

            # 1. External create in new subdir + in-place edit: updates store and backups.
            p2 = Page(path="sub/p2.canvas.html")
            _write_page(tmp_path / p2.path, p2)
            n1_v2 = n1.copy()
            n1_v2.content = {**n1.content, "text": "v2"}
            _write_page(
                tmp_path / p1.path, p1, [n1_v2], extra_page_fields={"ext_key": "keep2"}
            )

            pfm.backup_service._changed_page_ids.clear()
            await _run_check_and_reconcile(pfm, dir_paths={""})
            assert pfm.store.find_one(id=p2.id) is not None
            assert pfm.store.find_one(id=n1.id).content["text"] == "v2"
            assert pfm.backup_service._changed_page_ids == {p1.id, p2.id}
            assert pfm.unknown_fields.get(p1.id) == {"ext_key": "keep2"}

            # 1b. Scoped dir check on "" sees known subdir "sub" without descending into it,
            #     and excluded dirs are ignored.
            scoped = check_disk(
                tmp_path,
                pfm.fs_watcher.fingerprints,
                dir_paths={""},
                file_filter=pfm._is_canvas_file_allowed,
                dir_filter=pfm._is_dir_allowed,
            )
            assert "sub" in scoped.seen_dirs
            assert "sub" not in scoped.complete_dirs
            assert not scoped.deleted

            pfm._exclude_patterns.append("ignored_dir")
            _write_page(
                tmp_path / "ignored_dir/secret.canvas.html",
                Page(path="ignored_dir/secret.canvas.html"),
            )
            excl = check_disk(
                tmp_path,
                pfm.fs_watcher.fingerprints,
                dir_paths={"ignored_dir"},
                file_filter=pfm._is_canvas_file_allowed,
                dir_filter=pfm._is_dir_allowed,
            )
            assert not excl.complete_dirs and not excl.changed

            # 2. File rename and folder move preserve page IDs and update paths.
            (tmp_path / p1.path).rename(tmp_path / "p1-renamed.canvas.html")
            (tmp_path / "sub").rename(tmp_path / "moved_sub")
            await _run_check_and_reconcile(pfm, full=True)
            assert pfm.store.find_one(id=p1.id).path == "p1-renamed.canvas.html"
            assert pfm.store.find_one(id=p2.id).path == "moved_sub/p2.canvas.html"

            # 3. Self-write via PFM.save updates watcher fingerprints; stale diff skips it.
            p3 = Page(path="p3.canvas.html")
            await pfm.save(Delta.from_changes([Change.create(p3)]).asdict())
            assert p3.path in pfm.fs_watcher.fingerprints
            stale_diff = FolderDiff(full=False, deleted={p3.path})
            applied, _, _, _ = pfm._reconciler.reconcile(
                stale_diff, ParsedBatch(), skipped_paths={p3.path}
            )
            assert applied.is_empty()
            assert pfm.store.find_one(id=p3.id) is not None

            # 4. Deleting a folder removes its pages cleanly.
            (tmp_path / "moved_sub" / "p2.canvas.html").unlink()
            (tmp_path / "moved_sub").rmdir()
            await _run_check_and_reconcile(pfm, full=True)
            assert pfm.store.find_one(id=p2.id) is None

            # Verify unknown fields survive a subsequent Pamet save of p1.
            n1_cur = pfm.store.find_one(id=n1.id)
            n1_v3 = n1_cur.copy()
            n1_v3.content = {**n1_cur.content, "text": "v3"}
            await pfm.save(Delta.from_changes([Change.update(n1_cur, n1_v3)]).asdict())
            raw = read_raw_canvas_html(tmp_path / "p1-renamed.canvas.html")
            assert raw["ext_key"] == "keep2"

            # 5. Overwriting an owner with a foreign canvas removes the page cleanly.
            (tmp_path / "p3.canvas.html").write_text(
                dump_canvas_html({"nodes": [], "edges": []}), encoding="utf-8"
            )
            await _run_check_and_reconcile(pfm, file_paths={"p3.canvas.html"})
            assert pfm.store.find_one(id=p3.id) is None
            assert "p3.canvas.html" not in pfm.disk_index

            # 6. Replacing an indexed canvas with a symlink removes the page, and
            #    transferring a note from a deleted page to another keeps the note.
            p_src = Page(path="src.canvas.html")
            n_move = CardNote(parent_id=p_src.id, content={"text": "moved-note"})
            p_dst = Page(path="dst.canvas.html")
            _write_page(tmp_path / p_src.path, p_src, [n_move])
            _write_page(tmp_path / p_dst.path, p_dst)
            await _run_check_and_reconcile(pfm, file_paths={p_src.path, p_dst.path})
            assert pfm.store.find_one(id=n_move.id) is not None

            (tmp_path / p_src.path).unlink()
            n_moved = n_move.copy()
            n_moved.parent_id = p_dst.id
            _write_page(tmp_path / p_dst.path, p_dst, [n_moved])
            await _run_check_and_reconcile(pfm, file_paths={p_src.path, p_dst.path})
            assert pfm.store.find_one(id=p_src.id) is None
            assert pfm.store.find_one(id=n_move.id) is not None
            assert pfm.store.find_one(id=n_move.id).parent_id == p_dst.id

            (tmp_path / p_dst.path).unlink()
            (tmp_path / p_dst.path).symlink_to(outside)
            await _run_check_and_reconcile(pfm, file_paths={p_dst.path})
            assert pfm.store.find_one(id=p_dst.id) is None
        finally:
            pfm.close()

    asyncio.run(_run())


def test_pfm_watchdog_end_to_end_and_observer_failure(tmp_path):
    """End-to-end FolderWatcher -> PFM workflow: external edit, atomic replace,
    self-write suppression, external delete, and observer-start failure fallback.
    """

    async def _run():
        p1 = Page(path="p1.canvas.html")
        n1 = CardNote(parent_id=p1.id, content={"text": "init"})
        _write_page(tmp_path / p1.path, p1, [n1])

        snap = scan_project("p", tmp_path)
        pfm = ProjectFolderManager("p", tmp_path, snap)
        pfm.fs_watcher._debounce_s = 0.05
        pfm.fs_watcher._health_check_interval_s = 0

        received: list[dict] = []

        async def _consume():
            async for d in pfm.deltas_stream():
                received.append(d)

        consumer = asyncio.create_task(_consume())
        pfm.fs_watcher.start_watching()
        try:
            if pfm.fs_watcher._check_task is not None:
                await pfm.fs_watcher._check_task

            # 1. External in-place edit is picked up and streamed.
            n1_v2 = n1.copy()
            n1_v2.content = {**n1.content, "text": "edited-in-place"}
            _write_page(tmp_path / p1.path, p1, [n1_v2])
            for _ in range(40):
                if pfm.store.find_one(id=n1.id).content["text"] == "edited-in-place":
                    break
                await asyncio.sleep(0.05)
            assert pfm.store.find_one(id=n1.id).content["text"] == "edited-in-place"
            assert len(received) >= 1

            # 2. Atomic replace (temp + os.replace) is picked up.
            n1_v3 = n1.copy()
            n1_v3.content = {**n1.content, "text": "atomic-replace"}
            tmp_file = tmp_path / ".p1.canvas.html.tmp"
            _write_page(tmp_file, p1, [n1_v3])
            os.replace(tmp_file, tmp_path / p1.path)
            for _ in range(40):
                if pfm.store.find_one(id=n1.id).content["text"] == "atomic-replace":
                    break
                await asyncio.sleep(0.05)
            assert pfm.store.find_one(id=n1.id).content["text"] == "atomic-replace"

            # 3. Pamet's own save produces NO spurious watcher delta.
            count_before = len(received)
            p2 = Page(path="self-written.canvas.html")
            await pfm.save(Delta.from_changes([Change.create(p2)]).asdict())
            await asyncio.sleep(0.25)
            assert len(received) == count_before

            # 4. External delete removes the page and streams a delete delta.
            (tmp_path / p2.path).unlink()
            for _ in range(40):
                if pfm.store.find_one(id=p2.id) is None:
                    break
                await asyncio.sleep(0.05)
            assert pfm.store.find_one(id=p2.id) is None
            assert len(received) > count_before
        finally:
            await pfm.stop()
            await consumer
            pfm.close()

        # 5. Observer startup failure reports actionable watcher_error without polling.
        class _FailingObserver:
            def schedule(self, *args, **kwargs):
                raise OSError("inotify watch limit reached")

            def start(self):
                pass

        snap2 = scan_project("p2", tmp_path)
        pfm2 = ProjectFolderManager("p2", tmp_path, snap2)
        pfm2.fs_watcher._debounce_s = 0.05
        pfm2.fs_watcher._health_check_interval_s = 0.1
        pfm2.fs_watcher._observer_factory = _FailingObserver
        pfm2.fs_watcher.start_watching()
        try:
            if pfm2.fs_watcher._check_task is not None:
                await pfm2.fs_watcher._check_task
            assert WATCHER_PROBLEM_KEY in pfm2.state["problems"]
            prob = pfm2.state["problems"][WATCHER_PROBLEM_KEY]
            assert prob["kind"] == "watcher_error"
            assert "will not sync automatically" in prob["reason"]
            assert pfm2.fs_watcher._monitor_task is None
        finally:
            await pfm2.stop()
            pfm2.close()

    asyncio.run(_run())


def test_pfm_reconcile_malformed_conflicts_budget_and_permissions(tmp_path):
    """Malformed files, duplicate-id conflicts & automatic recovery, budget safety,
    and unreadable folder recovery.
    """

    async def _run():
        p1 = Page(path="owner.canvas.html")
        n1 = CardNote(parent_id=p1.id, content={"text": "original"})
        _write_page(tmp_path / p1.path, p1, [n1])

        snap = scan_project("p", tmp_path)
        pfm = ProjectFolderManager("p", tmp_path, snap)
        try:
            # 1. Duplicate-id copy is listed as a conflict; owner keeps the id.
            copy_path = tmp_path / "copy.canvas.html"
            n1_copy = n1.copy()
            n1_copy.content = {**n1.content, "text": "from-copy"}
            _write_page(copy_path, p1, [n1_copy])
            await _run_check_and_reconcile(pfm, file_paths={"copy.canvas.html"})
            assert pfm.state["problems"]["copy.canvas.html"]["kind"] == "duplicate_id"
            assert pfm.store.find_one(id=n1.id).content["text"] == "original"

            # 2. Malformed replacement keeps existing owner in store, conflict stays blocked.
            (tmp_path / p1.path).write_text("not valid canvas html", encoding="utf-8")
            await _run_check_and_reconcile(pfm, file_paths={p1.path})
            assert pfm.state["problems"][p1.path]["kind"] == "unreadable_file"
            assert pfm.state["problems"]["copy.canvas.html"]["kind"] == "duplicate_id"
            assert pfm.store.find_one(id=p1.id) is not None

            # 3. Exhausted entry budget keeps everything and records unlisted_folder.
            await _run_check_and_reconcile(pfm, full=True, max_entries=1)
            assert pfm.store.find_one(id=p1.id) is not None
            assert "" in pfm.state["problems"]

            # 4. Fixing the malformed file clears unreadable_file and updates content.
            n1_fixed = n1.copy()
            n1_fixed.content = {**n1.content, "text": "fixed"}
            _write_page(tmp_path / p1.path, p1, [n1_fixed])
            await _run_check_and_reconcile(pfm, full=True)
            assert p1.path not in pfm.state["problems"]
            assert pfm.store.find_one(id=n1.id).content["text"] == "fixed"

            # 5. Deleting the owner (even while unreadable) removes it and returns
            #    retry_paths for the waiting conflict; re-checking loads the copy.
            (tmp_path / p1.path).write_text("broken again", encoding="utf-8")
            await _run_check_and_reconcile(pfm, file_paths={p1.path})
            assert pfm.state["problems"][p1.path]["kind"] == "unreadable_file"

            (tmp_path / p1.path).unlink()
            retry_paths = await _run_check_and_reconcile(pfm, file_paths={p1.path})
            assert pfm.store.find_one(id=p1.id) is None
            assert p1.path not in pfm.state["problems"]
            assert retry_paths == {"copy.canvas.html"}

            await _run_check_and_reconcile(
                pfm, file_paths=retry_paths, retry_paths=retry_paths
            )
            assert pfm.store.find_one(id=p1.id) is not None
            assert pfm.store.find_one(id=p1.id).path == "copy.canvas.html"
            assert pfm.store.find_one(id=n1.id).content["text"] == "from-copy"
            assert "copy.canvas.html" not in pfm.state["problems"]

            # 6. Unreadable folder (chmod 0) keeps its pages and recovers when restored.
            if os.geteuid() != 0:
                locked = tmp_path / "locked"
                p_locked = Page(path="locked/secret.canvas.html")
                _write_page(tmp_path / p_locked.path, p_locked)
                await _run_check_and_reconcile(pfm, full=True)
                assert pfm.store.find_one(id=p_locked.id) is not None

                locked.chmod(0)
                try:
                    await _run_check_and_reconcile(pfm, full=True)
                    assert pfm.store.find_one(id=p_locked.id) is not None
                    assert pfm.state["problems"]["locked"]["kind"] == "unlisted_folder"
                finally:
                    locked.chmod(0o755)

                await _run_check_and_reconcile(pfm, full=True)
                assert "locked" not in pfm.state["problems"]
                assert pfm.store.find_one(id=p_locked.id) is not None
        finally:
            pfm.close()

    asyncio.run(_run())
