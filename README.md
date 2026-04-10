<p align="center">
  <h1 align="center">Kalm Pulse</h1>
  <p align="center">
    Real-time infrastructure monitoring for servers, Docker containers, and Kubernetes clusters.
    <br />
    Built with FastAPI. Deployed with Docker. Open source forever.
  </p>
</p>

<p align="center">
  <a href="https://github.com/kalmpulse/kalmpulse/blob/main/LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
  </a>
  <img src="https://img.shields.io/badge/Python-3.12+-3776AB?logo=python&logoColor=white" alt="Python 3.12+" />
  <img src="https://img.shields.io/badge/FastAPI-0.115-009688?logo=fastapi&logoColor=white" alt="FastAPI" />
  <img src="https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white" alt="Docker Ready" />
  <img src="https://img.shields.io/badge/Kubernetes-Supported-326CE5?logo=kubernetes&logoColor=white" alt="Kubernetes" />
  <img src="https://img.shields.io/badge/PRs-Welcome-brightgreen.svg" alt="PRs Welcome" />
</p>

---

## Author

**Karthikeyan.M** — [karthilaavmilen@gmail.com](mailto:karthilaavmilen@gmail.com) · [support@kalmpulse.in](mailto:support@kalmpulse.in)

---

## Overview

Kalm Pulse is a lightweight, self-hosted monitoring dashboard that gives you real-time visibility into your infrastructure — servers, Docker/Podman containers, and Kubernetes clusters — all from a single pane of glass. No agents to install on remote hosts; everything works over SSH and the Kubernetes API.

## Features

### Server Monitoring
- **CPU, Memory, Disk, Network** — real-time metrics collected over SSH
- **Top Processes** — sorted by CPU/memory usage
- **System Info** — hostname, kernel, distro, uptime

### Docker & Podman Monitoring
- **Auto-detection** of Docker, Podman, or sudo-wrapped runtimes
- **Container listing** with live CPU/memory stats (`docker stats`)
- **Container log streaming** with color-coded log levels

### Kubernetes Monitoring
- **Direct API integration** using kubeconfig or token-based auth
- **SSH-based `kubectl`** fallback for air-gapped clusters
- **Nodes, Pods, Deployments, Services, Events** at a glance
- **Pod log streaming** in real-time

### Log Viewer
- **Real-time streaming** via WebSocket
- **Color-coded log levels** — ERROR (red), WARN (amber), INFO (blue), DEBUG (purple)
- **Log level dropdown filter** — filter by ALL, ERROR, WARNING, INFO, or DEBUG
- **Regex search** with match highlighting and filter mode
- **Download logs** for offline analysis
- Soft wrap, timestamps, compact mode, font size preferences

### Alerts & Notifications
- **Configurable alert rules** — metric, condition, threshold, severity
- **Per-server or global** (`*`) targeting
- **Cooldown periods** to avoid alert storms
- **Webhook integration** for Slack, Discord, PagerDuty, etc.
- **Email notifications** via SMTP with a built-in test endpoint
- **Alert history** with acknowledge support

### User Management & RBAC
- **Admin** and **Readonly** roles
- Readonly users scoped to specific servers or groups
- **Server groups** for organized, team-based access control
- **5 built-in themes** — Light, Dark, Nord, Dracula, Solarized

### More
- **Zero agents** — everything works over SSH and Kubernetes API
- **Persistent preferences** saved to localStorage
- **Responsive UI** — works on desktop and tablet
- **Secure** — PBKDF2-SHA256 password hashing, signed session cookies

---

## Quick Start

### Using Docker Compose (Recommended)

```bash
# Clone the repository
git clone https://github.com/kalmpulse/kalmpulse.git
cd kalmpulse

# Start the application
docker compose up -d
```

The app will be available at **http://localhost:8080**

Default credentials: `admin` / `admin` (change immediately after first login)

### Using Docker Run

```bash
docker build -t kalm-pulse .

docker run -d \
  --name kalm-pulse \
  -p 8080:8080 \
  -v kalm-pulse-data:/app/data \
  -v ./config.yaml:/app/config.yaml:ro \
  -e TZ=Asia/Kolkata \
  --restart unless-stopped \
  kalm-pulse
```

### Manual Installation

```bash
# Clone the repository
git clone https://github.com/kalmpulse/kalmpulse.git
cd kalmpulse

# Create virtual environment
python3 -m venv venv
source venv/bin/activate

# Install dependencies
pip install -r requirements.txt

# Run the application
python run.py
```

---

## Configuration

### Server Seed File (`config.yaml`)

Pre-configure servers that auto-load on first startup:

```yaml
servers:
  - name: web-server-01
    host: 192.168.1.10
    port: 22
    username: monitor
    password: secret
    # key_file: /path/to/id_rsa  # SSH key auth (alternative)

  - name: db-server-01
    host: 192.168.1.20
    port: 22
    username: monitor
    key_file: /root/.ssh/id_rsa
```

Servers added via the UI take precedence over the seed file.

### SSH Key Authentication (Docker)

Mount your SSH keys into the container:

```yaml
# docker-compose.yml
services:
  kalm-pulse:
    volumes:
      - ~/.ssh/id_rsa:/root/.ssh/id_rsa:ro
```

### Kubernetes Clusters

Add clusters through the dashboard UI with:
- **Kubeconfig file** upload, or
- **Token + API server URL + CA certificate**

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `DATA_DIR` | `./data` | Directory for persistent JSON data files |
| `TZ` | System default | Timezone for timestamps (e.g. `Asia/Kolkata`) |

---

## Architecture

```
┌─────────────────────────────────────────────────┐
│                  Browser (UI)                    │
│         WebSocket + REST API calls               │
└──────────────────┬──────────────────────────────┘
                   │
┌──────────────────▼──────────────────────────────┐
│              FastAPI (Uvicorn)                    │
│                 Port 8080                        │
│                                                  │
│  ┌────────────┐ ┌────────────┐ ┌──────────────┐ │
│  │  SSH Mgr   │ │  K8s Mgr   │ │  Alert Mgr   │ │
│  │ (Paramiko) │ │ (k8s API)  │ │  (Rules +    │ │
│  │            │ │            │ │   Webhooks)  │ │
│  └─────┬──────┘ └─────┬──────┘ └──────────────┘ │
│        │              │                          │
│  ┌─────▼──────────────▼──────┐                   │
│  │       Collectors          │                   │
│  │  metrics · kubernetes ·   │                   │
│  │  k8s_api · docker/podman  │                   │
│  └───────────────────────────┘                   │
└──────────────────────────────────────────────────┘
         │                    │
    ┌────▼────┐         ┌────▼────┐
    │  Linux  │         │   K8s   │
    │ Servers │         │ Clusters│
    │ (SSH)   │         │ (API)   │
    └─────────┘         └─────────┘
```

---

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Backend | Python 3.12, FastAPI, Uvicorn |
| SSH | Paramiko |
| Kubernetes | Official Python `kubernetes` client |
| Templates | Jinja2 |
| Auth | PBKDF2-SHA256 + itsdangerous signed cookies |
| Config | PyYAML |
| Frontend | Vanilla HTML/CSS/JS (no framework dependency) |
| Deployment | Docker, Docker Compose |

---

## Project Structure

```
kalm-pulse/
├── app/
│   ├── main.py              # FastAPI app, routes, WebSockets, poll loop
│   ├── auth.py              # User management, PBKDF2 passwords, RBAC
│   ├── ssh_manager.py       # SSH connections, server CRUD, log channels
│   ├── k8s_manager.py       # Kubernetes cluster registry & API clients
│   ├── groups.py            # Server group management
│   ├── alerts.py            # Alert rules, evaluation, webhooks, email
│   ├── collectors/
│   │   ├── metrics.py       # CPU, memory, disk, network, Docker stats
│   │   ├── kubernetes.py    # kubectl-over-SSH collection
│   │   └── k8s_api.py       # Direct Kubernetes API collection
│   ├── templates/           # Jinja2 HTML templates
│   │   ├── login.html
│   │   └── dashboard.html
│   └── static/
│       ├── css/style.css    # Dashboard styles (5 themes)
│       └── js/dashboard.js  # Real-time UI, charts, log viewer
├── data/                    # Persistent JSON data (auto-created)
├── config.yaml              # Server seed configuration
├── requirements.txt         # Python dependencies
├── Dockerfile               # App container image
├── docker-compose.yml       # App service + data volume
├── run.py                   # Uvicorn entry point
└── LICENSE                  # MIT License
```

---

## API Endpoints

### Authentication
| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/login` | Authenticate and receive session cookie |
| `POST` | `/api/logout` | Clear session |

### Servers
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/servers` | List all servers |
| `POST` | `/api/servers` | Add a server |
| `PUT` | `/api/servers/{name}` | Update a server |
| `DELETE` | `/api/servers/{name}` | Delete a server |
| `POST` | `/api/servers/{name}/connect` | Connect to server |
| `POST` | `/api/servers/{name}/disconnect` | Disconnect from server |
| `POST` | `/api/servers/{name}/test` | Test SSH connection |

### Kubernetes
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/k8s/clusters` | List clusters |
| `POST` | `/api/k8s/clusters` | Register a cluster |
| `DELETE` | `/api/k8s/clusters/{name}` | Remove a cluster |
| `POST` | `/api/k8s/clusters/{name}/connect` | Connect to cluster |

### Alerts
| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/alerts/rules` | List alert rules |
| `POST` | `/api/alerts/rules` | Create alert rule |
| `GET` | `/api/alerts/history` | Alert history |
| `POST` | `/api/alerts/{id}/acknowledge` | Acknowledge an alert |

### WebSockets
| Endpoint | Description |
|----------|-------------|
| `/ws` | Real-time metrics stream |
| `/ws/logs/{server}/{container}` | Docker container log stream |
| `/ws/k8s-logs/{server}/{ns}/{pod}` | K8s pod logs (SSH) |
| `/ws/k8s-api-logs/{cluster}/{ns}/{pod}` | K8s pod logs (API) |

---

## Themes

Kalm Pulse ships with **5 built-in themes** — switch from the user menu:

| Theme | Style |
|-------|-------|
| Light | Clean white background |
| Dark | Default dark mode |
| Nord | Arctic blue palette |
| Dracula | Purple-tinted dark |
| Solarized | Warm dark tones |

---

## Contributing

Contributions are welcome! Here's how to get started:

1. **Fork** the repository
2. **Create** a feature branch (`git checkout -b feature/amazing-feature`)
3. **Commit** your changes (`git commit -m 'Add amazing feature'`)
4. **Push** to the branch (`git push origin feature/amazing-feature`)
5. **Open** a Pull Request

Please make sure your code follows the existing style and test your changes with Docker Compose before submitting.

---

## Roadmap

- [ ] Prometheus metrics export
- [ ] Cloud monitoring (AWS, Azure, GCP)
- [ ] Custom dashboards & widgets
- [ ] Multi-node high availability
- [ ] Plugin system for custom collectors
- [ ] Mobile app

---

## Support

- **Email:** support@kalmpulse.in
- **Issues:** [GitHub Issues](https://github.com/kalmpulse/kalmpulse/issues)

---

## License

This project is licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details.

---

<p align="center">
  Made with care by the <strong>Kalm Pulse</strong> team.
</p>
