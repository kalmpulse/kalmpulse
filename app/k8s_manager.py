"""
Kubernetes cluster connection manager.
Supports direct API connections via kubeconfig or bearer token
for AKS, EKS, GKE, on-prem, and any standard K8s cluster.
"""
from __future__ import annotations

import json
import logging
import tempfile
import os
from pathlib import Path
from typing import Any

import yaml

logger = logging.getLogger(__name__)

CLUSTERS_FILE = Path(os.environ.get("DATA_DIR", Path(__file__).resolve().parent.parent / "data")) / "k8s_clusters.json"

try:
    from kubernetes import client as k8s_client, config as k8s_config
    K8S_AVAILABLE = True
except ImportError:
    K8S_AVAILABLE = False
    logger.warning("kubernetes Python client not installed — K8s direct API disabled")


PROVIDERS = ["aks", "eks", "gke", "on-prem"]


class K8sManager:
    """Manages direct Kubernetes API connections."""

    def __init__(self):
        self._clusters: list[dict[str, Any]] = []
        self._api_clients: dict[str, k8s_client.ApiClient] = {} if K8S_AVAILABLE else {}
        self._temp_files: dict[str, list[str]] = {}
        self._load()

    # ── persistence ──────────────────────────────────────────

    def _load(self) -> None:
        if CLUSTERS_FILE.exists():
            try:
                self._clusters = json.loads(CLUSTERS_FILE.read_text())
                logger.info("Loaded %d K8s clusters from %s", len(self._clusters), CLUSTERS_FILE)
            except Exception as exc:
                logger.error("Failed to load K8s clusters: %s", exc)
                self._clusters = []

    def _save(self) -> None:
        CLUSTERS_FILE.parent.mkdir(parents=True, exist_ok=True)
        CLUSTERS_FILE.write_text(json.dumps(self._clusters, indent=2))

    # ── CRUD ─────────────────────────────────────────────────

    def add_cluster(self, cluster: dict[str, Any]) -> bool:
        if any(c["name"] == cluster["name"] for c in self._clusters):
            return False
        self._clusters.append(cluster)
        self._save()
        return True

    def update_cluster(self, name: str, cluster: dict[str, Any]) -> bool:
        for i, c in enumerate(self._clusters):
            if c["name"] == name:
                self.disconnect_one(name)
                self._clusters[i] = cluster
                self._save()
                return True
        return False

    def remove_cluster(self, name: str) -> bool:
        self.disconnect_one(name)
        before = len(self._clusters)
        self._clusters = [c for c in self._clusters if c["name"] != name]
        if len(self._clusters) < before:
            self._save()
            return True
        return False

    def get_cluster(self, name: str) -> dict[str, Any] | None:
        c = self._cluster_cfg(name)
        if not c:
            return None
        result = dict(c)
        if result.get("token"):
            result["token"] = "***"
        if result.get("kubeconfig"):
            result["kubeconfig"] = "(configured)"
        return result

    def get_cluster_raw(self, name: str) -> dict[str, Any] | None:
        return self._cluster_cfg(name)

    # ── connections ──────────────────────────────────────────

    def connect_one(self, name: str) -> bool:
        if not K8S_AVAILABLE:
            logger.error("kubernetes Python client not installed")
            return False
        cfg = self._cluster_cfg(name)
        if not cfg:
            return False
        return self._connect(cfg)

    def connect_all(self) -> dict[str, bool]:
        results: dict[str, bool] = {}
        for c in self._clusters:
            results[c["name"]] = self._connect(c)
        return results

    def disconnect_one(self, name: str) -> None:
        api = self._api_clients.pop(name, None)
        if api:
            try:
                api.close()
            except Exception:
                pass
        for f in self._temp_files.pop(name, []):
            try:
                os.unlink(f)
            except Exception:
                pass

    def disconnect_all(self) -> None:
        for name in list(self._api_clients):
            self.disconnect_one(name)

    def test_connection(self, cluster: dict[str, Any]) -> dict[str, Any]:
        if not K8S_AVAILABLE:
            return {"ok": False, "message": "kubernetes Python client not installed"}
        try:
            api = self._build_api_client(cluster, temp_name="_test")
            v1 = k8s_client.VersionApi(api)
            info = v1.get_code()
            api.close()
            for f in self._temp_files.pop("_test", []):
                try:
                    os.unlink(f)
                except Exception:
                    pass
            return {
                "ok": True,
                "message": f"Connected — Kubernetes {info.git_version}"
            }
        except Exception as exc:
            for f in self._temp_files.pop("_test", []):
                try:
                    os.unlink(f)
                except Exception:
                    pass
            return {"ok": False, "message": str(exc)}

    # ── API client access ────────────────────────────────────

    def get_api_client(self, name: str) -> Any | None:
        return self._api_clients.get(name)

    def get_core_v1(self, name: str):
        api = self._api_clients.get(name)
        if not api:
            return None
        return k8s_client.CoreV1Api(api)

    def get_apps_v1(self, name: str):
        api = self._api_clients.get(name)
        if not api:
            return None
        return k8s_client.AppsV1Api(api)

    # ── queries ──────────────────────────────────────────────

    def list_clusters(self) -> list[dict[str, Any]]:
        return [
            {
                "name": c["name"],
                "provider": c.get("provider", "on-prem"),
                "connection_type": c.get("connection_type", "kubeconfig"),
                "api_server": c.get("api_server", ""),
                "connected": c["name"] in self._api_clients,
            }
            for c in self._clusters
        ]

    def has_clusters(self) -> bool:
        return len(self._clusters) > 0

    # ── internals ────────────────────────────────────────────

    def _cluster_cfg(self, name: str) -> dict[str, Any] | None:
        return next((c for c in self._clusters if c["name"] == name), None)

    def _connect(self, cfg: dict[str, Any]) -> bool:
        name = cfg["name"]
        try:
            api = self._build_api_client(cfg, temp_name=name)
            v1 = k8s_client.VersionApi(api)
            v1.get_code()
            self._api_clients[name] = api
            logger.info("Connected to K8s cluster %s", name)
            return True
        except Exception as exc:
            logger.error("Failed to connect to K8s cluster %s: %s", name, exc)
            for f in self._temp_files.pop(name, []):
                try:
                    os.unlink(f)
                except Exception:
                    pass
            return False

    def _build_api_client(self, cfg: dict[str, Any], temp_name: str = "") -> Any:
        conn_type = cfg.get("connection_type", "kubeconfig")

        if conn_type == "kubeconfig":
            return self._build_from_kubeconfig(cfg, temp_name)
        else:
            return self._build_from_token(cfg, temp_name)

    def _build_from_kubeconfig(self, cfg: dict[str, Any], temp_name: str) -> Any:
        kc_content = cfg.get("kubeconfig", "")
        if not kc_content:
            raise ValueError("No kubeconfig content provided")

        tmp = tempfile.NamedTemporaryFile(
            mode="w", suffix=".yaml", delete=False, prefix="k8s_")
        tmp.write(kc_content)
        tmp.flush()
        tmp.close()
        self._temp_files.setdefault(temp_name, []).append(tmp.name)

        context = cfg.get("context", "") or None
        loader = k8s_config.kube_config.KubeConfigLoader(
            config_dict=yaml.safe_load(kc_content),
            active_context=context,
        )
        conf = k8s_client.Configuration()
        loader.load_and_set(conf)

        if cfg.get("skip_tls"):
            conf.verify_ssl = False

        return k8s_client.ApiClient(conf)

    def _build_from_token(self, cfg: dict[str, Any], temp_name: str) -> Any:
        api_server = cfg.get("api_server", "")
        token = cfg.get("token", "")
        if not api_server or not token:
            raise ValueError("API server URL and token are required")

        conf = k8s_client.Configuration()
        conf.host = api_server.rstrip("/")
        conf.api_key = {"authorization": f"Bearer {token}"}

        ca_cert = cfg.get("ca_cert", "")
        if ca_cert:
            tmp = tempfile.NamedTemporaryFile(
                mode="w", suffix=".crt", delete=False, prefix="k8s_ca_")
            tmp.write(ca_cert)
            tmp.flush()
            tmp.close()
            self._temp_files.setdefault(temp_name, []).append(tmp.name)
            conf.ssl_ca_cert = tmp.name

        if cfg.get("skip_tls"):
            conf.verify_ssl = False

        return k8s_client.ApiClient(conf)
