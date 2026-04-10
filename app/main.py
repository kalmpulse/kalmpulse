from __future__ import annotations

import asyncio
import json
import logging
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from itsdangerous import URLSafeSerializer
from pydantic import BaseModel
from starlette.middleware.base import BaseHTTPMiddleware

from app.alerts import AlertManager
from app.auth import UserManager
from app.groups import GroupManager
from app.collectors.metrics import collect_all, _engine_cache, _detect_engine
from app.collectors.k8s_api import collect_all_k8s
from app.ssh_manager import SSHManager
from app.k8s_manager import K8sManager

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-8s  %(name)s  %(message)s",
)
logger = logging.getLogger(__name__)

BASE_DIR = Path(__file__).resolve().parent

ssh = SSHManager()
k8s = K8sManager()
groups = GroupManager()
users = UserManager()
users.set_group_manager(groups)
alerts = AlertManager()

cache: dict[str, dict] = {}
k8s_cache: dict[str, dict] = {}
ws_clients: set[WebSocket] = set()
poll_task: asyncio.Task | None = None

POLL_INTERVAL = 5
SECRET_KEY = secrets.token_hex(32)
serializer = URLSafeSerializer(SECRET_KEY)
COOKIE_NAME = "session"

PUBLIC_PATHS = {"/login", "/api/login", "/static"}


# ── pydantic models ──────────────────────────────────────────

class ServerIn(BaseModel):
    name: str
    host: str
    port: int = 22
    username: str
    password: str = ""
    key_file: str = ""


class LoginIn(BaseModel):
    username: str
    password: str


class UserIn(BaseModel):
    username: str
    password: str
    role: str = "readonly"
    servers: list[str] = ["*"]
    groups: list[str] = []


class UserUpdate(BaseModel):
    password: str | None = None
    role: str | None = None
    servers: list[str] | None = None
    groups: list[str] | None = None


class GroupIn(BaseModel):
    name: str
    description: str = ""
    servers: list[str] = []


class GroupUpdate(BaseModel):
    name: str | None = None
    description: str | None = None
    servers: list[str] | None = None


class ThemeIn(BaseModel):
    theme: str


class AlertRuleIn(BaseModel):
    name: str
    server: str = "*"
    metric: str
    condition: str = "gt"
    threshold: float
    severity: str = "warning"
    enabled: bool = True
    cooldown_minutes: int = 15
    webhook_url: str = ""
    email_recipients: str = ""


class AlertRuleUpdate(BaseModel):
    name: str | None = None
    server: str | None = None
    metric: str | None = None
    condition: str | None = None
    threshold: float | None = None
    severity: str | None = None
    enabled: bool | None = None
    cooldown_minutes: int | None = None
    webhook_url: str | None = None
    email_recipients: str | None = None


class EmailConfigIn(BaseModel):
    enabled: bool = False
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_password: str = ""
    from_address: str = ""
    use_tls: bool = True
    use_ssl: bool = False


class EmailTestIn(BaseModel):
    recipient: str


class K8sClusterIn(BaseModel):
    name: str
    provider: str = "on-prem"
    connection_type: str = "kubeconfig"
    kubeconfig: str = ""
    api_server: str = ""
    token: str = ""
    ca_cert: str = ""
    skip_tls: bool = False
    context: str = ""


# ── auth middleware ───────────────────────────────────────────

def _is_admin_route(method: str, path: str) -> bool:
    if path.startswith("/api/users") or path.startswith("/api/groups"):
        return True
    if method in ("POST", "PUT", "DELETE") and path.startswith("/api/servers"):
        if path == "/api/servers/test":
            return True
        if "/connect" in path or "/disconnect" in path:
            return False
        return True
    if method == "GET" and "/details" in path:
        return True
    if path.startswith("/api/alerts/rules") and method in ("POST", "PUT", "DELETE"):
        return True
    if path.startswith("/api/alerts/") and path.endswith("/acknowledge") and method == "POST":
        return True
    if path.startswith("/api/alerts/email"):
        return True
    if path.startswith("/api/k8s/clusters") and method in ("POST", "PUT", "DELETE"):
        if path.endswith("/test"):
            return True
        if "/connect" in path or "/disconnect" in path:
            return False
        return True
    return False


class AuthMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        path = request.url.path
        method = request.method

        if path.startswith("/static") or path in PUBLIC_PATHS or path.startswith("/ws"):
            return await call_next(request)

        session = request.cookies.get(COOKIE_NAME)
        if not session:
            if path.startswith("/api/"):
                return JSONResponse({"error": "Unauthorized"}, status_code=401)
            return RedirectResponse("/login", status_code=302)

        try:
            data = serializer.loads(session)
            username = data.get("user")
            role = data.get("role", "readonly")
            if not username:
                raise ValueError("No user")
        except Exception:
            if path.startswith("/api/"):
                return JSONResponse({"error": "Unauthorized"}, status_code=401)
            return RedirectResponse("/login", status_code=302)

        request.state.user = username
        request.state.role = role

        if _is_admin_route(method, path) and role != "admin":
            return JSONResponse({"error": "Admin access required"}, status_code=403)

        return await call_next(request)


# ── background poller ────────────────────────────────────────

async def _poll_loop() -> None:
    k8s_tick = 0
    while True:
        servers = ssh.list_servers()
        connected = [s for s in servers if s["connected"]]
        all_new_events: list[dict] = []

        known_names = {s["name"] for s in servers}
        for stale in [k for k in cache if k not in known_names]:
            cache.pop(stale, None)

        for srv in connected:
            name = srv["name"]
            try:
                data = await asyncio.to_thread(collect_all, ssh, name)
                cache[name] = data
                new_events = await asyncio.to_thread(
                    alerts.evaluate, name, data)
                all_new_events.extend(new_events)
            except Exception as exc:
                logger.error("Poll error for %s: %s", name, exc)

        k8s_tick += 1
        if k8s_tick >= 3:
            k8s_tick = 0
            clusters = k8s.list_clusters()
            for cl in clusters:
                if cl["connected"]:
                    cname = cl["name"]
                    try:
                        api_client = k8s.get_api_client(cname)
                        if api_client:
                            data = await asyncio.to_thread(collect_all_k8s, api_client)
                            k8s_cache[cname] = data
                    except Exception as exc:
                        logger.error("K8s poll error for %s: %s", cname, exc)

        active_alerts = alerts.get_active()

        dead: list[WebSocket] = []
        for ws in ws_clients:
            try:
                ws_user = getattr(ws, "_monitor_user", None)
                filtered_servers = users.filter_servers(ws_user, servers) if ws_user else servers
                filtered_cache = users.filter_stats(ws_user, cache) if ws_user else cache
                user_active = ([a for a in active_alerts
                                if users.can_access_server(ws_user, a["server"])]
                               if ws_user else active_alerts)
                payload = json.dumps({
                    "type": "stats",
                    "servers": filtered_cache,
                    "server_list": filtered_servers,
                    "alerts": {
                        "active": user_active,
                        "active_count": len(user_active),
                    },
                    "k8s_clusters": k8s.list_clusters(),
                    "k8s_data": k8s_cache,
                })
                await ws.send_text(payload)

                if all_new_events:
                    user_events = ([e for e in all_new_events
                                    if users.can_access_server(ws_user, e["server"])]
                                   if ws_user else all_new_events)
                    if user_events:
                        await ws.send_text(json.dumps({
                            "type": "new_alerts",
                            "events": user_events,
                        }))
            except Exception:
                dead.append(ws)
        for ws in dead:
            ws_clients.discard(ws)

        await asyncio.sleep(POLL_INTERVAL)


# ── lifespan ─────────────────────────────────────────────────

@asynccontextmanager
async def lifespan(_app: FastAPI):
    global poll_task
    if ssh.has_servers():
        results = ssh.connect_all()
        for name, ok in results.items():
            logger.info("  %s → %s", name, "connected" if ok else "FAILED")
    if k8s.has_clusters():
        results = k8s.connect_all()
        for name, ok in results.items():
            logger.info("  K8s %s → %s", name, "connected" if ok else "FAILED")
    poll_task = asyncio.create_task(_poll_loop())
    yield
    poll_task.cancel()
    ssh.disconnect_all()
    k8s.disconnect_all()


import time as _time
APP_VERSION = str(int(_time.time()))

app = FastAPI(title="Kalm Pulse", lifespan=lifespan)
app.add_middleware(AuthMiddleware)
app.mount("/static", StaticFiles(directory=str(BASE_DIR / "static")), name="static")
templates = Jinja2Templates(directory=str(BASE_DIR / "templates"))
templates.env.globals["v"] = APP_VERSION


# ── auth routes ──────────────────────────────────────────────

@app.get("/login", response_class=HTMLResponse)
async def login_page(request: Request):
    session = request.cookies.get(COOKIE_NAME)
    if session:
        try:
            data = serializer.loads(session)
            if data.get("user"):
                return RedirectResponse("/", status_code=302)
        except Exception:
            pass
    return templates.TemplateResponse("login.html", {"request": request})


@app.post("/api/login")
async def api_login(creds: LoginIn, response: Response):
    result = users.verify(creds.username, creds.password)
    if result:
        token = serializer.dumps({"user": result["username"], "role": result["role"]})
        response.set_cookie(
            COOKIE_NAME, token,
            httponly=True, samesite="lax", max_age=86400,
        )
        return {"ok": True, "role": result["role"], "theme": result.get("theme", "light")}
    return JSONResponse({"ok": False, "message": "Invalid credentials"}, status_code=401)


@app.post("/api/logout")
async def api_logout(response: Response):
    response.delete_cookie(COOKIE_NAME)
    return {"ok": True}


@app.get("/api/me")
async def api_me(request: Request):
    username = request.state.user
    allowed = users.get_allowed_servers(username)
    theme = users.get_theme(username)
    return {"username": username, "role": request.state.role, "servers": allowed, "theme": theme}


@app.put("/api/me/theme")
async def api_set_theme(request: Request, body: ThemeIn):
    username = request.state.user
    if users.set_theme(username, body.theme):
        return {"ok": True, "theme": body.theme}
    return JSONResponse({"ok": False, "message": "Invalid theme"}, status_code=400)


# ── user management API (admin only) ─────────────────────────

@app.get("/api/users")
async def api_list_users():
    return users.list_users()


@app.post("/api/users")
async def api_add_user(u: UserIn):
    if users.add_user(u.username, u.password, u.role, servers=u.servers, groups=u.groups):
        return {"ok": True, "message": f"User '{u.username}' created"}
    return JSONResponse(
        {"ok": False, "message": f"User '{u.username}' already exists or invalid role"},
        status_code=400,
    )


@app.put("/api/users/{username}")
async def api_update_user(username: str, u: UserUpdate):
    if users.update_user(username, password=u.password, role=u.role, servers=u.servers, groups=u.groups):
        return {"ok": True, "message": f"User '{username}' updated"}
    return JSONResponse({"ok": False, "message": "User not found"}, status_code=404)


@app.delete("/api/users/{username}")
async def api_delete_user(username: str):
    if users.remove_user(username):
        return {"ok": True}
    return JSONResponse(
        {"ok": False, "message": "User not found or cannot delete the last admin"},
        status_code=400,
    )


# ── group management API (admin only) ────────────────────────

@app.get("/api/groups")
async def api_list_groups():
    return groups.list_groups()


@app.post("/api/groups")
async def api_add_group(g: GroupIn):
    if groups.add_group(g.name, g.description, g.servers):
        return {"ok": True, "message": f"Group '{g.name}' created"}
    return JSONResponse(
        {"ok": False, "message": f"Group '{g.name}' already exists"},
        status_code=400,
    )


@app.put("/api/groups/{group_name}")
async def api_update_group(group_name: str, g: GroupUpdate):
    if groups.update_group(group_name, description=g.description, servers=g.servers, new_name=g.name):
        return {"ok": True, "message": f"Group updated"}
    return JSONResponse({"ok": False, "message": "Group not found"}, status_code=404)


@app.delete("/api/groups/{group_name}")
async def api_delete_group(group_name: str):
    if groups.remove_group(group_name):
        return {"ok": True}
    return JSONResponse({"ok": False, "message": "Group not found"}, status_code=404)


# ── alert management API ─────────────────────────────────────

@app.get("/api/alerts/rules")
async def api_list_alert_rules():
    return alerts.list_rules()


@app.post("/api/alerts/rules")
async def api_add_alert_rule(rule: AlertRuleIn):
    result = alerts.add_rule(rule.model_dump())
    return {"ok": True, "rule": result}


@app.put("/api/alerts/rules/{rule_id}")
async def api_update_alert_rule(rule_id: str, rule: AlertRuleUpdate):
    if alerts.update_rule(rule_id, rule.model_dump(exclude_none=True)):
        return {"ok": True, "message": "Rule updated"}
    return JSONResponse({"ok": False, "message": "Rule not found"}, status_code=404)


@app.delete("/api/alerts/rules/{rule_id}")
async def api_delete_alert_rule(rule_id: str):
    if alerts.remove_rule(rule_id):
        return {"ok": True}
    return JSONResponse({"ok": False, "message": "Rule not found"}, status_code=404)


@app.post("/api/alerts/rules/{rule_id}/toggle")
async def api_toggle_alert_rule(rule_id: str):
    result = alerts.toggle_rule(rule_id)
    if result:
        return {"ok": True, "enabled": result["enabled"]}
    return JSONResponse({"ok": False, "message": "Rule not found"}, status_code=404)


@app.get("/api/alerts/active")
async def api_active_alerts(request: Request):
    active = alerts.get_active()
    username = getattr(request.state, "user", None)
    if username:
        active = [a for a in active if users.can_access_server(username, a["server"])]
    return active


@app.get("/api/alerts/history")
async def api_alert_history(request: Request):
    history = alerts.get_history(200)
    username = getattr(request.state, "user", None)
    if username:
        history = [a for a in history if users.can_access_server(username, a["server"])]
    return history


@app.post("/api/alerts/{event_id}/acknowledge")
async def api_acknowledge_alert(event_id: str):
    if alerts.acknowledge(event_id):
        return {"ok": True}
    return JSONResponse(
        {"ok": False, "message": "Alert not found or already resolved"},
        status_code=404,
    )


# ── email config API (admin only) ────────────────────────────

@app.get("/api/alerts/email/config")
async def api_get_email_config():
    return alerts.get_email_config()


@app.put("/api/alerts/email/config")
async def api_update_email_config(cfg: EmailConfigIn):
    alerts.update_email_config(cfg.model_dump())
    return {"ok": True, "message": "Email configuration saved"}


@app.post("/api/alerts/email/test")
async def api_test_email(body: EmailTestIn):
    result = await asyncio.to_thread(alerts.test_email, body.recipient)
    return result


# ── pages ────────────────────────────────────────────────────

@app.get("/", response_class=HTMLResponse)
async def dashboard(request: Request):
    user_theme = users.get_theme(request.state.user)
    return templates.TemplateResponse("dashboard.html", {"request": request, "user_theme": user_theme})


# ── server management API ────────────────────────────────────

@app.get("/api/servers")
async def api_servers(request: Request):
    all_servers = ssh.list_servers()
    username = getattr(request.state, "user", None)
    if username:
        return users.filter_servers(username, all_servers)
    return all_servers


@app.get("/api/servers/{server_name}/details")
async def api_server_details(server_name: str):
    srv = ssh.get_server(server_name)
    if srv:
        return srv
    return JSONResponse({"error": "Not found"}, status_code=404)


@app.post("/api/servers")
async def api_add_server(srv: ServerIn):
    data = srv.model_dump()
    if not data.get("key_file"):
        data.pop("key_file", None)
    if not data.get("password"):
        data.pop("password", None)
    if not ssh.add_server(data):
        return {"ok": False, "message": f"Server '{srv.name}' already exists"}
    ok = await asyncio.to_thread(ssh.connect_one, srv.name)
    return {"ok": True, "connected": ok, "message": "Server added" + (" and connected" if ok else " but connection failed")}


@app.put("/api/servers/{server_name}")
async def api_update_server(server_name: str, srv: ServerIn):
    data = srv.model_dump()
    if not data.get("key_file"):
        data.pop("key_file", None)
    if not data.get("password"):
        data.pop("password", None)
    if not ssh.update_server(server_name, data):
        return JSONResponse({"ok": False, "message": "Server not found"}, status_code=404)
    cache.pop(server_name, None)
    if srv.name != server_name:
        cache.pop(srv.name, None)
    ok = await asyncio.to_thread(ssh.connect_one, srv.name)
    return {"ok": True, "connected": ok, "message": "Server updated" + (" and connected" if ok else " but connection failed")}


@app.delete("/api/servers/{server_name}")
async def api_remove_server(server_name: str):
    cache.pop(server_name, None)
    _engine_cache.pop(server_name, None)
    if ssh.remove_server(server_name):
        return {"ok": True}
    return {"ok": False, "message": "Server not found"}


@app.post("/api/servers/{server_name}/connect")
async def api_connect_server(server_name: str):
    ok = await asyncio.to_thread(ssh.connect_one, server_name)
    return {"ok": ok, "message": "Connected" if ok else "Connection failed"}


@app.post("/api/servers/{server_name}/disconnect")
async def api_disconnect_server(server_name: str):
    ssh.disconnect_one(server_name)
    cache.pop(server_name, None)
    _engine_cache.pop(server_name, None)
    return {"ok": True}


@app.post("/api/servers/test")
async def api_test_connection(srv: ServerIn):
    data = srv.model_dump()
    result = await asyncio.to_thread(ssh.test_connection, data)
    return result


# ── K8s cluster management API ────────────────────────────────

@app.get("/api/k8s/clusters")
async def api_k8s_list():
    return k8s.list_clusters()


@app.get("/api/k8s/clusters/{cluster_name}/details")
async def api_k8s_details(cluster_name: str):
    cl = k8s.get_cluster(cluster_name)
    if cl:
        return cl
    return JSONResponse({"error": "Not found"}, status_code=404)


@app.post("/api/k8s/clusters")
async def api_k8s_add(cl: K8sClusterIn):
    data = cl.model_dump()
    if not k8s.add_cluster(data):
        return JSONResponse(
            {"ok": False, "message": f"Cluster '{cl.name}' already exists"},
            status_code=400)
    ok = await asyncio.to_thread(k8s.connect_one, cl.name)
    if ok:
        try:
            api_client = k8s.get_api_client(cl.name)
            if api_client:
                k8s_cache[cl.name] = await asyncio.to_thread(collect_all_k8s, api_client)
        except Exception:
            pass
    return {
        "ok": True, "connected": ok,
        "message": "Cluster added" + (" and connected" if ok else " but connection failed"),
    }


@app.put("/api/k8s/clusters/{cluster_name}")
async def api_k8s_update(cluster_name: str, cl: K8sClusterIn):
    data = cl.model_dump()
    if not k8s.update_cluster(cluster_name, data):
        return JSONResponse({"ok": False, "message": "Cluster not found"}, status_code=404)
    k8s_cache.pop(cluster_name, None)
    ok = await asyncio.to_thread(k8s.connect_one, cl.name)
    return {
        "ok": True, "connected": ok,
        "message": "Cluster updated" + (" and connected" if ok else " but connection failed"),
    }


@app.delete("/api/k8s/clusters/{cluster_name}")
async def api_k8s_remove(cluster_name: str):
    k8s_cache.pop(cluster_name, None)
    if k8s.remove_cluster(cluster_name):
        return {"ok": True}
    return JSONResponse({"ok": False, "message": "Cluster not found"}, status_code=404)


@app.post("/api/k8s/clusters/{cluster_name}/connect")
async def api_k8s_connect(cluster_name: str):
    ok = await asyncio.to_thread(k8s.connect_one, cluster_name)
    if ok:
        try:
            api_client = k8s.get_api_client(cluster_name)
            if api_client:
                k8s_cache[cluster_name] = await asyncio.to_thread(collect_all_k8s, api_client)
        except Exception:
            pass
    return {"ok": ok, "message": "Connected" if ok else "Connection failed"}


@app.post("/api/k8s/clusters/{cluster_name}/disconnect")
async def api_k8s_disconnect(cluster_name: str):
    k8s.disconnect_one(cluster_name)
    k8s_cache.pop(cluster_name, None)
    return {"ok": True}


@app.post("/api/k8s/clusters/test")
async def api_k8s_test(cl: K8sClusterIn):
    data = cl.model_dump()
    result = await asyncio.to_thread(k8s.test_connection, data)
    return result


@app.get("/api/k8s/stats")
async def api_k8s_all_stats():
    return k8s_cache


@app.get("/api/k8s/stats/{cluster_name}")
async def api_k8s_stats(cluster_name: str):
    if cluster_name in k8s_cache:
        return k8s_cache[cluster_name]
    api_client = k8s.get_api_client(cluster_name)
    if not api_client:
        return JSONResponse({"error": "Cluster not connected"}, status_code=400)
    try:
        data = await asyncio.to_thread(collect_all_k8s, api_client)
        k8s_cache[cluster_name] = data
        return data
    except Exception as exc:
        return {"error": str(exc)}


# ── stats API ────────────────────────────────────────────────

@app.get("/api/stats")
async def api_all_stats(request: Request):
    username = getattr(request.state, "user", None)
    if username:
        return users.filter_stats(username, cache)
    return cache


@app.get("/api/stats/{server_name}")
async def api_stats(request: Request, server_name: str):
    username = getattr(request.state, "user", None)
    if username and not users.can_access_server(username, server_name):
        return JSONResponse({"error": "Access denied"}, status_code=403)
    if server_name in cache:
        return cache[server_name]
    try:
        data = await asyncio.to_thread(collect_all, ssh, server_name)
        cache[server_name] = data
        return data
    except Exception as exc:
        return {"error": str(exc)}


# ── websocket ────────────────────────────────────────────────

def _ws_user(ws: WebSocket) -> str | None:
    """Extract username from session cookie on a WebSocket connection."""
    cookie_val = ws.cookies.get(COOKIE_NAME)
    if not cookie_val:
        return None
    try:
        data = serializer.loads(cookie_val)
        return data.get("user")
    except Exception:
        return None


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    await ws.accept()
    username = _ws_user(ws)
    ws._monitor_user = username
    ws_clients.add(ws)
    filtered_servers = users.filter_servers(username, ssh.list_servers()) if username else ssh.list_servers()
    filtered_cache = users.filter_stats(username, cache) if username else cache
    active_alerts = alerts.get_active()
    if username:
        active_alerts = [a for a in active_alerts if users.can_access_server(username, a["server"])]
    await ws.send_text(json.dumps({
        "type": "stats",
        "servers": filtered_cache,
        "server_list": filtered_servers,
        "alerts": {
            "active": active_alerts,
            "active_count": len(active_alerts),
        },
        "k8s_clusters": k8s.list_clusters(),
        "k8s_data": k8s_cache,
    }))
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        ws_clients.discard(ws)


@app.websocket("/ws/logs/{server_name}/{container}")
async def websocket_logs(ws: WebSocket, server_name: str, container: str):
    username = _ws_user(ws)
    if username and not users.can_access_server(username, server_name):
        await ws.close(code=4003, reason="Access denied")
        return
    await ws.accept()
    channel = None
    try:
        engine = _detect_engine(ssh, server_name)
        channel = await asyncio.to_thread(ssh.open_log_channel, server_name, container, engine=engine or "docker")
        await ws.send_text(json.dumps({"type": "log_start", "container": container}))

        while True:
            data = await asyncio.to_thread(_read_channel, channel)
            if data is None:
                await ws.send_text(json.dumps({"type": "log_end"}))
                break
            if data:
                await ws.send_text(json.dumps({"type": "log", "data": data}))
            try:
                msg = await asyncio.wait_for(ws.receive_text(), timeout=0.3)
                if msg == "stop":
                    break
            except asyncio.TimeoutError:
                pass
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        try:
            await ws.send_text(json.dumps({"type": "log_error", "message": str(exc)}))
        except Exception:
            pass
    finally:
        if channel:
            try:
                channel.close()
            except Exception:
                pass


@app.websocket("/ws/k8s-logs/{server_name}/{namespace}/{pod}")
async def websocket_k8s_logs(ws: WebSocket, server_name: str, namespace: str, pod: str):
    username = _ws_user(ws)
    if username and not users.can_access_server(username, server_name):
        await ws.close(code=4003, reason="Access denied")
        return
    container = ws.query_params.get("container", "")
    await ws.accept()
    channel = None
    try:
        channel = await asyncio.to_thread(
            ssh.open_k8s_log_channel, server_name, namespace, pod, container)
        await ws.send_text(json.dumps({"type": "log_start", "container": f"{namespace}/{pod}"}))

        while True:
            data = await asyncio.to_thread(_read_channel, channel)
            if data is None:
                await ws.send_text(json.dumps({"type": "log_end"}))
                break
            if data:
                await ws.send_text(json.dumps({"type": "log", "data": data}))
            try:
                msg = await asyncio.wait_for(ws.receive_text(), timeout=0.3)
                if msg == "stop":
                    break
            except asyncio.TimeoutError:
                pass
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        try:
            await ws.send_text(json.dumps({"type": "log_error", "message": str(exc)}))
        except Exception:
            pass
    finally:
        if channel:
            try:
                channel.close()
            except Exception:
                pass


@app.websocket("/ws/k8s-api-logs/{cluster_name}/{namespace}/{pod}")
async def websocket_k8s_api_logs(ws: WebSocket, cluster_name: str, namespace: str, pod: str):
    await ws.accept()
    container = ws.query_params.get("container", "")
    try:
        from kubernetes import client as _k8c, watch as _k8w
        api_client = k8s.get_api_client(cluster_name)
        if not api_client:
            await ws.send_text(json.dumps({"type": "log_error", "message": "Cluster not connected"}))
            return
        v1 = _k8c.CoreV1Api(api_client)
        await ws.send_text(json.dumps({"type": "log_start", "container": f"{namespace}/{pod}"}))

        kwargs = {
            "name": pod, "namespace": namespace,
            "follow": True, "timestamps": True, "tail_lines": 200,
            "_preload_content": False,
        }
        if container:
            kwargs["container"] = container

        resp = await asyncio.to_thread(v1.read_namespaced_pod_log, **kwargs)

        async def _stream():
            while True:
                line = await asyncio.to_thread(resp.readline)
                if not line:
                    break
                yield line.decode("utf-8", errors="replace")

        async for line in _stream():
            await ws.send_text(json.dumps({"type": "log", "data": line}))
            try:
                msg = await asyncio.wait_for(ws.receive_text(), timeout=0.05)
                if msg == "stop":
                    break
            except asyncio.TimeoutError:
                pass

        await ws.send_text(json.dumps({"type": "log_end"}))
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        try:
            await ws.send_text(json.dumps({"type": "log_error", "message": str(exc)}))
        except Exception:
            pass
    finally:
        try:
            resp.close()
            resp.release_conn()
        except Exception:
            pass


def _read_channel(channel) -> str | None:
    import time
    buf = b""
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        if channel.recv_ready():
            chunk = channel.recv(8192)
            if not chunk:
                return None
            buf += chunk
        elif channel.exit_status_ready() and not channel.recv_ready():
            if buf:
                return buf.decode("utf-8", errors="replace")
            return None
        else:
            time.sleep(0.05)
    return buf.decode("utf-8", errors="replace") if buf else ""
