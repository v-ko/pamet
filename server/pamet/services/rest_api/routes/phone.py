"""Desktop server routes for Pamet Phone Link: pairing, WSSS sync, and RPC/media."""

from __future__ import annotations

import asyncio
import base64
import binascii
import hmac
import logging
import mimetypes
import re
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from sivkit.libs.model import dump_to_dict
from sivkit.storage.fs.names import UnsafeName
from sivkit.storage.fs.ops import Conflict, UnsafePath
from starlette.websockets import WebSocket, WebSocketDisconnect, WebSocketState

import pamet
from pamet.model.config import ProjectProperties
from pamet.model.page import Page
from pamet.services.desktop_storage_service import (
    ProjectNotLoadedError,
    StorageClosingError,
)
from pamet.services.phone_service import PhoneService
from pamet.services.rest_api.routes.desktop import (
    DESKTOP_AUTH_COOKIE_NAME,
    _extract_bearer_token,
    _validate_id,
    require_desktop_auth,
)
from pamet.storage.project_walk import ProjectTooLargeError

log = logging.getLogger(__name__)

phone_router = APIRouter()

WS_AUTH_SUBPROTOCOL = "pamet-token"
MAX_RPC_FILE_BYTES = 10 * 1024 * 1024  # 10 MiB

_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _phone_service(request: Request) -> PhoneService:
    svc = getattr(request.app.state, "phone_service", None)
    if svc is None:
        raise HTTPException(status_code=503, detail="Phone service not initialized")
    return svc


def _authenticate_ws(websocket: WebSocket) -> tuple[bool, str | None]:
    """Authenticate a WebSocket via ``pamet-token`` subprotocol, Bearer, or cookie.

    Returns ``(ok, selected_subprotocol)``.
    """
    expected = getattr(websocket.app.state, "desktop_access_token", None)
    raw_protocols = websocket.headers.get("sec-websocket-protocol", "")
    protocols = [p.strip() for p in raw_protocols.split(",") if p.strip()]

    # Subprotocol pair: ["pamet-token", "<token>"]
    if WS_AUTH_SUBPROTOCOL in protocols:
        idx = protocols.index(WS_AUTH_SUBPROTOCOL)
        token = protocols[idx + 1] if idx + 1 < len(protocols) else None
        if not expected or (token and hmac.compare_digest(token, expected)):
            return True, WS_AUTH_SUBPROTOCOL
        return False, None

    if not expected:
        return True, None

    provided = _extract_bearer_token(websocket.headers.get("Authorization"))
    if not provided:
        provided = websocket.cookies.get(DESKTOP_AUTH_COOKIE_NAME)
    if provided and hmac.compare_digest(provided, expected):
        return True, None
    return False, None


async def _close_ws_quietly(ws: WebSocket, code: int = 1001, reason: str = "") -> None:
    if ws.client_state != WebSocketState.CONNECTED:
        return
    try:
        await ws.close(code=code, reason=reason)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Desktop Settings / Control HTTP routes
# ---------------------------------------------------------------------------


@phone_router.get("/phone/settings", dependencies=[Depends(require_desktop_auth)])
async def get_phone_settings(request: Request):
    return _phone_service(request).ui_snapshot()


@phone_router.post("/phone/account", dependencies=[Depends(require_desktop_auth)])
async def set_phone_account(request: Request, payload: dict = Body(...)):
    service = str(payload.get("service") or "")
    account = str(payload.get("account") or "")
    password = payload.get("password")
    if password is not None:
        password = str(password)
    return _phone_service(request).set_account(service, account, password)


@phone_router.post("/phone/listening", dependencies=[Depends(require_desktop_auth)])
async def set_phone_listening(request: Request, payload: dict = Body(...)):
    listening = bool(payload.get("listening"))
    try:
        return _phone_service(request).set_listening(listening)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@phone_router.post("/phone/pair/start", dependencies=[Depends(require_desktop_auth)])
async def start_phone_pairing(request: Request):
    try:
        return _phone_service(request).start_pairing()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@phone_router.post("/phone/pair/stop", dependencies=[Depends(require_desktop_auth)])
async def stop_phone_pairing(request: Request):
    return _phone_service(request).end_pairing()


@phone_router.post("/phone/device/remove", dependencies=[Depends(require_desktop_auth)])
async def remove_phone_device(request: Request):
    return _phone_service(request).remove_device()


# ---------------------------------------------------------------------------
# Internal phone-link background page routes
# ---------------------------------------------------------------------------


@phone_router.get("/phone/link-config", dependencies=[Depends(require_desktop_auth)])
async def get_phone_link_config(request: Request):
    return _phone_service(request).link_config()


@phone_router.post("/phone/status", dependencies=[Depends(require_desktop_auth)])
async def post_phone_status(request: Request, payload: dict = Body(...)):
    status = str(payload.get("status") or "").strip()
    if status:
        _phone_service(request).set_status(status)
    return {"ok": True}


@phone_router.post("/phone/pairing-text", dependencies=[Depends(require_desktop_auth)])
async def post_phone_pairing_text(request: Request, payload: dict = Body(...)):
    text = str(payload.get("text") or "")
    _phone_service(request).set_pairing_text(text)
    return {"ok": True}


@phone_router.post("/phone/device", dependencies=[Depends(require_desktop_auth)])
async def post_phone_device(request: Request, payload: dict = Body(...)):
    device = payload.get("device")
    if not isinstance(device, dict):
        raise HTTPException(status_code=400, detail="'device' must be an object")
    accepted = _phone_service(request).save_device(device)
    if not accepted:
        raise HTTPException(
            status_code=403, detail="Device not accepted (not in pairing mode)"
        )
    return {"ok": True}


@phone_router.post(
    "/phone/password-changed", dependencies=[Depends(require_desktop_auth)]
)
async def post_phone_password_changed(request: Request):
    _phone_service(request).password_changed()
    return {"ok": True}


# ---------------------------------------------------------------------------
# WebSocket Sync & RPC routes (relayed over WebRTC by desktop phone-link)
# ---------------------------------------------------------------------------


@phone_router.websocket("/phone/ws/config")
async def phone_config_ws(websocket: WebSocket):
    ok, subprotocol = _authenticate_ws(websocket)
    if not ok:
        await websocket.close(code=4401, reason="Unauthorized")
        return

    dss = pamet.desktop_storage_service()
    try:
        unregister = dss.register_close_callback(
            lambda: asyncio.create_task(
                _close_ws_quietly(websocket, 1001, "Desktop storage closing")
            )
        )
    except StorageClosingError:
        await websocket.close(code=1001, reason="Desktop storage closing")
        return

    try:
        await dss.config_sync_endpoint.serve(websocket, subprotocol=subprotocol)
    finally:
        unregister()


@phone_router.websocket("/phone/ws/project/{project_id}")
async def phone_project_ws(websocket: WebSocket, project_id: str):
    ok, subprotocol = _authenticate_ws(websocket)
    if not ok:
        await websocket.close(code=4401, reason="Unauthorized")
        return

    try:
        _validate_id(project_id, "project_id")
    except HTTPException as exc:
        await websocket.close(code=4400, reason=str(exc.detail))
        return

    dss = pamet.desktop_storage_service()
    try:
        await dss.ensure_project_loaded(project_id)
        endpoint = dss.project_sync_endpoint(project_id)
        unregister = dss.register_close_callback(
            lambda: asyncio.create_task(
                _close_ws_quietly(websocket, 1001, "Project closing")
            ),
            project_id=project_id,
        )
    except ProjectNotLoadedError as exc:
        await websocket.close(code=4404, reason=str(exc))
        return
    except (StorageClosingError, ProjectTooLargeError, ValueError) as exc:
        await websocket.close(code=4409, reason=str(exc))
        return

    try:
        await endpoint.serve(websocket, subprotocol=subprotocol)
    finally:
        unregister()


class _RpcMethodError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


async def _handle_rpc_method(method: str, params: dict[str, Any]) -> dict[str, Any]:
    dss = pamet.desktop_storage_service()

    if method == "ping":
        return {"ok": True, "version": pamet.__version__}

    if method == "projects.list":
        return {"projects": dss.tracked_projects()}

    if method == "projects.open":
        project_id = str(params.get("project_id") or "")
        try:
            _validate_id(project_id, "project_id")
        except HTTPException as exc:
            raise _RpcMethodError("invalid_params", str(exc.detail)) from exc
        try:
            pfm = await dss.ensure_project_loaded(project_id)
        except ProjectNotLoadedError as exc:
            raise _RpcMethodError("not_found", str(exc)) from exc
        except (StorageClosingError, ProjectTooLargeError, ValueError) as exc:
            raise _RpcMethodError("project_error", str(exc)) from exc

        props = dss.config_store.find_one(
            id=ProjectProperties.id_for_project(project_id)
        )
        page_count = sum(1 for _ in pfm.store.find(type=Page))
        return {
            "project_id": project_id,
            "properties": dump_to_dict(props) if props is not None else None,
            "page_count": page_count,
        }

    if method == "files.get":
        project_id = str(params.get("project_id") or "")
        rel_path = str(params.get("path") or "")
        if not rel_path:
            raise _RpcMethodError("invalid_params", "'path' is required")
        try:
            _validate_id(project_id, "project_id")
            pfm = await dss.ensure_project_loaded(project_id)
        except HTTPException as exc:
            raise _RpcMethodError("invalid_params", str(exc.detail)) from exc
        except ProjectNotLoadedError as exc:
            raise _RpcMethodError("not_found", str(exc)) from exc
        except (StorageClosingError, ValueError) as exc:
            raise _RpcMethodError("project_error", str(exc)) from exc

        disk_path = pfm.file_storage.get_path(rel_path)
        if disk_path is None or not disk_path.is_file():
            raise _RpcMethodError("not_found", f"File not found: {rel_path}")
        size = disk_path.stat().st_size
        if size > MAX_RPC_FILE_BYTES:
            raise _RpcMethodError(
                "file_too_large",
                f"File exceeds {MAX_RPC_FILE_BYTES} bytes ({size})",
            )
        raw = await asyncio.to_thread(disk_path.read_bytes)
        mime_type, _ = mimetypes.guess_type(disk_path.name)
        return {
            "path": rel_path,
            "mime_type": mime_type or "application/octet-stream",
            "size": len(raw),
            "data_base64": base64.b64encode(raw).decode("ascii"),
        }

    if method == "files.put":
        project_id = str(params.get("project_id") or "")
        data_b64 = params.get("data_base64")
        if not isinstance(data_b64, str) or not data_b64:
            raise _RpcMethodError("invalid_params", "'data_base64' is required")
        try:
            _validate_id(project_id, "project_id")
            await dss.ensure_project_loaded(project_id)
        except HTTPException as exc:
            raise _RpcMethodError("invalid_params", str(exc.detail)) from exc
        except ProjectNotLoadedError as exc:
            raise _RpcMethodError("not_found", str(exc)) from exc
        except (StorageClosingError, ValueError) as exc:
            raise _RpcMethodError("project_error", str(exc)) from exc

        try:
            raw = base64.b64decode(data_b64, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise _RpcMethodError("invalid_params", f"Invalid base64: {exc}") from exc
        if len(raw) > MAX_RPC_FILE_BYTES:
            raise _RpcMethodError(
                "file_too_large",
                f"Upload exceeds {MAX_RPC_FILE_BYTES} bytes",
            )

        rel_path = params.get("path")
        if isinstance(rel_path, str) and rel_path.strip():
            target_rel = rel_path.strip().lstrip("/")
        else:
            raw_name = str(params.get("filename") or "image.jpg")
            safe_name = _SAFE_FILENAME_RE.sub("_", raw_name).strip("._") or "image.jpg"
            target_rel = f"media/{safe_name}"

        try:
            content_hash = await dss.add_file(project_id, target_rel, raw)
        except (UnsafeName, UnsafePath) as exc:
            raise _RpcMethodError("invalid_path", str(exc)) from exc
        except Conflict as exc:
            raise _RpcMethodError(
                "conflict", f"File already exists: {target_rel}"
            ) from exc
        except StorageClosingError as exc:
            raise _RpcMethodError("closing", str(exc)) from exc

        return {"ok": True, "path": target_rel, "hash": content_hash}

    raise _RpcMethodError("method_not_found", f"Unknown RPC method: {method}")


@phone_router.websocket("/phone/ws/rpc")
async def phone_rpc_ws(websocket: WebSocket):
    ok, subprotocol = _authenticate_ws(websocket)
    if not ok:
        await websocket.close(code=4401, reason="Unauthorized")
        return

    dss = pamet.desktop_storage_service()
    try:
        unregister = dss.register_close_callback(
            lambda: asyncio.create_task(
                _close_ws_quietly(websocket, 1001, "Desktop storage closing")
            )
        )
    except StorageClosingError:
        await websocket.close(code=1001, reason="Desktop storage closing")
        return

    await websocket.accept(subprotocol=subprotocol)
    try:
        while True:
            msg = await websocket.receive_json()
            if not isinstance(msg, dict):
                continue
            req_id = msg.get("id")
            method = msg.get("method")
            params = msg.get("params")
            if not isinstance(method, str):
                await websocket.send_json(
                    {
                        "id": req_id,
                        "error": {
                            "code": "invalid_request",
                            "message": "'method' must be a string",
                        },
                    }
                )
                continue
            if not isinstance(params, dict):
                params = {}
            try:
                result = await _handle_rpc_method(method, params)
                await websocket.send_json({"id": req_id, "result": result})
            except _RpcMethodError as exc:
                await websocket.send_json(
                    {
                        "id": req_id,
                        "error": {"code": exc.code, "message": exc.message},
                    }
                )
            except Exception as exc:
                log.exception("Unhandled phone RPC error for %s", method)
                await websocket.send_json(
                    {
                        "id": req_id,
                        "error": {"code": "internal", "message": str(exc)},
                    }
                )
    except WebSocketDisconnect:
        pass
    finally:
        unregister()
