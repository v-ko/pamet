"""Desktop runtime coordinator for Pamet Phone Link (XMPP signaling + WebRTC relay)."""

from __future__ import annotations

import logging
import secrets
from collections.abc import Callable
from pathlib import Path
from typing import Any

from pamet.services.phone_config import load_phone_config, save_phone_config

log = logging.getLogger(__name__)


class PhoneService:
    """Owns desktop phone-link state, pairing mode, and credential persistence."""

    def __init__(self, config_dir: Path) -> None:
        self._config_dir = Path(config_dir)
        self._config: dict[str, Any] = load_phone_config(self._config_dir)
        self._listening = False
        self._status = "off"
        self._pairing = False
        self._pairing_text = ""
        self._listeners: set[Callable[[], None]] = set()

    def add_listener(self, callback: Callable[[], None]) -> Callable[[], None]:
        self._listeners.add(callback)
        return lambda: self._listeners.discard(callback)

    def _notify(self) -> None:
        for cb in list(self._listeners):
            try:
                cb()
            except Exception:
                log.exception("PhoneService listener failed")

    def _persist(self) -> None:
        save_phone_config(self._config_dir, self._config)

    # -- Properties ----------------------------------------------------------

    @property
    def listening(self) -> bool:
        return self._listening

    @property
    def status(self) -> str:
        return self._status

    @property
    def pairing(self) -> bool:
        return self._pairing

    @property
    def pairing_text(self) -> str:
        return self._pairing_text

    @property
    def pairing_qr(self) -> str:
        if not self._pairing_text:
            return ""
        import segno

        return segno.make_qr(self._pairing_text).png_data_uri(scale=5)

    @property
    def device(self) -> dict[str, Any] | None:
        dev = self._config.get("device")
        return dict(dev) if isinstance(dev, dict) else None

    @property
    def has_account(self) -> bool:
        return bool(
            self._config.get("service")
            and self._config.get("account")
            and self._config.get("password")
        )

    def should_autostart(self) -> bool:
        # Always resume pending XMPP password rotation even when listening is disabled.
        return self.has_account and bool(
            self._config.get("new_password")
            or (self._config.get("enabled") and self._config.get("device"))
        )

    # -- Snapshots -----------------------------------------------------------

    def ui_snapshot(self) -> dict[str, Any]:
        """Safe snapshot for the desktop settings dialog (omits raw password)."""
        return {
            "service": self._config.get("service", ""),
            "account": self._config.get("account", ""),
            "has_password": bool(self._config.get("password")),
            "enabled": bool(self._config.get("enabled")),
            "listening": self._listening,
            "status": self._status,
            "pairing": self._pairing,
            "pairing_text": self._pairing_text,
            "pairing_qr": self.pairing_qr,
            "device": self.device,
        }

    def link_config(self) -> dict[str, Any]:
        """Full config consumed by the local headless phone-link page."""
        account = None
        if self.has_account:
            account = {
                "service": self._config["service"],
                "account": self._config["account"],
                "password": self._config["password"],
            }
        return {
            "account": account,
            "new_password": self._config.get("new_password"),
            "device": self.device,
            "pairing": self._pairing,
        }

    # -- Mutations -----------------------------------------------------------

    def set_account(
        self, service: str, account: str, password: str | None = None
    ) -> dict[str, Any]:
        cleaned_service = service.strip()
        cleaned_account = account.strip()
        explicit_password = password is not None and password != ""
        same_account = cleaned_service == self._config.get(
            "service", ""
        ) and cleaned_account == self._config.get("account", "")
        next_password = (
            password if explicit_password else self._config.get("password", "")
        )
        # Preserve an in-flight password rotation if the user resaved the same
        # account without entering a replacement password.
        next_new_password = (
            self._config.get("new_password")
            if same_account and not explicit_password
            else None
        )
        self._config = {
            **self._config,
            "service": cleaned_service,
            "account": cleaned_account,
            "password": next_password,
            "new_password": next_new_password,
        }
        self._persist()
        self._notify()
        return self.ui_snapshot()

    def set_listening(
        self, listening: bool, *, persist_enabled: bool = True
    ) -> dict[str, Any]:
        if listening and not self.has_account:
            raise ValueError("Configure XMPP service, account, and password first")
        if not listening:
            self._pairing = False
            self._pairing_text = ""
            self._status = "off"
        elif not self._listening:
            self._status = "starting"
        self._listening = listening
        if persist_enabled:
            self._config["enabled"] = listening
            self._persist()
        self._notify()
        return self.ui_snapshot()

    def start_pairing(self) -> dict[str, Any]:
        if not self.has_account:
            raise ValueError("Configure XMPP service, account, and password first")
        # Restart listening so the phone-link page re-reads pairing=True on boot.
        self._listening = False
        self._pairing = False
        self._pairing_text = ""
        self._status = "off"
        self._notify()

        self._pairing = True
        self._listening = True
        self._status = "starting pairing"
        self._config["enabled"] = True
        self._persist()
        self._notify()
        return self.ui_snapshot()

    def end_pairing(self) -> dict[str, Any]:
        self._pairing = False
        self._pairing_text = ""
        self._notify()
        return self.ui_snapshot()

    def set_pairing_text(self, text: str) -> None:
        # Ignore late reports arriving after pairing was cancelled.
        if not self._pairing:
            return
        if self._pairing_text == text:
            return
        self._pairing_text = text
        self._notify()

    def set_status(self, status: str) -> None:
        if not self._listening and status != "off":
            return
        if self._status == status:
            return
        self._status = status
        self._notify()

    def save_device(self, device: dict[str, Any]) -> bool:
        """Accept a newly paired device (only while pairing) or refresh lastSeenAt."""
        pub = device.get("publicKey")
        if not isinstance(pub, str) or not pub:
            return False
        paired = self._config.get("device")
        same_device = isinstance(paired, dict) and paired.get("publicKey") == pub
        if not self._pairing and not same_device:
            return False
        self._config = {**self._config, "device": dict(device), "enabled": True}
        self._persist()
        if self._pairing:
            self._pairing = False
            self._pairing_text = ""
        self._notify()
        return True

    def remove_device(self) -> dict[str, Any]:
        """Unpair the phone and rotate the XMPP password so the old phone cannot reconnect."""
        has_acct = self.has_account
        self._config = {
            **self._config,
            "device": None,
            "new_password": secrets.token_urlsafe(18) if has_acct else None,
            "enabled": False,
        }
        self._persist()
        self._pairing = False
        self._pairing_text = ""
        if has_acct:
            # Restart once so the phone-link page logs in and changes the XMPP password.
            self._listening = False
            self._status = "off"
            self._notify()
            self._listening = True
            self._status = "rotating XMPP password"
            self._notify()
        else:
            self._listening = False
            self._status = "off"
            self._notify()
        return self.ui_snapshot()

    def password_changed(
        self,
        *,
        rotated_password: str | None = None,
        service: str | None = None,
        account: str | None = None,
    ) -> bool:
        new_password = self._config.get("new_password")
        if not new_password:
            return False
        if rotated_password is not None and rotated_password != new_password:
            return False
        if service is not None and service != self._config.get("service"):
            return False
        if account is not None and account != self._config.get("account"):
            return False
        self._config = {
            **self._config,
            "password": new_password,
            "new_password": None,
        }
        self._persist()
        if not self._config.get("device") and not self._pairing:
            self._listening = False
            self._status = "off"
        else:
            self._status = "XMPP password changed"
        self._notify()
        return True
