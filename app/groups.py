from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

GROUPS_FILE = Path(os.environ.get("DATA_DIR", Path(__file__).resolve().parent.parent / "data")) / "groups.json"


class GroupManager:
    """Manages server groups (projects/environments), persisted to JSON."""

    def __init__(self):
        self._groups: list[dict[str, Any]] = []
        self._load()

    # ── persistence ──────────────────────────────────────────

    def _load(self) -> None:
        if GROUPS_FILE.exists():
            try:
                self._groups = json.loads(GROUPS_FILE.read_text())
                logger.info("Loaded %d group(s) from %s", len(self._groups), GROUPS_FILE)
            except Exception as exc:
                logger.error("Failed to load groups file: %s", exc)
                self._groups = []

    def _save(self) -> None:
        GROUPS_FILE.parent.mkdir(parents=True, exist_ok=True)
        GROUPS_FILE.write_text(json.dumps(self._groups, indent=2))

    # ── CRUD ─────────────────────────────────────────────────

    def list_groups(self) -> list[dict[str, Any]]:
        return [
            {"name": g["name"], "description": g.get("description", ""), "servers": g.get("servers", [])}
            for g in self._groups
        ]

    def get_group(self, name: str) -> dict[str, Any] | None:
        return next((g for g in self._groups if g["name"] == name), None)

    def add_group(self, name: str, description: str = "", servers: list[str] | None = None) -> bool:
        if self.get_group(name):
            return False
        self._groups.append({
            "name": name,
            "description": description,
            "servers": servers or [],
        })
        self._save()
        return True

    def update_group(self, name: str, description: str | None = None,
                     servers: list[str] | None = None, new_name: str | None = None) -> bool:
        group = self.get_group(name)
        if not group:
            return False
        if description is not None:
            group["description"] = description
        if servers is not None:
            group["servers"] = servers
        if new_name and new_name != name:
            if self.get_group(new_name):
                return False
            group["name"] = new_name
        self._save()
        return True

    def remove_group(self, name: str) -> bool:
        group = self.get_group(name)
        if not group:
            return False
        self._groups = [g for g in self._groups if g["name"] != name]
        self._save()
        return True

    def get_servers_for_groups(self, group_names: list[str]) -> set[str]:
        """Resolve a list of group names to a set of server names."""
        result: set[str] = set()
        for gn in group_names:
            g = self.get_group(gn)
            if g:
                result.update(g.get("servers", []))
        return result
