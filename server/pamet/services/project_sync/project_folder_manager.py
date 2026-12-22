from __future__ import annotations

import asyncio
import logging
from collections import Counter
from collections.abc import AsyncGenerator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterator, cast

from sivkit.libs.model import Entity, UnknownFieldBuffer
from sivkit.storage.change import Change
from sivkit.storage.delta import Delta
from sivkit.storage.fs.changes import ApplyResult, Create, Delete, Rename, Replace
from sivkit.storage.fs.names import canonical_key

from pamet.desktop_app.config import (
    create_repo_settings,
    get_repo_settings,
    repo_settings_path,
)
from pamet.model.arrow import Arrow
from pamet.model.page import Page
from pamet.model.service_state import FileSystemState, ProjectProblem
from pamet.services.backup import BackupService
from pamet.services.constants import CANVAS_FILE_EXT, MAX_WALK_ENTRIES
from pamet.storage.canvas_html import dump_canvas_html
from pamet.storage.canvas_reconciler import (
    CanvasReconciler,
    ParsedBatch,
    parse_canvas_files,
)
from pamet.storage.canvas_writes import (
    PageWrite,
    SaveRejected,
    check_page_path,
    rename_cycles,
    target,
    write_changes,
)
from pamet.storage.content_paths import is_metadata_path
from pamet.storage.disk_index import DiskEntry, Fingerprint, file_fingerprint
from pamet.storage.file_storage_adapter import FileStorageAdapter, rebuild_file_index
from pamet.storage.folder_watcher import FolderDiff, FolderWatcher
from pamet.storage.migrations.manager import MigrationManager
from pamet.storage.pamet_in_memory_store import PametInMemoryStore
from pamet.storage.project_walk import (
    IGNORED_DIRS,
    has_nested_project_ancestor,
    is_nested_project_dir,
    iter_canvas_paths,
    matches_exclude,
    walk_project,
)
from pamet.storage.service_utils import (
    CanvasParseError,
    ForeignCanvasFile,
    read_canvas_file,
)

log = logging.getLogger(__name__)

# Problem key in PFM.state["problems"] for watcher startup/runtime failures.
WATCHER_PROBLEM_KEY = "__watcher__"


class FileSaveError(Exception):
    """A file-operation failure already recorded in filesystem state."""

    def __init__(self, error: Exception):
        super().__init__(str(error))
        self.error = error


@dataclass
class ProjectSnapshot:
    """What a project scan read from disk. Not tied to any store or thread."""

    entities: list[Entity] = field(default_factory=list)
    exclude_patterns: list[str] = field(default_factory=list)
    problems: dict[str, ProjectProblem] = field(default_factory=dict)  # by path
    disk_index: dict[str, DiskEntry] = field(default_factory=dict)  # by path
    unknown_fields: UnknownFieldBuffer = field(default_factory=UnknownFieldBuffer)


def scan_project(project_id: str, repo_root: Path) -> ProjectSnapshot:
    """Blocking: migrate, read all .canvas files, rebuild the file index.

    Files that claim an id already loaded from a newer file are duplicates
    and aren't loaded.
    Runs in a worker thread.
    """
    MigrationManager(repo_root).do_all_migrations()

    if not repo_settings_path(repo_root).exists():
        create_repo_settings(repo_root, repo_id=project_id, title=repo_root.name)

    settings = get_repo_settings(repo_root, project_id)
    snapshot = ProjectSnapshot(
        exclude_patterns=[
            pat for pat, enabled in settings.files_exclude.items() if enabled
        ]
    )

    def on_list_error(folder: Path, exc: OSError) -> None:
        log.warning("Failed to list folder %s: %s", folder, exc)
        rel = folder.relative_to(repo_root).as_posix()
        snapshot.problems[rel] = ProjectProblem(
            kind="unlisted_folder", path=rel, reason=exc.strerror or str(exc)
        )

    parsed: list[
        tuple[str, Fingerprint | None, dict[str, Entity], UnknownFieldBuffer]
    ] = []
    for path in walk_project(
        repo_root, snapshot.exclude_patterns, onerror=on_list_error
    ):
        if not path.name.endswith(CANVAS_FILE_EXT) or path.is_dir():
            continue

        rel = path.relative_to(repo_root).as_posix()
        # Stat first: a change during the read then shows as a new fingerprint
        fingerprint = file_fingerprint(path)
        file_unknowns = UnknownFieldBuffer()
        try:
            entities = read_canvas_file(path, repo_root, unknown_buffer=file_unknowns)
        except ForeignCanvasFile:
            continue
        except CanvasParseError as exc:
            log.warning("Failed to parse canvas file %s: %s", path, exc)
            snapshot.problems[rel] = ProjectProblem(
                kind="unreadable_file", path=rel, reason=str(exc)
            )
            snapshot.disk_index[rel] = DiskEntry(fingerprint, read_error=str(exc))
            continue
        parsed.append((rel, fingerprint, entities, file_unknowns))

    # The newest file wins duplicate ids; on a tie, path order decides.
    parsed.sort(key=lambda item: (-(item[1][1] if item[1] else 0), item[0]))
    owners: dict[str, str] = {}  # entity id → owning path
    for rel, fingerprint, entities, file_unknowns in parsed:
        taken = next((id_ for id_ in entities if id_ in owners), None)
        if taken is None:
            owners.update(dict.fromkeys(entities, rel))
            snapshot.entities.extend(entities.values())
            snapshot.unknown_fields.merge_from(file_unknowns)
            role = "owner"
        else:
            snapshot.problems[rel] = ProjectProblem(
                kind="duplicate_id",
                path=rel,
                reason=f"Id {taken} is already loaded from {owners[taken]}",
            )
            role = "duplicate"
        snapshot.disk_index[rel] = DiskEntry(fingerprint, role, ids=tuple(entities))

    rebuild_file_index(repo_root, snapshot.entities)
    return snapshot


class ProjectFolderManager:
    """
    Per-project desktop runtime owner.

    Owns an in-memory entity store (PametInMemoryStore) and all filesystem
    I/O for .canvas files.  File blob storage is delegated to
    ``FileStorageAdapter`` (``self.file_storage``).  The
    ``FileSystemWatcher`` handles change detection.
    """

    def __init__(
        self,
        project_id: str,
        repo_root: Path,
        snapshot: ProjectSnapshot,
        on_state_changed: Callable[[], None] | None = None,
    ):
        self.project_id = project_id
        self.repo_root = Path(repo_root)
        self.store = PametInMemoryStore()
        self.mutation_lock = asyncio.Lock()  # One save or sweep at a time
        self.state: FileSystemState = {
            "saving": False,
            "errors": {},
            "problems": dict(snapshot.problems),
        }
        self._on_state_changed = on_state_changed
        self.disk_index = dict(snapshot.disk_index)
        self.unknown_fields = snapshot.unknown_fields
        self._parse_touched: set[str] | None = None
        self._exclude_patterns = list(snapshot.exclude_patterns)
        for entity in snapshot.entities:
            self.store.insert_one(entity)

        # Subscriber delta stream state (one SSE subscriber per project)
        self._pending_delta = Delta()
        self._delta_queue: asyncio.Queue | None = None
        self._stream_closed = False

        self.fs_watcher = FolderWatcher(
            self.repo_root,
            on_diff=self._on_folder_diff,
            on_error=self._on_watcher_error,
            initial_fingerprints={
                rel: entry.fingerprint for rel, entry in self.disk_index.items()
            },
            file_filter=self._is_canvas_file_allowed,
            dir_filter=self._is_dir_allowed,
            max_entries=MAX_WALK_ENTRIES,
        )
        self._reconciler = CanvasReconciler(
            self.repo_root,
            self.store,
            self.disk_index,
            self.unknown_fields,
            self.state["problems"],
        )

        # Backup service — always present (for querying), scheduling
        # controlled by backups_enabled property
        self.backup_service = BackupService(
            backup_folder=self.repo_root / ".pamet" / "backups",
            store=self.store,
        )
        # Open the index last so failed backup setup cannot leak its engine.
        self.file_storage = FileStorageAdapter(self.repo_root, self.store)

    def _is_dir_allowed(self, name: str, rel_dir: str) -> bool:
        if is_metadata_path(rel_dir) or name in IGNORED_DIRS:
            return False
        if matches_exclude(name, rel_dir, self._exclude_patterns):
            return False
        return not is_nested_project_dir(self.repo_root / rel_dir)

    def _is_canvas_file_allowed(self, rel_path: str) -> bool:
        if is_metadata_path(rel_path):
            return False
        name = Path(rel_path).name
        if not name.endswith(CANVAS_FILE_EXT):
            return False
        return not matches_exclude(name, rel_path, self._exclude_patterns)

    # -- Change stream (external disk changes → SSE) ---------------------------

    async def deltas_stream(self) -> AsyncGenerator[dict[str, Any]]:
        """Async generator yielding delta dicts as external filesystem changes arrive."""
        if self._stream_closed:
            return
        if self._delta_queue is not None:
            raise RuntimeError("Already subscribed — only one subscriber supported")

        self._delta_queue = asyncio.Queue()
        try:
            if not self._pending_delta.is_empty():
                delta_dict = self._pending_delta.asdict()
                self._pending_delta = Delta()
                yield delta_dict

            while True:
                delta_dict = await self._delta_queue.get()
                if delta_dict is None:
                    return
                yield delta_dict
        finally:
            self._delta_queue = None

    def close_stream(self) -> None:
        """End the subscriber, including a response whose generator starts late."""
        self._stream_closed = True
        if self._delta_queue is not None:
            self._delta_queue.put_nowait(None)

    def _emit_delta(self, applied: Delta) -> None:
        if self._stream_closed:
            return
        if self._delta_queue is not None:
            self._delta_queue.put_nowait(applied.asdict())
        else:
            self._pending_delta.merge_with_priority(applied)

    # -- Lifecycle -------------------------------------------------------------

    async def stop(self) -> None:
        """Stop producers and flush backups while the store is available."""
        try:
            self.close_stream()
            await self.fs_watcher.stop_watching()
        finally:
            await self.backup_service.close()

    def close(self) -> None:
        """Release storage after DSS has drained the project's history work."""
        try:
            self.file_storage.close()
        finally:
            self.store.clear()
            self.unknown_fields.clear()

    # -- Project tree walking ---------------------------------------------------

    def _walk_project(
        self,
        root: Path | None = None,
        *,
        budget: list[int] | None = None,
    ) -> Iterator[Path]:
        """Recursively yield all non-ignored paths under *root*."""
        return walk_project(self.repo_root, self._exclude_patterns, root, budget=budget)

    # -- Canvas file I/O -------------------------------------------------------

    def _iter_canvas_page_paths(self) -> Iterator[Path]:
        return iter_canvas_paths(self.repo_root, self._exclude_patterns)

    def compute_bootstrap_delta(self) -> dict[str, Any]:
        """Return the full store state as wire-format DeltaData of CREATE entries."""
        delta = Delta.from_changes(
            [Change.create(entity) for entity in self.store.find()]
        )
        return delta.asdict()

    # -- Saving edits (user edits → filesystem) --------------------------------

    async def _write_applied_delta(
        self,
        applied: Delta,
        *,
        pre_serialized: (
            tuple[list[Any], list[tuple[Any, tuple[str, ...]]]] | None
        ) = None,
        return_succeeded_targets: list[str] | None = None,
    ) -> None:
        """Write an already-applied delta's affected pages to disk.

        Must be called while holding ``self.mutation_lock``. Updates
        ``disk_index``, ``state["errors"]``, ``backup_service``, and
        ``unknown_fields``. Raises ``FileSaveError`` on the first write failure.
        """
        deletes, writes = (
            pre_serialized
            if pre_serialized is not None
            else self._serialize_changes(applied)
        )
        delete_owners = {
            rel: entry.ids[0]
            for rel, entry in self.disk_index.items()
            if entry.role == "owner" and entry.ids
        }
        deleted, written = await write_changes(
            self.repo_root, deletes, [change for change, _ in writes]
        )
        results: list[tuple[ApplyResult, tuple[str, ...]]]
        results = [(result, ()) for result in deleted]
        results += [(result, ids) for result, (_, ids) in zip(written, writes)]
        self._update_disk_index(results)
        if return_succeeded_targets is not None:
            for result, _ in results:
                if result.error is None:
                    return_succeeded_targets.append(target(result.change))
                    if getattr(result.change, "rel", None):
                        return_succeeded_targets.append(result.change.rel)
        for result, ids in results:
            page_id = ids[0] if ids else delete_owners.get(result.change.rel)
            if page_id is None:
                continue
            if result.error is None:
                self.state["errors"].pop(page_id, None)
            else:
                self.state["errors"][page_id] = {
                    "id": page_id,
                    "path": target(result.change),
                    "message": str(result.error),
                }
        succeeded_page_ids = {
            ids[0]
            for result, (_, ids) in zip(written, writes)
            if result.error is None and ids
        }
        if succeeded_page_ids:
            self.backup_service.mark_pages_changed(succeeded_page_ids)
        log.info("Saved %d pages, deleted %d", len(writes), len(deletes))
        error = next((r.error for r, _ in results if r.error), None)
        if error is not None:
            raise FileSaveError(error) from error
        # Removing an unsaved page resolves its error without deleting a foreign file.
        for change in applied.changes():
            if change.is_delete():
                self.unknown_fields.drop(change.entity_id)
                if change.reverse_component.get("type_name") == "Page":
                    if change.entity_id not in delete_owners.values():
                        self.state["errors"].pop(change.entity_id, None)
        if any(change.is_delete() for change in applied.changes()):
            dup_paths = self._reconciler.duplicate_paths()
            if dup_paths:
                self.fs_watcher.invalidate(dup_paths)

    def stage_applied_delta(
        self, applied: Delta
    ) -> tuple[list[Any], list[tuple[Any, tuple[str, ...]]]]:
        """Validate and snapshot disk changes synchronously right after store apply."""
        self._assert_valid_post_apply_page_paths(applied)
        return self._serialize_changes(applied)

    async def save(self, delta_data: dict[str, Any]) -> Delta:
        """Check, apply and write a wire-format delta, one save at a time.

        A rejected delta changes nothing. On a failed write, the in-memory
        store is rolled back, disk_index reflects what actually landed on disk,
        backups are marked only for pages that wrote cleanly, and the first
        error is raised.
        """
        async with self.mutation_lock:
            self.state["saving"] = True
            self.notify_state_changed()
            try:
                delta = Delta.from_data(delta_data)
                self._assert_valid_page_paths(delta)
                applied = self.store.apply_delta(delta)
                try:
                    await self._write_applied_delta(applied)
                    return applied
                except BaseException:
                    self.store.apply_delta(applied.reversed())
                    raise
            finally:
                self.state["saving"] = False
                self.notify_state_changed()

    async def persist_applied_delta(
        self,
        applied: Delta,
        *,
        pre_serialized: (
            tuple[list[Any], list[tuple[Any, tuple[str, ...]]]] | None
        ) = None,
    ) -> bool:
        """Persist a delta already applied to ``self.store`` (e.g. from WSSS).

        Validates affected page paths, writes `.canvas` files, and emits the
        delta to desktop SSE subscribers. On failure, rolls back the in-memory
        store and restores any partially written files on disk so desktop,
        disk, and WSSS clients remain consistent.
        """
        if applied.is_empty():
            return True
        async with self.mutation_lock:
            self.state["saving"] = True
            self.notify_state_changed()
            succeeded_targets: list[str] = []
            try:
                if pre_serialized is None:
                    self._assert_valid_post_apply_page_paths(applied)
                await self._write_applied_delta(
                    applied,
                    pre_serialized=pre_serialized,
                    return_succeeded_targets=succeeded_targets,
                )
            except BaseException:
                log.exception(
                    "Failed to persist WSSS delta for project %s; rolling back",
                    self.project_id,
                )
                reversed_delta = applied.reversed()
                try:
                    self.store.apply_delta(reversed_delta)
                except Exception:
                    log.exception(
                        "Failed to roll back WSSS delta for project %s",
                        self.project_id,
                    )
                if succeeded_targets:
                    await self._restore_partial_disk_changes(
                        reversed_delta, set(succeeded_targets)
                    )
                return False
            finally:
                self.state["saving"] = False
                self.notify_state_changed()
        self._emit_delta(applied)
        return True

    async def _restore_partial_disk_changes(
        self, reversed_delta: Delta, succeeded_targets: set[str]
    ) -> None:
        """Best-effort restore of files that succeeded before another file failed."""
        try:
            rev_deletes, rev_writes = self._serialize_changes(reversed_delta)
            filtered_deletes = [
                d
                for d in rev_deletes
                if d.rel in succeeded_targets or target(d) in succeeded_targets
            ]
            filtered_writes = [
                (w, ids)
                for w, ids in rev_writes
                if w.rel in succeeded_targets or target(w) in succeeded_targets
            ]
            if not filtered_deletes and not filtered_writes:
                return
            deleted, written = await write_changes(
                self.repo_root,
                filtered_deletes,
                [change for change, _ in filtered_writes],
            )
            results: list[tuple[ApplyResult, tuple[str, ...]]] = [
                (result, ()) for result in deleted
            ]
            results += [
                (result, ids) for result, (_, ids) in zip(written, filtered_writes)
            ]
            self._update_disk_index(results)
        except Exception:
            log.exception(
                "Failed to restore partially written files for project %s",
                self.project_id,
            )

    def _assert_valid_post_apply_page_paths(self, applied: Delta) -> None:
        """Validate page paths touched by an already-applied delta."""
        touched_page_ids: set[str] = set()
        for change in applied.changes():
            if change.is_delete():
                continue
            entity = self.store.find_one(id=change.entity_id)
            if isinstance(entity, Page):
                if change.is_create() or "path" in change.forward_component:
                    touched_page_ids.add(entity.id)
        if not touched_page_ids:
            return
        pages = list(cast(Iterator[Page], self.store.find(type=Page)))
        path_counts = Counter(canonical_key(page.path) for page in pages)
        for page in pages:
            if page.id not in touched_page_ids:
                continue
            check_page_path(page.path, self._exclude_patterns)
            if has_nested_project_ancestor(self.repo_root, page.path):
                raise SaveRejected(
                    f"Page path is inside a nested Pamet project: {page.path!r}"
                )
            if path_counts[canonical_key(page.path)] > 1:
                raise SaveRejected(f"Two pages would share the path {page.path!r}")

    def notify_state_changed(self) -> None:
        if self._on_state_changed is not None:
            self._on_state_changed()

    def _assert_valid_page_paths(self, delta: Delta) -> None:
        """Raise if a created or renamed page has an invalid or colliding path.

        Neither the delta nor the store is modified. Build a temporary map of
        paths after the whole delta, so swaps and reuse of deleted paths are
        allowed. Existing collisions unrelated to these changes are left alone.
        """
        proposed_paths: dict[str, Any] = {}  # Unvalidated values from the delta.
        pages = cast(Iterator[Page], self.store.find(type=Page))
        final_paths_by_page = {page.id: page.path for page in pages}
        for change in delta.changes():
            forward = change.forward_component
            current = self.store.find_one(id=change.entity_id)
            if change.is_delete():
                final_paths_by_page.pop(change.entity_id, None)
            elif change.is_create() and forward.get("type_name") == "Page":
                proposed_paths[change.entity_id] = forward.get("path")
            elif isinstance(current, Page) and "path" in forward:
                if forward["path"] != current.path:
                    proposed_paths[change.entity_id] = forward["path"]
        for page_id, rel in proposed_paths.items():
            check_page_path(rel, self._exclude_patterns)
            if has_nested_project_ancestor(self.repo_root, rel):
                raise SaveRejected(
                    f"Page path is inside a nested Pamet project: {rel!r}"
                )
            final_paths_by_page[page_id] = rel
        # Compare final destinations using portable, case-insensitive path keys.
        path_counts = Counter(
            canonical_key(path) for path in final_paths_by_page.values()
        )
        for rel in proposed_paths.values():
            if path_counts[canonical_key(rel)] > 1:
                raise SaveRejected(f"Two pages would share the path {rel!r}")

    def _serialize_changes(
        self, applied: Delta
    ) -> tuple[list[Delete], list[tuple[PageWrite, tuple[str, ...]]]]:
        """File changes for an applied delta, each write with its page's ids.

        The disk index decides each page's change: without a file it's a
        Create, with a file at another path a Rename, else a Replace. Pages
        that swap paths replace each other's files. Only a page's own file
        is deleted.
        """
        pages_to_write: set[str] = set()
        deleted_pages: set[str] = set()

        for change in applied.changes():
            if change.is_delete():
                # Entity is gone from the store; use reverse_component
                # (full old state from Change.delete → dump_to_dict).
                rev = change.reverse_component
                if rev.get("type_name") == "Page":
                    deleted_pages.add(change.entity_id)
                else:
                    parent_id = rev.get("parent_id", "")
                    if parent_id:
                        pages_to_write.add(parent_id)

            elif change.is_create():
                entity = self.store.find_one(id=change.entity_id)
                if entity is None:
                    continue
                if isinstance(entity, Page):
                    pages_to_write.add(entity.id)
                elif entity.parent_id:
                    pages_to_write.add(entity.parent_id)

            elif change.is_update():
                entity = self.store.find_one(id=change.entity_id)
                if entity is None:
                    continue
                if isinstance(entity, Page):
                    pages_to_write.add(entity.id)
                elif entity.parent_id:
                    pages_to_write.add(entity.parent_id)
                    # Reparented child: also rewrite old parent page
                    old_parent_id = change.reverse_component.get("parent_id")
                    if old_parent_id:
                        pages_to_write.add(old_parent_id)

        pages_to_write -= deleted_pages

        owners = {
            entry.ids[0]: rel
            for rel, entry in self.disk_index.items()
            if entry.role == "owner" and entry.ids
        }
        deletes = [Delete(owners[p]) for p in deleted_pages if p in owners]
        pages = [
            serialized
            for page_id in pages_to_write
            if (serialized := self._serialize_page(page_id)) is not None
        ]
        renames = {
            owners[ids[0]]: rel
            for rel, _, ids in pages
            if owners.get(ids[0], rel) != rel
        }
        swapped = rename_cycles(renames)

        writes: list[tuple[PageWrite, tuple[str, ...]]] = []
        for rel, data, ids in pages:
            old = owners.get(ids[0])
            if old is None:
                writes.append((Create(rel, data), ids))
            elif old == rel or old in swapped:
                writes.append((Replace(rel, data), ids))
            else:
                writes.append((Rename(old, rel, data), ids))
        return deletes, writes

    def _serialize_page(
        self, page_id: str
    ) -> tuple[str, bytes, tuple[str, ...]] | None:
        page_entity = self.store.find_one(id=page_id)
        if page_entity is None:
            log.warning("Cannot write page %s: not found in store", page_id)
            return None

        # The path is inferred on read
        file_data = self.unknown_fields.dump(page_entity)
        page_path = file_data.pop("path", "")
        children = list(self.store.find(parent_id=page_id))
        file_data["notes"] = [
            self.unknown_fields.dump(c) for c in children if not isinstance(c, Arrow)
        ]
        file_data["arrows"] = [
            self.unknown_fields.dump(c) for c in children if isinstance(c, Arrow)
        ]
        data = dump_canvas_html(file_data).encode("utf-8")
        ids = (page_id, *(child.id for child in children))
        return page_path, data, ids

    def _update_disk_index(
        self, results: list[tuple[ApplyResult, tuple[str, ...]]]
    ) -> None:
        """Record what each change left on disk. A refused change left nothing."""
        # Vacated paths first: in a rename chain one page's old path is another's new
        for result, _ in results:
            change = result.change
            if result.error is None and isinstance(change, Delete):
                self._forget(change.rel)
            elif result.error is None and isinstance(change, Rename):
                self._forget(change.old)
        for result, ids in results:
            if isinstance(result.error, OSError):
                self._restat(result.change, ids)
            elif result.error is None and result.fingerprint is not None:
                self._own(target(result.change), result.fingerprint, ids)

    def _restat(self, change: PageWrite | Delete, ids: tuple[str, ...]) -> None:
        """After an OSError the change's paths are unknown: stat them again."""
        rel = target(change)
        current = file_fingerprint(self.repo_root / rel)
        entry = self.disk_index.get(rel)
        written = False
        if current is None:
            self._forget(rel)
        elif ids and (entry is None or entry.fingerprint != current):
            self._own(rel, current, ids)
            written = True
        if isinstance(change, Rename):
            old = file_fingerprint(self.repo_root / change.old)
            old_entry = self.disk_index.get(change.old)
            # The same file where names ignore case
            if old is None or old == current:
                self._forget(change.old)
            elif written and old_entry and old_entry.ids[:1] == ids[:1]:
                # The new file owns the page, as the next load would decide
                old_entry.role = "duplicate"

    def _own(self, rel: str, fingerprint: Fingerprint, ids: tuple[str, ...]) -> None:
        self.disk_index[rel] = DiskEntry(fingerprint, "owner", ids=ids)
        self.state["problems"].pop(rel, None)
        self.fs_watcher.record_write(rel, fingerprint)
        if self._parse_touched is not None:
            self._parse_touched.add(rel)

    def _forget(self, rel: str) -> None:
        self.disk_index.pop(rel, None)
        self.state["problems"].pop(rel, None)
        self.fs_watcher.record_delete(rel)
        if self._parse_touched is not None:
            self._parse_touched.add(rel)

    # -- Reconciling FolderDiff (external disk → store) ------------------------

    def _on_watcher_error(self, reason: str) -> None:
        if WATCHER_PROBLEM_KEY not in self.state["problems"]:
            self.state["problems"][WATCHER_PROBLEM_KEY] = {
                "kind": "watcher_error",
                "path": "",
                "reason": reason,
            }
            self.notify_state_changed()

    async def _on_folder_diff(self, diff: FolderDiff) -> set[str]:
        """FolderWatcher callback: parse changed files off-thread, then reconcile."""
        if diff.root_missing:
            async with self.mutation_lock:
                if self._reconciler.record_root_missing():
                    self.notify_state_changed()
            return set()

        files_to_parse = dict(diff.changed)
        if diff.full:
            for rel, entry in self.disk_index.items():
                if rel in diff.deleted or rel in files_to_parse:
                    continue
                if entry.read_error is not None or entry.role == "duplicate":
                    if rel in self.fs_watcher.fingerprints:
                        files_to_parse[rel] = self.fs_watcher.fingerprints[rel]

        touched: set[str] = set()
        self._parse_touched = touched
        try:
            batch = (
                await asyncio.to_thread(
                    parse_canvas_files, self.repo_root, files_to_parse
                )
                if files_to_parse
                else ParsedBatch()
            )
            async with self.mutation_lock:
                applied, affected_pages, retry_paths, problems_changed = (
                    self._reconciler.reconcile(diff, batch, skipped_paths=touched)
                )
                if affected_pages:
                    self.backup_service.mark_pages_changed(affected_pages)
                if problems_changed:
                    self.notify_state_changed()
        finally:
            self._parse_touched = None

        if not applied.is_empty():
            self._emit_delta(applied)
        return retry_paths | touched
