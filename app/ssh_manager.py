from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

import paramiko
import yaml

logger = logging.getLogger(__name__)

SERVERS_FILE = Path(os.environ.get("DATA_DIR", Path(__file__).resolve().parent.parent / "data")) / "servers.json"
CONFIG_FILE = Path(__file__).resolve().parent.parent / "config.yaml"


class SSHManager:
    """Manages SSH connections and server config persistence."""

    def __init__(self):
        self._servers: list[dict[str, Any]] = []
        self._clients: dict[str, paramiko.SSHClient] = {}
        self._load()
        self._import_from_config()

    # ── persistence ──────────────────────────────────────────

    def _load(self) -> None:
        if SERVERS_FILE.exists():
            try:
                self._servers = json.loads(SERVERS_FILE.read_text())
                logger.info("Loaded %d servers from %s", len(self._servers), SERVERS_FILE)
            except Exception as exc:
                logger.error("Failed to load servers file: %s", exc)
                self._servers = []
        else:
            self._servers = []

    def _import_from_config(self) -> None:
        """Seed servers from config.yaml that don't already exist in servers.json."""
        if not CONFIG_FILE.exists():
            return
        try:
            with open(CONFIG_FILE) as f:
                cfg = yaml.safe_load(f) or {}
            seed_servers = cfg.get("servers") or []
            if not seed_servers:
                return
            existing_names = {s["name"] for s in self._servers}
            imported = 0
            for srv in seed_servers:
                if not srv.get("name") or not srv.get("host") or not srv.get("username"):
                    continue
                if srv["name"] in existing_names:
                    continue
                self._servers.append(srv)
                existing_names.add(srv["name"])
                imported += 1
            if imported:
                self._save()
                logger.info("Imported %d new server(s) from %s", imported, CONFIG_FILE)
        except Exception as exc:
            logger.warning("Failed to read config.yaml for seed import: %s", exc)

    def _save(self) -> None:
        SERVERS_FILE.parent.mkdir(parents=True, exist_ok=True)
        safe = []
        for s in self._servers:
            safe.append({k: v for k, v in s.items()})
        SERVERS_FILE.write_text(json.dumps(safe, indent=2))

    # ── CRUD ─────────────────────────────────────────────────

    def add_server(self, srv: dict[str, Any]) -> bool:
        if any(s["name"] == srv["name"] for s in self._servers):
            return False
        self._servers.append(srv)
        self._save()
        return True

    def update_server(self, name: str, srv: dict[str, Any]) -> bool:
        for i, s in enumerate(self._servers):
            if s["name"] == name:
                self.disconnect_one(name)
                self._servers[i] = srv
                self._save()
                return True
        return False

    def remove_server(self, name: str) -> bool:
        self.disconnect_one(name)
        before = len(self._servers)
        self._servers = [s for s in self._servers if s["name"] != name]
        if len(self._servers) < before:
            self._save()
            return True
        return False

    def get_server(self, name: str) -> dict[str, Any] | None:
        """Return full server config for editing (password masked)."""
        srv = self._server_cfg(name)
        if not srv:
            return None
        result = {
            "name": srv["name"],
            "host": srv["host"],
            "port": srv.get("port", 22),
            "username": srv.get("username", ""),
            "password": srv.get("password", ""),
            "key_file": srv.get("key_file", ""),
        }
        return result

    # ── connections ───────────────────────────────────────────

    def connect_one(self, name: str) -> bool:
        srv = self._server_cfg(name)
        if not srv:
            return False
        return self._connect(srv)

    def connect_all(self) -> dict[str, bool]:
        results: dict[str, bool] = {}
        for srv in self._servers:
            results[srv["name"]] = self._connect(srv)
        return results

    def disconnect_one(self, name: str) -> None:
        client = self._clients.pop(name, None)
        if client:
            try:
                client.close()
            except Exception:
                pass

    def disconnect_all(self) -> None:
        for name in list(self._clients):
            self.disconnect_one(name)

    def test_connection(self, srv: dict[str, Any]) -> dict[str, Any]:
        """Try connecting without saving. Returns {ok, message}."""
        try:
            client = paramiko.SSHClient()
            client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            kw = self._connect_kwargs(srv)
            kw["timeout"] = 8
            kw["banner_timeout"] = 8
            client.connect(**kw)
            _, stdout, _ = client.exec_command("hostname", timeout=5)
            hostname = stdout.read().decode().strip()
            client.close()
            return {"ok": True, "message": f"Connected successfully — hostname: {hostname}"}
        except Exception as exc:
            return {"ok": False, "message": str(exc)}

    # ── command execution ────────────────────────────────────

    def run(self, server_name: str, cmd: str, timeout: int = 10) -> str:
        client = self._clients.get(server_name)
        if client is None:
            raise ConnectionError(f"No active connection to {server_name}")
        try:
            transport = client.get_transport()
            if transport is None or not transport.is_active():
                srv = self._server_cfg(server_name)
                if srv and self._connect(srv):
                    client = self._clients[server_name]
                else:
                    raise ConnectionError(f"Lost connection to {server_name}")
            _, stdout, _ = client.exec_command(cmd, timeout=timeout)
            return stdout.read().decode("utf-8", errors="replace")
        except Exception as exc:
            logger.error("Command failed on %s: %s – %s", server_name, cmd, exc)
            srv = self._server_cfg(server_name)
            if srv:
                self._connect(srv)
            raise

    def open_log_channel(self, server_name: str, container: str, tail: int = 200,
                         engine: str = "docker"):
        """Open a non-blocking SSH channel that runs container logs -f.
        Returns the channel object for reading, or raises on error."""
        client = self._clients.get(server_name)
        if client is None:
            raise ConnectionError(f"No active connection to {server_name}")
        transport = client.get_transport()
        if transport is None or not transport.is_active():
            raise ConnectionError(f"Lost connection to {server_name}")
        channel = transport.open_session()
        channel.exec_command(f"{engine} logs -f --timestamps --tail {tail} {container} 2>&1")
        channel.setblocking(0)
        return channel

    def open_k8s_log_channel(self, server_name: str, namespace: str, pod: str,
                             container: str = "", tail: int = 200):
        """Open a non-blocking SSH channel that runs kubectl logs -f."""
        client = self._clients.get(server_name)
        if client is None:
            raise ConnectionError(f"No active connection to {server_name}")
        transport = client.get_transport()
        if transport is None or not transport.is_active():
            raise ConnectionError(f"Lost connection to {server_name}")
        channel = transport.open_session()
        container_flag = f"-c {container}" if container else "--all-containers"
        channel.exec_command(
            f"kubectl logs -f --timestamps --tail {tail} -n {namespace} {pod} {container_flag} 2>&1"
        )
        channel.setblocking(0)
        return channel

    # ── queries ──────────────────────────────────────────────

    def list_servers(self) -> list[dict[str, Any]]:
        return [
            {
                "name": s["name"],
                "host": s["host"],
                "port": s.get("port", 22),
                "username": s.get("username", ""),
                "auth_type": "key" if s.get("key_file") else "password",
                "connected": s["name"] in self._clients,
            }
            for s in self._servers
        ]

    def has_servers(self) -> bool:
        return len(self._servers) > 0

    # ── internals ────────────────────────────────────────────

    def _server_cfg(self, name: str) -> dict[str, Any] | None:
        return next((s for s in self._servers if s["name"] == name), None)

    @staticmethod
    def _connect_kwargs(srv: dict[str, Any]) -> dict[str, Any]:
        kw: dict[str, Any] = {
            "hostname": srv["host"],
            "port": int(srv.get("port", 22)),
            "username": srv["username"],
            "timeout": 10,
            "banner_timeout": 10,
        }
        key_file = srv.get("key_file")
        if key_file:
            kw["key_filename"] = os.path.expanduser(key_file)
        else:
            kw["password"] = srv.get("password", "")
        return kw

    def _connect(self, srv: dict[str, Any]) -> bool:
        name = srv["name"]
        try:
            client = paramiko.SSHClient()
            client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
            client.connect(**self._connect_kwargs(srv))
            self._clients[name] = client
            logger.info("Connected to %s (%s)", name, srv["host"])
            return True
        except Exception as exc:
            logger.error("Failed to connect to %s: %s", name, exc)
            return False
