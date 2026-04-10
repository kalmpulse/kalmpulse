"""
Kubernetes API collector — uses the kubernetes Python client to collect
cluster data directly via the K8s API (for AKS, EKS, GKE, on-prem, etc.).
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any

logger = logging.getLogger(__name__)

try:
    from kubernetes import client as k8s_client
    from kubernetes.client.rest import ApiException
    K8S_AVAILABLE = True
except ImportError:
    K8S_AVAILABLE = False


def _age(ts) -> str:
    if not ts:
        return ""
    try:
        if isinstance(ts, str):
            dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        else:
            dt = ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)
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


def _iso(ts) -> str:
    if not ts:
        return ""
    try:
        if isinstance(ts, str):
            return ts
        return ts.isoformat()
    except Exception:
        return ""


def _mem_bytes(q: str) -> int:
    if not q:
        return 0
    q = q.strip()
    suffixes = {
        "Ki": 1024, "Mi": 1024**2, "Gi": 1024**3, "Ti": 1024**4,
        "K": 1000, "M": 1000**2, "G": 1000**3, "T": 1000**4,
    }
    for suffix, mult in sorted(suffixes.items(), key=lambda x: -len(x[0])):
        if q.endswith(suffix):
            try:
                return int(float(q[:-len(suffix)]) * mult)
            except ValueError:
                return 0
    try:
        return int(float(q))
    except ValueError:
        return 0


# ── Nodes ────────────────────────────────────────────────────

def collect_nodes(api: k8s_client.ApiClient) -> list[dict]:
    v1 = k8s_client.CoreV1Api(api)
    nodes_list = v1.list_node()

    top_map: dict[str, dict] = {}
    try:
        custom = k8s_client.CustomObjectsApi(api)
        metrics = custom.list_cluster_custom_object("metrics.k8s.io", "v1beta1", "nodes")
        for item in metrics.get("items", []):
            name = item["metadata"]["name"]
            usage = item.get("usage", {})
            top_map[name] = {
                "cpu_usage": usage.get("cpu", ""),
                "mem_usage": usage.get("memory", ""),
            }
    except Exception:
        pass

    nodes = []
    for n in nodes_list.items:
        meta = n.metadata
        status = n.status
        spec = n.spec
        name = meta.name

        conditions = {c.type: c.status for c in (status.conditions or [])}
        ready = conditions.get("Ready", "Unknown")

        capacity = status.capacity or {}
        allocatable = status.allocatable or {}
        info = status.node_info

        labels = meta.labels or {}
        roles = [
            k.replace("node-role.kubernetes.io/", "")
            for k in labels if k.startswith("node-role.kubernetes.io/")
        ]
        if not roles:
            roles = ["worker"]

        top = top_map.get(name, {})
        cpu_usage_raw = top.get("cpu_usage", "")
        mem_usage_raw = top.get("mem_usage", "")

        cpu_cap = capacity.get("cpu", "0")
        try:
            cpu_cap_m = int(float(cpu_cap) * 1000)
        except ValueError:
            cpu_cap_m = 0

        cpu_pct = ""
        if cpu_usage_raw and cpu_cap_m:
            try:
                usage_m = int(cpu_usage_raw.rstrip("n")) // 1_000_000 if cpu_usage_raw.endswith("n") else int(cpu_usage_raw.rstrip("m")) if cpu_usage_raw.endswith("m") else int(float(cpu_usage_raw) * 1000)
                cpu_pct = str(round(usage_m / cpu_cap_m * 100))
            except (ValueError, ZeroDivisionError):
                pass

        mem_cap = _mem_bytes(capacity.get("memory", "0"))
        mem_pct = ""
        if mem_usage_raw and mem_cap:
            try:
                mem_used = _mem_bytes(mem_usage_raw)
                mem_pct = str(round(mem_used / mem_cap * 100))
            except (ValueError, ZeroDivisionError):
                pass

        def _fmt_cpu(raw: str) -> str:
            if not raw:
                return ""
            if raw.endswith("n"):
                try:
                    return f"{int(raw[:-1]) // 1_000_000}m"
                except ValueError:
                    return raw
            return raw

        def _fmt_mem(raw: str) -> str:
            if not raw:
                return ""
            b = _mem_bytes(raw)
            if b >= 1024**3:
                return f"{b / 1024**3:.1f}Gi"
            if b >= 1024**2:
                return f"{b / 1024**2:.0f}Mi"
            return raw

        nodes.append({
            "name": name,
            "status": "Ready" if ready == "True" else "NotReady",
            "roles": roles,
            "version": info.kubelet_version if info else "",
            "os": info.os_image if info else "",
            "arch": info.architecture if info else "",
            "container_runtime": info.container_runtime_version if info else "",
            "cpu_capacity": cpu_cap,
            "mem_capacity_bytes": mem_cap,
            "pods_capacity": capacity.get("pods", "0"),
            "cpu_alloc": allocatable.get("cpu", "0"),
            "mem_alloc_bytes": _mem_bytes(allocatable.get("memory", "0")),
            "cpu_usage": _fmt_cpu(cpu_usage_raw),
            "cpu_pct": cpu_pct,
            "mem_usage": _fmt_mem(mem_usage_raw),
            "mem_pct": mem_pct,
            "unschedulable": spec.unschedulable or False if spec else False,
            "created": _iso(meta.creation_timestamp),
            "age": _age(meta.creation_timestamp),
        })
    return nodes


# ── Pods ─────────────────────────────────────────────────────

def collect_pods(api: k8s_client.ApiClient) -> list[dict]:
    v1 = k8s_client.CoreV1Api(api)
    pod_list = v1.list_pod_for_all_namespaces()

    top_map: dict[str, dict] = {}
    try:
        custom = k8s_client.CustomObjectsApi(api)
        metrics = custom.list_cluster_custom_object("metrics.k8s.io", "v1beta1", "pods")
        for item in metrics.get("items", []):
            ns = item["metadata"]["namespace"]
            name = item["metadata"]["name"]
            total_cpu = 0
            total_mem = 0
            for c in item.get("containers", []):
                usage = c.get("usage", {})
                cpu_raw = usage.get("cpu", "")
                if cpu_raw.endswith("n"):
                    try:
                        total_cpu += int(cpu_raw[:-1])
                    except ValueError:
                        pass
                elif cpu_raw.endswith("m"):
                    try:
                        total_cpu += int(cpu_raw[:-1]) * 1_000_000
                    except ValueError:
                        pass
                mem_raw = usage.get("memory", "")
                total_mem += _mem_bytes(mem_raw)
            cpu_m = total_cpu // 1_000_000
            if total_mem >= 1024**2:
                mem_str = f"{total_mem // (1024**2)}Mi"
            elif total_mem >= 1024:
                mem_str = f"{total_mem // 1024}Ki"
            else:
                mem_str = f"{total_mem}"
            top_map[f"{ns}/{name}"] = {"cpu": f"{cpu_m}m", "mem": mem_str}
    except Exception:
        pass

    pods = []
    for p in pod_list.items:
        meta = p.metadata
        spec = p.spec
        status = p.status
        ns = meta.namespace
        name = meta.name

        container_statuses = status.container_statuses or []
        ready_count = sum(1 for cs in container_statuses if cs.ready)
        total_count = len(spec.containers or [])
        restarts = sum(cs.restart_count or 0 for cs in container_statuses)

        phase = status.phase or "Unknown"
        reason = status.reason or ""
        for cs in container_statuses:
            if cs.state and cs.state.waiting:
                reason = cs.state.waiting.reason or reason
                break
            if cs.state and cs.state.terminated:
                reason = cs.state.terminated.reason or reason

        display_status = reason if reason else phase

        containers = [
            {"name": c.name, "image": c.image}
            for c in (spec.containers or [])
        ]

        top = top_map.get(f"{ns}/{name}", {})

        pods.append({
            "name": name,
            "namespace": ns,
            "status": display_status,
            "phase": phase,
            "ready": f"{ready_count}/{total_count}",
            "restarts": restarts,
            "node": spec.node_name or "",
            "ip": status.pod_ip or "",
            "containers": containers,
            "cpu_usage": top.get("cpu", ""),
            "mem_usage": top.get("mem", ""),
            "created": _iso(meta.creation_timestamp),
            "age": _age(meta.creation_timestamp),
        })
    return pods


# ── Deployments ──────────────────────────────────────────────

def collect_deployments(api: k8s_client.ApiClient) -> list[dict]:
    apps = k8s_client.AppsV1Api(api)
    dep_list = apps.list_deployment_for_all_namespaces()

    deps = []
    for d in dep_list.items:
        meta = d.metadata
        spec = d.spec
        status = d.status
        deps.append({
            "name": meta.name,
            "namespace": meta.namespace,
            "replicas": spec.replicas or 0,
            "ready": status.ready_replicas or 0,
            "available": status.available_replicas or 0,
            "updated": status.updated_replicas or 0,
            "strategy": spec.strategy.type if spec.strategy else "",
            "age": _age(meta.creation_timestamp),
            "images": [
                c.image for c in (spec.template.spec.containers or [])
            ],
        })
    return deps


# ── Services ─────────────────────────────────────────────────

def collect_services(api: k8s_client.ApiClient) -> list[dict]:
    v1 = k8s_client.CoreV1Api(api)
    svc_list = v1.list_service_for_all_namespaces()

    services = []
    for s in svc_list.items:
        meta = s.metadata
        spec = s.spec

        ports = []
        for p in (spec.ports or []):
            port_str = f"{p.port}"
            if p.node_port:
                port_str += f":{p.node_port}"
            port_str += f"/{p.protocol or 'TCP'}"
            if p.name:
                port_str = f"{p.name}={port_str}"
            ports.append(port_str)

        external_ips = []
        if spec.external_i_ps:
            external_ips = spec.external_i_ps
        elif s.status and s.status.load_balancer and s.status.load_balancer.ingress:
            for ing in s.status.load_balancer.ingress:
                external_ips.append(ing.ip or ing.hostname or "")

        services.append({
            "name": meta.name,
            "namespace": meta.namespace,
            "type": spec.type or "",
            "cluster_ip": spec.cluster_ip or "",
            "external_ip": ", ".join(external_ips),
            "ports": ", ".join(ports),
            "age": _age(meta.creation_timestamp),
        })
    return services


# ── Events ───────────────────────────────────────────────────

def collect_events(api: k8s_client.ApiClient) -> list[dict]:
    v1 = k8s_client.CoreV1Api(api)
    event_list = v1.list_event_for_all_namespaces(limit=50)

    events = []
    for e in event_list.items:
        meta = e.metadata
        involved = e.involved_object
        events.append({
            "namespace": meta.namespace or "",
            "type": e.type or "",
            "reason": e.reason or "",
            "message": (e.message or "")[:200],
            "object": f"{involved.kind}/{involved.name}" if involved else "",
            "count": e.count or 1,
            "first_seen": _iso(e.first_timestamp),
            "last_seen": _iso(e.last_timestamp),
            "age": _age(e.last_timestamp),
        })

    events.sort(key=lambda x: x.get("last_seen", ""), reverse=True)
    return events[:30]


# ── Namespaces ───────────────────────────────────────────────

def collect_namespaces(api: k8s_client.ApiClient) -> list[str]:
    v1 = k8s_client.CoreV1Api(api)
    ns_list = v1.list_namespace()
    return [ns.metadata.name for ns in ns_list.items]


# ── Aggregate ────────────────────────────────────────────────

def collect_all_k8s(api: k8s_client.ApiClient) -> dict[str, Any]:
    """Collect all K8s data from a cluster via direct API."""
    namespaces = []
    nodes = []
    pods = []
    deployments = []
    services = []
    events = []

    try:
        namespaces = collect_namespaces(api)
    except Exception as e:
        logger.warning("K8s API namespaces error: %s", e)

    try:
        nodes = collect_nodes(api)
    except Exception as e:
        logger.warning("K8s API nodes error: %s", e)

    try:
        pods = collect_pods(api)
    except Exception as e:
        logger.warning("K8s API pods error: %s", e)

    try:
        deployments = collect_deployments(api)
    except Exception as e:
        logger.warning("K8s API deployments error: %s", e)

    try:
        services = collect_services(api)
    except Exception as e:
        logger.warning("K8s API services error: %s", e)

    try:
        events = collect_events(api)
    except Exception as e:
        logger.warning("K8s API events error: %s", e)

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
