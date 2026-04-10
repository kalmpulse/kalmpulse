from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

USERS_FILE = Path(os.environ.get("DATA_DIR", Path(__file__).resolve().parent.parent / "data")) / "users.json"
ROLES = ("admin", "readonly")


def _hash_password(password: str, salt: str | None = None) -> tuple[str, str]:
    if salt is None:
        salt = os.urandom(16).hex()
    hashed = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 200_000).hex()
    return hashed, salt


class UserManager:
    """Manages users with roles, per-server and per-group access, persisted to JSON."""

    def __init__(self):
        self._users: list[dict[str, Any]] = []
        self._group_mgr = None
        self._load()
        self._migrate()
        if not self._users:
            self._seed_default()

    def set_group_manager(self, gm) -> None:
        self._group_mgr = gm

    # ── persistence ──────────────────────────────────────────

    def _load(self) -> None:
        if USERS_FILE.exists():
            try:
                self._users = json.loads(USERS_FILE.read_text())
                logger.info("Loaded %d user(s) from %s", len(self._users), USERS_FILE)
            except Exception as exc:
                logger.error("Failed to load users file: %s", exc)
                self._users = []

    def _save(self) -> None:
        USERS_FILE.parent.mkdir(parents=True, exist_ok=True)
        USERS_FILE.write_text(json.dumps(self._users, indent=2))

    def _migrate(self) -> None:
        """Add missing fields to existing users (backward compat)."""
        changed = False
        for u in self._users:
            if "servers" not in u:
                u["servers"] = ["*"]
                changed = True
            if "groups" not in u:
                u["groups"] = []
                changed = True
            if "theme" not in u:
                u["theme"] = "light"
                changed = True
        if changed:
            self._save()
            logger.info("Migrated users: added missing fields")

    def _seed_default(self) -> None:
        hashed, salt = _hash_password("admin")
        self._users = [{
            "username": "admin",
            "hash": hashed,
            "salt": salt,
            "role": "admin",
            "servers": ["*"],
            "groups": [],
            "theme": "light",
        }]
        self._save()
        logger.info("Created default admin user (admin/admin)")

    # ── auth ─────────────────────────────────────────────────

    def verify(self, username: str, password: str) -> dict[str, Any] | None:
        user = self._find(username)
        if not user:
            return None
        hashed, _ = _hash_password(password, user["salt"])
        if hashed == user["hash"]:
            return {
                "username": user["username"],
                "role": user["role"],
                "servers": user.get("servers", ["*"]),
                "groups": user.get("groups", []),
                "theme": user.get("theme", "light"),
            }
        return None

    # ── server access ────────────────────────────────────────

    def _resolve_allowed(self, user: dict) -> set[str]:
        """Resolve effective server set from direct servers + groups."""
        direct = set(user.get("servers", ["*"]))
        if "*" in direct:
            return {"*"}
        group_names = user.get("groups", [])
        group_servers: set[str] = set()
        if group_names and self._group_mgr:
            group_servers = self._group_mgr.get_servers_for_groups(group_names)
        return direct | group_servers

    def get_allowed_servers(self, username: str) -> list[str]:
        """Return list of allowed server names, or ['*'] for all."""
        user = self._find(username)
        if not user:
            return []
        if user["role"] == "admin":
            return ["*"]
        resolved = self._resolve_allowed(user)
        if "*" in resolved:
            return ["*"]
        return sorted(resolved)

    def can_access_server(self, username: str, server_name: str) -> bool:
        allowed = self.get_allowed_servers(username)
        return "*" in allowed or server_name in allowed

    def filter_servers(self, username: str, server_list: list[dict]) -> list[dict]:
        allowed = self.get_allowed_servers(username)
        if "*" in allowed:
            return server_list
        return [s for s in server_list if s["name"] in allowed]

    def filter_stats(self, username: str, stats: dict) -> dict:
        allowed = self.get_allowed_servers(username)
        if "*" in allowed:
            return stats
        return {k: v for k, v in stats.items() if k in allowed}

    # ── CRUD ─────────────────────────────────────────────────

    def list_users(self) -> list[dict[str, Any]]:
        return [
            {
                "username": u["username"],
                "role": u["role"],
                "servers": u.get("servers", ["*"]),
                "groups": u.get("groups", []),
                "theme": u.get("theme", "light"),
            }
            for u in self._users
        ]

    def add_user(self, username: str, password: str, role: str,
                 servers: list[str] | None = None,
                 groups: list[str] | None = None) -> bool:
        if role not in ROLES:
            return False
        if self._find(username):
            return False
        hashed, salt = _hash_password(password)
        self._users.append({
            "username": username,
            "hash": hashed,
            "salt": salt,
            "role": role,
            "servers": servers if servers is not None else ["*"],
            "groups": groups if groups is not None else [],
            "theme": "light",
        })
        self._save()
        return True

    def update_user(self, username: str, password: str | None = None,
                    role: str | None = None, servers: list[str] | None = None,
                    groups: list[str] | None = None) -> bool:
        user = self._find(username)
        if not user:
            return False
        if role and role in ROLES:
            user["role"] = role
        if password:
            hashed, salt = _hash_password(password)
            user["hash"] = hashed
            user["salt"] = salt
        if servers is not None:
            user["servers"] = servers
        if groups is not None:
            user["groups"] = groups
        self._save()
        return True

    def remove_user(self, username: str) -> bool:
        admin_count = sum(1 for u in self._users if u["role"] == "admin")
        user = self._find(username)
        if not user:
            return False
        if user["role"] == "admin" and admin_count <= 1:
            return False
        self._users = [u for u in self._users if u["username"] != username]
        self._save()
        return True

    def get_role(self, username: str) -> str | None:
        user = self._find(username)
        return user["role"] if user else None

    def get_theme(self, username: str) -> str:
        user = self._find(username)
        return user.get("theme", "light") if user else "light"

    def set_theme(self, username: str, theme: str) -> bool:
        valid_themes = ("dark", "light", "nord", "dracula", "solarized")
        if theme not in valid_themes:
            return False
        user = self._find(username)
        if not user:
            return False
        user["theme"] = theme
        self._save()
        return True

    # ── internals ────────────────────────────────────────────

    def _find(self, username: str) -> dict[str, Any] | None:
        return next((u for u in self._users if u["username"] == username), None)
