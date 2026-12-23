from __future__ import annotations

from typing import TypedDict

from sivkit.libs.model import entity_type

from pamet.model.note import Note


class DrawioContent(TypedDict, total=False):
    path: str
    hash: str
    text: str


@entity_type
class DrawioNote(Note[DrawioContent]):
    """A note displaying a project-local .drawio diagram file.

    Stores its file reference inside ``content`` (``path`` and ``hash``) rather
    than as top-level entity attributes so it never collides with page-path
    indexes.
    """

    @property
    def text(self) -> str:
        return self.content.get("text", "")

    @text.setter
    def text(self, v: str) -> None:
        self.content["text"] = v

    @property
    def diagram_path(self) -> str:
        return self.content.get("path", "")

    @diagram_path.setter
    def diagram_path(self, v: str) -> None:
        self.content["path"] = v

    @property
    def diagram_hash(self) -> str:
        return self.content.get("hash", "")

    @diagram_hash.setter
    def diagram_hash(self, v: str) -> None:
        self.content["hash"] = v
