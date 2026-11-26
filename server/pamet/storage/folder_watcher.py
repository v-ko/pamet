"""Generic, store-agnostic filesystem watcher with fingerprint tracking.

Uses ``watchdog`` purely as a hint source: the observer thread forwards
changed file and directory paths onto the asyncio loop, which debounces them
and runs a single-flight worker-thread check (``stat()`` for file hints,
scoped ``iterdir()`` for directory hints and startup/fallback checks).

Maintains an in-memory ``fingerprints`` map (``rel_path -> Fingerprint``) and
exposes ``record_write`` / ``record_delete`` so callers can suppress their own
writes without external locks. Knows nothing about Pamet, stores, or canvas
files.
"""

from __future__ import annotations

import asyncio
import logging
import os
import sys
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from watchdog.events import FileSystemEvent, FileSystemEventHandler
from watchdog.observers import Observer

from pamet.storage.disk_index import Fingerprint, file_fingerprint

log = logging.getLogger(__name__)

# Coalesce rapid create/delete/rename sequences (e.g. atomic editor saves).
DEFAULT_DEBOUNCE_S = 0.1

# Interval to check whether the watchdog observer thread is still alive
# (zero disk I/O while healthy).
OBSERVER_HEALTH_CHECK_S = 60.0

DEFAULT_MAX_WALK_ENTRIES = 50_000

# Events we act on; Linux inotify also emits opened/closed which would retrigger
# checks from our own reads.
_RELEVANT_EVENT_TYPES = frozenset({"created", "deleted", "modified", "moved"})


@dataclass
class FolderDiff:
    """Generic filesystem delta emitted by ``FolderWatcher``."""

    full: bool
    root_missing: bool = False
    # Matching files whose fingerprint changed (or were explicitly retried).
    changed: dict[str, Fingerprint | None] = field(default_factory=dict)
    # Matching files that disappeared since the last known fingerprint state.
    deleted: set[str] = field(default_factory=set)
    # Directories that could not be listed or hit the entry budget.
    incomplete_dirs: dict[str, str] = field(default_factory=dict)
    # Directories whose direct listing completed.
    complete_dirs: set[str] = field(default_factory=set)
    # Non-ignored subdirectories observed while listing parents.
    seen_dirs: set[str] = field(default_factory=set)

    def has_updates(self) -> bool:
        return bool(
            self.root_missing
            or self.changed
            or self.deleted
            or self.incomplete_dirs
            or self.complete_dirs
        )


def _known_dirs(fingerprints: dict[str, Fingerprint | None]) -> set[str]:
    dirs: set[str] = {""}
    for rel in fingerprints:
        parent = Path(rel).parent.as_posix()
        while parent and parent != ".":
            dirs.add(parent)
            parent = Path(parent).parent.as_posix()
    return dirs


def _is_dir_allowed(
    root: Path,
    rel_dir: str,
    dir_filter: Callable[[str, str], bool] | None,
) -> bool:
    if not rel_dir:
        return True
    cur_rel = ""
    cur_path = root
    for part in rel_dir.split("/"):
        cur_rel = f"{cur_rel}/{part}" if cur_rel else part
        cur_path = cur_path / part
        if dir_filter is not None and not dir_filter(part, cur_rel):
            return False
        if cur_path.is_symlink():
            return False
    return True


def _ancestors(rel_path: str) -> list[str]:
    parts = rel_path.split("/")[:-1]
    anc = [""]
    cur = ""
    for part in parts:
        cur = f"{cur}/{part}" if cur else part
        anc.append(cur)
    return anc


def check_disk(
    root: Path,
    fingerprints: dict[str, Fingerprint | None],
    *,
    file_paths: set[str] | None = None,
    dir_paths: set[str] | None = None,
    full: bool = False,
    retry_paths: set[str] | None = None,
    file_filter: Callable[[str], bool] | None = None,
    dir_filter: Callable[[str, str], bool] | None = None,
    max_entries: int = DEFAULT_MAX_WALK_ENTRIES,
) -> FolderDiff:
    """Blocking worker-thread disk check.

    - For ``file_paths``: only ``stat()``s each matching file (O(changed files)).
    - For ``dir_paths`` (or ``full=True``): lists those directories and recurses
      only into newly discovered subdirectories not yet in ``fingerprints``.
    """
    diff = FolderDiff(full=full)
    if not root.is_dir():
        diff.root_missing = True
        return diff

    retries = retry_paths or set()
    seen_files: dict[str, Fingerprint | None] = {}

    # 1. Scoped directory walk (or full walk)
    start_dirs: list[str] = []
    if full:
        start_dirs = [""]
    elif dir_paths:
        for d in sorted(dir_paths):
            d_norm = "" if d in ("", ".") else d.strip("/")
            if d_norm and not _is_dir_allowed(root, d_norm, dir_filter):
                continue
            start_dirs.append(d_norm)

    if start_dirs:
        known_dirs = _known_dirs(fingerprints)
        budget = max_entries
        budget_exhausted = False
        visited: set[str] = set()
        stack: list[str] = list(reversed(start_dirs))

        while stack:
            rel_dir = stack.pop()
            if rel_dir in visited:
                continue
            visited.add(rel_dir)

            dir_path = root if rel_dir == "" else root / rel_dir
            if rel_dir != "" and dir_path.is_symlink():
                continue
            if not dir_path.exists() or not dir_path.is_dir():
                continue

            if budget_exhausted:
                diff.incomplete_dirs[rel_dir] = (
                    f"Entry budget of {max_entries} exceeded"
                )
                continue

            try:
                dir_iter = dir_path.iterdir()
            except OSError as exc:
                diff.incomplete_dirs[rel_dir] = exc.strerror or str(exc)
                continue

            dir_complete = True
            subdirs_to_visit: list[str] = []

            try:
                for entry in dir_iter:
                    if budget <= 0:
                        budget_exhausted = True
                        dir_complete = False
                        diff.incomplete_dirs[rel_dir] = (
                            f"Entry budget of {max_entries} exceeded"
                        )
                        break
                    budget -= 1

                    if entry.is_symlink():
                        continue

                    rel = entry.relative_to(root).as_posix()
                    if entry.is_dir(follow_symlinks=False):
                        if dir_filter is not None and not dir_filter(entry.name, rel):
                            continue
                        diff.seen_dirs.add(rel)
                        if full or rel not in known_dirs:
                            subdirs_to_visit.append(rel)
                    elif entry.is_file(follow_symlinks=False):
                        if file_filter is not None and not file_filter(rel):
                            continue
                        seen_files[rel] = file_fingerprint(entry)
            except OSError as exc:
                dir_complete = False
                diff.incomplete_dirs[rel_dir] = exc.strerror or str(exc)

            if dir_complete:
                diff.complete_dirs.add(rel_dir)

            for sub in reversed(sorted(subdirs_to_visit)):
                stack.append(sub)

        # Compare walked files against fingerprints
        for rel, fp in seen_files.items():
            prev_exists = rel in fingerprints
            prev_fp = fingerprints.get(rel)
            if (
                not prev_exists
                or fp is None
                or prev_fp != fp
                or rel in retries
                or (full and prev_fp is None)
            ):
                diff.changed[rel] = fp

        # Infer deletions under completely-listed directories
        for rel in fingerprints:
            if rel in seen_files:
                continue
            anc = _ancestors(rel)
            if any(d in diff.incomplete_dirs for d in anc):
                continue
            parent = anc[-1]
            if parent in diff.complete_dirs:
                diff.deleted.add(rel)
                continue
            for idx in range(1, len(anc)):
                folder = anc[idx]
                folder_parent = anc[idx - 1]
                if (
                    folder_parent in diff.complete_dirs
                    and folder not in diff.seen_dirs
                    and folder not in diff.complete_dirs
                    and folder not in diff.incomplete_dirs
                ):
                    diff.deleted.add(rel)
                    break

    # 2. Direct file-hint stat() pass (skips files already handled by dir walk)
    if file_paths:
        for rel in sorted(file_paths):
            if rel in seen_files or rel in diff.deleted:
                continue
            if file_filter is not None and not file_filter(rel):
                continue
            parent = Path(rel).parent.as_posix()
            if parent not in ("", ".") and not _is_dir_allowed(
                root, parent, dir_filter
            ):
                if rel in fingerprints:
                    diff.deleted.add(rel)
                continue
            full_path = root / rel
            if full_path.is_symlink() or not full_path.is_file(follow_symlinks=False):
                if rel in fingerprints:
                    diff.deleted.add(rel)
                continue
            fp = file_fingerprint(full_path)
            prev_exists = rel in fingerprints
            prev_fp = fingerprints.get(rel)
            if not prev_exists or fp is None or prev_fp != fp or rel in retries:
                diff.changed[rel] = fp

    return diff


class _WatchdogHandler(FileSystemEventHandler):
    """Forwards watchdog events from the observer thread onto the asyncio loop."""

    def __init__(self, watcher: FolderWatcher, loop: asyncio.AbstractEventLoop):
        self._watcher = watcher
        self._loop = loop

    def on_any_event(self, event: FileSystemEvent) -> None:
        event_type = event.event_type
        if event_type not in _RELEVANT_EVENT_TYPES:
            return
        is_dir = bool(getattr(event, "is_directory", False))
        if is_dir and event_type == "modified":
            # OSes emit DirModifiedEvent whenever a child file changes; the
            # child's own file event already handles it via O(1) stat().
            return
        paths: list[str] = []
        src = getattr(event, "src_path", None)
        if src:
            paths.append(os.fsdecode(src))
        dest = getattr(event, "dest_path", None)
        if dest:
            paths.append(os.fsdecode(dest))
        if not paths:
            return
        try:
            self._loop.call_soon_threadsafe(
                self._watcher._on_fs_event, paths, is_dir, event_type
            )
        except RuntimeError:
            # Event loop already closed during teardown.
            pass


class FolderWatcher:
    """Reusable watchdog-backed folder watcher with fingerprint tracking."""

    def __init__(
        self,
        root: Path,
        *,
        on_diff: Callable[[FolderDiff], Awaitable[set[str] | None]],
        on_error: Callable[[str], None] | None = None,
        initial_fingerprints: dict[str, Fingerprint | None] | None = None,
        file_filter: Callable[[str], bool] | None = None,
        dir_filter: Callable[[str, str], bool] | None = None,
        debounce_s: float = DEFAULT_DEBOUNCE_S,
        health_check_interval_s: float = OBSERVER_HEALTH_CHECK_S,
        max_entries: int = DEFAULT_MAX_WALK_ENTRIES,
        observer_factory: type = Observer,
    ):
        self.root = Path(root)
        self._on_diff = on_diff
        self._on_error = on_error
        self.fingerprints: dict[str, Fingerprint | None] = (
            dict(initial_fingerprints) if initial_fingerprints else {}
        )
        self._file_filter = file_filter
        self._dir_filter = dir_filter
        self._debounce_s = debounce_s
        self._health_check_interval_s = health_check_interval_s
        self._max_entries = max_entries
        self._observer_factory = observer_factory

        self._observer: Any = None
        self._handler: _WatchdogHandler | None = None
        self._extra_watches: dict[str, Any] = {}  # Linux moved-in dir watches
        self._loop: asyncio.AbstractEventLoop | None = None
        self._started = False
        self._stopped = False
        self._observer_failed = False

        # Coalescing state (mutated strictly on the event loop)
        self._pending_files: set[str] = set()
        self._pending_dirs: set[str] = set()
        self._pending_full = False
        self._pending_retry_paths: set[str] = set()
        self._in_flight_touched: set[str] | None = None
        self._debounce_handle: asyncio.TimerHandle | None = None
        self._check_task: asyncio.Task | None = None
        self._monitor_task: asyncio.Task | None = None

    def record_write(self, rel: str, fp: Fingerprint | None) -> None:
        """Record an application-originated write so the watcher ignores it."""
        self.fingerprints[rel] = fp
        if self._in_flight_touched is not None:
            self._in_flight_touched.add(rel)

    def record_delete(self, rel: str) -> None:
        """Record an application-originated delete so the watcher ignores it."""
        self.fingerprints.pop(rel, None)
        if self._in_flight_touched is not None:
            self._in_flight_touched.add(rel)

    def invalidate(self, paths: Iterable[str]) -> None:
        """Force re-checking specific file paths (e.g. after a conflict clears)."""
        if self._stopped or not self._started:
            return
        added = False
        for rel in paths:
            self._pending_retry_paths.add(rel)
            self._pending_files.add(rel)
            added = True
        if added:
            self._ensure_check_running()

    def start_watching(self) -> None:
        """Start the watchdog observer, startup full check, and liveness monitor."""
        if self._started or self._stopped:
            return
        self._loop = asyncio.get_running_loop()
        self._started = True

        try:
            observer = self._observer_factory()
            handler = _WatchdogHandler(self, self._loop)
            observer.schedule(handler, str(self.root), recursive=True)
            observer.start()
            self._observer = observer
            self._handler = handler
            log.info("[FolderWatcher] Watching %s via watchdog", self.root)
        except Exception as exc:
            log.warning(
                "[FolderWatcher] Failed to start watchdog on %s: %s",
                self.root,
                exc,
            )
            self._observer = None
            self._observer_failed = True
            self._report_error(
                f"File watcher could not start ({exc}). External file changes "
                "will not sync automatically; exclude large folders or increase "
                "your OS watch limit, then reload."
            )

        if not self._observer_failed and self._health_check_interval_s > 0:
            self._monitor_task = asyncio.create_task(self._monitor_loop())

        # Single startup full check covers edits made between initial scan and watch start.
        self.request_full_check()

    def _report_error(self, reason: str) -> None:
        if self._on_error is not None:
            self._on_error(reason)

    async def stop_watching(self) -> None:
        """Stop the observer, cancel timers, and wait for any running check."""
        self._stopped = True
        if self._debounce_handle is not None:
            self._debounce_handle.cancel()
            self._debounce_handle = None
        self._pending_files.clear()
        self._pending_dirs.clear()
        self._pending_full = False
        self._pending_retry_paths.clear()

        if self._monitor_task is not None:
            self._monitor_task.cancel()
            try:
                await self._monitor_task
            except asyncio.CancelledError:
                pass
            self._monitor_task = None

        observer = self._observer
        self._observer = None
        self._handler = None
        self._extra_watches.clear()
        if observer is not None:
            try:
                observer.stop()
                await asyncio.to_thread(observer.join, 5.0)
            except Exception:
                log.exception("[FolderWatcher] Failed stopping watchdog observer")

        if self._check_task is not None:
            try:
                await self._check_task
            except Exception:
                log.exception("[FolderWatcher] Running check failed during stop")
            self._check_task = None

    def request_full_check(self) -> None:
        """Schedule a full project check (startup or fallback poll)."""
        if self._stopped or not self._started:
            return
        self._pending_full = True
        self._pending_dirs.clear()
        self._pending_files.clear()
        if self._debounce_handle is not None:
            self._debounce_handle.cancel()
            self._debounce_handle = None
        self._ensure_check_running()

    def _unschedule_linux_watches_under(self, rel_dir: str) -> None:
        prefix = f"{rel_dir}/"
        stale_keys = [
            k for k in self._extra_watches if k == rel_dir or k.startswith(prefix)
        ]
        for key in stale_keys:
            watch = self._extra_watches.pop(key, None)
            if watch is not None and self._observer is not None:
                try:
                    self._observer.unschedule(watch)
                except Exception:
                    pass

    def _maybe_schedule_linux_dir_watch(self, rel_dir: str, event_type: str) -> None:
        """Work around watchdog #1094 on Linux where moved-in dirs aren't watched."""
        if not sys.platform.startswith("linux"):
            return
        if self._observer is None or self._handler is None:
            return
        full_dir = self.root / rel_dir
        if event_type == "deleted" or not full_dir.is_dir():
            self._unschedule_linux_watches_under(rel_dir)
            return
        if event_type not in ("created", "moved") or rel_dir in self._extra_watches:
            return
        if not _is_dir_allowed(self.root, rel_dir, self._dir_filter):
            return
        try:
            watch = self._observer.schedule(
                self._handler, str(full_dir), recursive=True
            )
            self._extra_watches[rel_dir] = watch
        except Exception as exc:
            log.warning(
                "[FolderWatcher] Failed to watch moved-in dir %s: %s",
                full_dir,
                exc,
            )

    def _on_fs_event(
        self, paths: list[str], is_directory: bool, event_type: str
    ) -> None:
        """Loop-thread callback invoked by ``_WatchdogHandler``."""
        if self._stopped or not self._started:
            return
        added = False
        for raw_path in paths:
            try:
                rel = Path(raw_path).relative_to(self.root).as_posix()
            except ValueError:
                continue
            if rel == ".":
                self._pending_dirs.add("")
                added = True
                continue

            if is_directory:
                parent = Path(rel).parent.as_posix()
                parent = "" if parent == "." else parent
                if parent == "" or _is_dir_allowed(self.root, parent, self._dir_filter):
                    self._pending_dirs.add(parent)
                    added = True
                if _is_dir_allowed(self.root, rel, self._dir_filter):
                    self._pending_dirs.add(rel)
                    added = True
                    self._maybe_schedule_linux_dir_watch(rel, event_type)
            else:
                if self._file_filter is None or self._file_filter(rel):
                    self._pending_files.add(rel)
                    added = True

        if not added:
            return

        if self._pending_full:
            self._ensure_check_running()
            return

        if self._debounce_handle is not None:
            self._debounce_handle.cancel()
        assert self._loop is not None
        self._debounce_handle = self._loop.call_later(
            self._debounce_s, self._on_debounce_fired
        )

    def _on_debounce_fired(self) -> None:
        self._debounce_handle = None
        if self._stopped:
            return
        self._ensure_check_running()

    def _ensure_check_running(self) -> None:
        if self._stopped:
            return
        if self._check_task is not None and not self._check_task.done():
            return
        self._check_task = asyncio.create_task(self._run_check_loop())

    async def _monitor_loop(self) -> None:
        """Periodically verify the observer and its emitters are alive (zero disk I/O)."""
        try:
            while not self._stopped and not self._observer_failed:
                await asyncio.sleep(self._health_check_interval_s)
                if self._stopped:
                    return
                observer = self._observer
                emitters = getattr(observer, "emitters", None)
                emitters_dead = emitters is not None and (
                    not emitters or any(not e.is_alive() for e in emitters)
                )
                if observer is not None and (
                    (hasattr(observer, "is_alive") and not observer.is_alive())
                    or emitters_dead
                ):
                    self._observer = None
                    self._handler = None
                    self._extra_watches.clear()
                    self._observer_failed = True
                    self._report_error(
                        "File watcher stopped unexpectedly. External file changes "
                        "will not sync automatically; exclude large folders or increase "
                        "your OS watch limit, then reload."
                    )
                    return
        except asyncio.CancelledError:
            return

    async def _run_check_loop(self) -> None:
        """Drain queued file/dir hints one check at a time."""
        try:
            while not self._stopped and (
                self._pending_full
                or self._pending_dirs
                or self._pending_files
                or self._pending_retry_paths
            ):
                full = self._pending_full
                dir_paths = None if full else set(self._pending_dirs)
                file_paths = None if full else set(self._pending_files)
                retry_paths = set(self._pending_retry_paths)
                self._pending_full = False
                self._pending_dirs.clear()
                self._pending_files.clear()
                self._pending_retry_paths.clear()

                if full or dir_paths:
                    fp_snapshot = dict(self.fingerprints)
                else:
                    fp_snapshot = {
                        rel: self.fingerprints[rel]
                        for rel in (file_paths or ())
                        if rel in self.fingerprints
                    }
                touched: set[str] = set()
                self._in_flight_touched = touched
                try:
                    diff = await asyncio.to_thread(
                        check_disk,
                        self.root,
                        fp_snapshot,
                        file_paths=file_paths,
                        dir_paths=dir_paths,
                        full=full,
                        retry_paths=retry_paths or None,
                        file_filter=self._file_filter,
                        dir_filter=self._dir_filter,
                        max_entries=self._max_entries,
                    )
                finally:
                    self._in_flight_touched = None

                if self._stopped:
                    return

                # Skip paths touched by concurrent application writes and re-check them next pass.
                if touched:
                    for rel in touched:
                        diff.changed.pop(rel, None)
                        diff.deleted.discard(rel)
                        self._pending_files.add(rel)

                if not diff.root_missing:
                    for rel, fp in diff.changed.items():
                        self.fingerprints[rel] = fp
                    for rel in diff.deleted:
                        self.fingerprints.pop(rel, None)

                if diff.has_updates() or diff.full:
                    retry_next = await self._on_diff(diff)
                    if retry_next and not self._stopped:
                        for rel in retry_next:
                            self._pending_retry_paths.add(rel)
                            self._pending_files.add(rel)

                if (
                    self._pending_full
                    or self._pending_dirs
                    or self._pending_files
                    or self._pending_retry_paths
                ):
                    if self._debounce_handle is not None:
                        self._debounce_handle.cancel()
                        self._debounce_handle = None
        except Exception:
            log.exception("[FolderWatcher] Check loop error for %s", self.root)
