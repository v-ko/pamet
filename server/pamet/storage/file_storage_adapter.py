"""File blob storage adapter.

Owns the on-disk file blob I/O and the ``FileIndex`` content-hash cache.
Composed into ``ProjectFolderManager`` as ``pfm.file_storage``.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Iterable, Mapping
from pathlib import Path

from sivkit.libs.model import Entity
from sivkit.storage.fs.names import canonical_key
from sivkit.storage.fs.ops import (
    Fingerprint,
    UnsafePath,
    check_new_path,
    create_new,
    delete,
    make_folder,
    resolve_in_root,
)

from pamet.model.drawio_note import DrawioNote
from pamet.model.note import Note
from pamet.services.constants import MAX_CANVAS_FILE_BYTES
from pamet.storage.content_paths import check_media_path
from pamet.storage.disk_index import file_fingerprint
from pamet.storage.file_index import FileIndex, content_hash

log = logging.getLogger(__name__)

# Maximum blob size we will read during background watcher hashing.
MAX_BLOB_HASH_BYTES = MAX_CANVAS_FILE_BYTES


class ConcurrentFileWrite(Exception):
    """Raised when a file changed or appeared truncated while being read and hashed."""


def entity_file_refs(entity: Entity) -> list[str]:
    """Return project-relative blob paths referenced by *entity*."""
    if isinstance(entity, DrawioNote):
        path = entity.diagram_path
        return [path] if isinstance(path, str) and path else []
    if isinstance(entity, Note):
        content = getattr(entity, "content", None)
        if isinstance(content, Mapping):
            image_ref = content.get("image")
            if isinstance(image_ref, Mapping):
                path = image_ref.get("path")
                if isinstance(path, str) and path:
                    return [path]
    return []


def _index_path(repo_root: Path) -> Path:
    return repo_root / ".pamet" / "file-index.db"


def rebuild_file_index(repo_root: Path, entities: Iterable[Entity]) -> None:
    """Rebuild the content-hash index from file paths referenced in notes."""
    referenced: dict[str, Path] = {}
    for entity in entities:
        for rel in entity_file_refs(entity):
            try:
                check_media_path(rel)
                abs_path = resolve_in_root(repo_root, rel)
            except (UnsafePath, OSError):
                continue
            if abs_path.is_file():
                referenced[rel] = abs_path

    index = FileIndex(_index_path(repo_root))
    try:
        index.rebuild(referenced)
    finally:
        index.close()


class FileStorageAdapter:
    """Blob storage for media files within a project repo."""

    def __init__(self, repo_root: Path, store) -> None:
        self._repo_root = repo_root
        self._store = store
        self._index = FileIndex(_index_path(repo_root))
        # One media write at a time: keeps the case check, the disk and the index in order
        self._lock = asyncio.Lock()

    # -- Lifecycle -------------------------------------------------------------

    def close(self) -> None:
        """Release the index after admitted operations have drained."""
        self._index.close()

    # -- Blob I/O --------------------------------------------------------------

    async def add(self, rel: str, data: bytes) -> str:
        """Write a new file blob at the project-relative path; returns its content hash.

        Raises `UnsafePath`, `UnsafeName`, or `Conflict` if a file is already there.
        """
        check_media_path(rel)
        async with self._lock:
            hash_, mtime_ns = await asyncio.to_thread(
                _write_new, self._repo_root, rel, data
            )
            self._index.put(rel, hash_, mtime_ns)
            return hash_

    def get_path(self, relative_path: str) -> Path | None:
        """Resolve the on-disk path for a project-relative path.

        Returns ``None`` if the file doesn't exist on disk.
        """
        try:
            check_media_path(relative_path)
            path = resolve_in_root(self._repo_root, relative_path)
        except UnsafePath:
            return None
        if not path.exists():
            return None
        return path

    def get_hash(self, relative_path: str) -> str | None:
        """Return the cached content hash for a project-relative path."""
        return self._index.get_hash(relative_path)

    async def remove_by_path(self, rel: str) -> bool:
        """Delete a file blob from disk by path. Returns ``True`` if deleted."""
        check_media_path(rel)
        async with self._lock:
            deleted = await asyncio.to_thread(_delete, self._repo_root, rel)
            if deleted:
                self._index.remove(rel)
            return deleted

    async def refresh_file(self, rel: str) -> tuple[str, Fingerprint] | None:
        """Read *rel* from disk, compute its hash from actual bytes, and update FileIndex.

        Returns ``(content_hash, fingerprint)`` or ``None`` if the file does not
        exist on disk. Raises ``ConcurrentFileWrite`` if the file's fingerprint
        changed while reading or appears mid-write/truncated, or ``UnsafePath`` /
        ``OSError`` on failure. FileIndex SQLite updates are best-effort.
        """
        check_media_path(rel)
        result = await asyncio.to_thread(_read_and_hash, self._repo_root, rel)
        async with self._lock:
            try:
                if result is None:
                    self._index.remove(rel)
                else:
                    digest, fp = result
                    self._index.put(rel, digest, fp.mtime_ns)
            except Exception as exc:
                log.warning("Best-effort FileIndex update failed for %r: %s", rel, exc)
        return result


def _read_and_hash(root: Path, rel: str) -> tuple[str, Fingerprint] | None:
    """Blocking: read and hash *rel* while checking for concurrent external writes."""
    path = resolve_in_root(root, rel)
    if not path.is_file():
        return None
    fp_before = file_fingerprint(path)
    if fp_before is None:
        return None
    if fp_before.size > MAX_BLOB_HASH_BYTES:
        raise OSError(f"Blob exceeds maximum hash size ({MAX_BLOB_HASH_BYTES} bytes)")
    data = path.read_bytes()
    fp_after = file_fingerprint(path)
    if fp_after is None:
        return None
    if fp_before != fp_after:
        raise ConcurrentFileWrite(rel)
    if not data:
        raise ConcurrentFileWrite(rel)
    if canonical_key(rel).endswith(".drawio"):
        stripped = data.rstrip()
        if not (
            stripped.endswith(b"</mxfile>")
            or stripped.endswith(b"</mxGraphModel>")
            or stripped.endswith(b"/>")
        ):
            raise ConcurrentFileWrite(rel)
    return content_hash(data), fp_after


def _write_new(root: Path, rel: str, data: bytes) -> tuple[str, int]:
    """Blocking: create the file and its missing folders. Returns (hash, mtime_ns)."""
    path = resolve_in_root(root, rel)
    check_new_path(root, rel)
    parts = rel.split("/")
    for i in range(1, len(parts)):
        make_folder(root.joinpath(*parts[:i]))
    return content_hash(data), create_new(path, data).mtime_ns


def _delete(root: Path, rel: str) -> bool:
    path = resolve_in_root(root, rel)
    if not path.is_file():
        return False
    delete(path)
    return True
