"""
Kubernetes collector — runs kubectl commands over SSH and parses output
into structured dicts for the dashboard.

Requires kubectl to be configured on the target server (kubeconfig in place).
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any

from app.ssh_manager import SSHManager

logger = logging.getLogger(__name__)


def _try_json(raw: str) -> dict | list | None:
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        return None


def _parse_quantity(q: str) -> float:
    """Parse K8s resource quantities like '250m', '1', '512Mi', '2Gi'."""
    if not q:
        return 0.0
    q = q.strip()
    suffixes = {
        "Ki": 1024, "Mi": 1024**2, "Gi": 1024**3, "Ti": 1024**4,
        "K": 1000, "M": 1000**2, "G": 1000**3, "T": 1000**4,
        "k": 1000, "m": 0.001, "n": 1e-9, "u": 1e-6,
    }
    for suffix, mult in sorted(suffixes.items(), key=lambda x: -len(x[0])):
        if q.endswith(suffix):
            try:
                return float(q[:-len(suffix)]) * mult
            except ValueError:
                return 0.0
    try:
        return float(q)
    except ValueError:
        return 0.0


def _cpu_to_millicores(q: str) -> int:
    """Convert CPU quantity to millicores. '1' -> 1000, '250m' -> 250."""
    q = q.strip()
    if q.endswith("m"):
        try:
            return int(q[:-1])
        except ValueError:
            return 0
    if q.endswith("n"):
        try:
            return int(float(q[:-1]) / 1e6)
        except ValueError:
            return 0
    try:
        return int(float(q) * 1000)
    except ValueError:
        return 0


def _mem_to_bytes(q: str) -> int:
    return int(_parse_quantity(q))


def _age_from_timestamp(ts: str) -> str:
    """Convert ISO timestamp to a human-friendly age string."""
    if not ts:
        return ""
    try:
        from datetime import datetime, timezone
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        diff = datetime.now(timezone.utc) - dt
        secs = int(diff.total_seconds())
        if secs < 0:
            return "just now"
        if secs < 60:
            return f"{secs}s"
        if secs < 3600:
            return f"{secs // 60}m"
        if secs < 86400:
            return f"{secs // 3600}h"
        return f"{secs // 86400}d"
    except Exception:
        return ""


# ── Detect kubectl availability ──────────────────────────────

def has_kubectl(ssh: SSHManager, server: str) -> bool:
    try:
        raw = ssh.run(server, "which kubectl 2>/dev/null && kubectl cluster-info --request-timeout=3s 2>/dev/null | head -1")
        return "kubectl" in raw.lower() or "kubernetes" in raw.lower()
    except Exception:
        return False


# ── Node metrics ─────────────────────────────────────────────

def collect_k8s_nodes(ssh: SSHManager, server: str) -> list[dict]:
    raw = ssh.run(server, (
        "kubectl get nodes -o json --request-timeout=5s 2>/dev/null"
    ), timeout=12)
    data = _try_json(raw)
    if not data or "items" not in data:
        return []

    top_raw = ssh.run(server, "kubectl top nodes --no-headers --request-timeout=5s 2>/dev/null", timeout=12)
    top_map: dict[str, dict] = {}
    for line in top_raw.strip().splitlines():
        parts = line.split()
        if len(parts) >= 5:
            top_map[parts[0]] = {
                "cpu_usage": parts[1],
                "cpu_pct": parts[2].replace("%", ""),
                "mem_usage": parts[3],
                "mem_pct": parts[4].replace("%", ""),
            }

    nodes = []
    for item in data.get("items", []):
        meta = item.get("metadata", {})
        status = item.get("status", {})
        spec = item.get("spec", {})
        name = meta.get("name", "")

        conditions = {c["type"]: c["status"] for c in status.get("conditions", [])}
        ready = conditions.get("Ready", "Unknown")

        capacity = status.get("capacity", {})
        allocatable = status.get("allocatable", {})

        labels = meta.get("labels", {})
        roles = [
            k.replace("node-role.kubernetes.io/", "")
            for k in labels if k.startswith("node-role.kubernetes.io/")
        ]
        if not roles:
            roles = ["worker"]

        top = top_map.get(name, {})

        nodes.append({
            "name": name,
            "status": "Ready" if ready == "True" else "NotReady",
            "roles": roles,
            "version": status.get("nodeInfo", {}).get("kubeletVersion", ""),
            "os": status.get("nodeInfo", {}).get("osImage", ""),
            "arch": status.get("nodeInfo", {}).get("architecture", ""),
            "container_runtime": status.get("nodeInfo", {}).get("containerRuntimeVersion", ""),
            "cpu_capacity": capacity.get("cpu", "0"),
            "mem_capacity_bytes": _mem_to_bytes(capacity.get("memory", "0")),
            "pods_capacity": capacity.get("pods", "0"),
            "cpu_alloc": allocatable.get("cpu", "0"),
            "mem_alloc_bytes": _mem_to_bytes(allocatable.get("memory", "0")),
            "cpu_usage": top.get("cpu_usage", ""),
            "cpu_pct": top.get("cpu_pct", ""),
            "mem_usage": top.get("mem_usage", ""),
            "mem_pct": top.get("mem_pct", ""),
            "unschedulable": spec.get("unschedulable", False),
            "created": meta.get("creationTimestamp", ""),
            "age": _age_from_timestamp(meta.get("creationTimestamp", "")),
        })
    return nodes


# ── Pod metrics ──────────────────────────────────────────────

def collect_k8s_pods(ssh: SSHManager, server: str, namespace: str = "") -> list[dict]:
    ns_flag = f"-n {namespace}" if namespace else "--all-namespaces"
    raw = ssh.run(server, (
        f"kubectl get pods {ns_flag} -o json --request-timeout=5s 2>/dev/null"
    ), timeout=12)
    data = _try_json(raw)
    if not data or "items" not in data:
        return []

    top_raw = ssh.run(server, (
        f"kubectl top pods {ns_flag} --no-headers --request-timeout=5s 2>/dev/null"
    ), timeout=12)
    top_map: dict[str, dict] = {}
    for line in top_raw.strip().splitlines():
        parts = line.split()
        if ns_flag == "--all-namespaces" and len(parts) >= 4:
            key = f"{parts[0]}/{parts[1]}"
            top_map[key] = {"cpu": parts[2], "mem": parts[3]}
        elif len(parts) >= 3:
            top_map[parts[0]] = {"cpu": parts[1], "mem": parts[2]}

    pods = []
    for item in data.get("items", []):
        meta = item.get("metadata", {})
        spec = item.get("spec", {})
        status = item.get("status", {})
        ns = meta.get("namespace", "")
        name = meta.get("name", "")

        container_statuses = status.get("containerStatuses", [])
        ready_count = sum(1 for cs in container_statuses if cs.get("ready"))
        total_count = len(spec.get("containers", []))
        restarts = sum(cs.get("restartCount", 0) for cs in container_statuses)

        phase = status.get("phase", "Unknown")
        reason = status.get("reason", "")
        for cs in container_statuses:
            state = cs.get("state", {})
            if "waiting" in state:
                reason = state["waiting"].get("reason", reason)
                break
            if "terminated" in state:
                reason = state["terminated"].get("reason", reason)

        display_status = reason if reason else phase

        containers = []
        for c in spec.get("containers", []):
            containers.append({
                "name": c.get("name", ""),
                "image": c.get("image", ""),
            })

        top_key = f"{ns}/{name}" if ns_flag == "--all-namespaces" else name
        top = top_map.get(top_key, {})

        pods.append({
            "name": name,
            "namespace": ns,
            "status": display_status,
            "phase": phase,
            "ready": f"{ready_count}/{total_count}",
            "restarts": restarts,
            "node": spec.get("nodeName", ""),
            "ip": status.get("podIP", ""),
            "containers": containers,
            "cpu_usage": top.get("cpu", ""),
            "mem_usage": top.get("mem", ""),
            "created": meta.get("creationTimestamp", ""),
            "age": _age_from_timestamp(meta.get("creationTimestamp", "")),
        })
    return pods


# ── Deployments ──────────────────────────────────────────────

def collect_k8s_deployments(ssh: SSHManager, server: str) -> list[dict]:
    raw = ssh.run(server, (
        "kubectl get deployments --all-namespaces -o json --request-timeout=5s 2>/dev/null"
    ), timeout=12)
    data = _try_json(raw)
    if not data or "items" not in data:
        return []

    deps = []
    for item in data.get("items", []):
        meta = item.get("metadata", {})
        spec = item.get("spec", {})
        status = item.get("status", {})

        deps.append({
            "name": meta.get("name", ""),
            "namespace": meta.get("namespace", ""),
            "replicas": spec.get("replicas", 0),
            "ready": status.get("readyReplicas", 0) or 0,
            "available": status.get("availableReplicas", 0) or 0,
            "updated": status.get("updatedReplicas", 0) or 0,
            "strategy": spec.get("strategy", {}).get("type", ""),
            "age": _age_from_timestamp(meta.get("creationTimestamp", "")),
            "images": [
                c.get("image", "")
                for c in spec.get("template", {}).get("spec", {}).get("containers", [])
            ],
        })
    return deps


# ── Services ─────────────────────────────────────────────────

def collect_k8s_services(ssh: SSHManager, server: str) -> list[dict]:
    raw = ssh.run(server, (
        "kubectl get services --all-namespaces -o json --request-timeout=5s 2>/dev/null"
    ), timeout=12)
    data = _try_json(raw)
    if not data or "items" not in data:
        return []

    services = []
    for item in data.get("items", []):
        meta = item.get("metadata", {})
        spec = item.get("spec", {})

        ports = []
        for p in spec.get("ports", []):
            port_str = f"{p.get('port', '')}"
            if p.get("nodePort"):
                port_str += f":{p['nodePort']}"
            port_str += f"/{p.get('protocol', 'TCP')}"
            if p.get("name"):
                port_str = f"{p['name']}={port_str}"
            ports.append(port_str)

        services.append({
            "name": meta.get("name", ""),
            "namespace": meta.get("namespace", ""),
            "type": spec.get("type", ""),
            "cluster_ip": spec.get("clusterIP", ""),
            "external_ip": ", ".join(spec.get("externalIPs", [])) or
                           ", ".join(
                               ing.get("ip", ing.get("hostname", ""))
                               for ing in (item.get("status", {})
                                           .get("loadBalancer", {})
                                           .get("ingress", []))
                           ) or "",
            "ports": ", ".join(ports),
            "age": _age_from_timestamp(meta.get("creationTimestamp", "")),
        })
    return services


# ── Events ───────────────────────────────────────────────────

def collect_k8s_events(ssh: SSHManager, server: str) -> list[dict]:
    raw = ssh.run(server, (
        "kubectl get events --all-namespaces "
        "--sort-by='.lastTimestamp' "
        "-o json --request-timeout=5s 2>/dev/null | "
        "python3 -c \"import sys,json;d=json.load(sys.stdin);d['items']=d.get('items',[])"
        "[-30:];print(json.dumps(d))\" 2>/dev/null || "
        "kubectl get events --all-namespaces --sort-by='.lastTimestamp' "
        "-o json --request-timeout=5s 2>/dev/null"
    ), timeout=12)
    data = _try_json(raw)
    if not data or "items" not in data:
        return []

    events = []
    for item in data.get("items", [])[-30:]:
        meta = item.get("metadata", {})
        involved = item.get("involvedObject", {})
        events.append({
            "namespace": meta.get("namespace", ""),
            "type": item.get("type", ""),
            "reason": item.get("reason", ""),
            "message": (item.get("message", "") or "")[:200],
            "object": f"{involved.get('kind', '')}/{involved.get('name', '')}",
            "count": item.get("count", 1),
            "first_seen": item.get("firstTimestamp", ""),
            "last_seen": item.get("lastTimestamp", ""),
            "age": _age_from_timestamp(item.get("lastTimestamp", "")),
        })
    events.reverse()
    return events


# ── Namespaces ───────────────────────────────────────────────

def collect_k8s_namespaces(ssh: SSHManager, server: str) -> list[str]:
    raw = ssh.run(server, (
        "kubectl get namespaces -o jsonpath='{range .items[*]}{.metadata.name}{\"\\n\"}{end}' "
        "--request-timeout=5s 2>/dev/null"
    ), timeout=12)
    return [ns.strip() for ns in raw.strip().splitlines() if ns.strip()]


# ── Aggregate K8s data ───────────────────────────────────────

def collect_kubernetes(ssh: SSHManager, server: str) -> dict[str, Any]:
    """Collect all Kubernetes data. Returns empty dict if kubectl is not available."""
    if not has_kubectl(ssh, server):
        return {}

    namespaces = []
    nodes = []
    pods = []
    deployments = []
    services = []
    events = []

    try:
        namespaces = collect_k8s_namespaces(ssh, server)
    except Exception as e:
        logger.warning("K8s namespaces error on %s: %s", server, e)

    try:
        nodes = collect_k8s_nodes(ssh, server)
    except Exception as e:
        logger.warning("K8s nodes error on %s: %s", server, e)

    try:
        pods = collect_k8s_pods(ssh, server)
    except Exception as e:
        logger.warning("K8s pods error on %s: %s", server, e)

    try:
        deployments = collect_k8s_deployments(ssh, server)
    except Exception as e:
        logger.warning("K8s deployments error on %s: %s", server, e)

    try:
        services = collect_k8s_services(ssh, server)
    except Exception as e:
        logger.warning("K8s services error on %s: %s", server, e)

    try:
        events = collect_k8s_events(ssh, server)
    except Exception as e:
        logger.warning("K8s events error on %s: %s", server, e)

    pod_status_summary = {}
    for p in pods:
        s = p["status"]
        pod_status_summary[s] = pod_status_summary.get(s, 0) + 1

    node_ready = sum(1 for n in nodes if n["status"] == "Ready")

    return {
        "available": True,
        "namespaces": namespaces,
        "namespace_count": len(namespaces),
        "nodes": nodes,
        "node_count": len(nodes),
        "node_ready": node_ready,
        "pods": pods,
        "pod_count": len(pods),
        "pod_status_summary": pod_status_summary,
        "deployments": deployments,
        "deployment_count": len(deployments),
        "services": services,
        "service_count": len(services),
        "events": events,
    }
