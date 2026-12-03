import base64
import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sivkit.libs.model import dump_to_dict, get_schema_version
from sivkit.storage.store_sync_service import SCHEMA_VERSION_HEADER

from pamet.model.card_note import CardNote
from pamet.model.page import Page
from pamet.services.config_file_manager import ConfigFileManager
from pamet.services.rest_api.desktop_server import DesktopServer


def _seed_project(project_dir: Path) -> Page:
    project_dir.mkdir(parents=True, exist_ok=True)
    page = Page()
    canvas_path = project_dir / "page.canvas.html"
    canvas_path.write_text(
        json.dumps({**dump_to_dict(page), "notes": [], "arrows": []}),
        encoding="utf-8",
    )
    return page


def _auth_headers(server: DesktopServer) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {server.desktop_access_token}",
        SCHEMA_VERSION_HEADER: str(get_schema_version()),
    }


def test_phone_service_pairing_and_unpair_rotates_password(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(ConfigFileManager, "_app_config_files", lambda _: [])
    monkeypatch.setattr(DesktopServer, "_pick_port", staticmethod(lambda _: 0))
    server = DesktopServer(config_dir=tmp_path / "config")
    headers = _auth_headers(server)

    with TestClient(server.app) as client:
        # Configure XMPP account and verify password is never leaked in settings response
        res = client.post(
            "/phone/account",
            headers=headers,
            json={
                "service": "wss://xmpp.example.org/ws",
                "account": "alice@example.org",
                "password": "initial-password",
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["service"] == "wss://xmpp.example.org/ws"
        assert body["account"] == "alice@example.org"
        assert body["has_password"] is True
        assert "initial-password" not in json.dumps(body)

        # Saving an unknown device fails closed while pairing is inactive
        rejected = client.post(
            "/phone/device",
            headers=headers,
            json={"device": {"publicKey": "phone-pubkey-1", "name": "Pixel 9"}},
        )
        assert rejected.status_code == 403

        # Start pairing, set pairing offer, verify QR data URI is generated
        res = client.post("/phone/pair/start", headers=headers)
        assert res.status_code == 200
        assert res.json()["pairing"] is True
        assert res.json()["listening"] is True

        offer = json.dumps(
            {"service": "wss://xmpp.example.org/ws", "account": "alice@example.org"}
        )
        res = client.post("/phone/pairing-text", headers=headers, json={"text": offer})
        assert res.status_code == 200
        settings = client.get("/phone/settings", headers=headers).json()
        assert settings["pairing_qr"].startswith("data:image/png;base64,")

        # Device pairs successfully during active pairing window
        paired = client.post(
            "/phone/device",
            headers=headers,
            json={"device": {"publicKey": "phone-pubkey-1", "name": "Pixel 9"}},
        )
        assert paired.status_code == 200
        settings_after = client.get("/phone/settings", headers=headers).json()
        assert settings_after["pairing"] is False
        assert settings_after["device"]["publicKey"] == "phone-pubkey-1"

        # Unpairing removes device and sets a rotated new_password in link-config
        unpaired = client.post("/phone/device/remove", headers=headers)
        assert unpaired.status_code == 200
        assert unpaired.json()["device"] is None
        link_cfg = client.get("/phone/link-config", headers=headers).json()
        assert link_cfg["new_password"]
        assert link_cfg["new_password"] != link_cfg["account"]["password"]

        # Confirming password rotation promotes new_password -> password
        rotated = client.post(
            "/phone/password-changed",
            headers=headers,
            json={},
        )
        assert rotated.status_code == 200
        link_cfg2 = client.get("/phone/link-config", headers=headers).json()
        assert link_cfg2["account"]["password"] == link_cfg["new_password"]
        assert not link_cfg2["new_password"]

        # phone.json is created with owner-only permissions
        phone_json = tmp_path / "config" / "phone.json"
        assert phone_json.exists()
        assert (phone_json.stat().st_mode & 0o777) == 0o600


def test_bidirectional_project_wsss_persists_to_canvas_and_pushes_desktop_edits(
    tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(ConfigFileManager, "_app_config_files", lambda _: [])
    monkeypatch.setattr(DesktopServer, "_pick_port", staticmethod(lambda _: 0))
    project_dir = tmp_path / "proj"
    home_page = _seed_project(project_dir)

    server = DesktopServer(config_dir=tmp_path / "config")
    headers = _auth_headers(server)
    project_id = "mobile-proj"

    with TestClient(server.app) as client:
        # Mount project via desktop bridge
        bridge = client.put(
            f"/desktop/projects/{project_id}/bridge",
            headers=headers,
            json={"uri": project_dir.as_uri()},
        )
        assert bridge.status_code == 200

        # Wait for project to load by calling properties endpoint
        props_res = client.get(
            f"/desktop/projects/{project_id}/properties", headers=headers
        )
        assert props_res.status_code == 200

        dss = server._storage_service
        assert dss is not None
        pfm = dss._require_open_project(project_id).pfm
        assert pfm is not None

        # Reject unauthenticated WebSocket connections
        with pytest.raises(Exception):
            with client.websocket_connect(f"/phone/ws/project/{project_id}"):
                pass

        # Connect as a phone client over WSSS using pamet-token subprotocol
        with client.websocket_connect(
            f"/phone/ws/project/{project_id}",
            subprotocols=["pamet-token", server.desktop_access_token],
        ) as ws:
            # Step 1: initial full_state includes the project's home page
            init_msg = json.loads(ws.receive_text())
            assert init_msg["type"] == "full_state"
            assert any(e["id"] == home_page.id for e in init_msg["entities"])
            seq = init_msg["seq"]

            # Step 2: phone sends a new CardNote delta via WSSS; verify ACK + .canvas persistence + SSE
            phone_note = CardNote(
                parent_id=home_page.id,
                geometry=(120.0, 240.0, 220.0, 90.0),
                content={"text": "Captured from phone"},
            )
            note_dict = dump_to_dict(phone_note)
            ws.send_text(
                json.dumps(
                    {
                        "type": "delta",
                        "seq": seq + 1,
                        "delta": {
                            f"create-{phone_note.id}": [phone_note.id, {}, note_dict],
                        },
                    }
                )
            )
            ack = json.loads(ws.receive_text())
            assert ack["type"] == "ack"

            # Wait for background disk write to land in page.canvas.html
            saved_on_disk = False
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                if "Captured from phone" in (
                    project_dir / "page.canvas.html"
                ).read_text(encoding="utf-8"):
                    saved_on_disk = True
                    break
                time.sleep(0.05)

            assert saved_on_disk
            # Verify via HTTP entities endpoint (on the owning event loop) and SSE pending delta
            loaded_res = client.get(
                f"/desktop/projects/{project_id}/entities", headers=headers
            )
            assert loaded_res.status_code == 200
            assert any(
                e["id"] == phone_note.id for e in loaded_res.json().get("entities", [])
            )
            assert any(
                c.entity_id == phone_note.id for c in pfm._pending_delta.changes()
            )

            # Step 3: desktop edit via REST POST /desktop/projects/{id}/changes pushes WSSS delta to phone
            desktop_note = CardNote(
                parent_id=home_page.id,
                geometry=(400.0, 100.0, 200.0, 80.0),
                content={"text": "Created on desktop"},
            )
            desktop_note_dict = dump_to_dict(desktop_note)
            save_res = client.post(
                f"/desktop/projects/{project_id}/changes",
                headers=headers,
                json={
                    "delta": {
                        f"create-{desktop_note.id}": [
                            desktop_note.id,
                            {},
                            desktop_note_dict,
                        ]
                    }
                },
            )
            assert save_res.status_code == 200

            pushed = json.loads(ws.receive_text())
            assert pushed["type"] == "delta"
            assert any(
                entry[0] == desktop_note.id for entry in pushed["delta"].values()
            )


def test_phone_rpc_projects_and_files_roundtrip_and_path_safety(
    tmp_path: Path, monkeypatch
):
    monkeypatch.setattr(ConfigFileManager, "_app_config_files", lambda _: [])
    monkeypatch.setattr(DesktopServer, "_pick_port", staticmethod(lambda _: 0))
    project_dir = tmp_path / "proj_rpc"
    _seed_project(project_dir)

    server = DesktopServer(config_dir=tmp_path / "config")
    headers = _auth_headers(server)
    project_id = "rpc-proj"

    with TestClient(server.app) as client:
        assert (
            client.put(
                f"/desktop/projects/{project_id}/bridge",
                headers=headers,
                json={"uri": project_dir.as_uri()},
            ).status_code
            == 200
        )
        assert (
            client.get(
                f"/desktop/projects/{project_id}/properties", headers=headers
            ).status_code
            == 200
        )

        with client.websocket_connect(
            "/phone/ws/rpc",
            subprotocols=["pamet-token", server.desktop_access_token],
        ) as ws:

            def call_rpc(rpc_id: str, method: str, params: dict | None = None):
                ws.send_text(
                    json.dumps({"id": rpc_id, "method": method, "params": params or {}})
                )
                return json.loads(ws.receive_text())

            # Ping
            pong = call_rpc("1", "ping")
            assert pong["result"]["ok"] is True

            # List projects
            listed = call_rpc("2", "projects.list")
            projects = listed["result"]["projects"]
            assert any(p["id"] == project_id for p in projects)

            # Open project returns properties & page_count
            opened = call_rpc("3", "projects.open", {"project_id": project_id})
            assert opened["result"]["project_id"] == project_id
            assert opened["result"]["page_count"] >= 1

            # Upload and fetch a binary image asset via base64 RPC
            png_bytes = b"\x89PNG\r\n\x1a\nfake-png-content-1234"
            put_res = call_rpc(
                "4",
                "files.put",
                {
                    "project_id": project_id,
                    "filename": "photo.png",
                    "data_base64": base64.b64encode(png_bytes).decode("ascii"),
                },
            )
            assert "result" in put_res, put_res
            rel_path = put_res["result"]["path"]
            assert rel_path.endswith(".png")

            get_res = call_rpc(
                "5",
                "files.get",
                {"project_id": project_id, "path": rel_path},
            )
            assert "result" in get_res, get_res
            assert base64.b64decode(get_res["result"]["data_base64"]) == png_bytes

            # Reject path traversal
            traversal = call_rpc(
                "6",
                "files.get",
                {"project_id": project_id, "path": "../../etc/passwd"},
            )
            assert "error" in traversal
