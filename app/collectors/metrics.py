"""
Collectors that run shell commands over SSH and parse the output
into structured dicts consumed by the dashboard.
"""
from __future__ import annotations

import logging
import re
from typing import Any, Callable

from app.ssh_manager import SSHManager
from app.collectors.kubernetes import collect_kubernetes

logger = logging.getLogger(__name__)


def _safe(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Return fn(*args) or an error dict on failure."""
    try:
        return fn(*args, **kwargs)
    except Exception as exc:
        logger.warning("Collector error: %s", exc)
        return {"error": str(exc)}


# ── CPU ──────────────────────────────────────────────────────

def collect_cpu(ssh: SSHManager, server: str) -> dict:
    raw = ssh.run(server, (
        "top -bn1 | grep '%Cpu' | head -1; "
        "nproc; "
        "cat /proc/loadavg"
    ))
    lines = raw.strip().splitlines()
    cpu_line = lines[0] if lines else ""
    cores = int(lines[1].strip()) if len(lines) > 1 else 1
    loadavg = lines[2].strip().split() if len(lines) > 2 else []

    us = id_val = sy = ni = wa = 0.0
    for token in cpu_line.replace(",", " ").split():
        if "us" in token:
            try:
                us = float(re.sub(r"[^0-9.]", "", cpu_line.split("us")[0].split()[-1]))
            except Exception:
                pass
        if "sy" in token:
            try:
                sy = float(re.sub(r"[^0-9.]", "", cpu_line.split("sy")[0].split()[-1]))
            except Exception:
                pass
        if "ni" in token:
            try:
                ni = float(re.sub(r"[^0-9.]", "", cpu_line.split("ni")[0].split()[-1]))
            except Exception:
                pass
        if "wa" in token:
            try:
                wa = float(re.sub(r"[^0-9.]", "", cpu_line.split("wa")[0].split()[-1]))
            except Exception:
                pass

    usage = us + sy + ni
    return {
        "usage_percent": round(usage, 1),
        "user": round(us, 1),
        "system": round(sy, 1),
        "nice": round(ni, 1),
        "iowait": round(wa, 1),
        "idle": round(100 - usage - wa, 1),
        "cores": cores,
        "load_1": float(loadavg[0]) if loadavg else 0,
        "load_5": float(loadavg[1]) if len(loadavg) > 1 else 0,
        "load_15": float(loadavg[2]) if len(loadavg) > 2 else 0,
    }


# ── Memory ───────────────────────────────────────────────────

def collect_memory(ssh: SSHManager, server: str) -> dict:
    raw = ssh.run(server, "free -b")
    mem = {}
    swap = {}
    for line in raw.strip().splitlines():
        parts = line.split()
        if parts and parts[0] == "Mem:":
            mem = {
                "total": int(parts[1]),
                "used": int(parts[2]),
                "free": int(parts[3]),
                "shared": int(parts[4]) if len(parts) > 4 else 0,
                "buff_cache": int(parts[5]) if len(parts) > 5 else 0,
                "available": int(parts[6]) if len(parts) > 6 else 0,
            }
        elif parts and parts[0] == "Swap:":
            swap = {
                "total": int(parts[1]),
                "used": int(parts[2]),
                "free": int(parts[3]),
            }

    total = mem.get("total", 1)
    used = mem.get("used", 0)
    return {
        "ram": mem,
        "swap": swap,
        "usage_percent": round(used / total * 100, 1) if total else 0,
        "swap_percent": round(swap.get("used", 0) / swap.get("total", 1) * 100, 1)
        if swap.get("total")
        else 0,
    }


# ── Disk ─────────────────────────────────────────────────────

def collect_disk(ssh: SSHManager, server: str) -> dict:
    raw = ssh.run(server, "df -B1 --output=source,fstype,size,used,avail,pcent,target -x tmpfs -x devtmpfs 2>/dev/null || df -h")
    partitions = []
    for line in raw.strip().splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 7:
            partitions.append({
                "device": parts[0],
                "fstype": parts[1],
                "total": int(parts[2]),
                "used": int(parts[3]),
                "free": int(parts[4]),
                "percent": parts[5].replace("%", ""),
                "mount": parts[6],
            })
        elif len(parts) >= 6:
            partitions.append({
                "device": parts[0],
                "fstype": "",
                "total": parts[1],
                "used": parts[2],
                "free": parts[3],
                "percent": parts[4].replace("%", ""),
                "mount": parts[5],
            })
    return {"partitions": partitions}


# ── Network ──────────────────────────────────────────────────

def collect_network(ssh: SSHManager, server: str) -> dict:
    raw = ssh.run(server, "cat /proc/net/dev")
    interfaces = []
    for line in raw.strip().splitlines()[2:]:
        parts = line.split()
        if not parts:
            continue
        iface = parts[0].rstrip(":")
        if iface == "lo":
            continue
        interfaces.append({
            "name": iface,
            "rx_bytes": int(parts[1]),
            "rx_packets": int(parts[2]),
            "rx_errors": int(parts[3]),
            "tx_bytes": int(parts[9]),
            "tx_packets": int(parts[10]),
            "tx_errors": int(parts[11]),
        })

    ip_raw = ssh.run(server, "hostname -I 2>/dev/null || echo ''")
    ips = ip_raw.strip().split()

    return {"interfaces": interfaces, "ip_addresses": ips}


# ── Processes ────────────────────────────────────────────────

def collect_processes(ssh: SSHManager, server: str) -> dict:
    raw = ssh.run(server, "ps aux --sort=-%cpu | head -16")
    procs = []
    lines = raw.strip().splitlines()
    for line in lines[1:]:
        parts = line.split(None, 10)
        if len(parts) < 11:
            continue
        procs.append({
            "user": parts[0],
            "pid": int(parts[1]),
            "cpu": float(parts[2]),
            "mem": float(parts[3]),
            "vsz": int(parts[4]),
            "rss": int(parts[5]),
            "command": parts[10][:120],
        })

    count_raw = ssh.run(server, "ps aux --no-headers | wc -l")
    return {
        "top_processes": procs,
        "total_count": int(count_raw.strip()) if count_raw.strip().isdigit() else 0,
    }


# ── System / Uptime ─────────────────────────────────────────

def collect_system(ssh: SSHManager, server: str) -> dict:
    raw = ssh.run(server, (
        "hostname; "
        "uname -r; "
        "cat /etc/os-release 2>/dev/null | grep PRETTY_NAME | head -1; "
        "uptime -p 2>/dev/null || uptime; "
        "date '+%Y-%m-%d %H:%M:%S %Z'"
    ))
    lines = raw.strip().splitlines()
    hostname = lines[0] if lines else "unknown"
    kernel = lines[1] if len(lines) > 1 else ""
    distro_line = lines[2] if len(lines) > 2 else ""
    distro = distro_line.split("=", 1)[-1].strip('"') if "=" in distro_line else distro_line
    uptime = lines[3] if len(lines) > 3 else ""
    server_time = lines[4] if len(lines) > 4 else ""

    return {
        "hostname": hostname,
        "kernel": kernel,
        "distro": distro,
        "uptime": uptime.replace("up ", "").strip(),
        "server_time": server_time,
    }


# ── Docker / Podman ───────────────────────────────────────────

_engine_cache: dict[str, str] = {}

def _detect_engine(ssh: SSHManager, server: str) -> str:
    """Detect available container engine: docker, podman, sudo docker, or empty."""
    cached = _engine_cache.get(server)
    if cached is not None:
        return cached

    for candidate in ("docker", "podman", "sudo -n docker", "sudo -n podman"):
        check = ssh.run(server, f"{candidate} ps --format '{{{{.ID}}}}' 2>/dev/null", timeout=6).strip()
        if check and "command not found" not in check and "permission denied" not in check.lower():
            _engine_cache[server] = candidate
            return candidate

    _engine_cache[server] = ""
    return ""


def collect_docker(ssh: SSHManager, server: str) -> dict:
    engine = _detect_engine(ssh, server)
    if not engine:
        return {"running_count": 0, "containers": [], "error": "no docker/podman found"}

    raw = ssh.run(
        server,
        f"{engine} ps --format '{{{{.ID}}}}|{{{{.Names}}}}|{{{{.Image}}}}|{{{{.Status}}}}|{{{{.Ports}}}}' 2>/dev/null"
    )
    containers = []
    for line in raw.strip().splitlines():
        parts = line.split("|")
        if len(parts) >= 4:
            containers.append({
                "id": parts[0],
                "name": parts[1],
                "image": parts[2],
                "status": parts[3],
                "ports": parts[4] if len(parts) > 4 else "",
            })

    stats_raw = ssh.run(
        server,
        f"{engine} stats --no-stream --format '{{{{.Name}}}}|{{{{.CPUPerc}}}}|{{{{.MemUsage}}}}|{{{{.MemPerc}}}}|{{{{.NetIO}}}}|{{{{.BlockIO}}}}' 2>/dev/null"
    )
    stats_map: dict[str, dict] = {}
    for line in stats_raw.strip().splitlines():
        parts = line.split("|")
        if len(parts) >= 6:
            stats_map[parts[0]] = {
                "cpu": parts[1],
                "mem_usage": parts[2],
                "mem_percent": parts[3],
                "net_io": parts[4],
                "block_io": parts[5],
            }

    for c in containers:
        c["stats"] = stats_map.get(c["name"], {})

    return {
        "running_count": len(containers),
        "containers": containers,
        "engine": engine,
    }


# ── Aggregate all metrics ────────────────────────────────────

def collect_all(ssh: SSHManager, server: str) -> dict[str, Any]:
    return {
        "cpu": _safe(collect_cpu, ssh, server),
        "memory": _safe(collect_memory, ssh, server),
        "disk": _safe(collect_disk, ssh, server),
        "network": _safe(collect_network, ssh, server),
        "processes": _safe(collect_processes, ssh, server),
        "system": _safe(collect_system, ssh, server),
        "docker": _safe(collect_docker, ssh, server),
        "kubernetes": _safe(collect_kubernetes, ssh, server),
    }
