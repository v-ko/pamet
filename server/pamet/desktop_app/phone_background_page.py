"""Hidden QWebEnginePage hosting Pamet's desktop WebRTC phone-link relay."""

from __future__ import annotations

import json
import logging

from PySide6.QtCore import QObject, QUrl
from PySide6.QtWebEngineCore import QWebEnginePage, QWebEngineProfile, QWebEngineScript

from pamet.services.phone_service import PhoneService

log = logging.getLogger(__name__)


class _LoggingPage(QWebEnginePage):
    def javaScriptConsoleMessage(self, level, message, lineNumber, sourceID):
        log.info("phone-link: %s", message)


class PhoneBackgroundPage(QObject):
    """Starts and stops the headless phone-link page according to ``PhoneService.listening``."""

    def __init__(
        self,
        phone_service: PhoneService,
        api_base_url: str,
        api_token: str,
        parent: QObject | None = None,
    ) -> None:
        super().__init__(parent)
        self._service = phone_service
        self._api_base_url = api_base_url.rstrip("/")
        self._api_token = api_token
        self._profile: QWebEngineProfile | None = None
        self._page: _LoggingPage | None = None
        self._running = False
        self._unsubscribe = self._service.add_listener(self._sync_state)

    @property
    def url(self) -> str:
        return f"{self._api_base_url}/phone-link/index.html"

    def _ensure_profile(self) -> QWebEngineProfile:
        if self._profile is None:
            # Persistent named profile so WebCrypto DeviceIdentity in IndexedDB survives restarts.
            self._profile = QWebEngineProfile("pamet-phone", self)
            script = QWebEngineScript()
            script.setName("pametPhoneLinkConfig")
            script.setInjectionPoint(QWebEngineScript.InjectionPoint.DocumentCreation)
            script.setWorldId(QWebEngineScript.ScriptWorldId.MainWorld)
            ws_base = (
                self._api_base_url.replace("https://", "wss://", 1)
                if self._api_base_url.startswith("https://")
                else self._api_base_url.replace("http://", "ws://", 1)
            )
            payload = json.dumps(
                {
                    "apiUrl": self._api_base_url,
                    "wsUrl": ws_base,
                    "apiToken": self._api_token,
                }
            )
            script.setSourceCode(f"window.__PAMET_PHONE_LINK__ = {payload};")
            self._profile.scripts().insert(script)
        return self._profile

    def start(self) -> None:
        if self._page is not None:
            return
        profile = self._ensure_profile()
        self._page = _LoggingPage(profile, self)
        self._running = True
        self._page.load(QUrl(self.url))
        log.info("Started phone-link background page: %s", self.url)

    def stop(self) -> None:
        if self._page is None:
            self._running = False
            return
        self._page.deleteLater()
        self._page = None
        self._running = False
        log.info("Stopped phone-link background page")

    def _sync_state(self) -> None:
        want = self._service.listening
        if want and not self._running:
            self.start()
        elif not want and self._running:
            self.stop()

    def close(self) -> None:
        self._unsubscribe()
        self.stop()
