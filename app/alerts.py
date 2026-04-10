from __future__ import annotations

import json
import logging
import os
import smtplib
import time
import uuid
from datetime import datetime, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Any
from urllib.request import Request, urlopen

logger = logging.getLogger(__name__)

_DATA_DIR = Path(os.environ.get("DATA_DIR", Path(__file__).resolve().parent.parent / "data"))
RULES_FILE = _DATA_DIR / "alert_rules.json"
HISTORY_FILE = _DATA_DIR / "alert_history.json"
EMAIL_CONFIG_FILE = _DATA_DIR / "email_config.json"
MAX_HISTORY = 500

DEFAULT_EMAIL_CONFIG: dict[str, Any] = {
    "enabled": False,
    "smtp_host": "",
    "smtp_port": 587,
    "smtp_user": "",
    "smtp_password": "",
    "from_address": "",
    "use_tls": True,
    "use_ssl": False,
}

METRIC_LABELS = {
    "cpu_usage": "CPU",
    "memory_usage": "Memory",
    "disk_usage": "Disk (max)",
    "swap_usage": "Swap",
    "load_1": "Load 1m",
}
COND_SYMBOLS = {"gt": ">", "gte": "\u2265", "lt": "<", "lte": "\u2264", "eq": "="}


class AlertManager:
    """Manages alert rules, evaluates thresholds, tracks history,
    sends webhooks and email notifications."""

    def __init__(self):
        self._rules: list[dict[str, Any]] = []
        self._history: list[dict[str, Any]] = []
        self._active: dict[str, dict] = {}
        self._cooldowns: dict[str, float] = {}
        self._email_config: dict[str, Any] = dict(DEFAULT_EMAIL_CONFIG)
        self._load()

    # ── persistence ────────────────────────────────────────────

    def _load(self) -> None:
        if RULES_FILE.exists():
            try:
                self._rules = json.loads(RULES_FILE.read_text())
                logger.info("Loaded %d alert rule(s)", len(self._rules))
            except Exception as e:
                logger.error("Failed to load alert rules: %s", e)
        if HISTORY_FILE.exists():
            try:
                self._history = json.loads(HISTORY_FILE.read_text())
                for evt in self._history:
                    if not evt.get("resolved"):
                        key = f"{evt['rule_id']}:{evt['server']}"
                        self._active[key] = evt
                logger.info("Loaded %d alert event(s), %d active",
                            len(self._history), len(self._active))
            except Exception as e:
                logger.error("Failed to load alert history: %s", e)
        if EMAIL_CONFIG_FILE.exists():
            try:
                saved = json.loads(EMAIL_CONFIG_FILE.read_text())
                self._email_config.update(saved)
                logger.info("Loaded email config (enabled=%s)",
                            self._email_config.get("enabled"))
            except Exception as e:
                logger.error("Failed to load email config: %s", e)

    def _save_rules(self) -> None:
        RULES_FILE.parent.mkdir(parents=True, exist_ok=True)
        RULES_FILE.write_text(json.dumps(self._rules, indent=2))

    def _save_history(self) -> None:
        HISTORY_FILE.parent.mkdir(parents=True, exist_ok=True)
        if len(self._history) > MAX_HISTORY:
            self._history = self._history[-MAX_HISTORY:]
        HISTORY_FILE.write_text(json.dumps(self._history, indent=2))

    def _save_email_config(self) -> None:
        EMAIL_CONFIG_FILE.parent.mkdir(parents=True, exist_ok=True)
        EMAIL_CONFIG_FILE.write_text(json.dumps(self._email_config, indent=2))

    # ── email config ───────────────────────────────────────────

    def get_email_config(self) -> dict[str, Any]:
        safe = dict(self._email_config)
        if safe.get("smtp_password"):
            safe["smtp_password"] = "••••••••"
        return safe

    def update_email_config(self, data: dict) -> None:
        for key in DEFAULT_EMAIL_CONFIG:
            if key in data:
                if key == "smtp_password" and data[key] == "••••••••":
                    continue
                self._email_config[key] = data[key]
        self._save_email_config()

    def test_email(self, recipient: str) -> dict:
        """Send a test email and return success/failure."""
        cfg = self._email_config
        if not cfg.get("smtp_host") or not cfg.get("from_address"):
            return {"ok": False, "message": "SMTP host and From address are required"}
        try:
            self._do_send_email(
                recipients=[recipient],
                subject="[Kalm Pulse] Test Alert Email",
                html_body=(
                    "<h2>Test Alert</h2>"
                    "<p>This is a test email from Kalm Pulse. "
                    "If you received this, email alerts are working correctly.</p>"
                ),
            )
            return {"ok": True, "message": f"Test email sent to {recipient}"}
        except Exception as e:
            return {"ok": False, "message": str(e)}

    # ── rule CRUD ──────────────────────────────────────────────

    def list_rules(self) -> list[dict]:
        return [{k: v for k, v in r.items()} for r in self._rules]

    def get_rule(self, rule_id: str) -> dict | None:
        return next((r for r in self._rules if r["id"] == rule_id), None)

    def add_rule(self, data: dict) -> dict:
        rule = {
            "id": uuid.uuid4().hex[:8],
            "name": data["name"],
            "server": data.get("server", "*"),
            "metric": data["metric"],
            "condition": data.get("condition", "gt"),
            "threshold": float(data["threshold"]),
            "severity": data.get("severity", "warning"),
            "enabled": data.get("enabled", True),
            "cooldown_minutes": int(data.get("cooldown_minutes", 15)),
            "webhook_url": data.get("webhook_url", ""),
            "email_recipients": data.get("email_recipients", ""),
        }
        self._rules.append(rule)
        self._save_rules()
        return rule

    def update_rule(self, rule_id: str, data: dict) -> bool:
        rule = self.get_rule(rule_id)
        if not rule:
            return False
        for key in ("name", "server", "metric", "condition", "severity",
                     "enabled", "webhook_url", "email_recipients"):
            if key in data and data[key] is not None:
                rule[key] = data[key]
        if "threshold" in data and data["threshold"] is not None:
            rule["threshold"] = float(data["threshold"])
        if "cooldown_minutes" in data and data["cooldown_minutes"] is not None:
            rule["cooldown_minutes"] = int(data["cooldown_minutes"])
        self._save_rules()
        return True

    def remove_rule(self, rule_id: str) -> bool:
        if not self.get_rule(rule_id):
            return False
        self._rules = [r for r in self._rules if r["id"] != rule_id]
        self._save_rules()
        return True

    def toggle_rule(self, rule_id: str) -> dict | None:
        rule = self.get_rule(rule_id)
        if not rule:
            return None
        rule["enabled"] = not rule["enabled"]
        self._save_rules()
        return rule

    # ── history / active ───────────────────────────────────────

    def get_history(self, limit: int = 200) -> list[dict]:
        return list(reversed(self._history[-limit:]))

    def get_active(self) -> list[dict]:
        return list(self._active.values())

    def acknowledge(self, event_id: str) -> bool:
        for evt in self._history:
            if evt["id"] == event_id and not evt.get("resolved"):
                evt["resolved"] = True
                evt["resolved_at"] = datetime.now(timezone.utc).isoformat()
                key = f"{evt['rule_id']}:{evt['server']}"
                self._active.pop(key, None)
                self._save_history()
                return True
        return False

    # ── evaluation engine ──────────────────────────────────────

    def evaluate(self, server_name: str, stats: dict) -> list[dict]:
        """Evaluate all enabled rules against a server's metrics.
        Returns newly fired alert events."""
        new_events: list[dict] = []
        for rule in self._rules:
            if not rule.get("enabled"):
                continue
            if rule["server"] != "*" and rule["server"] != server_name:
                continue

            value = self._extract_metric(rule["metric"], stats)
            if value is None:
                continue

            triggered = self._check_condition(
                value, rule["condition"], rule["threshold"])
            key = f"{rule['id']}:{server_name}"

            if triggered:
                if key in self._active:
                    continue
                cooldown = rule.get("cooldown_minutes", 15) * 60
                if time.time() - self._cooldowns.get(key, 0) < cooldown:
                    continue
                event = self._create_event(rule, server_name, value)
                new_events.append(event)
                self._cooldowns[key] = time.time()
            else:
                if key in self._active:
                    self._active[key]["resolved"] = True
                    self._active[key]["resolved_at"] = (
                        datetime.now(timezone.utc).isoformat())
                    del self._active[key]
                    self._save_history()

        return new_events

    # ── metric extraction ──────────────────────────────────────

    @staticmethod
    def _extract_metric(metric: str, stats: dict) -> float | None:
        try:
            if metric == "cpu_usage":
                return float(stats["cpu"]["usage_percent"])
            if metric == "memory_usage":
                return float(stats["memory"]["usage_percent"])
            if metric == "disk_usage":
                parts = stats.get("disk", {}).get("partitions", [])
                return max(
                    (float(p.get("percent", 0)) for p in parts), default=None)
            if metric == "swap_usage":
                return float(stats.get("memory", {}).get("swap_percent", 0))
            if metric == "load_1":
                return float(stats["cpu"]["load_1"])
        except (TypeError, ValueError, KeyError):
            pass
        return None

    @staticmethod
    def _check_condition(value: float, condition: str, threshold: float) -> bool:
        return {
            "gt": value > threshold,
            "gte": value >= threshold,
            "lt": value < threshold,
            "lte": value <= threshold,
            "eq": value == threshold,
        }.get(condition, False)

    # ── event creation & webhook ───────────────────────────────

    def _create_event(self, rule: dict, server: str, value: float) -> dict:
        sym = COND_SYMBOLS.get(rule["condition"], "?")
        label = METRIC_LABELS.get(rule["metric"], rule["metric"])
        unit = "" if rule["metric"] == "load_1" else "%"

        event = {
            "id": uuid.uuid4().hex[:8],
            "rule_id": rule["id"],
            "rule_name": rule["name"],
            "server": server,
            "metric": rule["metric"],
            "value": round(value, 2),
            "threshold": rule["threshold"],
            "condition": rule["condition"],
            "severity": rule["severity"],
            "message": (f"{label} {value:.1f}{unit} {sym} "
                        f"{rule['threshold']}{unit} on {server}"),
            "fired_at": datetime.now(timezone.utc).isoformat(),
            "resolved": False,
            "resolved_at": None,
        }

        self._active[f"{rule['id']}:{server}"] = event
        self._history.append(event)
        self._save_history()

        if rule.get("webhook_url"):
            self._send_webhook(rule["webhook_url"], event)

        if rule.get("email_recipients") and self._email_config.get("enabled"):
            recipients = [
                r.strip() for r in rule["email_recipients"].split(",")
                if r.strip()
            ]
            if recipients:
                self._send_alert_email(recipients, event)

        return event

    # ── webhook ────────────────────────────────────────────────

    @staticmethod
    def _send_webhook(url: str, event: dict) -> None:
        try:
            payload = json.dumps({
                "text": f"[{event['severity'].upper()}] {event['message']}",
                "alert": event["rule_name"],
                "server": event["server"],
                "severity": event["severity"],
                "message": event["message"],
                "value": event["value"],
                "threshold": event["threshold"],
                "fired_at": event["fired_at"],
            }).encode()
            req = Request(url, data=payload,
                          headers={"Content-Type": "application/json"},
                          method="POST")
            urlopen(req, timeout=10)
            logger.info("Webhook sent for alert '%s'", event["rule_name"])
        except Exception as e:
            logger.error("Webhook failed: %s", e)

    # ── email ──────────────────────────────────────────────────

    def _send_alert_email(self, recipients: list[str], event: dict) -> None:
        sev = event["severity"].upper()
        color = "#dc3545" if event["severity"] == "critical" else "#ffc107"
        text_color = "#fff" if event["severity"] == "critical" else "#333"
        subject = f"[{sev}] {event['rule_name']} — {event['server']}"
        html_body = f"""
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto">
          <div style="background:{color};color:{text_color};padding:16px 24px;
                      border-radius:8px 8px 0 0">
            <h2 style="margin:0;font-size:18px">{sev}: {event['rule_name']}</h2>
          </div>
          <div style="background:#f8f9fa;padding:24px;border:1px solid #dee2e6;
                      border-top:none;border-radius:0 0 8px 8px">
            <table style="width:100%;border-collapse:collapse;font-size:14px">
              <tr><td style="padding:8px 0;color:#666;width:120px">Server</td>
                  <td style="padding:8px 0;font-weight:600">{event['server']}</td></tr>
              <tr><td style="padding:8px 0;color:#666">Metric</td>
                  <td style="padding:8px 0">{event['metric']}</td></tr>
              <tr><td style="padding:8px 0;color:#666">Current Value</td>
                  <td style="padding:8px 0;font-weight:600;color:{color}">{event['value']}</td></tr>
              <tr><td style="padding:8px 0;color:#666">Threshold</td>
                  <td style="padding:8px 0">{event['condition']} {event['threshold']}</td></tr>
              <tr><td style="padding:8px 0;color:#666">Fired At</td>
                  <td style="padding:8px 0">{event['fired_at']}</td></tr>
            </table>
            <p style="margin-top:16px;padding:12px;background:#fff;border-radius:6px;
                      border:1px solid #dee2e6;font-size:14px">
              {event['message']}
            </p>
            <p style="margin-top:16px;font-size:12px;color:#999">
              Sent by Kalm Pulse Alert System
            </p>
          </div>
        </div>
        """
        try:
            self._do_send_email(recipients, subject, html_body)
            logger.info("Alert email sent to %s for '%s'",
                        ", ".join(recipients), event["rule_name"])
        except Exception as e:
            logger.error("Alert email failed: %s", e)

    def _do_send_email(self, recipients: list[str], subject: str,
                       html_body: str) -> None:
        cfg = self._email_config
        msg = MIMEMultipart("alternative")
        msg["Subject"] = subject
        msg["From"] = cfg["from_address"]
        msg["To"] = ", ".join(recipients)
        msg.attach(MIMEText(html_body, "html"))

        if cfg.get("use_ssl"):
            server = smtplib.SMTP_SSL(cfg["smtp_host"],
                                      int(cfg["smtp_port"]), timeout=15)
        else:
            server = smtplib.SMTP(cfg["smtp_host"],
                                  int(cfg["smtp_port"]), timeout=15)
            if cfg.get("use_tls"):
                server.starttls()

        try:
            if cfg.get("smtp_user") and cfg.get("smtp_password"):
                server.login(cfg["smtp_user"], cfg["smtp_password"])
            server.sendmail(cfg["from_address"], recipients, msg.as_string())
        finally:
            server.quit()
