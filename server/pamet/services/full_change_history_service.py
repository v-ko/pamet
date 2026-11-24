"""Change history: a copy of the project's commits in a separate SQLite repo.

The web app's storage worker appends commits and owns the history engine: it
checks history, proposes fixes and writes approved fixes through `update`.
The service owns serial worker execution and drains admitted work on close.
Public methods run on the owner loop; private database methods run in workers.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import ParamSpec, TypeVar

from sivkit.libs.model import get_schema_version
from sivkit.storage.commit import Commit
from sivkit.storage.commit_graph import BranchMetadata, CommitGraph
from sivkit.storage.sqlite_vcs_adapter import SqliteVcsAdapter
from sivkit.storage.store_sync_service import SCHEMA_VERSION_HEADER
from sivkit.storage.vcs_adapter import (
    InternalRepoUpdate,
    SchemaVersionMismatchError,
)
from sqlalchemy.exc import DatabaseError, OperationalError

log = logging.getLogger(__name__)

BRANCH = "main"
T = TypeVar("T")
P = ParamSpec("P")


class ParentMismatchError(Exception):
    pass


class HistoryClosedError(RuntimeError):
    pass


class HistoryConflictError(RuntimeError):
    pass


class HistoryUnreadableError(RuntimeError):
    pass


class HistoryCommitNotFoundError(KeyError):
    pass


def _is_unreadable(exc: DatabaseError) -> bool:
    # Locks and other operational errors are not damage to the file.
    return not isinstance(exc, OperationalError)


def _repository_update(
    added_commits: list[Commit] | None = None,
    added_branches: list[BranchMetadata] | None = None,
    updated_branches: list[BranchMetadata] | None = None,
) -> InternalRepoUpdate:
    return InternalRepoUpdate(
        added_commits=added_commits or [],
        removed_commits=[],
        updated_commits=[],
        added_branches=added_branches or [],
        updated_branches=updated_branches or [],
        removed_branches=[],
    )


class FullChangeHistoryService:
    def __init__(self, db_path: Path) -> None:
        self._db_path = db_path
        self._lock = asyncio.Lock()
        self._tasks: set[asyncio.Task] = set()
        self._close_task: asyncio.Task | None = None
        self._closing = False
        self._adapter: SqliteVcsAdapter | None = None
        self._head_commit_id = ""

    @property
    def db_path(self) -> Path:
        return self._db_path

    def _start_worker_task(
        self, method: Callable[P, T], *args: P.args, **kwargs: P.kwargs
    ) -> asyncio.Task[T]:
        """Run a private database method serially; retain it until close can drain it."""
        if self._closing:
            raise HistoryClosedError("Change history is closing")

        async def run() -> T:
            async with self._lock:
                try:
                    return await asyncio.to_thread(method, *args, **kwargs)
                except DatabaseError as exc:
                    if not _is_unreadable(exc):
                        raise
                    raise HistoryUnreadableError(
                        f"History database is unreadable: {exc.orig or exc}"
                    ) from exc

        task = asyncio.create_task(run())
        self._tasks.add(task)
        task.add_done_callback(self._task_done)
        return task

    def _task_done(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if not task.cancelled():
            task.exception()  # Retrieve failures even when the caller disconnected.

    async def append(self, commits: list[Commit]) -> str:
        """Append one batch, preserving order with updates and reads."""
        return await asyncio.shield(self._start_worker_task(self._append, commits))

    async def update(self, update: InternalRepoUpdate, expected_head: str) -> str:
        """Write a fix in one transaction if the head is still `expected_head`."""
        return await asyncio.shield(
            self._start_worker_task(self._update, update, expected_head)
        )

    async def start_new_history(self) -> str:
        """Move an unreadable database aside. Returns the new path of the old file."""
        return await asyncio.shield(self._start_worker_task(self._start_new_history))

    async def commit_graph(self) -> CommitGraph:
        return await asyncio.shield(self._start_worker_task(self._commit_graph))

    async def schema_version(self) -> int:
        return await asyncio.shield(self._start_worker_task(self._schema_version))

    async def check_schema_version(self, header_value: str | None) -> None:
        local_version = await self.schema_version()
        if header_value is None:
            raise SchemaVersionMismatchError(
                local_version, -1, f"Missing {SCHEMA_VERSION_HEADER} header"
            )
        try:
            remote_version = int(header_value)
        except ValueError as exc:
            raise SchemaVersionMismatchError(
                local_version,
                -1,
                f"Invalid {SCHEMA_VERSION_HEADER} header: {header_value!r}",
            ) from exc
        if remote_version != local_version:
            raise SchemaVersionMismatchError(local_version, remote_version)

    async def get_commits(self, ids: list[str]) -> list[Commit]:
        return await asyncio.shield(self._start_worker_task(self._get_commits, ids))

    async def get_commits_page(
        self, branch: str, from_id: str | None, count: int
    ) -> tuple[list[Commit], bool]:
        return await asyncio.shield(
            self._start_worker_task(self._get_commits_page, branch, from_id, count)
        )

    async def close(self) -> None:
        """Refuse new work, drain admitted jobs and close SQLite. Safe to repeat."""
        if self._close_task is None:
            self._closing = True
            self._close_task = asyncio.create_task(self._drain_and_close())
            self._close_task.add_done_callback(self._task_done)
        await asyncio.shield(self._close_task)

    async def _drain_and_close(self) -> None:
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        await asyncio.to_thread(self._close)

    def _load_existing_history(self) -> SqliteVcsAdapter | None:
        """Lazily load existing history without creating a database or branch."""
        if self._adapter is None:
            if not self._db_path.exists():
                return None
            adapter = SqliteVcsAdapter(self._db_path)
            try:
                branch = adapter.get_commit_graph().branch(BRANCH)
            except Exception:
                adapter.close()
                raise
            if branch is not None:
                self._head_commit_id = branch.head_commit_id or ""
            self._adapter = adapter
        return self._adapter

    def _ensure_history_created(self) -> SqliteVcsAdapter:
        """Lazily create the database and main branch before writing history."""
        adapter = self._load_existing_history()
        if adapter is None:
            adapter = SqliteVcsAdapter(self._db_path)
            self._adapter = adapter
        if adapter.get_commit_graph().branch(BRANCH) is None:
            adapter.apply_update(
                _repository_update(added_branches=[BranchMetadata(BRANCH, None)])
            )
        return adapter

    def _append_commits(self, adapter: SqliteVcsAdapter, commits: list[Commit]) -> None:
        expected_parent_id = self._head_commit_id
        for commit in commits:
            if commit.parent_id != expected_parent_id:
                raise ParentMismatchError(
                    f"Commit {commit.id} has parent {commit.parent_id!r}, "
                    f"expected {expected_parent_id!r}"
                )
            expected_parent_id = commit.id
        adapter.apply_update(
            _repository_update(
                added_commits=commits,
                updated_branches=[BranchMetadata(BRANCH, expected_parent_id)],
            )
        )
        self._head_commit_id = expected_parent_id

    def _append(self, commits: list[Commit]) -> str:
        """Append commits on top of the head. Returns the new head id."""
        adapter = self._ensure_history_created()
        self._append_commits(adapter, commits)
        return self._head_commit_id

    def _update(self, update: InternalRepoUpdate, expected_head: str) -> str:
        adapter = self._load_existing_history()
        if adapter is None or self._head_commit_id != expected_head:
            raise HistoryConflictError(
                f"History head is {self._head_commit_id!r}, expected {expected_head!r}"
            )
        # Snapshot caches can refer to removed or changed commits. Drop them
        # first: an interrupted fix then loses only caches.
        for commit_id in adapter.snapshot_commit_ids():
            adapter.delete_snapshot(commit_id)
        adapter.apply_update(update)
        branch = adapter.get_commit_graph().branch(BRANCH)
        self._head_commit_id = (branch.head_commit_id if branch else None) or ""
        return self._head_commit_id

    def _schema_version(self) -> int:
        adapter = self._load_existing_history()
        if adapter is None:
            return get_schema_version()
        return adapter.get_stored_schema_version()

    def _commit_graph(self) -> CommitGraph:
        adapter = self._load_existing_history()
        if adapter is None:
            graph = CommitGraph()
            graph.create_branch(BRANCH)
            return graph
        return adapter.get_commit_graph()

    def _get_commits(self, ids: list[str]) -> list[Commit]:
        adapter = self._load_existing_history()
        return adapter.get_commits(ids) if adapter is not None else []

    def _get_commits_page(
        self, branch: str, from_id: str | None, count: int
    ) -> tuple[list[Commit], bool]:
        commits = self._commit_graph().branch_commits(branch)
        start = 0
        if from_id:
            for index, commit in enumerate(commits):
                if commit.id == from_id:
                    start = index + 1
                    break
            else:
                raise HistoryCommitNotFoundError(from_id)
        selected = commits[start : start + count]
        return self._get_commits(
            [commit.id for commit in selected]
        ), start + count < len(commits)

    def _start_new_history(self) -> str:
        """Move the database aside only if it is unreadable. Recording starts a new one."""
        try:
            adapter = self._load_existing_history()
            if adapter is not None:
                adapter.get_commits()
        except DatabaseError as exc:
            if not _is_unreadable(exc):
                raise
        else:
            raise HistoryConflictError("The history database is readable")
        if self._adapter is not None:
            self._adapter.close()
            self._adapter = None
        timestamp = datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        moved = self._db_path.with_name(f"{self._db_path.stem}.broken-{timestamp}.db")
        for suffix in ("", "-wal", "-shm", "-journal"):
            source = Path(f"{self._db_path}{suffix}")
            if source.exists():
                source.rename(f"{moved}{suffix}")
        self._head_commit_id = ""
        log.warning("Moved unreadable change history to %s", moved)
        return str(moved)

    def _close(self) -> None:
        if self._adapter is not None:
            self._adapter.close()
            self._adapter = None
        log.info("FullChangeHistoryService closed (db: %s)", self._db_path)
