from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote, urlparse
from urllib.request import url2pathname

from fastapi import (
    APIRouter,
    Body,
    Depends,
    File,
    HTTPException,
    Query,
    Request,
    UploadFile,
)
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel
from sivkit.libs.command import get_command
from sivkit.libs.model import dump_to_dict, get_schema_version
from sivkit.storage.commit import Commit, CommitMetadata
from sivkit.storage.commit_graph import BranchMetadata
from sivkit.storage.fs.names import UnsafeName, canonical_key
from sivkit.storage.fs.ops import Conflict, UnsafePath, resolve_in_root
from sivkit.storage.store_sync_service import SCHEMA_VERSION_HEADER
from sivkit.storage.vcs_adapter import InternalRepoUpdate, SchemaVersionMismatchError
from starlette.websockets import WebSocket, WebSocketState

import pamet
from pamet.model.config import ProjectProperties
from pamet.services.desktop_storage_service import (
    ProjectNotLoadedError,
    StorageClosingError,
)
from pamet.services.full_change_history_service import (
    FullChangeHistoryService,
    HistoryClosedError,
    HistoryCommitNotFoundError,
    HistoryConflictError,
    HistoryUnreadableError,
    ParentMismatchError,
)
from pamet.services.project_sync.project_folder_manager import FileSaveError
from pamet.storage.canvas_writes import SaveRejected
from pamet.storage.content_paths import check_media_path
from pamet.storage.project_walk import ProjectTooLargeError

log = logging.getLogger(__name__)

desktop_router = APIRouter()


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------


DESKTOP_AUTH_COOKIE_NAME = "pamet_desktop_token"


def _extract_bearer_token(auth_header: str | None) -> str | None:
    if not auth_header:
        return None
    scheme, _, token = auth_header.partition(" ")
    if scheme.lower() != "bearer":
        return None
    token = token.strip()
    return token or None


async def require_desktop_auth(request: Request):
    expected_token = getattr(request.app.state, "desktop_access_token", None)
    if expected_token:
        # Accept Bearer header or auth cookie
        provided = _extract_bearer_token(request.headers.get("Authorization"))
        if not provided:
            provided = request.cookies.get(DESKTOP_AUTH_COOKIE_NAME)
        if not provided or not hmac.compare_digest(provided, expected_token):
            raise HTTPException(
                status_code=401,
                detail="Unauthorized",
                headers={"WWW-Authenticate": "Bearer"},
            )


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_VALID_ID_RE = re.compile(r"^[a-z0-9-]+$")


def _validate_id(value: str, name: str = "id") -> str:
    """Validate that a path-parameter ID contains only safe characters."""
    if not value or not _VALID_ID_RE.match(value):
        raise HTTPException(
            status_code=400,
            detail=f"Invalid {name}: must match [a-z0-9-]+",
        )
    return value


def _project_runtime(project_id: str):
    _validate_id(project_id, "project_id")
    try:
        storage_service = pamet.desktop_storage_service()
        return storage_service.project_folder_manager(project_id)
    except StorageClosingError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ProjectNotLoadedError as exc:
        raise HTTPException(
            status_code=412,
            detail=f"Desktop project session is not loaded for '{project_id}'",
        ) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=500,
            detail=f"Failed to access desktop project runtime for '{project_id}'",
        ) from exc


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------


# Commands accessible without auth (for IPC from other processes)
PUBLIC_COMMAND_NAMES = frozenset(
    {
        "raise_window",
        "grab_screen_snippet",
        "open_backups_folder",
        "open_history_folder",
    }
)


@desktop_router.get("/version")
async def get_version():
    return {"data": pamet.__version__}


@desktop_router.get("/status", dependencies=[Depends(require_desktop_auth)])
async def get_status():
    dss = pamet.desktop_storage_service()
    return dss.status


def _run_command(command_name: str, payload: dict | None):
    cmd = get_command(command_name)
    if cmd is None:
        raise HTTPException(status_code=404, detail=f"Unknown command: {command_name}")
    try:
        if payload:
            cmd(**payload)
        else:
            cmd()
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return {"ok": True}


@desktop_router.post("/desktop/commands/{command_name}/")
async def run_public_command(
    command_name: str, payload: dict | None = Body(default=None)
):
    if command_name not in PUBLIC_COMMAND_NAMES:
        raise HTTPException(
            status_code=403, detail=f"Command not public: {command_name}"
        )
    return _run_command(command_name, payload)


@desktop_router.post(
    "/desktop/gui/commands/{command_name}/",
    dependencies=[Depends(require_desktop_auth)],
)
async def run_gui_command(command_name: str, payload: dict | None = Body(default=None)):
    return _run_command(command_name, payload)


# ---------------------------------------------------------------------------
# Project lifecycle
# ---------------------------------------------------------------------------


@desktop_router.put(
    "/desktop/projects/{project_id}/bridge",
    dependencies=[Depends(require_desktop_auth)],
)
async def load_project(project_id: str, payload: dict | None = Body(default=None)):
    _validate_id(project_id, "project_id")
    storage_service = pamet.desktop_storage_service()
    try:
        if not isinstance(payload, dict):
            raise ValueError(
                f"project load payload must be an object, got: {payload!r}"
            )
        project_uri = payload.get("uri")
        if not isinstance(project_uri, str) or not project_uri.strip():
            raise ValueError(
                f"project uri must be a non-empty string, got: {project_uri!r}"
            )

        parsed = urlparse(project_uri.strip())
        if parsed.scheme != "file":
            raise ValueError("Desktop project URI must use the file scheme")
        if parsed.netloc:
            raise ValueError("Desktop project file URI must not use a remote host")

        repo_root = Path(url2pathname(unquote(parsed.path)))
        if not repo_root.is_absolute():
            raise ValueError(
                "Desktop project file URI must resolve to an absolute path"
            )

        await storage_service.load_project(project_id, repo_root)
    except StorageClosingError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        log.error("Bridge load_project failed: %s", exc)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ProjectTooLargeError as exc:
        log.error("Bridge load_project failed (too large): %s", exc)
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    _project_runtime(project_id)
    log.info("bridge load_project: project %s open, returning 200", project_id)
    return {"ok": True}


@desktop_router.get(
    "/desktop/projects/{project_id}/properties",
    dependencies=[Depends(require_desktop_auth)],
)
async def get_project_properties(project_id: str):
    """Return authoritative ProjectProperties for an open desktop project."""
    _project_runtime(project_id)
    storage_service = pamet.desktop_storage_service()
    props = storage_service.config_store.find_one(
        id=ProjectProperties.id_for_project(project_id)
    )
    if props is None:
        raise HTTPException(
            status_code=404,
            detail=f"Project properties not found for '{project_id}'",
        )
    return {"properties": dump_to_dict(props)}


@desktop_router.delete(
    "/desktop/projects/{project_id}/bridge",
    dependencies=[Depends(require_desktop_auth)],
)
async def unload_project(project_id: str):
    _validate_id(project_id, "project_id")
    storage_service = pamet.desktop_storage_service()
    await storage_service.unload_project(project_id)
    return {"ok": True}


@desktop_router.websocket("/config/store/ws")
async def config_store_ws(ws: WebSocket):
    """WebSocket endpoint for bidirectional config store sync."""
    # --- Auth ---
    expected_token = getattr(ws.app.state, "desktop_access_token", None)
    if expected_token:
        provided = ws.cookies.get(DESKTOP_AUTH_COOKIE_NAME)
        if not provided or not hmac.compare_digest(provided, expected_token):
            log.warning(
                "Config store WS auth failed: cookie %s, expected_token set=%s",
                "present" if provided else "MISSING",
                bool(expected_token),
            )
            await ws.close(code=4401, reason="Unauthorized")
            return

    log.info("Config store WS auth OK")
    dss = pamet.desktop_storage_service()
    if dss.closing:
        await ws.close(code=1001, reason="Desktop storage is closing")
        return
    task = asyncio.create_task(dss.config_sync_endpoint.serve(ws))
    ended_by_storage = False

    def end() -> None:
        nonlocal ended_by_storage
        ended_by_storage = True
        task.cancel()

    remove_close_callback = dss.register_close_callback(end)
    try:
        await task
    except asyncio.CancelledError:
        if not ended_by_storage:
            raise
        # The ASGI server may already have sent a close frame as part of its
        # shutdown sequence. Starlette rejects a second websocket.close send.
        if ws.application_state is WebSocketState.CONNECTED:
            await ws.close(code=1001, reason="Desktop storage is closing")
    finally:
        remove_close_callback()
    log.info("Config store WS client disconnected")


# ---------------------------------------------------------------------------
# Change history (written by the storage worker, read by replay)
# ---------------------------------------------------------------------------


def _history_service(project_id: str) -> FullChangeHistoryService:
    _validate_id(project_id, "project_id")
    try:
        return pamet.desktop_storage_service().change_history_service(project_id)
    except StorageClosingError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ProjectNotLoadedError as exc:
        raise HTTPException(
            status_code=412,
            detail=f"Desktop project session is not loaded for '{project_id}'",
        ) from exc


@contextmanager
def _history_errors() -> Iterator[None]:
    try:
        yield
    except SchemaVersionMismatchError as exc:
        raise HTTPException(
            status_code=426,
            detail={
                "local_version": exc.local_version,
                "remote_version": exc.remote_version,
                "message": str(exc),
            },
        ) from exc
    except HistoryUnreadableError as exc:
        raise HTTPException(
            status_code=422,
            detail={"code": "history_unreadable", "message": str(exc)},
        ) from exc
    except (HistoryConflictError, ParentMismatchError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except HistoryClosedError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@desktop_router.post(
    "/desktop/projects/{project_id}/changes/history/commits",
    dependencies=[Depends(require_desktop_auth)],
)
async def change_history_append(
    project_id: str, request: Request, payload: dict = Body(...)
):
    """Append commits in one transaction; 409 if the first parent isn't the head."""
    history_service = _history_service(project_id)
    try:
        commits = [Commit.from_dict(c) for c in payload["commits"]]
    except (KeyError, TypeError) as exc:
        raise HTTPException(status_code=400, detail=f"Bad commits: {exc}") from exc
    if not commits:
        raise HTTPException(status_code=400, detail="'commits' must not be empty")
    with _history_errors():
        await history_service.check_schema_version(
            request.headers.get(SCHEMA_VERSION_HEADER)
        )
        head_id = await history_service.append(commits)
    return {"head_id": head_id}


@desktop_router.post(
    "/desktop/projects/{project_id}/changes/history/commits/batch",
    dependencies=[Depends(require_desktop_auth)],
)
async def change_history_commits_batch(
    project_id: str, request: Request, payload: dict = Body(...)
):
    """Fetch specific commits by IDs via POST body to avoid URL length limits."""
    history_service = _history_service(project_id)
    ids = payload.get("ids")
    if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
        raise HTTPException(status_code=400, detail="'ids' must be a list of strings")
    with _history_errors():
        await history_service.check_schema_version(
            request.headers.get(SCHEMA_VERSION_HEADER)
        )
        if not ids:
            return []
        full_commits = await history_service.get_commits(ids)
    return [c.asdict() for c in full_commits]


@desktop_router.post(
    "/desktop/projects/{project_id}/changes/history/update",
    dependencies=[Depends(require_desktop_auth)],
)
async def change_history_update(
    project_id: str, request: Request, payload: dict = Body(...)
):
    """Write an approved fix in one transaction; 409 if the head changed."""
    history_service = _history_service(project_id)
    try:
        data = payload["update"]
        update = InternalRepoUpdate(
            added_commits=[Commit.from_dict(c) for c in data["added_commits"]],
            removed_commits=[
                CommitMetadata.from_dict(c) for c in data["removed_commits"]
            ],
            updated_commits=[Commit.from_dict(c) for c in data["updated_commits"]],
            added_branches=[
                BranchMetadata.from_dict(b) for b in data["added_branches"]
            ],
            updated_branches=[
                BranchMetadata.from_dict(b) for b in data["updated_branches"]
            ],
            removed_branches=[
                BranchMetadata.from_dict(b) for b in data["removed_branches"]
            ],
        )
        expected_head = payload["expected_head"]
    except (KeyError, TypeError) as exc:
        raise HTTPException(status_code=400, detail=f"Bad update: {exc}") from exc
    if not isinstance(expected_head, str):
        raise HTTPException(status_code=400, detail="'expected_head' must be a string")
    with _history_errors():
        await history_service.check_schema_version(
            request.headers.get(SCHEMA_VERSION_HEADER)
        )
        head_id = await history_service.update(update, expected_head)
    return {"head_id": head_id}


@desktop_router.post(
    "/desktop/projects/{project_id}/changes/history/start-new",
    dependencies=[Depends(require_desktop_auth)],
)
async def change_history_start_new(project_id: str):
    """Move an unreadable history database aside; 409 if it is readable."""
    history_service = _history_service(project_id)
    with _history_errors():
        moved = await history_service.start_new_history()
    return {"moved_to": moved}


@desktop_router.get("/desktop/projects/{project_id}/changes/history/branches")
async def change_history_branches(
    project_id: str,
    request: Request,
    _user: str = Depends(require_desktop_auth),
):
    """Return branch metadata for the change-history repository."""
    history_service = _history_service(project_id)
    with _history_errors():
        graph = await history_service.commit_graph()
    return [b.asdict() for b in graph.branches()]


@desktop_router.get("/desktop/projects/{project_id}/changes/history/commit-graph")
async def change_history_commit_graph(
    project_id: str,
    request: Request,
    branch: str = "main",
    _user: str = Depends(require_desktop_auth),
):
    """Return the commit graph (branch metadata + commit metadata without
    delta_data) for the change-history repository.

    Returns ``{"branches": [...], "commits": [...]}``.
    """
    history_service = _history_service(project_id)
    with _history_errors():
        await history_service.check_schema_version(
            request.headers.get(SCHEMA_VERSION_HEADER)
        )
        graph = await history_service.commit_graph()
    return graph.data().__dict__


@desktop_router.get("/desktop/projects/{project_id}/changes/history/commits")
async def change_history_commits(
    project_id: str,
    request: Request,
    branch: str = "main",
    from_id: str | None = None,
    count: int = 50,
    ids: list[str] | None = Query(None),
    _user: str = Depends(require_desktop_auth),
):
    """Return commits (with delta_data) from the change-history repository.

    **Mode 1 – by IDs** (when ``ids`` is provided):
    Fetch specific commits by their IDs.  Returns a flat list of commit
    dicts.

    **Mode 2 – paginated walk** (default, when ``ids`` is absent):
    Walk forward along ``branch`` starting after ``from_id``.

    - ``branch``: branch name (default ``main``)
    - ``from_id``: start *after* this commit ID (exclusive). If omitted
      starts from the branch root.
    - ``count``: max number of commits to return (default 50, capped at 500).

    Returns ``{"commits": [...], "has_more": bool}``.
    Each commit dict has: id, parent_id, snapshot_hash, timestamp, message,
    delta_data.
    """
    history_service = _history_service(project_id)

    # Mode 1: fetch by IDs
    if ids:
        with _history_errors():
            await history_service.check_schema_version(
                request.headers.get(SCHEMA_VERSION_HEADER)
            )
            full_commits = await history_service.get_commits(ids)
        return [c.asdict() for c in full_commits]

    # Mode 2: paginated walk
    count = min(max(count, 1), 500)

    try:
        with _history_errors():
            await history_service.check_schema_version(
                request.headers.get(SCHEMA_VERSION_HEADER)
            )
            commits, has_more = await history_service.get_commits_page(
                branch, from_id, count
            )
    except HistoryCommitNotFoundError as exc:
        raise HTTPException(
            status_code=404, detail=f"Commit {from_id} not found on branch {branch}"
        ) from exc
    return {"commits": [commit.asdict() for commit in commits], "has_more": has_more}


@desktop_router.get(
    "/{user_id}/{project_id}/files/{file_path:path}",
    dependencies=[Depends(require_desktop_auth)],
)
async def get_file(
    user_id: str,
    project_id: str,
    file_path: str,
):
    _ = user_id
    pfm = _project_runtime(project_id)
    path = pfm.file_storage.get_path(file_path)
    if path is None:
        raise HTTPException(status_code=404, detail="File not found")
    # Vary: Origin prevents the browser from reusing a non-CORS cached response
    # for a CORS request (crossOrigin="use-credentials" on <img> elements).
    return FileResponse(path, headers={"Vary": "Origin"})


@desktop_router.post(
    "/{user_id}/{project_id}/files/{file_path:path}",
    dependencies=[Depends(require_desktop_auth)],
)
async def upload_file(
    user_id: str,
    project_id: str,
    file_path: str,
    file: UploadFile = File(...),
):
    _ = user_id
    pfm = _project_runtime(project_id)
    data = await file.read()
    if _project_runtime(project_id) is not pfm:
        raise HTTPException(status_code=409, detail="Desktop project session changed")
    try:
        content_hash = await pamet.desktop_storage_service().add_file(
            project_id, file_path, data
        )
    except StorageClosingError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (UnsafeName, UnsafePath) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Conflict as exc:
        raise HTTPException(
            status_code=409, detail=f"A file is already at {file_path}"
        ) from exc
    return {"ok": True, "hash": content_hash, "path": file_path}


@desktop_router.delete(
    "/{user_id}/{project_id}/files/{file_path:path}",
    dependencies=[Depends(require_desktop_auth)],
)
async def delete_file(
    user_id: str,
    project_id: str,
    file_path: str,
):
    _ = user_id
    _project_runtime(project_id)
    try:
        deleted = await pamet.desktop_storage_service().remove_file(
            project_id, file_path
        )
    except StorageClosingError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except UnsafePath as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not deleted:
        raise HTTPException(status_code=404, detail="File not found")
    return {"ok": True}


OPENABLE_FILE_EXTENSIONS = frozenset({".drawio"})
_DRAWIO_MAGIC_PREFIXES = (b"<mxfile", b"<?xml", b"<mxgraphmodel")


class OpenFileRequest(BaseModel):
    path: str


async def require_desktop_bearer_and_origin(request: Request) -> None:
    """Require explicit Bearer token (no cookie fallback) + allowed Origin if sent."""
    expected_token = getattr(request.app.state, "desktop_access_token", None)
    if expected_token:
        provided = _extract_bearer_token(request.headers.get("Authorization"))
        if not provided or not hmac.compare_digest(provided, expected_token):
            raise HTTPException(
                status_code=401,
                detail="Unauthorized (Bearer token required)",
                headers={"WWW-Authenticate": "Bearer"},
            )
    origin = request.headers.get("Origin")
    allowed_origins = getattr(request.app.state, "allowed_origins", None)
    if origin and allowed_origins and origin.rstrip("/") not in allowed_origins:
        raise HTTPException(status_code=403, detail="Origin not allowed")


def _looks_like_drawio_file(abs_path: Path) -> bool:
    """Verify the file begins with draw.io XML so content-sniffing launchers cannot
    be tricked into executing a renamed binary or script."""
    with abs_path.open("rb") as fh:
        head = fh.read(512)
    trimmed = head.lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    return any(trimmed.startswith(prefix) for prefix in _DRAWIO_MAGIC_PREFIXES)


def _open_local_file(abs_path: Path) -> None:
    """Open *abs_path* with the OS default application without a shell."""
    if sys.platform == "win32":
        os.startfile(str(abs_path))  # type: ignore[attr-defined]
        return
    launcher_name = "open" if sys.platform == "darwin" else "xdg-open"
    launcher = shutil.which(launcher_name)
    if not launcher:
        raise FileNotFoundError(f"{launcher_name} is not installed")
    subprocess.Popen(
        [launcher, str(abs_path)],
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


@desktop_router.post(
    "/desktop/projects/{project_id}/files/open",
    dependencies=[Depends(require_desktop_bearer_and_origin)],
)
async def open_project_file(
    project_id: str,
    body: OpenFileRequest,
):
    pfm = _project_runtime(project_id)
    rel = body.path
    try:
        check_media_path(rel)
        abs_path = resolve_in_root(pfm.repo_root, rel)
    except (UnsafePath, UnsafeName) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(
            status_code=403, detail=f"Cannot access path: {exc}"
        ) from exc

    norm_key = canonical_key(rel)
    if not any(norm_key.endswith(ext) for ext in OPENABLE_FILE_EXTENSIONS):
        raise HTTPException(
            status_code=400,
            detail="Only allowlisted diagram files (.drawio) can be opened",
        )
    if not abs_path.is_file():
        raise HTTPException(status_code=404, detail="File not found")

    try:
        valid_content = await asyncio.to_thread(_looks_like_drawio_file, abs_path)
    except OSError as exc:
        raise HTTPException(status_code=403, detail=f"Cannot read file: {exc}") from exc
    if not valid_content:
        raise HTTPException(
            status_code=400,
            detail="File content is not a valid draw.io XML diagram",
        )

    try:
        await asyncio.to_thread(_open_local_file, abs_path)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except OSError as exc:
        log.error("Failed to open %r: %s", rel, exc)
        raise HTTPException(
            status_code=500, detail="Failed to launch file handler"
        ) from exc
    return {"ok": True}


@desktop_router.get(
    "/desktop/projects/{project_id}/changes/stream",
    dependencies=[Depends(require_desktop_auth)],
)
async def project_changes_stream(project_id: str):
    runtime = _project_runtime(project_id)

    async def _sse_generator():
        async for delta_dict in runtime.deltas_stream():
            yield f"data: {json.dumps(delta_dict)}\n\n"

    return StreamingResponse(
        _sse_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _check_schema_version(header_value: str | None) -> None:
    local_version = get_schema_version()
    if header_value is None:
        exc = SchemaVersionMismatchError(
            local_version, -1, f"Missing {SCHEMA_VERSION_HEADER} header"
        )
    else:
        try:
            remote_version = int(header_value)
        except ValueError:
            exc = SchemaVersionMismatchError(
                local_version,
                -1,
                f"Invalid {SCHEMA_VERSION_HEADER} header: {header_value!r}",
            )
        else:
            if remote_version == local_version:
                return
            exc = SchemaVersionMismatchError(local_version, remote_version)
    raise HTTPException(
        status_code=426,
        detail={
            "local_version": exc.local_version,
            "remote_version": exc.remote_version,
            "message": str(exc),
        },
    ) from exc


@desktop_router.get(
    "/desktop/projects/{project_id}/entities",
    dependencies=[Depends(require_desktop_auth)],
)
async def find_entities(project_id: str, request: Request):
    _check_schema_version(request.headers.get(SCHEMA_VERSION_HEADER))
    runtime = _project_runtime(project_id)
    async with runtime.mutation_lock:
        entities = [dump_to_dict(e) for e in runtime.store.find()]
    return {"entities": entities}


@desktop_router.post(
    "/desktop/projects/{project_id}/changes",
    dependencies=[Depends(require_desktop_auth)],
)
async def apply_changes(project_id: str, request: Request, payload: dict = Body(...)):
    _validate_id(project_id, "project_id")
    _check_schema_version(request.headers.get(SCHEMA_VERSION_HEADER))
    delta_data = payload.get("delta")
    if not delta_data or not isinstance(delta_data, dict):
        raise HTTPException(
            status_code=400,
            detail={
                "accepted": False,
                "code": "rejected",
                "message": "'delta' must be a non-empty object",
            },
        )
    try:
        applied = await pamet.desktop_storage_service().save_changes(
            project_id, delta_data
        )
    except FileSaveError as exc:
        status = (
            409
            if isinstance(exc.error, Conflict)
            else (400 if isinstance(exc.error, (UnsafeName, UnsafePath)) else 500)
        )
        raise HTTPException(
            status_code=status,
            detail={
                "accepted": False,
                "code": "file_save_error",
                "message": str(exc),
            },
        ) from exc
    except (
        SaveRejected,
        UnsafeName,
        UnsafePath,
        ValueError,
        KeyError,
        TypeError,
    ) as exc:
        raise HTTPException(
            status_code=400,
            detail={
                "accepted": False,
                "code": "rejected",
                "message": str(exc),
            },
        ) from exc
    except Conflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "accepted": False,
                "code": "rejected",
                "message": f"A file on disk is in the way: {exc.path}",
            },
        ) from exc
    except StorageClosingError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "accepted": False,
                "code": "rejected",
                "message": str(exc),
            },
        ) from exc
    except ProjectNotLoadedError as exc:
        raise HTTPException(
            status_code=412,
            detail=f"Desktop project session is not loaded for '{project_id}'",
        ) from exc
    except OSError as exc:
        log.error("Failed to save changes to %s: %s", project_id, exc)
        raise HTTPException(
            status_code=500,
            detail={
                "accepted": False,
                "code": "file_save_error",
                "message": f"Save failed: {exc}",
            },
        ) from exc
    return {"accepted": True, "delta": applied.asdict()}
