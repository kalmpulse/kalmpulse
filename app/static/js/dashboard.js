/* ── Kalm Pulse Dashboard ─────────────────────────────────── */

let ws;
let currentServer = null;
let allStats = {};
let serverList = [];
let cpuChart, memChart;
let editMode = false;
let userOnSetup = false;
let currentRole = "readonly";
let editUserMode = false;
let editGroupMode = false;
let editAlertRuleMode = false;
let activeAlerts = [];

/* ── Utilities ───────────────────────────────────────────── */

function fmtBytes(b, decimals = 1) {
  if (typeof b !== "number" || b === 0) return "0 B";
  const k = 1024, sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(b) / Math.log(k));
  return parseFloat((b / Math.pow(k, i)).toFixed(decimals)) + " " + sizes[i];
}

function progClass(pct) {
  pct = parseFloat(pct);
  return pct >= 90 ? "prog-red" : pct >= 70 ? "prog-orange" : "prog-green";
}

function badgeClass(pct) {
  pct = parseFloat(pct);
  return pct >= 90 ? "badge-red" : pct >= 70 ? "badge-orange" : "badge-green";
}

function gaugeColor(pct) {
  return pct >= 90 ? "#ff6b6b" : pct >= 70 ? "#fdcb6e" : "#00cec9";
}

const gaugeOpts = () => ({
  cutout: "78%", responsive: false,
  plugins: { legend: { display: false }, tooltip: { enabled: false } },
  animation: { duration: 600 },
});

function getGaugeBg() {
  return getComputedStyle(document.documentElement).getPropertyValue("--gauge-bg").trim() || "#2e3348";
}

function makeGauge(id, pct, color) {
  const ctx = document.getElementById(id);
  if (!ctx) return null;
  return new Chart(ctx, {
    type: "doughnut",
    data: { datasets: [{ data: [pct, 100 - pct], backgroundColor: [color, getGaugeBg()], borderWidth: 0 }] },
    options: gaugeOpts(),
  });
}

function updateGauge(chart, pct, color) {
  if (!chart) return;
  chart.data.datasets[0].data = [pct, 100 - pct];
  chart.data.datasets[0].backgroundColor = [color, getGaugeBg()];
  chart.update();
}

function $(sel) { return document.querySelector(sel); }
function $$(sel) { return document.querySelectorAll(sel); }

async function api(method, url, body) {
  const opts = { method, headers: { "Content-Type": "application/json" } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  if (res.status === 401) { window.location.href = "/login"; return null; }
  return res.json();
}

/* ── Theme Management ────────────────────────────────────── */

const THEMES = ["dark", "light", "nord", "dracula", "solarized"];

function setTheme(theme, saveToServer = true) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("theme", theme);
  $$(".theme-option").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.theme === theme);
  });
  if (cpuChart || memChart) {
    cpuChart?.destroy(); cpuChart = null;
    memChart?.destroy(); memChart = null;
    if (currentServer && allStats[currentServer]) render(allStats[currentServer]);
  }
  if (saveToServer) {
    api("PUT", "/api/me/theme", { theme }).catch(() => {});
  }
}

function initTheme() {
  const saved = localStorage.getItem("theme") || "light";
  setTheme(saved, false);

  const toggle = $("#themeToggle");
  const dropdown = $("#themeDropdown");

  toggle.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown.classList.toggle("open");
  });

  document.addEventListener("click", () => dropdown.classList.remove("open"));

  $$(".theme-option").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      setTheme(btn.dataset.theme, true);
      dropdown.classList.remove("open");
    });
  });
}

/* ── View management ─────────────────────────────────────── */

function showView(id) {
  $$(".view").forEach(v => v.classList.remove("active"));
  const el = document.getElementById(id);
  if (el) el.classList.add("active");

  const isAdmin = currentRole === "admin";
  const hasConnected = serverList.some(s => s.connected);
  const sel = $("#serverSelect");
  const connWrap = $("#connWrap");

  $$(".nav-btn").forEach(b => b.classList.remove("active"));
  const btnMap = {
    homeView: "#homeBtn",
    dashView: "#srvDockerBtn",
    setupView: "#srvDockerBtn",
    k8sView: "#k8sViewBtn",
    usersView: "#usersGroupsBtn",
    alertsView: "#alertsBtn",
  };
  const activeBtn = btnMap[id];
  if (activeBtn) $(activeBtn)?.classList.add("active");

  $$(".nav-btn").forEach(b => b.style.display = "inline-flex");
  if (!isAdmin) $("#usersGroupsBtn").style.display = "none";

  const showServer = (id === "dashView") && hasConnected;
  sel.style.display = showServer ? "inline-block" : "none";
  if (connWrap) connWrap.style.display = showServer ? "flex" : "none";
}

/* ── Sub-tab navigation ──────────────────────────────────── */

function switchSrvDockerTab(tab) {
  if (tab === "manage") {
    userOnSetup = true;
    showView("setupView");
    $$("#setupView .dash-sub-tab").forEach(t => t.classList.remove("active"));
    $$("#setupView .dash-sub-tab").forEach(t => { if (t.textContent.includes("Manage")) t.classList.add("active"); });
  } else {
    userOnSetup = false;
    showView("dashView");
    $$("#dashView .dash-sub-tab").forEach(t => t.classList.remove("active"));
    $$("#dashView .dash-sub-tab").forEach(t => { if (t.textContent.includes("Dashboard")) t.classList.add("active"); });
  }
}

function switchUsersGroupsTab(tab) {
  const usersPanel = $("#usersPanel");
  const groupsPanel = $("#groupsPanel");
  if (!usersPanel || !groupsPanel) return;
  const tabs = $$("#usersView .dash-sub-tab");

  if (tab === "groups") {
    usersPanel.style.display = "none";
    groupsPanel.style.display = "block";
    tabs.forEach(t => t.classList.remove("active"));
    tabs.forEach(t => { if (t.textContent.includes("Groups")) t.classList.add("active"); });
    loadGroups();
  } else {
    usersPanel.style.display = "block";
    groupsPanel.style.display = "none";
    tabs.forEach(t => t.classList.remove("active"));
    tabs.forEach(t => { if (t.textContent.includes("Users")) t.classList.add("active"); });
    loadUsers();
  }
}

/* ── Star / Favorite management ──────────────────────────── */

function getStarredServers() {
  try { return JSON.parse(localStorage.getItem("starred_servers")) || []; } catch(e) { return []; }
}

function setStarredServers(list) {
  localStorage.setItem("starred_servers", JSON.stringify(list));
}

function isStarred(name) {
  return getStarredServers().includes(name);
}

function toggleStar(name) {
  let starred = getStarredServers();
  if (starred.includes(name)) {
    starred = starred.filter(s => s !== name);
  } else {
    starred.push(name);
  }
  setStarredServers(starred);
  renderServerList(serverList);
  renderHome();
}

/* ── Recent dashboards tracking ──────────────────────────── */

function getRecentServers() {
  try { return JSON.parse(localStorage.getItem("recent_servers")) || []; } catch(e) { return []; }
}

function addRecentServer(name) {
  let recent = getRecentServers().filter(n => n !== name);
  recent.unshift(name);
  if (recent.length > 8) recent = recent.slice(0, 8);
  localStorage.setItem("recent_servers", JSON.stringify(recent));
}

/* ── Home view rendering ─────────────────────────────────── */

function renderHome() {
  const starred = getStarredServers();
  const recent = getRecentServers();

  const totalServers = serverList.length;
  const connected = serverList.filter(s => s.connected).length;
  let totalContainers = 0;
  for (const name of Object.keys(allStats)) {
    const d = allStats[name]?.docker;
    if (d && d.running_count) totalContainers += d.running_count;
  }
  const k8sCount = k8sClusters ? k8sClusters.filter(c => c.connected).length : 0;

  const hts = $("#homeTotalServers"); if (hts) hts.textContent = totalServers;
  const hc = $("#homeConnected"); if (hc) hc.textContent = connected;
  const htc = $("#homeTotalContainers"); if (htc) htc.textContent = totalContainers;
  const hk = $("#homeK8sClusters"); if (hk) hk.textContent = k8sCount;

  const starredWrap = $("#starredDashboards");
  if (starredWrap) {
    const starredServers = serverList.filter(s => starred.includes(s.name));
    if (!starredServers.length) {
      starredWrap.innerHTML = `<div class="home-empty">No starred dashboards yet. Star a server from the Server &amp; Docker section to pin it here.</div>`;
    } else {
      starredWrap.innerHTML = starredServers.map(s => renderHomeCard(s, true)).join("");
    }
  }

  const recentWrap = $("#recentDashboards");
  if (recentWrap) {
    const recentServers = recent.map(n => serverList.find(s => s.name === n)).filter(Boolean).filter(s => !starred.includes(s.name)).slice(0, 6);
    if (!recentServers.length) {
      recentWrap.innerHTML = `<div class="home-empty">No recent activity. Open a server dashboard to see it here.</div>`;
    } else {
      recentWrap.innerHTML = recentServers.map(s => renderHomeCard(s, false)).join("");
    }
  }

  const allWrap = $("#allServersDashboards");
  if (allWrap) {
    if (!serverList.length) {
      allWrap.innerHTML = `<div class="home-empty">No servers configured. Go to <strong>Server &amp; Docker &rarr; Manage Servers</strong> to add one.</div>`;
    } else {
      allWrap.innerHTML = serverList.map(s => renderHomeCard(s, false)).join("");
    }
  }
}

function renderHomeCard(s, showUnstar) {
  const stats = allStats[s.name];
  const cpu = stats?.cpu?.usage_percent ?? "—";
  const mem = stats?.memory?.usage_percent ?? "—";
  const docker = stats?.docker?.running_count ?? 0;
  const starCls = isStarred(s.name) ? "starred" : "";

  return `<div class="home-card ${s.connected ? '' : 'offline'}">
    <div class="home-card-header">
      <span class="status-dot ${s.connected ? 'ok' : 'fail'}"></span>
      <span class="home-card-name">${s.name}</span>
      <button class="star-btn ${starCls}" onclick="event.stopPropagation();toggleStar('${s.name}')" title="Toggle favorite">
        ${isStarred(s.name) ? '&#9733;' : '&#9734;'}
      </button>
    </div>
    <div class="home-card-stats">
      <span>CPU <strong>${cpu}${cpu !== '—' ? '%' : ''}</strong></span>
      <span>MEM <strong>${mem}${mem !== '—' ? '%' : ''}</strong></span>
      <span>&#128051; <strong>${docker}</strong></span>
    </div>
    <div class="home-card-status">${s.connected ? 'Connected' : 'Disconnected'}</div>
    <button class="btn btn-ghost btn-sm home-card-btn" onclick="openServerDash('${s.name}')" ${!s.connected ? 'disabled' : ''}>
      Open Dashboard &#8594;
    </button>
  </div>`;
}

function openServerDash(name) {
  currentServer = name;
  addRecentServer(name);
  updateServerDropdown();
  $("#serverSelect").value = name;
  cpuChart?.destroy(); cpuChart = null;
  memChart?.destroy(); memChart = null;
  if (allStats[name]) render(allStats[name]);
  showView("dashView");
}

/* ── Server list rendering (setup page) ──────────────────── */

function renderServerList(servers) {
  serverList = servers || [];
  const wrap = $("#serverListWrap");
  if (!wrap) return;

  if (!servers.length) {
    wrap.innerHTML = `
      <div class="empty-state">
        <span class="icon">&#128421;</span>
        <p>No servers configured yet.<br>Add your first Linux server below to start monitoring.</p>
      </div>`;
    return;
  }

  const isAdmin = currentRole === "admin";
  wrap.innerHTML = servers.map(s => {
    const starCls = isStarred(s.name) ? "starred" : "";
    return `
    <div class="srv-row" data-name="${s.name}">
      <button class="star-btn ${starCls}" onclick="event.stopPropagation();toggleStar('${s.name}')" title="Toggle favorite">
        ${isStarred(s.name) ? '&#9733;' : '&#9734;'}
      </button>
      <span class="status-dot ${s.connected ? 'ok' : 'fail'}"></span>
      <div class="srv-info">
        <div class="srv-name">${s.name}</div>
        <div class="srv-host">${s.username}@${s.host}:${s.port}</div>
      </div>
      <span class="srv-status ${s.connected ? 'connected' : 'disconnected'}">
        ${s.connected ? 'Connected' : 'Disconnected'}
      </span>
      ${isAdmin ? `<div class="srv-actions">
        <button class="btn btn-ghost btn-sm" onclick="editServer('${s.name}')">Edit</button>
        ${s.connected
          ? `<button class="btn btn-ghost btn-sm" onclick="disconnectServer('${s.name}')">Disconnect</button>`
          : `<button class="btn btn-success btn-sm" onclick="reconnectServer('${s.name}')">Connect</button>`
        }
        <button class="btn btn-danger btn-sm" onclick="removeServer('${s.name}')">Remove</button>
      </div>` : ""}
    </div>`;
  }).join("");
}

/* ── Server management actions ───────────────────────────── */

async function reconnectServer(name) {
  const row = document.querySelector(`.srv-row[data-name="${name}"]`);
  const btn = row?.querySelector(".btn-success");
  if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spinner-sm"></span>`; }
  await api("POST", `/api/servers/${encodeURIComponent(name)}/connect`);
  const servers = await api("GET", "/api/servers");
  if (servers) renderServerList(servers);
  updateServerDropdown();
}

async function disconnectServer(name) {
  await api("POST", `/api/servers/${encodeURIComponent(name)}/disconnect`);
  const servers = await api("GET", "/api/servers");
  if (servers) renderServerList(servers);
  updateServerDropdown();
}

async function removeServer(name) {
  if (!confirm(`Remove server "${name}"?`)) return;
  await api("DELETE", `/api/servers/${encodeURIComponent(name)}`);
  const servers = await api("GET", "/api/servers");
  if (servers) renderServerList(servers);
  updateServerDropdown();
}

/* ── Edit server ─────────────────────────────────────────── */

async function editServer(name) {
  editMode = true;
  userOnSetup = true;
  const srv = await api("GET", `/api/servers/${encodeURIComponent(name)}/details`);
  if (!srv || srv.error) { editMode = false; return; }
  $("#editOriginalName").value = name;
  $("#srv-name").value = srv.name;
  $("#srv-host").value = srv.host;
  $("#srv-port").value = srv.port;
  $("#srv-user").value = srv.username;
  $("#srv-pass").value = srv.password || "";
  $("#srv-key").value = srv.key_file || "";

  $("#formTitle").textContent = "Edit Server";
  $("#addBtn").textContent = "Save Changes";
  $("#cancelEditBtn").style.display = "inline-flex";

  const msgEl = $("#formMsg");
  msgEl.className = "form-msg";
  msgEl.style.display = "none";

  $(".form-card").scrollIntoView({ behavior: "smooth", block: "center" });
}

function cancelEdit() {
  editMode = false;
  $("#editOriginalName").value = "";
  $("#addServerForm").reset();
  $("#srv-port").value = "22";
  $("#formTitle").textContent = "\u271A Add New Server";
  $("#addBtn").textContent = "Add Server";
  $("#cancelEditBtn").style.display = "none";
  const msgEl = $("#formMsg");
  msgEl.className = "form-msg";
  msgEl.style.display = "none";
}

/* ── Form handling ───────────────────────────────────────── */

function initForm() {
  const msgEl = $("#formMsg");
  const testBtn = $("#testBtn");
  const addBtn = $("#addBtn");
  const cancelBtn = $("#cancelEditBtn");

  cancelBtn.addEventListener("click", cancelEdit);

  testBtn.addEventListener("click", async () => {
    msgEl.className = "form-msg";
    msgEl.style.display = "none";
    const data = getFormData();
    if (!data) return;
    testBtn.disabled = true;
    testBtn.innerHTML = `<span class="spinner-sm"></span> Testing...`;
    const res = await api("POST", "/api/servers/test", data);
    testBtn.disabled = false;
    testBtn.textContent = "Test Connection";
    if (!res) return;
    msgEl.textContent = res.message;
    msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
    msgEl.style.display = "block";
  });

  addBtn.addEventListener("click", async () => {
    msgEl.className = "form-msg";
    msgEl.style.display = "none";
    const data = getFormData();
    if (!data) return;
    addBtn.disabled = true;
    addBtn.innerHTML = `<span class="spinner-sm"></span> ${editMode ? 'Saving...' : 'Adding...'}`;

    let res;
    if (editMode) {
      const originalName = $("#editOriginalName").value;
      res = await api("PUT", `/api/servers/${encodeURIComponent(originalName)}`, data);
    } else {
      res = await api("POST", "/api/servers", data);
    }

    addBtn.disabled = false;
    addBtn.textContent = editMode ? "Save Changes" : "Add Server";
    if (!res) return;
    msgEl.textContent = res.message;
    msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
    msgEl.style.display = "block";

    if (res.ok) {
      cancelEdit();
      const servers = await api("GET", "/api/servers");
      if (servers) {
        serverList = servers;
        renderServerList(servers);
        updateServerDropdown();
        if (servers.some(s => s.connected)) {
          currentServer = currentServer || servers.find(s => s.connected)?.name;
          setTimeout(() => switchSrvDockerTab('dashboard'), 600);
        }
      }
    }
  });
}

function getFormData() {
  const name = $("#srv-name").value.trim();
  const host = $("#srv-host").value.trim();
  const port = parseInt($("#srv-port").value) || 22;
  const username = $("#srv-user").value.trim();
  const password = $("#srv-pass").value;
  const key_file = $("#srv-key").value.trim();

  if (!name || !host || !username) {
    const msgEl = $("#formMsg");
    msgEl.textContent = "Name, Host, and Username are required.";
    msgEl.className = "form-msg err";
    msgEl.style.display = "block";
    return null;
  }
  return { name, host, port, username, password, key_file };
}

/* ── Dashboard section toggle ─────────────────────────────── */

function toggleDashSection(sectionId) {
  const section = document.getElementById(sectionId);
  if (!section) return;
  section.classList.toggle("collapsed");
  const key = "dashSection_" + sectionId;
  localStorage.setItem(key, section.classList.contains("collapsed") ? "collapsed" : "open");
}

function restoreDashSections() {
  for (const id of ["serverSection", "dockerSection", "k8sSshSection"]) {
    const state = localStorage.getItem("dashSection_" + id);
    const el = document.getElementById(id);
    if (el && state === "collapsed") el.classList.add("collapsed");
  }
}

function updateSectionBadges(stats) {
  const serverBadge = $("#serverSectionBadge");
  if (serverBadge && stats?.cpu) {
    const cpuPct = stats.cpu.usage_percent || 0;
    const memPct = stats.memory?.usage_percent || 0;
    serverBadge.textContent = `CPU ${cpuPct}% / MEM ${memPct}%`;
    serverBadge.className = "dash-section-badge badge " + badgeClass(Math.max(cpuPct, memPct));
  }

  const dockerBadge = $("#dockerSectionBadge");
  if (dockerBadge) {
    const running = stats?.docker?.running_count;
    if (running !== undefined && running !== null) {
      dockerBadge.textContent = `${running} running`;
      dockerBadge.className = "dash-section-badge badge badge-blue";
    }
  }

  const k8sBadge = $("#k8sSectionBadge");
  if (k8sBadge && stats?.kubernetes?.available) {
    const nodes = stats.kubernetes.node_ready || 0;
    const pods = stats.kubernetes.pod_count || 0;
    k8sBadge.textContent = `${nodes} nodes / ${pods} pods`;
    k8sBadge.className = "dash-section-badge badge badge-green";
  }
}

/* ── Dashboard rendering ─────────────────────────────────── */

function renderSystem(sys) {
  if (!sys || sys.error) return;
  $("#sys-hostname").textContent = sys.hostname || "\u2014";
  $("#sys-distro").textContent = sys.distro || "\u2014";
  $("#sys-kernel").textContent = sys.kernel || "\u2014";
  $("#sys-uptime").textContent = sys.uptime || "\u2014";
  $("#sys-time").textContent = sys.server_time || "\u2014";
}

function renderCPU(cpu) {
  const el = $("#cpu-body");
  if (!cpu || cpu.error) { el.innerHTML = `<div class="placeholder">No CPU data</div>`; return; }
  const pct = cpu.usage_percent, color = gaugeColor(pct);
  if (!cpuChart) cpuChart = makeGauge("cpuGauge", pct, color);
  else updateGauge(cpuChart, pct, color);
  $("#cpuPctLabel").textContent = pct + "%";
  $("#cpuDetails").innerHTML = `
    <div class="row"><span class="k">User</span><span>${cpu.user}%</span></div>
    <div class="row"><span class="k">System</span><span>${cpu.system}%</span></div>
    <div class="row"><span class="k">IO Wait</span><span>${cpu.iowait}%</span></div>
    <div class="row"><span class="k">Idle</span><span>${cpu.idle}%</span></div>
    <div class="row"><span class="k">Cores</span><span>${cpu.cores}</span></div>
    <div class="row"><span class="k">Load (1/5/15)</span><span>${cpu.load_1} / ${cpu.load_5} / ${cpu.load_15}</span></div>`;
  const badge = $("#cpuBadge");
  badge.textContent = pct + "%";
  badge.className = "badge " + badgeClass(pct);
}

function renderMemory(mem) {
  const el = $("#mem-body");
  if (!mem || mem.error) { el.innerHTML = `<div class="placeholder">No memory data</div>`; return; }
  const pct = mem.usage_percent, color = gaugeColor(pct);
  if (!memChart) memChart = makeGauge("memGauge", pct, color);
  else updateGauge(memChart, pct, color);
  $("#memPctLabel").textContent = pct + "%";
  const r = mem.ram || {};
  $("#memDetails").innerHTML = `
    <div class="row"><span class="k">Total</span><span>${fmtBytes(r.total)}</span></div>
    <div class="row"><span class="k">Used</span><span>${fmtBytes(r.used)}</span></div>
    <div class="row"><span class="k">Available</span><span>${fmtBytes(r.available)}</span></div>
    <div class="row"><span class="k">Buff/Cache</span><span>${fmtBytes(r.buff_cache)}</span></div>
    <div class="row"><span class="k">Swap</span><span>${fmtBytes(mem.swap?.used||0)} / ${fmtBytes(mem.swap?.total||0)} (${mem.swap_percent}%)</span></div>`;
  const badge = $("#memBadge");
  badge.textContent = pct + "%";
  badge.className = "badge " + badgeClass(pct);
}

function renderDisk(disk) {
  const el = $("#disk-body");
  if (!disk || disk.error || !disk.partitions?.length) { el.innerHTML = `<div class="placeholder">No disk data</div>`; return; }
  let html = `<table class="tbl"><thead><tr><th>Mount</th><th>Device</th><th>Total</th><th>Used</th><th>Free</th><th>Usage</th></tr></thead><tbody>`;
  for (const p of disk.partitions) {
    const pct = parseFloat(p.percent) || 0;
    html += `<tr><td>${p.mount}</td><td>${p.device}</td>
      <td>${typeof p.total==="number"?fmtBytes(p.total):p.total}</td>
      <td>${typeof p.used==="number"?fmtBytes(p.used):p.used}</td>
      <td>${typeof p.free==="number"?fmtBytes(p.free):p.free}</td>
      <td style="min-width:100px"><div style="display:flex;align-items:center;gap:.4rem"><span>${pct}%</span>
        <div class="prog-bar" style="flex:1"><div class="prog-bar-fill ${progClass(pct)}" style="width:${pct}%"></div></div></div></td></tr>`;
  }
  el.innerHTML = html + "</tbody></table>";
}

function renderNetwork(net) {
  const el = $("#net-body");
  if (!net || net.error || !net.interfaces?.length) { el.innerHTML = `<div class="placeholder">No network data</div>`; return; }
  let html = "";
  if (net.ip_addresses?.length)
    html += `<div style="margin-bottom:.7rem;font-size:.82rem;color:var(--muted)">IPs: <span style="color:var(--accent-l)">${net.ip_addresses.join(", ")}</span></div>`;
  html += `<table class="tbl"><thead><tr><th>Interface</th><th>RX</th><th>TX</th><th>RX Pkts</th><th>TX Pkts</th><th>Errors</th></tr></thead><tbody>`;
  for (const i of net.interfaces)
    html += `<tr><td>${i.name}</td><td>${fmtBytes(i.rx_bytes)}</td><td>${fmtBytes(i.tx_bytes)}</td><td>${i.rx_packets.toLocaleString()}</td><td>${i.tx_packets.toLocaleString()}</td><td>${i.rx_errors+i.tx_errors}</td></tr>`;
  el.innerHTML = html + "</tbody></table>";
}

function renderProcesses(proc) {
  const el = $("#proc-body");
  if (!proc || proc.error || !proc.top_processes?.length) { el.innerHTML = `<div class="placeholder">No process data</div>`; return; }
  $("#procCount").textContent = proc.total_count + " total";
  let html = `<table class="tbl"><thead><tr><th>PID</th><th>User</th><th>CPU%</th><th>MEM%</th><th>RSS</th><th>Command</th></tr></thead><tbody>`;
  for (const p of proc.top_processes)
    html += `<tr><td>${p.pid}</td><td>${p.user}</td><td>${p.cpu}</td><td>${p.mem}</td><td>${fmtBytes(p.rss*1024)}</td><td title="${p.command}">${p.command}</td></tr>`;
  el.innerHTML = html + "</tbody></table>";
}

/* ── Docker sparkline history & sorting ───────────────────── */
const dockerHistory = {};
const DOCKER_HIST_MAX = 20;
let dockerSortCol = "name";
let dockerSortAsc = true;

function parsePercent(s) {
  if (!s) return 0;
  return parseFloat(String(s).replace(/[^0-9.]/g, "")) || 0;
}

function parseMem(s) {
  if (!s) return { used: "—", total: "", usedBytes: 0 };
  const parts = s.split("/").map(p => p.trim());
  return { used: parts[0] || "—", total: parts[1] || "", usedBytes: parseMemBytes(parts[0]) };
}

function parseMemBytes(s) {
  if (!s) return 0;
  const m = s.match(/([\d.]+)\s*(KiB|MiB|GiB|TB|KB|MB|GB|B)/i);
  if (!m) return 0;
  const v = parseFloat(m[1]);
  const u = m[2].toUpperCase();
  if (u === "B") return v;
  if (u === "KB" || u === "KIB") return v * 1024;
  if (u === "MB" || u === "MIB") return v * 1024 * 1024;
  if (u === "GB" || u === "GIB") return v * 1024 * 1024 * 1024;
  if (u === "TB") return v * 1024 * 1024 * 1024 * 1024;
  return v;
}

function drawSparkline(values, color, width, height) {
  if (!values.length) return "";
  const max = Math.max(...values, 1);
  const step = width / Math.max(values.length - 1, 1);
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(height - (v / max) * (height - 4) - 2).toFixed(1)}`).join(" ");
  const lastY = height - (values[values.length - 1] / max) * (height - 4) - 2;
  const fillPoints = `0,${height} ${points} ${((values.length - 1) * step).toFixed(1)},${height}`;
  return `<svg class="docker-sparkline" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <polygon points="${fillPoints}" fill="${color}" opacity=".12"/>
    <polyline points="${points}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${((values.length - 1) * step).toFixed(1)}" cy="${lastY.toFixed(1)}" r="2.5" fill="${color}"/>
  </svg>`;
}

function sortDockerContainers(containers) {
  const sorted = [...containers];
  sorted.sort((a, b) => {
    let va, vb;
    switch (dockerSortCol) {
      case "name": va = a.name.toLowerCase(); vb = b.name.toLowerCase(); break;
      case "image": va = a.image.toLowerCase(); vb = b.image.toLowerCase(); break;
      case "status": va = a.status.toLowerCase(); vb = b.status.toLowerCase(); break;
      case "cpu": va = parsePercent(a.stats?.cpu); vb = parsePercent(b.stats?.cpu); break;
      case "mem": va = parsePercent(a.stats?.mem_percent); vb = parsePercent(b.stats?.mem_percent); break;
      case "net": va = parseMemBytes(a.stats?.net_io?.split("/")[0]); vb = parseMemBytes(b.stats?.net_io?.split("/")[0]); break;
      default: va = a.name; vb = b.name;
    }
    if (va < vb) return dockerSortAsc ? -1 : 1;
    if (va > vb) return dockerSortAsc ? 1 : -1;
    return 0;
  });
  return sorted;
}

function handleDockerSort(col) {
  if (dockerSortCol === col) { dockerSortAsc = !dockerSortAsc; }
  else { dockerSortCol = col; dockerSortAsc = col === "name" || col === "image" || col === "status"; }
  if (currentServer && allStats[currentServer]?.docker) renderDocker(allStats[currentServer].docker);
}

function renderDocker(docker) {
  const el = $("#docker-body");
  if (!docker || docker.error) { el.innerHTML = `<div class="placeholder">Docker not available</div>`; return; }
  $("#dockerCount").textContent = docker.running_count + " running";
  if (!docker.containers?.length) { el.innerHTML = `<div class="placeholder">No running containers</div>`; return; }

  for (const c of docker.containers) {
    const key = c.name;
    if (!dockerHistory[key]) dockerHistory[key] = { cpu: [], mem: [] };
    const h = dockerHistory[key];
    h.cpu.push(parsePercent(c.stats?.cpu));
    h.mem.push(parsePercent(c.stats?.mem_percent));
    if (h.cpu.length > DOCKER_HIST_MAX) h.cpu.shift();
    if (h.mem.length > DOCKER_HIST_MAX) h.mem.shift();
  }

  const sorted = sortDockerContainers(docker.containers);
  const arrow = col => dockerSortCol === col ? (dockerSortAsc ? " \u25B2" : " \u25BC") : "";
  const activeClass = col => dockerSortCol === col ? " active" : "";

  let html = `<table class="docker-table"><thead><tr>
    <th class="dt-sortable${activeClass("name")}" onclick="handleDockerSort('name')">Container${arrow("name")}</th>
    <th class="dt-sortable${activeClass("image")}" onclick="handleDockerSort('image')">Image</th>
    <th class="dt-sortable${activeClass("status")}" onclick="handleDockerSort('status')">Status${arrow("status")}</th>
    <th class="dt-sortable${activeClass("cpu")}" onclick="handleDockerSort('cpu')">Avg. CPU (%)${arrow("cpu")}</th>
    <th class="dt-sortable${activeClass("mem")}" onclick="handleDockerSort('mem')">Avg. MEM (%)${arrow("mem")}</th>
    <th class="dt-sortable${activeClass("net")}" onclick="handleDockerSort('net')">Network${arrow("net")}</th>
    <th>Actions</th>
  </tr></thead><tbody>`;

  for (const c of sorted) {
    const s = c.stats || {};
    const safeId = c.id || c.name;
    const cpuVal = parsePercent(s.cpu);
    const memVal = parsePercent(s.mem_percent);
    const mem = parseMem(s.mem_usage);
    const hist = dockerHistory[c.name] || { cpu: [], mem: [] };
    const cpuColor = cpuVal > 80 ? "var(--red)" : cpuVal > 50 ? "var(--orange)" : "var(--green)";
    const memColor = memVal > 80 ? "var(--red)" : memVal > 50 ? "var(--orange)" : "var(--accent)";

    html += `<tr class="docker-row">
      <td><strong class="docker-name">${c.name}</strong>${c.ports ? `<div class="docker-ports">${c.ports}</div>` : ""}</td>
      <td class="docker-image-cell">${c.image}</td>
      <td><span class="docker-status-tag">${c.status}</span></td>
      <td class="dt-metric-cell">
        <div class="dt-metric-wrap">
          ${drawSparkline(hist.cpu, cpuColor, 100, 28)}
          <span class="dt-metric-val">${cpuVal.toFixed(1)}%</span>
        </div>
      </td>
      <td class="dt-metric-cell">
        <div class="dt-metric-wrap">
          ${drawSparkline(hist.mem, memColor, 100, 28)}
          <span class="dt-metric-val">${mem.used}</span>
        </div>
      </td>
      <td class="docker-net-cell">${s.net_io || "\u2014"}</td>
      <td><button class="btn btn-ghost btn-sm" onclick="openLogs('${safeId}', '${c.name}')">&#128220; Logs</button></td>
    </tr>`;
  }
  el.innerHTML = html + "</tbody></table>";
}

function render(stats) {
  if (!stats) return;
  renderSystem(stats.system);
  renderCPU(stats.cpu);
  renderMemory(stats.memory);
  renderDisk(stats.disk);
  renderNetwork(stats.network);
  renderProcesses(stats.processes);
  renderDocker(stats.docker);
  renderKubernetes(stats.kubernetes);
  updateSectionBadges(stats);
}

/* ── Server dropdown (dashboard topbar) ──────────────────── */

function updateServerDropdown() {
  const sel = $("#serverSelect");
  const connected = serverList.filter(s => s.connected);

  sel.innerHTML = connected.length
    ? connected.map(s =>
        `<option value="${s.name}" ${s.name === currentServer ? 'selected' : ''}>${s.name}</option>`
      ).join("")
    : `<option value="">No servers connected</option>`;

  if (connected.length && (!currentServer || !connected.find(s => s.name === currentServer))) {
    currentServer = connected[0].name;
    sel.value = currentServer;
  }
}

/* ── WebSocket ───────────────────────────────────────────── */

function connectWS() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);

  ws.onopen = () => {
    $("#connDot").className = "status-dot ok";
    $("#connLabel").textContent = "Live";
  };

  ws.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === "stats") {
        allStats = msg.servers || {};
        serverList = msg.server_list || serverList;
        renderServerList(serverList);
        updateServerDropdown();

        if (msg.k8s_clusters) {
          k8sClusters = msg.k8s_clusters;
          k8sAllData = msg.k8s_data || {};
          if (document.getElementById("k8sView")?.classList.contains("active")) {
            renderK8sClusterList(k8sClusters);
            updateK8sClusterSelect();
            if (currentK8sCluster && k8sAllData[currentK8sCluster]) {
              renderK8sApiDash(k8sAllData[currentK8sCluster]);
            }
          }
        }

        if (msg.alerts) {
          activeAlerts = msg.alerts.active || [];
          updateAlertBadge(msg.alerts.active_count || 0);
          updateAlertDropdown();
          if (document.getElementById("alertsView")?.classList.contains("active")) {
            renderActiveAlertsPanel(activeAlerts);
          }
        }

        if (document.getElementById("homeView")?.classList.contains("active")) {
          renderHome();
        }

        if (currentServer && allStats[currentServer]) {
          render(allStats[currentServer]);
        }
      } else if (msg.type === "new_alerts") {
        for (const event of (msg.events || [])) {
          showAlertToast(event);
        }
      }
    } catch (err) {
      console.error("WS parse error", err);
    }
  };

  ws.onclose = () => {
    $("#connDot").className = "status-dot fail";
    $("#connLabel").textContent = "Reconnecting...";
    setTimeout(connectWS, 3000);
  };

  ws.onerror = () => ws.close();
}

/* ── Logout ──────────────────────────────────────────────── */

async function logout() {
  await fetch("/api/logout", { method: "POST" });
  window.location.href = "/login";
}

/* ── Init ────────────────────────────────────────────────── */

document.addEventListener("DOMContentLoaded", async () => {
  initForm();
  initTheme();
  restoreDashSections();

  const me = await api("GET", "/api/me");
  if (me) {
    currentRole = me.role;
    if (me.theme) {
      setTheme(me.theme, false);
    }
  }

  if (currentRole !== "admin") {
    const formCard = document.querySelector("#setupView .form-card");
    if (formCard) formCard.style.display = "none";
  }

  const servers = await api("GET", "/api/servers");
  if (!servers) return;
  serverList = servers;
  renderServerList(servers);

  const hasConnected = servers.some(s => s.connected);
  if (hasConnected) {
    currentServer = servers.find(s => s.connected)?.name;
    updateServerDropdown();
  }
  showView("homeView");
  renderHome();

  $("#serverSelect").addEventListener("change", (e) => {
    currentServer = e.target.value;
    addRecentServer(currentServer);
    cpuChart?.destroy(); cpuChart = null;
    memChart?.destroy(); memChart = null;
    if (allStats[currentServer]) render(allStats[currentServer]);
  });

  $("#homeBtn").addEventListener("click", () => { renderHome(); showView("homeView"); });
  $("#srvDockerBtn").addEventListener("click", () => {
    const hasConn = serverList.some(s => s.connected);
    if (hasConn) { userOnSetup = false; showView("dashView"); }
    else { userOnSetup = true; showView("setupView"); }
  });
  $("#k8sViewBtn").addEventListener("click", () => { loadK8sClusters(); showView("k8sView"); });
  $("#usersGroupsBtn").addEventListener("click", () => { loadUsers(); showView("usersView"); });
  $("#alertsBtn").addEventListener("click", () => { loadAlerts(); showView("alertsView"); });
  $("#logoutBtn").addEventListener("click", logout);
  $("#logCloseBtn").addEventListener("click", closeLogs);
  $("#logAutoScrollBtn").addEventListener("click", toggleAutoScroll);
  $("#logDownloadBtn").addEventListener("click", downloadLogs);
  $("#logSearchInput").addEventListener("input", applyLogSearch);
  $("#logFilterBtn").addEventListener("click", toggleLogFilter);
  initLogSettings();
  initLogTimeFilter();
  initK8sTabs();
  $("#saveUserBtn").addEventListener("click", saveUser);
  $("#cancelUserEditBtn").addEventListener("click", cancelUserEdit);
  $("#u-srv-all").addEventListener("change", toggleServerCheckList);
  $("#u-role").addEventListener("change", toggleServerCheckList);
  $("#saveGroupBtn").addEventListener("click", saveGroup);
  $("#cancelGroupEditBtn").addEventListener("click", cancelGroupEdit);

  initK8sClusterForm();
  initK8sApiTabs();
  initAlertBell();
  $("#saveAlertRuleBtn").addEventListener("click", saveAlertRule);
  $("#cancelAlertRuleBtn").addEventListener("click", cancelAlertRuleEdit);
  $("#saveEmailBtn").addEventListener("click", saveEmailConfig);
  $("#testEmailBtn").addEventListener("click", testEmail);

  connectWS();
});


/* ══════════════════════════════════════════════════════════════
   USER MANAGEMENT
   ══════════════════════════════════════════════════════════════ */

let allServerNames = [];
let allGroupNames = [];

async function loadUsers() {
  const [userList, srvList, grpList] = await Promise.all([
    api("GET", "/api/users"),
    api("GET", "/api/servers"),
    api("GET", "/api/groups"),
  ]);
  if (Array.isArray(srvList)) allServerNames = srvList.map(s => s.name);
  if (Array.isArray(grpList)) allGroupNames = grpList.map(g => g.name);
  updateServerCheckList();
  updateGroupCheckList();
  toggleServerCheckList();
  if (!userList || !Array.isArray(userList)) return;
  renderUserList(userList);
}

function updateServerCheckList() {
  const wrap = $("#u-srv-list");
  if (!wrap) return;
  wrap.innerHTML = allServerNames.map(name =>
    `<label class="server-check-item">
      <input type="checkbox" value="${name}" /> ${name}
    </label>`
  ).join("");
}

function updateGroupCheckList() {
  const wrap = $("#u-grp-list");
  if (!wrap) return;
  if (!allGroupNames.length) {
    wrap.innerHTML = `<div style="font-size:.78rem;color:var(--muted);padding:.3rem">No groups created yet.</div>`;
    return;
  }
  wrap.innerHTML = allGroupNames.map(name =>
    `<label class="server-check-item">
      <input type="checkbox" value="${name}" /> ${name}
    </label>`
  ).join("");
}

function toggleServerCheckList() {
  const allCb = $("#u-srv-all");
  const list = $("#u-srv-list");
  const roleSelect = $("#u-role");
  const srvGroup = $("#serverAccessGroup");
  const grpGroup = $("#groupAccessGroup");

  if (roleSelect.value === "admin") {
    srvGroup.style.display = "none";
    grpGroup.style.display = "none";
    return;
  }
  srvGroup.style.display = "block";
  grpGroup.style.display = "block";

  if (allCb.checked) {
    list.classList.add("disabled");
    list.querySelectorAll("input[type=checkbox]").forEach(cb => { cb.checked = true; cb.disabled = true; });
  } else {
    list.classList.remove("disabled");
    list.querySelectorAll("input[type=checkbox]").forEach(cb => { cb.disabled = false; });
  }
}

function renderUserList(userList) {
  const wrap = $("#userListWrap");
  if (!wrap) return;
  if (!userList.length) {
    wrap.innerHTML = `<div class="empty-state"><p>No users found.</p></div>`;
    return;
  }
  wrap.innerHTML = userList.map(u => {
    const srvLabel = u.role === "admin"
      ? "All servers"
      : (u.servers && u.servers.includes("*"))
        ? "All servers"
        : (u.servers || []).filter(s => s !== "*").join(", ") || "None";
    const grpTags = (u.groups || []).map(g => `<span class="group-tag">${g}</span>`).join("");
    return `
    <div class="srv-row" data-user="${u.username}">
      <div style="width:32px;height:32px;border-radius:50%;background:var(--accent);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:.8rem;color:#fff;flex-shrink:0">
        ${u.username.charAt(0).toUpperCase()}
      </div>
      <div class="srv-info">
        <div class="srv-name">${u.username}</div>
        <div class="srv-host">${u.role} &middot; Servers: ${srvLabel}${grpTags ? ' &middot; ' + grpTags : ''}</div>
      </div>
      <span class="srv-status ${u.role === 'admin' ? 'connected' : 'disconnected'}">
        ${u.role === "admin" ? "Admin" : "Read Only"}
      </span>
      <div class="srv-actions">
        <button class="btn btn-ghost btn-sm" onclick="editUser('${u.username}')">Edit</button>
        <button class="btn btn-danger btn-sm" onclick="deleteUser('${u.username}')">Remove</button>
      </div>
    </div>`;
  }).join("");
}

function getSelectedServers() {
  if ($("#u-srv-all").checked) return ["*"];
  const boxes = document.querySelectorAll("#u-srv-list input[type=checkbox]:checked");
  return Array.from(boxes).map(cb => cb.value);
}

function getSelectedGroups() {
  const boxes = document.querySelectorAll("#u-grp-list input[type=checkbox]:checked");
  return Array.from(boxes).map(cb => cb.value);
}

async function saveUser() {
  const msgEl = $("#userFormMsg");
  msgEl.className = "form-msg"; msgEl.style.display = "none";

  const username = $("#u-name").value.trim();
  const password = $("#u-pass").value;
  const role = $("#u-role").value;
  const servers = role === "admin" ? ["*"] : getSelectedServers();
  const userGroups = role === "admin" ? [] : getSelectedGroups();

  if (!username) {
    msgEl.textContent = "Username is required.";
    msgEl.className = "form-msg err"; msgEl.style.display = "block";
    return;
  }

  if (role !== "admin" && servers.length === 0 && userGroups.length === 0) {
    msgEl.textContent = "Select at least one server, group, or 'All Servers'.";
    msgEl.className = "form-msg err"; msgEl.style.display = "block";
    return;
  }

  const btn = $("#saveUserBtn");
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner-sm"></span> Saving...`;

  let res;
  if (editUserMode) {
    const original = $("#editUserOriginal").value;
    const body = { role, servers, groups: userGroups };
    if (password) body.password = password;
    res = await api("PUT", `/api/users/${encodeURIComponent(original)}`, body);
  } else {
    if (!password) {
      msgEl.textContent = "Password is required for new users.";
      msgEl.className = "form-msg err"; msgEl.style.display = "block";
      btn.disabled = false; btn.textContent = "Add User";
      return;
    }
    res = await api("POST", "/api/users", { username, password, role, servers, groups: userGroups });
  }

  btn.disabled = false;
  btn.textContent = editUserMode ? "Save Changes" : "Add User";
  if (!res) return;

  msgEl.textContent = res.message || (res.ok ? "Done" : "Error");
  msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
  msgEl.style.display = "block";

  if (res.ok) {
    cancelUserEdit();
    loadUsers();
  }
}

async function editUser(username) {
  editUserMode = true;
  const allUsers = await api("GET", "/api/users");
  const u = allUsers?.find(x => x.username === username);
  if (!u) { editUserMode = false; return; }

  $("#editUserOriginal").value = username;
  $("#u-name").value = username;
  $("#u-name").disabled = true;
  $("#u-pass").value = "";
  $("#u-pass").placeholder = "Leave empty to keep current";
  $("#u-pass").required = false;
  $("#u-role").value = u.role;

  const srvs = u.servers || ["*"];
  const allCb = $("#u-srv-all");
  allCb.checked = srvs.includes("*");
  updateServerCheckList();
  updateGroupCheckList();
  toggleServerCheckList();

  if (!allCb.checked) {
    document.querySelectorAll("#u-srv-list input[type=checkbox]").forEach(cb => {
      cb.checked = srvs.includes(cb.value);
    });
  }

  const uGroups = u.groups || [];
  document.querySelectorAll("#u-grp-list input[type=checkbox]").forEach(cb => {
    cb.checked = uGroups.includes(cb.value);
  });

  $("#userFormTitle").textContent = "Edit User";
  $("#saveUserBtn").textContent = "Save Changes";
  $("#cancelUserEditBtn").style.display = "inline-flex";
  $("#userFormMsg").style.display = "none";
  document.querySelector("#usersView .form-card").scrollIntoView({ behavior: "smooth", block: "center" });
}

function cancelUserEdit() {
  editUserMode = false;
  $("#editUserOriginal").value = "";
  $("#addUserForm").reset();
  $("#u-name").disabled = false;
  $("#u-pass").placeholder = "Enter password";
  $("#u-pass").required = true;
  $("#u-srv-all").checked = true;
  updateServerCheckList();
  updateGroupCheckList();
  toggleServerCheckList();
  $("#userFormTitle").textContent = "\u271A Add New User";
  $("#saveUserBtn").textContent = "Add User";
  $("#cancelUserEditBtn").style.display = "none";
  $("#userFormMsg").style.display = "none";
}

async function deleteUser(username) {
  if (!confirm(`Remove user "${username}"?`)) return;
  const res = await api("DELETE", `/api/users/${encodeURIComponent(username)}`);
  if (res && !res.ok) {
    alert(res.message || "Cannot delete user");
  }
  loadUsers();
}


/* ══════════════════════════════════════════════════════════════
   GROUP MANAGEMENT
   ══════════════════════════════════════════════════════════════ */

async function loadGroups() {
  const [grpList, srvList] = await Promise.all([
    api("GET", "/api/groups"),
    api("GET", "/api/servers"),
  ]);
  if (Array.isArray(srvList)) allServerNames = srvList.map(s => s.name);
  updateGroupServerCheckList();
  if (!grpList || !Array.isArray(grpList)) return;
  renderGroupList(grpList);
}

function updateGroupServerCheckList() {
  const wrap = $("#g-srv-list");
  if (!wrap) return;
  if (!allServerNames.length) {
    wrap.innerHTML = `<div style="font-size:.78rem;color:var(--muted);padding:.3rem">No servers configured yet.</div>`;
    return;
  }
  wrap.innerHTML = allServerNames.map(name =>
    `<label class="server-check-item">
      <input type="checkbox" value="${name}" /> ${name}
    </label>`
  ).join("");
}

function renderGroupList(grpList) {
  const wrap = $("#groupListWrap");
  if (!wrap) return;
  if (!grpList.length) {
    wrap.innerHTML = `<div class="empty-state"><span class="icon">&#128193;</span><p>No groups created yet.<br>Create a group to organize servers by project or environment.</p></div>`;
    return;
  }
  wrap.innerHTML = grpList.map(g => {
    const srvs = (g.servers || []).join(", ") || "No servers";
    return `
    <div class="srv-row" data-group="${g.name}">
      <div style="width:32px;height:32px;border-radius:50%;background:var(--blue);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:.8rem;color:#fff;flex-shrink:0">
        ${g.name.charAt(0).toUpperCase()}
      </div>
      <div class="srv-info">
        <div class="srv-name">${g.name}</div>
        <div class="srv-host">${g.description || 'No description'} &middot; ${srvs}</div>
      </div>
      <span class="srv-status connected" style="background:rgba(116,185,255,.15);color:var(--blue)">${g.servers?.length || 0} server(s)</span>
      <div class="srv-actions">
        <button class="btn btn-ghost btn-sm" onclick="editGroup('${g.name}')">Edit</button>
        <button class="btn btn-danger btn-sm" onclick="deleteGroup('${g.name}')">Remove</button>
      </div>
    </div>`;
  }).join("");
}

async function saveGroup() {
  const msgEl = $("#groupFormMsg");
  msgEl.className = "form-msg"; msgEl.style.display = "none";

  const name = $("#g-name").value.trim();
  const description = $("#g-desc").value.trim();
  const boxes = document.querySelectorAll("#g-srv-list input[type=checkbox]:checked");
  const servers = Array.from(boxes).map(cb => cb.value);

  if (!name) {
    msgEl.textContent = "Group name is required.";
    msgEl.className = "form-msg err"; msgEl.style.display = "block";
    return;
  }

  const btn = $("#saveGroupBtn");
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner-sm"></span> Saving...`;

  let res;
  if (editGroupMode) {
    const original = $("#editGroupOriginal").value;
    res = await api("PUT", `/api/groups/${encodeURIComponent(original)}`, { name, description, servers });
  } else {
    res = await api("POST", "/api/groups", { name, description, servers });
  }

  btn.disabled = false;
  btn.textContent = editGroupMode ? "Save Changes" : "Add Group";
  if (!res) return;

  msgEl.textContent = res.message || (res.ok ? "Done" : "Error");
  msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
  msgEl.style.display = "block";

  if (res.ok) {
    cancelGroupEdit();
    loadGroups();
  }
}

async function editGroup(name) {
  editGroupMode = true;
  const grpList = await api("GET", "/api/groups");
  const g = grpList?.find(x => x.name === name);
  if (!g) { editGroupMode = false; return; }

  $("#editGroupOriginal").value = name;
  $("#g-name").value = g.name;
  $("#g-desc").value = g.description || "";

  updateGroupServerCheckList();
  const srvs = g.servers || [];
  document.querySelectorAll("#g-srv-list input[type=checkbox]").forEach(cb => {
    cb.checked = srvs.includes(cb.value);
  });

  $("#groupFormTitle").textContent = "Edit Group";
  $("#saveGroupBtn").textContent = "Save Changes";
  $("#cancelGroupEditBtn").style.display = "inline-flex";
  $("#groupFormMsg").style.display = "none";
  document.querySelector("#groupsView .form-card").scrollIntoView({ behavior: "smooth", block: "center" });
}

function cancelGroupEdit() {
  editGroupMode = false;
  $("#editGroupOriginal").value = "";
  $("#addGroupForm").reset();
  updateGroupServerCheckList();
  $("#groupFormTitle").textContent = "\u271A Add New Group";
  $("#saveGroupBtn").textContent = "Add Group";
  $("#cancelGroupEditBtn").style.display = "none";
  $("#groupFormMsg").style.display = "none";
}

async function deleteGroup(name) {
  if (!confirm(`Remove group "${name}"? Users assigned to this group will lose the group-based access.`)) return;
  const res = await api("DELETE", `/api/groups/${encodeURIComponent(name)}`);
  if (res && !res.ok) {
    alert(res.message || "Cannot delete group");
  }
  loadGroups();
}


/* ══════════════════════════════════════════════════════════════
   LOG VIEWER (with download, search, filter)
   ══════════════════════════════════════════════════════════════ */

let logWs = null;
let logAutoScroll = true;
let logFilterMode = false;
let logLines = [];

const LOG_PREFS_KEY = "logPrefs";
const LOG_VIEWER_THEME_KEY = "logViewerTheme";
let logPrefs = { wrap: true, timestamps: false, labels: true, compact: false, fontSize: "medium", levelFilter: "all" };

function applyLogViewerTheme(theme) {
  const overlay = $("#logOverlay");
  const btn = $("#logThemeToggle");
  if (!overlay) return;
  const t = theme === "light" ? "light" : "dark";
  overlay.dataset.logTheme = t;
  try { localStorage.setItem(LOG_VIEWER_THEME_KEY, t); } catch (e) {}
  if (btn) btn.textContent = t === "light" ? "Theme: Light" : "Theme: Dark";
}

function initLogViewerTheme() {
  let theme = "dark";
  try {
    const saved = localStorage.getItem(LOG_VIEWER_THEME_KEY);
    if (saved === "light" || saved === "dark") theme = saved;
  } catch (e) {}
  applyLogViewerTheme(theme);
  const btn = $("#logThemeToggle");
  if (btn) {
    btn.addEventListener("click", () => {
      const next = ($("#logOverlay").dataset.logTheme === "light") ? "dark" : "light";
      applyLogViewerTheme(next);
    });
  }
}

function loadLogPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(LOG_PREFS_KEY));
    if (saved) Object.assign(logPrefs, saved);
  } catch(e) {}
}
function saveLogPrefs() {
  localStorage.setItem(LOG_PREFS_KEY, JSON.stringify(logPrefs));
}

function applyLogPrefs() {
  const t = $("#logTerminal");
  if (!t) return;
  t.classList.toggle("no-wrap", !logPrefs.wrap);
  t.classList.toggle("show-ts", logPrefs.timestamps);
  t.classList.toggle("show-labels", logPrefs.levelFilter !== "none");
  t.classList.toggle("compact", logPrefs.compact);
  t.className = t.className.replace(/font-(small|medium|large)/g, "").trim();
  t.classList.add("font-" + logPrefs.fontSize);
  applyLogLevelFilter();
}

function applyLogLevelFilter() {
  const filter = logPrefs.levelFilter || "all";
  const levelMap = { error: "level-error", warn: "level-warn", info: "level-info", debug: "level-debug" };
  for (const span of logLines) {
    if (filter === "all") {
      span.classList.remove("level-hidden");
    } else {
      const target = levelMap[filter];
      if (span.classList.contains(target)) {
        span.classList.remove("level-hidden");
      } else {
        span.classList.add("level-hidden");
      }
    }
  }
}

function initLogSettings() {
  loadLogPrefs();

  const settingsBtn = $("#logSettingsBtn");
  const panel = $("#logSettings");
  settingsBtn.addEventListener("click", () => panel.classList.toggle("open"));

  const syncCheckbox = (id, key) => {
    const cb = $(id);
    cb.checked = logPrefs[key];
    cb.addEventListener("change", () => {
      logPrefs[key] = cb.checked;
      saveLogPrefs();
      applyLogPrefs();
    });
  };
  syncCheckbox("#logOptWrap", "wrap");
  syncCheckbox("#logOptTimestamps", "timestamps");
  syncCheckbox("#logOptCompact", "compact");

  initLogViewerTheme();

  const levelSel = $("#logLevelFilter");
  if (levelSel) {
    levelSel.value = logPrefs.levelFilter || "all";
    levelSel.addEventListener("change", () => {
      logPrefs.levelFilter = levelSel.value;
      saveLogPrefs();
      applyLogPrefs();
    });
  }

  const fontSel = $("#logOptFontSize");
  fontSel.value = logPrefs.fontSize;
  fontSel.addEventListener("change", () => {
    logPrefs.fontSize = fontSel.value;
    saveLogPrefs();
    applyLogPrefs();
  });
}

const LOG_LEVEL_RE = /\b(ERROR|ERR|FATAL|CRITICAL|CRIT|PANIC)\b/i;
const LOG_WARN_RE  = /\b(WARN|WARNING|WRN)\b/i;
const LOG_INFO_RE  = /\b(INFO|INF)\b/i;
const LOG_DEBUG_RE = /\b(DEBUG|DBG|TRACE|VERBOSE)\b/i;

function detectLogLevel(line) {
  if (LOG_LEVEL_RE.test(line)) return "level-error";
  if (LOG_WARN_RE.test(line))  return "level-warn";
  if (LOG_INFO_RE.test(line))  return "level-info";
  if (LOG_DEBUG_RE.test(line)) return "level-debug";
  return "";
}

const LOG_COLORIZE_RE = /\b(ERROR|ERR|FATAL|CRITICAL|CRIT|PANIC|WARN|WARNING|WRN|INFO|INF|DEBUG|DBG|TRACE|VERBOSE)\b/i;
const LOG_LEVEL_TAG_MAP = {
  ERROR:"tag-error", ERR:"tag-error", FATAL:"tag-error", CRITICAL:"tag-error", CRIT:"tag-error", PANIC:"tag-error",
  WARN:"tag-warn", WARNING:"tag-warn", WRN:"tag-warn",
  INFO:"tag-info", INF:"tag-info",
  DEBUG:"tag-debug", DBG:"tag-debug", TRACE:"tag-debug", VERBOSE:"tag-debug"
};
function colorizeLogText(text, parent) {
  const m = text.match(LOG_COLORIZE_RE);
  if (!m) { parent.appendChild(document.createTextNode(text)); return; }
  const idx = m.index;
  if (idx > 0) parent.appendChild(document.createTextNode(text.slice(0, idx)));
  const tag = document.createElement("span");
  tag.className = "log-level-tag " + (LOG_LEVEL_TAG_MAP[m[1].toUpperCase()] || "");
  tag.textContent = m[1];
  parent.appendChild(tag);
  const rest = text.slice(idx + m[1].length);
  if (rest) parent.appendChild(document.createTextNode(rest));
}

const ANSI_STRIP_RE = /\x1b\[[0-9;]*m/g;

function stripAnsiLogLine(s) {
  return s.replace(ANSI_STRIP_RE, "");
}

/** YYYY-MM-DD HH:MM:SS in local time for the log viewer column */
function formatLogDateTime(d) {
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  const h = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const sec = String(d.getSeconds()).padStart(2, "0");
  return `${y}-${mo}-${da} ${h}:${mi}:${sec}`;
}

const TS_RE = /^\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s*/;
const TS_TIME_ONLY_RE = /^\s*(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s/;

function parseTimestamp(line) {
  let m = line.match(TS_RE);
  if (m) {
    try {
      const d = new Date(m[1]);
      if (isNaN(d.getTime())) return null;
      return {
        epoch: d.getTime(),
        formatted: formatLogDateTime(d),
        rest: line.slice(m[0].length),
      };
    } catch (e) { return null; }
  }
  m = line.match(TS_TIME_ONLY_RE);
  if (m) {
    try {
      const today = new Date();
      const d = new Date(
        today.getFullYear() + "-" + String(today.getMonth() + 1).padStart(2, "0") + "-" + String(today.getDate()).padStart(2, "0") + "T" + m[1]
      );
      if (isNaN(d.getTime())) return null;
      return {
        epoch: d.getTime(),
        formatted: formatLogDateTime(d),
        rest: line.slice(m[0].length),
      };
    } catch (e) { return null; }
  }
  return null;
}

function openLogs(containerId, containerName) {
  const overlay = $("#logOverlay");
  const terminal = $("#logTerminal");
  const status = $("#logStatus");

  terminal.innerHTML = "";
  logLines = [];
  $("#logContainerName").textContent = containerName;
  $("#logSearchInput").value = "";
  $("#logMatchCount").textContent = "";
  logFilterMode = false;
  $("#logFilterBtn").textContent = "Filter: OFF";
  clearLogTimeFilter();
  status.innerHTML = `<span class="spinner-sm"></span> Connecting to ${containerName}...`;
  overlay.classList.add("active");
  logAutoScroll = true;
  $("#logAutoScrollBtn").textContent = "Auto-scroll: ON";
  applyLogPrefs();

  if (logWs) { try { logWs.close(); } catch(e){} }

  const proto = location.protocol === "https:" ? "wss" : "ws";
  const server = encodeURIComponent(currentServer);
  const container = encodeURIComponent(containerId);
  logWs = new WebSocket(`${proto}://${location.host}/ws/logs/${server}/${container}`);

  logWs.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === "log_start") {
        status.innerHTML = `<span class="status-dot ok"></span> Streaming live logs...`;
      } else if (msg.type === "log") {
        appendLogData(msg.data);
      } else if (msg.type === "log_end") {
        status.innerHTML = `<span class="status-dot fail"></span> Container stopped or log stream ended.`;
      } else if (msg.type === "log_error") {
        status.innerHTML = `<span class="status-dot fail"></span> Error: ${msg.message}`;
      }
    } catch (err) {
      console.error("Log parse error", err);
    }
  };

  logWs.onerror = () => {
    status.innerHTML = `<span class="status-dot fail"></span> Connection error`;
  };

  logWs.onclose = () => {
    if (overlay.classList.contains("active")) {
      const current = status.textContent;
      if (!current.includes("Error") && !current.includes("stopped")) {
        status.innerHTML = `<span class="status-dot fail"></span> Stream closed`;
      }
    }
  };
}

function appendLogData(data) {
  const terminal = $("#logTerminal");
  const lines = data.split("\n");
  const query = $("#logSearchInput").value.trim();
  let re = null;
  if (query) {
    try { re = new RegExp(query, "i"); } catch(e) { re = null; }
  }

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (i === lines.length - 1 && rawLine === "") continue;

    const span = document.createElement("span");
    span.className = "log-line";

    const lineForParse = stripAnsiLogLine(rawLine);
    const level = detectLogLevel(lineForParse);
    if (level) span.classList.add(level);

    const ts = parseTimestamp(lineForParse);
    const textPart = ts ? ts.rest : lineForParse;
    if (ts) {
      const tsSpan = document.createElement("span");
      tsSpan.className = "log-ts";
      tsSpan.textContent = ts.formatted;
      span.appendChild(tsSpan);
      span.dataset.epoch = ts.epoch;
    }
    colorizeLogText(textPart, span);

    span.dataset.raw = rawLine;
    logLines.push(span);

    if (re) {
      if (re.test(rawLine)) {
        span.classList.add("highlight");
      } else if (logFilterMode) {
        span.classList.add("hidden");
      }
    }

    if (logTimeFrom || logTimeTo) {
      const ep = span.dataset.epoch ? Number(span.dataset.epoch) : null;
      let vis = ep !== null;
      if (vis && logTimeFrom && ep < logTimeFrom) vis = false;
      if (vis && logTimeTo && ep > logTimeTo) vis = false;
      if (!vis) span.classList.add("time-hidden");
    }

    terminal.appendChild(span);
  }

  if (logAutoScroll) terminal.scrollTop = terminal.scrollHeight;
}

function applyLogSearch() {
  const query = $("#logSearchInput").value.trim();
  let matchCount = 0;
  let re = null;
  if (query) {
    try { re = new RegExp(query, "i"); } catch(e) { re = null; }
  }

  for (const span of logLines) {
    span.classList.remove("highlight", "hidden");
    const text = span.dataset.raw || span.textContent;
    if (re) {
      if (re.test(text)) {
        span.classList.add("highlight");
        matchCount++;
      } else if (logFilterMode) {
        span.classList.add("hidden");
      }
    }
  }

  const countEl = $("#logMatchCount");
  if (countEl) countEl.textContent = query ? `${matchCount} match${matchCount !== 1 ? 'es' : ''}` : "";
}

function toggleLogFilter() {
  logFilterMode = !logFilterMode;
  const btn = $("#logFilterBtn");
  if (btn) btn.textContent = "Filter: " + (logFilterMode ? "ON" : "OFF");
  applyLogSearch();
}

/* ── Date/Time Filter ──────────────────────────────────── */
let logTimeFrom = null;
let logTimeTo = null;

function initLogTimeFilter() {
  const toggleBtn = $("#logTimeFilterToggle");
  const panel = $("#logTimeFilter");
  if (!toggleBtn || !panel) return;

  toggleBtn.addEventListener("click", () => panel.classList.toggle("open"));
  $("#logTimeApplyBtn").addEventListener("click", applyLogTimeFilter);
  $("#logTimeClearBtn").addEventListener("click", clearLogTimeFilter);
}

function applyLogTimeFilter() {
  const fromVal = $("#logTimeFrom").value;
  const toVal = $("#logTimeTo").value;
  logTimeFrom = fromVal ? new Date(fromVal).getTime() : null;
  logTimeTo = toVal ? new Date(toVal).getTime() : null;

  let shown = 0, total = 0;
  for (const span of logLines) {
    total++;
    const epoch = span.dataset.epoch ? Number(span.dataset.epoch) : null;
    if (epoch === null) {
      if (logTimeFrom || logTimeTo) { span.classList.add("time-hidden"); }
      else { span.classList.remove("time-hidden"); shown++; }
      continue;
    }
    let visible = true;
    if (logTimeFrom && epoch < logTimeFrom) visible = false;
    if (logTimeTo && epoch > logTimeTo) visible = false;
    span.classList.toggle("time-hidden", !visible);
    if (visible) shown++;
  }

  const countEl = $("#logTimeMatchCount");
  if (countEl) {
    if (logTimeFrom || logTimeTo) {
      countEl.textContent = `${shown} of ${total} lines`;
    } else {
      countEl.textContent = "";
    }
  }

  const toggleBtn = $("#logTimeFilterToggle");
  if (toggleBtn) {
    toggleBtn.textContent = (logTimeFrom || logTimeTo) ? "\u{1F553} Time Filter: ON" : "\u{1F553} Time Filter";
  }
}

function clearLogTimeFilter() {
  $("#logTimeFrom").value = "";
  $("#logTimeTo").value = "";
  logTimeFrom = null;
  logTimeTo = null;
  for (const span of logLines) span.classList.remove("time-hidden");
  const countEl = $("#logTimeMatchCount");
  if (countEl) countEl.textContent = "";
  const toggleBtn = $("#logTimeFilterToggle");
  if (toggleBtn) toggleBtn.textContent = "\u{1F553} Time Filter";
}

function downloadLogs() {
  if (!logLines.length) return;
  const text = logLines.map(s => s.dataset.raw || s.textContent).join("\n");
  const containerName = ($("#logContainerName")?.textContent || "container").replace(/[^a-zA-Z0-9_-]/g, "_");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `${containerName}_${timestamp}.log`;

  try {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 100);
  } catch(e) {
    console.error("Download failed:", e);
  }
}

function closeLogs() {
  $("#logOverlay").classList.remove("active");
  if (logWs) {
    try { logWs.send("stop"); } catch(e) {}
    try { logWs.close(); } catch(e) {}
    logWs = null;
  }
  logLines = [];
}

function toggleAutoScroll() {
  logAutoScroll = !logAutoScroll;
  $("#logAutoScrollBtn").textContent = "Auto-scroll: " + (logAutoScroll ? "ON" : "OFF");
  if (logAutoScroll) {
    $("#logTerminal").scrollTop = $("#logTerminal").scrollHeight;
  }
}


/* ══════════════════════════════════════════════════════════════
   ALERTS SYSTEM
   ══════════════════════════════════════════════════════════════ */

const METRIC_LABELS = {
  cpu_usage: "CPU Usage (%)",
  memory_usage: "Memory Usage (%)",
  disk_usage: "Disk Usage – max (%)",
  swap_usage: "Swap Usage (%)",
  load_1: "Load Average (1m)",
};
const COND_LABELS = { gt: ">", gte: "\u2265", lt: "<", lte: "\u2264", eq: "=" };

function timeAgo(isoStr) {
  if (!isoStr) return "";
  const secs = Math.floor((Date.now() - new Date(isoStr).getTime()) / 1000);
  if (secs < 60) return "just now";
  if (secs < 3600) return Math.floor(secs / 60) + "m ago";
  if (secs < 86400) return Math.floor(secs / 3600) + "h ago";
  return Math.floor(secs / 86400) + "d ago";
}

/* ── Bell & Dropdown ──────────────────────────────────────── */

function initAlertBell() {
  const bell = $("#alertBellBtn");
  const dropdown = $("#alertDropdown");

  bell.addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown.classList.toggle("open");
  });

  document.addEventListener("click", () => dropdown.classList.remove("open"));
  dropdown.addEventListener("click", (e) => e.stopPropagation());

  $("#viewAllAlertsBtn").addEventListener("click", () => {
    dropdown.classList.remove("open");
    userOnSetup = true;
    loadAlerts();
    showView("alertsView");
  });
}

function updateAlertBadge(count) {
  const badge = $("#alertBadge");
  if (!badge) return;
  if (count > 0) {
    badge.textContent = count > 99 ? "99+" : count;
    badge.style.display = "flex";
  } else {
    badge.style.display = "none";
  }
}

function updateAlertDropdown() {
  const wrap = $("#alertDropdownList");
  if (!wrap) return;
  if (!activeAlerts.length) {
    wrap.innerHTML = `<div class="alert-empty">\u2705 No active alerts</div>`;
    return;
  }
  wrap.innerHTML = activeAlerts.slice(0, 10).map(evt => {
    const icon = evt.severity === "critical" ? "\uD83D\uDD34" : "\uD83D\uDFE1";
    return `
    <div class="alert-dropdown-item">
      <div class="alert-sev ${evt.severity}"></div>
      <div class="alert-info">
        <div class="title">${evt.rule_name}</div>
        <div class="msg">${evt.message}</div>
        <div class="time">${evt.server} \u00b7 ${timeAgo(evt.fired_at)}</div>
      </div>
    </div>`;
  }).join("");
}

/* ── Toast Notifications ─────────────────────────────────── */

function showAlertToast(event) {
  const container = $("#toastContainer");
  if (!container) return;
  const toast = document.createElement("div");
  toast.className = `toast toast-${event.severity}`;
  const icon = event.severity === "critical" ? "\uD83D\uDD34" : "\u26A0\uFE0F";
  toast.innerHTML = `
    <div class="toast-icon">${icon}</div>
    <div class="toast-content">
      <div class="toast-title">${event.rule_name}</div>
      <div class="toast-msg">${event.message}</div>
    </div>
    <button class="toast-close" onclick="this.parentElement.remove()">\u2715</button>
  `;
  container.appendChild(toast);
  requestAnimationFrame(() => requestAnimationFrame(() => toast.classList.add("show")));
  setTimeout(() => {
    toast.classList.remove("show");
    setTimeout(() => toast.remove(), 350);
  }, 6000);
}

/* ── Alerts View (Full Page) ─────────────────────────────── */

async function loadAlerts() {
  const [rules, active, history, srvList] = await Promise.all([
    api("GET", "/api/alerts/rules"),
    api("GET", "/api/alerts/active"),
    api("GET", "/api/alerts/history"),
    api("GET", "/api/servers"),
  ]);
  if (Array.isArray(srvList)) allServerNames = srvList.map(s => s.name);
  updateAlertServerSelect();

  renderActiveAlertsPanel(Array.isArray(active) ? active : []);
  renderAlertRules(Array.isArray(rules) ? rules : []);
  renderAlertHistory(Array.isArray(history) ? history : []);

  const isAdmin = currentRole === "admin";
  const rulesSection = $("#alertRulesSection");
  if (rulesSection) rulesSection.style.display = isAdmin ? "block" : "none";
  const emailSection = $("#emailConfigSection");
  if (emailSection) emailSection.style.display = isAdmin ? "block" : "none";

  if (isAdmin) loadEmailConfig();
}

function updateAlertServerSelect() {
  const sel = $("#ar-server");
  if (!sel) return;
  let html = `<option value="*">All Servers</option>`;
  for (const name of allServerNames) {
    html += `<option value="${name}">${name}</option>`;
  }
  sel.innerHTML = html;
}

function renderActiveAlertsPanel(alerts) {
  const wrap = $("#activeAlertsList");
  const countBadge = $("#activeAlertCount");
  if (!wrap) return;
  if (countBadge) countBadge.textContent = alerts.length || "";

  if (!alerts.length) {
    wrap.innerHTML = `<div class="alert-empty">\u2705 No active alerts \u2014 all clear!</div>`;
    return;
  }
  wrap.innerHTML = alerts.map(evt => {
    const icon = evt.severity === "critical" ? "\uD83D\uDD34" : "\uD83D\uDFE1";
    const time = new Date(evt.fired_at).toLocaleString();
    const ackBtn = currentRole === "admin"
      ? `<button class="btn btn-ghost btn-sm" onclick="acknowledgeAlert('${evt.id}')">Acknowledge</button>`
      : "";
    return `
    <div class="alert-card sev-${evt.severity}">
      <div class="alert-card-icon">${icon}</div>
      <div class="alert-card-body">
        <div class="title">${evt.rule_name}</div>
        <div class="msg">${evt.message}</div>
        <div class="meta">${evt.server} \u00b7 ${time}</div>
      </div>
      <div class="alert-card-actions">${ackBtn}</div>
    </div>`;
  }).join("");
}

async function acknowledgeAlert(eventId) {
  const res = await api("POST", `/api/alerts/${encodeURIComponent(eventId)}/acknowledge`);
  if (res && res.ok) loadAlerts();
}

function renderAlertHistory(history) {
  const wrap = $("#alertHistoryList");
  if (!wrap) return;
  if (!history.length) {
    wrap.innerHTML = `<div class="alert-empty">No alert history yet.</div>`;
    return;
  }
  wrap.innerHTML = history.slice(0, 50).map(evt => {
    const icon = evt.severity === "critical" ? "\uD83D\uDD34" : "\uD83D\uDFE1";
    const resolved = evt.resolved
      ? `<span style="color:var(--green)">\u2713 Resolved${evt.resolved_at ? " " + timeAgo(evt.resolved_at) : ""}</span>`
      : `<span style="color:var(--red)">\u25CF Active</span>`;
    const time = new Date(evt.fired_at).toLocaleString();
    return `
    <div class="alert-card sev-${evt.severity}" style="opacity:${evt.resolved ? '.55' : '1'}">
      <div class="alert-card-icon">${icon}</div>
      <div class="alert-card-body">
        <div class="title">${evt.rule_name}</div>
        <div class="msg">${evt.message}</div>
        <div class="meta">${time} \u00b7 ${resolved}</div>
      </div>
    </div>`;
  }).join("");
}

/* ── Alert Rules CRUD ────────────────────────────────────── */

function renderAlertRules(rules) {
  const wrap = $("#alertRulesList");
  if (!wrap) return;
  if (!rules.length) {
    wrap.innerHTML = `<div class="alert-empty">No alert rules configured yet. Add one below.</div>`;
    return;
  }
  wrap.innerHTML = rules.map(r => {
    const sym = COND_LABELS[r.condition] || r.condition;
    const metricLabel = METRIC_LABELS[r.metric] || r.metric;
    const unit = r.metric === "load_1" ? "" : "%";
    const srvLabel = r.server === "*" ? "All servers" : r.server;
    const sevBadge = r.severity === "critical"
      ? `<span class="badge badge-red">${r.severity}</span>`
      : `<span class="badge badge-orange">${r.severity}</span>`;
    const enabledBadge = r.enabled
      ? `<span class="badge badge-green">enabled</span>`
      : `<span class="badge" style="background:var(--border);color:var(--muted)">disabled</span>`;
    return `
    <div class="rule-card${r.enabled ? '' : ' disabled'}">
      <div class="rule-info">
        <div class="rule-name">${r.name} ${sevBadge} ${enabledBadge}</div>
        <div class="rule-desc">${metricLabel} ${sym} ${r.threshold}${unit} \u00b7 ${srvLabel} \u00b7 Cooldown: ${r.cooldown_minutes}m${r.webhook_url ? ' \u00b7 Webhook \u2713' : ''}${r.email_recipients ? ' \u00b7 Email \u2709' : ''}</div>
      </div>
      <div class="rule-actions">
        <button class="btn btn-ghost btn-sm" onclick="toggleAlertRule('${r.id}')">${r.enabled ? 'Disable' : 'Enable'}</button>
        <button class="btn btn-ghost btn-sm" onclick="editAlertRule('${r.id}')">Edit</button>
        <button class="btn btn-danger btn-sm" onclick="deleteAlertRule('${r.id}')">Remove</button>
      </div>
    </div>`;
  }).join("");
}

async function saveAlertRule() {
  const msgEl = $("#alertRuleFormMsg");
  msgEl.className = "form-msg"; msgEl.style.display = "none";

  const name = $("#ar-name").value.trim();
  const server = $("#ar-server").value;
  const metric = $("#ar-metric").value;
  const condition = $("#ar-condition").value;
  const threshold = parseFloat($("#ar-threshold").value);
  const severity = $("#ar-severity").value;
  const cooldown_minutes = parseInt($("#ar-cooldown").value) || 15;
  const webhook_url = $("#ar-webhook").value.trim();
  const email_recipients = $("#ar-email").value.trim();

  if (!name || isNaN(threshold)) {
    msgEl.textContent = "Name and threshold are required.";
    msgEl.className = "form-msg err"; msgEl.style.display = "block";
    return;
  }

  const btn = $("#saveAlertRuleBtn");
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner-sm"></span> Saving...`;

  const body = { name, server, metric, condition, threshold, severity, cooldown_minutes, webhook_url, email_recipients };
  let res;
  if (editAlertRuleMode) {
    const ruleId = $("#editAlertRuleId").value;
    res = await api("PUT", `/api/alerts/rules/${encodeURIComponent(ruleId)}`, body);
  } else {
    res = await api("POST", "/api/alerts/rules", body);
  }

  btn.disabled = false;
  btn.textContent = editAlertRuleMode ? "Save Changes" : "Add Rule";
  if (!res) return;

  msgEl.textContent = res.message || (res.ok ? "Done" : "Error");
  msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
  msgEl.style.display = "block";

  if (res.ok) {
    cancelAlertRuleEdit();
    loadAlerts();
  }
}

async function editAlertRule(ruleId) {
  editAlertRuleMode = true;
  const rules = await api("GET", "/api/alerts/rules");
  const r = rules?.find(x => x.id === ruleId);
  if (!r) { editAlertRuleMode = false; return; }

  $("#editAlertRuleId").value = ruleId;
  $("#ar-name").value = r.name;
  $("#ar-server").value = r.server;
  $("#ar-metric").value = r.metric;
  $("#ar-condition").value = r.condition;
  $("#ar-threshold").value = r.threshold;
  $("#ar-severity").value = r.severity;
  $("#ar-cooldown").value = r.cooldown_minutes;
  $("#ar-webhook").value = r.webhook_url || "";
  $("#ar-email").value = r.email_recipients || "";

  $("#alertRuleFormTitle").textContent = "Edit Alert Rule";
  $("#saveAlertRuleBtn").textContent = "Save Changes";
  $("#cancelAlertRuleBtn").style.display = "inline-flex";
  $("#alertRuleFormMsg").style.display = "none";
  document.querySelector("#alertRulesSection .form-card").scrollIntoView({ behavior: "smooth", block: "center" });
}

function cancelAlertRuleEdit() {
  editAlertRuleMode = false;
  $("#editAlertRuleId").value = "";
  $("#addAlertRuleForm").reset();
  $("#ar-cooldown").value = "15";
  $("#alertRuleFormTitle").textContent = "\u271A Add Alert Rule";
  $("#saveAlertRuleBtn").textContent = "Add Rule";
  $("#cancelAlertRuleBtn").style.display = "none";
  $("#alertRuleFormMsg").style.display = "none";
}

async function toggleAlertRule(ruleId) {
  await api("POST", `/api/alerts/rules/${encodeURIComponent(ruleId)}/toggle`);
  loadAlerts();
}

async function deleteAlertRule(ruleId) {
  if (!confirm("Remove this alert rule?")) return;
  await api("DELETE", `/api/alerts/rules/${encodeURIComponent(ruleId)}`);
  loadAlerts();
}


/* ── Email Config ────────────────────────────────────────── */

async function loadEmailConfig() {
  const cfg = await api("GET", "/api/alerts/email/config");
  if (!cfg) return;
  $("#em-host").value = cfg.smtp_host || "";
  $("#em-port").value = cfg.smtp_port || 587;
  $("#em-user").value = cfg.smtp_user || "";
  $("#em-pass").value = cfg.smtp_password || "";
  $("#em-from").value = cfg.from_address || "";
  $("#em-enabled").checked = !!cfg.enabled;

  const sec = $("#em-security");
  if (cfg.use_ssl) sec.value = "ssl";
  else if (cfg.use_tls) sec.value = "tls";
  else sec.value = "none";
}

async function saveEmailConfig() {
  const msgEl = $("#emailConfigMsg");
  msgEl.className = "form-msg"; msgEl.style.display = "none";

  const sec = $("#em-security").value;
  const body = {
    smtp_host: $("#em-host").value.trim(),
    smtp_port: parseInt($("#em-port").value) || 587,
    smtp_user: $("#em-user").value.trim(),
    smtp_password: $("#em-pass").value,
    from_address: $("#em-from").value.trim(),
    use_tls: sec === "tls",
    use_ssl: sec === "ssl",
    enabled: $("#em-enabled").checked,
  };

  const btn = $("#saveEmailBtn");
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner-sm"></span> Saving...`;

  const res = await api("PUT", "/api/alerts/email/config", body);

  btn.disabled = false;
  btn.textContent = "Save Email Settings";
  if (!res) return;

  msgEl.textContent = res.message || (res.ok ? "Saved" : "Error");
  msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
  msgEl.style.display = "block";
}

/* ══════════════════════════════════════════════════════════════
   KUBERNETES MONITORING
   ══════════════════════════════════════════════════════════════ */

let k8sData = null;

function initK8sTabs() {
  document.querySelectorAll(".k8s-tab").forEach(tab => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".k8s-tab").forEach(t => t.classList.remove("active"));
      document.querySelectorAll(".k8s-panel").forEach(p => p.classList.remove("active"));
      tab.classList.add("active");
      const panel = document.getElementById(tab.dataset.tab);
      if (panel) panel.classList.add("active");
    });
  });

  const nsFilter = $("#k8sNsFilter");
  const statusFilter = $("#k8sStatusFilter");
  const podSearch = $("#k8sPodSearch");
  if (nsFilter) nsFilter.addEventListener("change", () => renderK8sPods(k8sData));
  if (statusFilter) statusFilter.addEventListener("change", () => renderK8sPods(k8sData));
  if (podSearch) podSearch.addEventListener("input", () => renderK8sPods(k8sData));
}

function renderKubernetes(k8s) {
  const section = $("#k8sSection");
  const wrapper = $("#k8sSshSection");
  if (!section) return;

  if (!k8s || !k8s.available) {
    if (wrapper) wrapper.style.display = "none";
    return;
  }

  if (wrapper) wrapper.style.display = "block";
  section.style.display = "block";
  k8sData = k8s;

  $("#k8sNodeCount").textContent = `${k8s.node_ready || 0}/${k8s.node_count || 0} nodes`;
  $("#k8sPodCount").textContent = `${k8s.pod_count || 0} pods`;

  renderK8sOverview(k8s);
  renderK8sNodes(k8s);
  renderK8sPods(k8s);
  renderK8sDeployments(k8s);
  renderK8sServices(k8s);
  renderK8sEvents(k8s);

  updateK8sNsFilter(k8s);
}

function renderK8sOverview(k8s) {
  $("#k8sOverNodes").textContent = `${k8s.node_ready || 0} / ${k8s.node_count || 0}`;
  $("#k8sOverPods").textContent = k8s.pod_count || 0;
  $("#k8sOverDeploys").textContent = k8s.deployment_count || 0;
  $("#k8sOverSvcs").textContent = k8s.service_count || 0;
  $("#k8sOverNs").textContent = k8s.namespace_count || 0;

  const summary = k8s.pod_status_summary || {};
  const total = k8s.pod_count || 1;
  const bar = $("#k8sPodStatusSummary");
  if (!bar) return;

  const statusColors = {
    Running: "var(--green)", Succeeded: "var(--blue)", Pending: "var(--orange)",
    Failed: "var(--red)", CrashLoopBackOff: "var(--red)", Unknown: "var(--muted)",
    ContainerCreating: "var(--orange)", Terminating: "var(--muted)",
    Completed: "var(--blue)", Error: "var(--red)", ImagePullBackOff: "var(--red)",
    ErrImagePull: "var(--red)", Init: "var(--orange)", OOMKilled: "var(--red)",
  };

  let barHtml = '<div class="k8s-status-bar-inner">';
  for (const [status, count] of Object.entries(summary).sort((a, b) => b[1] - a[1])) {
    const pct = (count / total * 100).toFixed(1);
    const color = statusColors[status] || "var(--muted)";
    if (parseFloat(pct) > 0) {
      barHtml += `<div class="k8s-status-segment" style="width:${pct}%;background:${color}" title="${status}: ${count}"></div>`;
    }
  }
  barHtml += '</div><div class="k8s-status-legend">';
  for (const [status, count] of Object.entries(summary).sort((a, b) => b[1] - a[1])) {
    const color = statusColors[status] || "var(--muted)";
    barHtml += `<span class="k8s-legend-item"><span class="k8s-legend-dot" style="background:${color}"></span>${status}: ${count}</span>`;
  }
  barHtml += '</div>';
  bar.innerHTML = barHtml;
}

function renderK8sNodes(k8s) {
  const wrap = $("#k8sNodesContent");
  if (!wrap) return;
  const nodes = k8s.nodes || [];
  if (!nodes.length) { wrap.innerHTML = '<div class="placeholder">No nodes found</div>'; return; }

  let html = `<table class="tbl"><thead><tr>
    <th>Name</th><th>Status</th><th>Roles</th><th>Version</th>
    <th>CPU</th><th>Memory</th><th>Pods Cap</th><th>Age</th>
  </tr></thead><tbody>`;
  for (const n of nodes) {
    const statusCls = n.status === "Ready" ? "k8s-ready" : "k8s-notready";
    const cpuInfo = n.cpu_pct ? `${n.cpu_usage} (${n.cpu_pct}%)` : n.cpu_capacity;
    const memInfo = n.mem_pct ? `${n.mem_usage} (${n.mem_pct}%)` : fmtBytes(n.mem_capacity_bytes);
    html += `<tr>
      <td><strong>${n.name}</strong></td>
      <td><span class="k8s-status-badge ${statusCls}">${n.status}</span></td>
      <td>${n.roles.join(", ")}</td>
      <td>${n.version}</td>
      <td>${cpuInfo}</td>
      <td>${memInfo}</td>
      <td>${n.pods_capacity}</td>
      <td>${n.age}</td>
    </tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";
}

function updateK8sNsFilter(k8s) {
  const sel = $("#k8sNsFilter");
  if (!sel) return;
  const current = sel.value;
  const nsList = k8s.namespaces || [];
  let html = '<option value="">All Namespaces</option>';
  for (const ns of nsList) {
    html += `<option value="${ns}" ${ns === current ? 'selected' : ''}>${ns}</option>`;
  }
  sel.innerHTML = html;
}

function renderK8sPods(k8s) {
  if (!k8s) return;
  const wrap = $("#k8sPodsContent");
  if (!wrap) return;
  let pods = k8s.pods || [];

  const nsFilter = $("#k8sNsFilter")?.value || "";
  const statusFilter = $("#k8sStatusFilter")?.value || "";
  const search = ($("#k8sPodSearch")?.value || "").toLowerCase().trim();

  if (nsFilter) pods = pods.filter(p => p.namespace === nsFilter);
  if (statusFilter) pods = pods.filter(p => p.status === statusFilter);
  if (search) pods = pods.filter(p =>
    p.name.toLowerCase().includes(search) ||
    p.namespace.toLowerCase().includes(search) ||
    p.node.toLowerCase().includes(search)
  );

  if (!pods.length) { wrap.innerHTML = '<div class="placeholder">No pods match filters</div>'; return; }

  const statusColors = {
    Running: "k8s-running", Succeeded: "k8s-succeeded", Pending: "k8s-pending",
    Failed: "k8s-failed", CrashLoopBackOff: "k8s-failed", Unknown: "k8s-unknown",
    Completed: "k8s-succeeded", Error: "k8s-failed", ContainerCreating: "k8s-pending",
    ImagePullBackOff: "k8s-failed", ErrImagePull: "k8s-failed", OOMKilled: "k8s-failed",
  };

  let html = `<table class="tbl"><thead><tr>
    <th>Pod</th><th>Namespace</th><th>Status</th><th>Ready</th>
    <th>Restarts</th><th>CPU</th><th>Memory</th><th>Node</th><th>Age</th><th></th>
  </tr></thead><tbody>`;
  for (const p of pods) {
    const cls = statusColors[p.status] || "k8s-unknown";
    const restartWarn = p.restarts > 5 ? ' style="color:var(--red);font-weight:600"' : '';
    const containerName = p.containers?.[0]?.name || "";
    html += `<tr>
      <td title="${p.name}"><strong>${p.name.length > 45 ? p.name.slice(0, 42) + '...' : p.name}</strong></td>
      <td><span class="k8s-ns-tag">${p.namespace}</span></td>
      <td><span class="k8s-status-badge ${cls}">${p.status}</span></td>
      <td>${p.ready}</td>
      <td${restartWarn}>${p.restarts}</td>
      <td>${p.cpu_usage || '—'}</td>
      <td>${p.mem_usage || '—'}</td>
      <td>${p.node || '—'}</td>
      <td>${p.age}</td>
      <td><button class="btn btn-ghost btn-sm" onclick="openK8sLogs('${p.namespace}','${p.name}','${containerName}')">&#128220; Logs</button></td>
    </tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";
}

function renderK8sDeployments(k8s) {
  const wrap = $("#k8sDeploymentsContent");
  if (!wrap) return;
  const deps = k8s.deployments || [];
  if (!deps.length) { wrap.innerHTML = '<div class="placeholder">No deployments found</div>'; return; }

  let html = `<table class="tbl"><thead><tr>
    <th>Name</th><th>Namespace</th><th>Ready</th><th>Up-to-date</th>
    <th>Available</th><th>Strategy</th><th>Images</th><th>Age</th>
  </tr></thead><tbody>`;
  for (const d of deps) {
    const readyOk = d.ready === d.replicas;
    const readyCls = readyOk ? 'color:var(--green)' : 'color:var(--orange)';
    html += `<tr>
      <td><strong>${d.name}</strong></td>
      <td><span class="k8s-ns-tag">${d.namespace}</span></td>
      <td style="${readyCls};font-weight:600">${d.ready}/${d.replicas}</td>
      <td>${d.updated}</td>
      <td>${d.available}</td>
      <td>${d.strategy}</td>
      <td title="${d.images.join(', ')}">${d.images.map(i => i.split('/').pop()).join(', ')}</td>
      <td>${d.age}</td>
    </tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";
}

function renderK8sServices(k8s) {
  const wrap = $("#k8sServicesContent");
  if (!wrap) return;
  const svcs = k8s.services || [];
  if (!svcs.length) { wrap.innerHTML = '<div class="placeholder">No services found</div>'; return; }

  let html = `<table class="tbl"><thead><tr>
    <th>Name</th><th>Namespace</th><th>Type</th><th>Cluster IP</th>
    <th>External IP</th><th>Ports</th><th>Age</th>
  </tr></thead><tbody>`;
  for (const s of svcs) {
    html += `<tr>
      <td><strong>${s.name}</strong></td>
      <td><span class="k8s-ns-tag">${s.namespace}</span></td>
      <td><span class="k8s-type-badge">${s.type}</span></td>
      <td>${s.cluster_ip || '—'}</td>
      <td>${s.external_ip || '—'}</td>
      <td style="font-size:.74rem">${s.ports || '—'}</td>
      <td>${s.age}</td>
    </tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";
}

function renderK8sEvents(k8s) {
  const wrap = $("#k8sEventsContent");
  if (!wrap) return;
  const events = k8s.events || [];
  if (!events.length) { wrap.innerHTML = '<div class="placeholder">No recent events</div>'; return; }

  wrap.innerHTML = events.map(e => {
    const typeCls = e.type === "Warning" ? "k8s-event-warn" : "k8s-event-normal";
    const icon = e.type === "Warning" ? "\u26A0\uFE0F" : "\u2139\uFE0F";
    return `<div class="k8s-event-card ${typeCls}">
      <div class="k8s-event-icon">${icon}</div>
      <div class="k8s-event-body">
        <div class="k8s-event-header">
          <span class="k8s-event-reason">${e.reason}</span>
          <span class="k8s-ns-tag" style="font-size:.65rem">${e.namespace}</span>
          <span class="k8s-event-object">${e.object}</span>
          ${e.count > 1 ? `<span class="k8s-event-count">x${e.count}</span>` : ''}
        </div>
        <div class="k8s-event-msg">${e.message}</div>
        <div class="k8s-event-time">${e.age ? e.age + ' ago' : ''}</div>
      </div>
    </div>`;
  }).join("");
}


/* ── K8s Pod Logs ────────────────────────────────────────── */

function openK8sLogs(namespace, pod, container) {
  const overlay = $("#logOverlay");
  const terminal = $("#logTerminal");
  const status = $("#logStatus");

  terminal.innerHTML = "";
  logLines = [];
  $("#logContainerName").textContent = `${namespace}/${pod}`;
  $("#logSearchInput").value = "";
  $("#logMatchCount").textContent = "";
  logFilterMode = false;
  $("#logFilterBtn").textContent = "Filter: OFF";
  clearLogTimeFilter();
  status.innerHTML = `<span class="spinner-sm"></span> Connecting to ${namespace}/${pod}...`;
  overlay.classList.add("active");
  logAutoScroll = true;
  $("#logAutoScrollBtn").textContent = "Auto-scroll: ON";
  applyLogPrefs();

  if (logWs) { try { logWs.close(); } catch(e){} }

  const proto = location.protocol === "https:" ? "wss" : "ws";
  const server = encodeURIComponent(currentServer);
  const nsEnc = encodeURIComponent(namespace);
  const podEnc = encodeURIComponent(pod);
  let url = `${proto}://${location.host}/ws/k8s-logs/${server}/${nsEnc}/${podEnc}`;
  if (container) url += `?container=${encodeURIComponent(container)}`;
  logWs = new WebSocket(url);

  logWs.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === "log_start") {
        status.innerHTML = `<span class="status-dot ok"></span> Streaming K8s pod logs...`;
      } else if (msg.type === "log") {
        appendLogData(msg.data);
      } else if (msg.type === "log_end") {
        status.innerHTML = `<span class="status-dot fail"></span> Pod stopped or log stream ended.`;
      } else if (msg.type === "log_error") {
        status.innerHTML = `<span class="status-dot fail"></span> Error: ${msg.message}`;
      }
    } catch (err) {
      console.error("K8s log parse error", err);
    }
  };

  logWs.onerror = () => {
    status.innerHTML = `<span class="status-dot fail"></span> Connection error`;
  };

  logWs.onclose = () => {
    if (overlay.classList.contains("active")) {
      const current = status.textContent;
      if (!current.includes("Error") && !current.includes("stopped")) {
        status.innerHTML = `<span class="status-dot fail"></span> Stream closed`;
      }
    }
  };
}


/* ══════════════════════════════════════════════════════════════
   KUBERNETES CLUSTER MANAGEMENT (Direct API)
   ══════════════════════════════════════════════════════════════ */

let k8sClusters = [];
let k8sAllData = {};
let currentK8sCluster = null;
let editK8sMode = false;

const PROVIDER_LABELS = { aks: "AKS", eks: "EKS", gke: "GKE", "on-prem": "On-Prem" };
const PROVIDER_COLORS = { aks: "#0078d4", eks: "#ff9900", gke: "#4285f4", "on-prem": "#00cec9" };

async function loadK8sClusters() {
  const cls = await api("GET", "/api/k8s/clusters");
  if (Array.isArray(cls)) {
    k8sClusters = cls;
    renderK8sClusterList(cls);
    updateK8sClusterSelect();
    const connected = cls.filter(c => c.connected);
    const dash = $("#k8sDashWrap");
    if (connected.length) {
      dash.style.display = "block";
      if (!currentK8sCluster || !connected.find(c => c.name === currentK8sCluster)) {
        currentK8sCluster = connected[0].name;
      }
      $("#k8sClusterSelect").value = currentK8sCluster;
      const stats = await api("GET", `/api/k8s/stats/${encodeURIComponent(currentK8sCluster)}`);
      if (stats && !stats.error) {
        k8sAllData[currentK8sCluster] = stats;
        renderK8sApiDash(stats);
      }
    } else {
      dash.style.display = "none";
    }
  }
  if (currentRole !== "admin") {
    const formWrap = $("#k8sFormWrap");
    if (formWrap) formWrap.style.display = "none";
  }
}

function renderK8sClusterList(cls) {
  const wrap = $("#k8sClusterListWrap");
  if (!wrap) return;
  if (!cls.length) {
    wrap.innerHTML = `<div class="empty-state"><span class="icon">&#9784;</span><p>No Kubernetes clusters configured yet.<br>Add your first cluster below.</p></div>`;
    return;
  }
  const isAdmin = currentRole === "admin";
  wrap.innerHTML = cls.map(c => {
    const pLabel = PROVIDER_LABELS[c.provider] || PROVIDER_LABELS["on-prem"];
    const pColor = PROVIDER_COLORS[c.provider] || PROVIDER_COLORS["on-prem"];
    return `
    <div class="srv-row" data-cluster="${c.name}">
      <span class="status-dot ${c.connected ? 'ok' : 'fail'}"></span>
      <div class="srv-info">
        <div class="srv-name">${c.name}</div>
        <div class="srv-host"><span style="color:${pColor};font-weight:600">${pLabel}</span> &middot; ${c.connection_type}${c.api_server ? ' &middot; ' + c.api_server : ''}</div>
      </div>
      <span class="srv-status ${c.connected ? 'connected' : 'disconnected'}">
        ${c.connected ? 'Connected' : 'Disconnected'}
      </span>
      ${isAdmin ? `<div class="srv-actions">
        ${c.connected
          ? `<button class="btn btn-ghost btn-sm" onclick="viewK8sCluster('${c.name}')">Dashboard</button>
             <button class="btn btn-ghost btn-sm" onclick="disconnectK8sCluster('${c.name}')">Disconnect</button>`
          : `<button class="btn btn-success btn-sm" onclick="connectK8sCluster('${c.name}')">Connect</button>`
        }
        <button class="btn btn-ghost btn-sm" onclick="editK8sCluster('${c.name}')">Edit</button>
        <button class="btn btn-danger btn-sm" onclick="removeK8sCluster('${c.name}')">Remove</button>
      </div>` : `<div class="srv-actions">${c.connected ? `<button class="btn btn-ghost btn-sm" onclick="viewK8sCluster('${c.name}')">Dashboard</button>` : ''}</div>`}
    </div>`;
  }).join("");
}

function updateK8sClusterSelect() {
  const sel = $("#k8sClusterSelect");
  if (!sel) return;
  const connected = k8sClusters.filter(c => c.connected);
  sel.innerHTML = connected.length
    ? connected.map(c => `<option value="${c.name}" ${c.name === currentK8sCluster ? 'selected' : ''}>${c.name}</option>`).join("")
    : '<option value="">No clusters connected</option>';
}

async function viewK8sCluster(name) {
  currentK8sCluster = name;
  const dash = $("#k8sDashWrap");
  dash.style.display = "block";
  $("#k8sClusterSelect").value = name;
  const stats = await api("GET", `/api/k8s/stats/${encodeURIComponent(name)}`);
  if (stats && !stats.error) {
    k8sAllData[name] = stats;
    renderK8sApiDash(stats);
  }
  dash.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function connectK8sCluster(name) {
  const row = document.querySelector(`.srv-row[data-cluster="${name}"]`);
  const btn = row?.querySelector(".btn-success");
  if (btn) { btn.disabled = true; btn.innerHTML = `<span class="spinner-sm"></span>`; }
  await api("POST", `/api/k8s/clusters/${encodeURIComponent(name)}/connect`);
  loadK8sClusters();
}

async function disconnectK8sCluster(name) {
  await api("POST", `/api/k8s/clusters/${encodeURIComponent(name)}/disconnect`);
  loadK8sClusters();
}

async function removeK8sCluster(name) {
  if (!confirm(`Remove cluster "${name}"?`)) return;
  await api("DELETE", `/api/k8s/clusters/${encodeURIComponent(name)}`);
  if (currentK8sCluster === name) currentK8sCluster = null;
  loadK8sClusters();
}

function toggleK8sHelp() {
  const panel = $("#k8sHelpPanel");
  if (!panel) return;
  const isOpen = panel.classList.toggle("open");
  if (isOpen) filterK8sHelp();
}

const K8S_HELP_PROVIDER_IDS = ["k8sHelpAks", "k8sHelpEks", "k8sHelpGke", "k8sHelpOnprem"];

function filterK8sHelp() {
  const provider = $("#k8s-provider")?.value || "on-prem";
  const map = { aks: "k8sHelpAks", eks: "k8sHelpEks", gke: "k8sHelpGke", "on-prem": "k8sHelpOnprem" };
  for (const id of K8S_HELP_PROVIDER_IDS) {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  }
  const targetId = map[provider] || "k8sHelpOnprem";
  const target = document.getElementById(targetId);
  if (target) target.style.display = "block";
}

function initK8sClusterForm() {
  const connType = $("#k8s-conntype");
  connType?.addEventListener("change", () => {
    const isKubeconfig = connType.value === "kubeconfig";
    $("#k8sKubeconfigSection").style.display = isKubeconfig ? "block" : "none";
    $("#k8sTokenSection").style.display = isKubeconfig ? "none" : "block";
  });

  $("#k8s-provider")?.addEventListener("change", () => {
    if ($("#k8sHelpPanel")?.classList.contains("open")) filterK8sHelp();
  });

  $("#testK8sBtn")?.addEventListener("click", async () => {
    const msgEl = $("#k8sFormMsg");
    msgEl.className = "form-msg"; msgEl.style.display = "none";
    const data = getK8sFormData();
    if (!data) return;
    const btn = $("#testK8sBtn");
    btn.disabled = true; btn.innerHTML = `<span class="spinner-sm"></span> Testing...`;
    const res = await api("POST", "/api/k8s/clusters/test", data);
    btn.disabled = false; btn.textContent = "Test Connection";
    if (!res) return;
    msgEl.textContent = res.message;
    msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
    msgEl.style.display = "block";
  });

  $("#addK8sBtn")?.addEventListener("click", async () => {
    const msgEl = $("#k8sFormMsg");
    msgEl.className = "form-msg"; msgEl.style.display = "none";
    const data = getK8sFormData();
    if (!data) return;
    const btn = $("#addK8sBtn");
    btn.disabled = true; btn.innerHTML = `<span class="spinner-sm"></span> ${editK8sMode ? 'Saving...' : 'Adding...'}`;

    let res;
    if (editK8sMode) {
      const original = $("#editK8sOriginal").value;
      res = await api("PUT", `/api/k8s/clusters/${encodeURIComponent(original)}`, data);
    } else {
      res = await api("POST", "/api/k8s/clusters", data);
    }

    btn.disabled = false;
    btn.textContent = editK8sMode ? "Save Changes" : "Add Cluster";
    if (!res) return;
    msgEl.textContent = res.message;
    msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
    msgEl.style.display = "block";

    if (res.ok) {
      cancelK8sEdit();
      loadK8sClusters();
    }
  });

  $("#cancelK8sEditBtn")?.addEventListener("click", cancelK8sEdit);

  $("#k8sClusterSelect")?.addEventListener("change", async (e) => {
    currentK8sCluster = e.target.value;
    if (k8sAllData[currentK8sCluster]) {
      renderK8sApiDash(k8sAllData[currentK8sCluster]);
    } else {
      const stats = await api("GET", `/api/k8s/stats/${encodeURIComponent(currentK8sCluster)}`);
      if (stats && !stats.error) {
        k8sAllData[currentK8sCluster] = stats;
        renderK8sApiDash(stats);
      }
    }
  });
}

function getK8sFormData() {
  const name = $("#k8s-name").value.trim();
  const provider = $("#k8s-provider").value;
  const connection_type = $("#k8s-conntype").value;
  if (!name) {
    const msgEl = $("#k8sFormMsg");
    msgEl.textContent = "Cluster name is required.";
    msgEl.className = "form-msg err"; msgEl.style.display = "block";
    return null;
  }
  const data = {
    name, provider, connection_type,
    kubeconfig: $("#k8s-kubeconfig").value,
    api_server: $("#k8s-apiserver").value.trim(),
    token: $("#k8s-token").value,
    ca_cert: $("#k8s-cacert").value,
    skip_tls: $("#k8s-skiptls").checked,
    context: $("#k8s-context").value.trim(),
  };
  if (connection_type === "kubeconfig" && !data.kubeconfig) {
    const msgEl = $("#k8sFormMsg");
    msgEl.textContent = "Kubeconfig content is required.";
    msgEl.className = "form-msg err"; msgEl.style.display = "block";
    return null;
  }
  if (connection_type === "token" && (!data.api_server || !data.token)) {
    const msgEl = $("#k8sFormMsg");
    msgEl.textContent = "API server URL and token are required.";
    msgEl.className = "form-msg err"; msgEl.style.display = "block";
    return null;
  }
  return data;
}

async function editK8sCluster(name) {
  editK8sMode = true;
  const cl = await api("GET", `/api/k8s/clusters/${encodeURIComponent(name)}/details`);
  if (!cl || cl.error) { editK8sMode = false; return; }

  $("#editK8sOriginal").value = name;
  $("#k8s-name").value = cl.name || name;
  const validK8sProviders = ["aks", "eks", "gke", "on-prem"];
  let prov = cl.provider || "on-prem";
  if (!validK8sProviders.includes(prov)) prov = "on-prem";
  $("#k8s-provider").value = prov;
  $("#k8s-conntype").value = cl.connection_type || "kubeconfig";

  const isKubeconfig = cl.connection_type === "kubeconfig";
  $("#k8sKubeconfigSection").style.display = isKubeconfig ? "block" : "none";
  $("#k8sTokenSection").style.display = isKubeconfig ? "none" : "block";

  $("#k8s-kubeconfig").value = cl.kubeconfig || "";
  $("#k8s-context").value = cl.context || "";
  $("#k8s-apiserver").value = cl.api_server || "";
  $("#k8s-token").value = cl.token || "";
  $("#k8s-cacert").value = cl.ca_cert || "";
  $("#k8s-skiptls").checked = !!cl.skip_tls;

  $("#k8sFormTitle").textContent = "Edit Kubernetes Cluster";
  $("#addK8sBtn").textContent = "Save Changes";
  $("#cancelK8sEditBtn").style.display = "inline-flex";
  const msgEl = $("#k8sFormMsg");
  msgEl.className = "form-msg"; msgEl.style.display = "none";

  const formWrap = $("#k8sFormWrap");
  if (formWrap) formWrap.scrollIntoView({ behavior: "smooth", block: "center" });
}

function cancelK8sEdit() {
  editK8sMode = false;
  $("#editK8sOriginal").value = "";
  $("#addK8sForm").reset();
  $("#k8s-conntype").value = "kubeconfig";
  $("#k8sKubeconfigSection").style.display = "block";
  $("#k8sTokenSection").style.display = "none";
  $("#k8sFormTitle").textContent = "\u271A Add Kubernetes Cluster";
  $("#addK8sBtn").textContent = "Add Cluster";
  $("#cancelK8sEditBtn").style.display = "none";
  $("#k8sFormMsg").style.display = "none";
}


/* ── K8s API Dashboard rendering ─────────────────────────── */

let k8sApiData = null;

function initK8sApiTabs() {
  document.querySelectorAll(".k8s-tab-api").forEach(tab => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".k8s-tab-api").forEach(t => t.classList.remove("active"));
      document.querySelectorAll("#k8sDashBody > .k8s-panel").forEach(p => p.classList.remove("active"));
      tab.classList.add("active");
      const panel = document.getElementById(tab.dataset.tab);
      if (panel) panel.classList.add("active");
    });
  });

  $("#k8saNsFilter")?.addEventListener("change", () => renderK8sApiPods(k8sApiData));
  $("#k8saStatusFilter")?.addEventListener("change", () => renderK8sApiPods(k8sApiData));
  $("#k8saPodSearch")?.addEventListener("input", () => renderK8sApiPods(k8sApiData));
}

function renderK8sApiDash(data) {
  if (!data || !data.available) return;
  k8sApiData = data;

  $("#k8saOverNodes").textContent = `${data.node_ready || 0} / ${data.node_count || 0}`;
  $("#k8saOverPods").textContent = data.pod_count || 0;
  $("#k8saOverDeploys").textContent = data.deployment_count || 0;
  $("#k8saOverSvcs").textContent = data.service_count || 0;
  $("#k8saOverNs").textContent = data.namespace_count || 0;

  renderK8sApiStatusBar(data);
  renderK8sApiNodes(data);
  renderK8sApiPods(data);
  renderK8sApiDeployments(data);
  renderK8sApiServices(data);
  renderK8sApiEvents(data);
  updateK8sApiNsFilter(data);
}

function renderK8sApiStatusBar(data) {
  const summary = data.pod_status_summary || {};
  const total = data.pod_count || 1;
  const bar = $("#k8saPodStatusSummary");
  if (!bar) return;
  const statusColors = {
    Running: "var(--green)", Succeeded: "var(--blue)", Pending: "var(--orange)",
    Failed: "var(--red)", CrashLoopBackOff: "var(--red)", Unknown: "var(--muted)",
    Completed: "var(--blue)", Error: "var(--red)", ContainerCreating: "var(--orange)",
  };
  let html = '<div class="k8s-status-bar-inner">';
  for (const [status, count] of Object.entries(summary).sort((a, b) => b[1] - a[1])) {
    const pct = (count / total * 100).toFixed(1);
    const color = statusColors[status] || "var(--muted)";
    if (parseFloat(pct) > 0) html += `<div class="k8s-status-segment" style="width:${pct}%;background:${color}" title="${status}: ${count}"></div>`;
  }
  html += '</div><div class="k8s-status-legend">';
  for (const [status, count] of Object.entries(summary).sort((a, b) => b[1] - a[1])) {
    const color = statusColors[status] || "var(--muted)";
    html += `<span class="k8s-legend-item"><span class="k8s-legend-dot" style="background:${color}"></span>${status}: ${count}</span>`;
  }
  bar.innerHTML = html + '</div>';
}

function renderK8sApiNodes(data) {
  const wrap = $("#k8saNodesContent");
  if (!wrap) return;
  const nodes = data.nodes || [];
  if (!nodes.length) { wrap.innerHTML = '<div class="placeholder">No nodes found</div>'; return; }
  let html = `<table class="tbl"><thead><tr><th>Name</th><th>Status</th><th>Roles</th><th>Version</th><th>CPU</th><th>Memory</th><th>Pods Cap</th><th>Age</th></tr></thead><tbody>`;
  for (const n of nodes) {
    const cls = n.status === "Ready" ? "k8s-ready" : "k8s-notready";
    const cpuInfo = n.cpu_pct ? `${n.cpu_usage} (${n.cpu_pct}%)` : n.cpu_capacity;
    const memInfo = n.mem_pct ? `${n.mem_usage} (${n.mem_pct}%)` : fmtBytes(n.mem_capacity_bytes);
    html += `<tr><td><strong>${n.name}</strong></td><td><span class="k8s-status-badge ${cls}">${n.status}</span></td><td>${n.roles.join(", ")}</td><td>${n.version}</td><td>${cpuInfo}</td><td>${memInfo}</td><td>${n.pods_capacity}</td><td>${n.age}</td></tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";
}

function updateK8sApiNsFilter(data) {
  const sel = $("#k8saNsFilter");
  if (!sel) return;
  const current = sel.value;
  let html = '<option value="">All Namespaces</option>';
  for (const ns of (data.namespaces || [])) {
    html += `<option value="${ns}" ${ns === current ? 'selected' : ''}>${ns}</option>`;
  }
  sel.innerHTML = html;
}

function renderK8sApiPods(data) {
  if (!data) return;
  const wrap = $("#k8saPodsContent");
  if (!wrap) return;
  let pods = data.pods || [];
  const nsFilter = $("#k8saNsFilter")?.value || "";
  const statusFilter = $("#k8saStatusFilter")?.value || "";
  const search = ($("#k8saPodSearch")?.value || "").toLowerCase().trim();
  if (nsFilter) pods = pods.filter(p => p.namespace === nsFilter);
  if (statusFilter) pods = pods.filter(p => p.status === statusFilter);
  if (search) pods = pods.filter(p => p.name.toLowerCase().includes(search) || p.namespace.toLowerCase().includes(search) || p.node.toLowerCase().includes(search));

  if (!pods.length) { wrap.innerHTML = '<div class="placeholder">No pods match filters</div>'; return; }
  const statusColors = { Running: "k8s-running", Succeeded: "k8s-succeeded", Pending: "k8s-pending", Failed: "k8s-failed", CrashLoopBackOff: "k8s-failed", Unknown: "k8s-unknown", Completed: "k8s-succeeded", Error: "k8s-failed", ContainerCreating: "k8s-pending" };
  let html = `<table class="tbl"><thead><tr><th>Pod</th><th>Namespace</th><th>Status</th><th>Ready</th><th>Restarts</th><th>CPU</th><th>Memory</th><th>Node</th><th>Age</th><th></th></tr></thead><tbody>`;
  for (const p of pods) {
    const cls = statusColors[p.status] || "k8s-unknown";
    const restartWarn = p.restarts > 5 ? ' style="color:var(--red);font-weight:600"' : '';
    const containerName = p.containers?.[0]?.name || "";
    html += `<tr><td title="${p.name}"><strong>${p.name.length > 45 ? p.name.slice(0, 42) + '...' : p.name}</strong></td><td><span class="k8s-ns-tag">${p.namespace}</span></td><td><span class="k8s-status-badge ${cls}">${p.status}</span></td><td>${p.ready}</td><td${restartWarn}>${p.restarts}</td><td>${p.cpu_usage || '\u2014'}</td><td>${p.mem_usage || '\u2014'}</td><td>${p.node || '\u2014'}</td><td>${p.age}</td><td><button class="btn btn-ghost btn-sm" onclick="openK8sApiLogs('${p.namespace}','${p.name}','${containerName}')">&#128220; Logs</button></td></tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";
}

function renderK8sApiDeployments(data) {
  const wrap = $("#k8saDeploymentsContent");
  if (!wrap) return;
  const deps = data.deployments || [];
  if (!deps.length) { wrap.innerHTML = '<div class="placeholder">No deployments found</div>'; return; }
  let html = `<table class="tbl"><thead><tr><th>Name</th><th>Namespace</th><th>Ready</th><th>Up-to-date</th><th>Available</th><th>Strategy</th><th>Images</th><th>Age</th></tr></thead><tbody>`;
  for (const d of deps) {
    const readyCls = d.ready === d.replicas ? 'color:var(--green)' : 'color:var(--orange)';
    html += `<tr><td><strong>${d.name}</strong></td><td><span class="k8s-ns-tag">${d.namespace}</span></td><td style="${readyCls};font-weight:600">${d.ready}/${d.replicas}</td><td>${d.updated}</td><td>${d.available}</td><td>${d.strategy}</td><td title="${d.images.join(', ')}">${d.images.map(i => i.split('/').pop()).join(', ')}</td><td>${d.age}</td></tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";
}

function renderK8sApiServices(data) {
  const wrap = $("#k8saServicesContent");
  if (!wrap) return;
  const svcs = data.services || [];
  if (!svcs.length) { wrap.innerHTML = '<div class="placeholder">No services found</div>'; return; }
  let html = `<table class="tbl"><thead><tr><th>Name</th><th>Namespace</th><th>Type</th><th>Cluster IP</th><th>External IP</th><th>Ports</th><th>Age</th></tr></thead><tbody>`;
  for (const s of svcs) {
    html += `<tr><td><strong>${s.name}</strong></td><td><span class="k8s-ns-tag">${s.namespace}</span></td><td><span class="k8s-type-badge">${s.type}</span></td><td>${s.cluster_ip || '\u2014'}</td><td>${s.external_ip || '\u2014'}</td><td style="font-size:.74rem">${s.ports || '\u2014'}</td><td>${s.age}</td></tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";
}

function renderK8sApiEvents(data) {
  const wrap = $("#k8saEventsContent");
  if (!wrap) return;
  const events = data.events || [];
  if (!events.length) { wrap.innerHTML = '<div class="placeholder">No recent events</div>'; return; }
  wrap.innerHTML = events.map(e => {
    const typeCls = e.type === "Warning" ? "k8s-event-warn" : "k8s-event-normal";
    const icon = e.type === "Warning" ? "\u26A0\uFE0F" : "\u2139\uFE0F";
    return `<div class="k8s-event-card ${typeCls}"><div class="k8s-event-icon">${icon}</div><div class="k8s-event-body"><div class="k8s-event-header"><span class="k8s-event-reason">${e.reason}</span><span class="k8s-ns-tag" style="font-size:.65rem">${e.namespace}</span><span class="k8s-event-object">${e.object}</span>${e.count > 1 ? `<span class="k8s-event-count">x${e.count}</span>` : ''}</div><div class="k8s-event-msg">${e.message}</div><div class="k8s-event-time">${e.age ? e.age + ' ago' : ''}</div></div></div>`;
  }).join("");
}


/* ── K8s API Pod Logs ────────────────────────────────────── */

function openK8sApiLogs(namespace, pod, container) {
  const overlay = $("#logOverlay");
  const terminal = $("#logTerminal");
  const status = $("#logStatus");
  terminal.innerHTML = "";
  logLines = [];
  $("#logContainerName").textContent = `${namespace}/${pod}`;
  $("#logSearchInput").value = "";
  $("#logMatchCount").textContent = "";
  logFilterMode = false;
  $("#logFilterBtn").textContent = "Filter: OFF";
  clearLogTimeFilter();
  status.innerHTML = `<span class="spinner-sm"></span> Connecting to ${namespace}/${pod}...`;
  overlay.classList.add("active");
  logAutoScroll = true;
  $("#logAutoScrollBtn").textContent = "Auto-scroll: ON";
  applyLogPrefs();
  if (logWs) { try { logWs.close(); } catch(e){} }

  const proto = location.protocol === "https:" ? "wss" : "ws";
  const cluster = encodeURIComponent(currentK8sCluster);
  const nsEnc = encodeURIComponent(namespace);
  const podEnc = encodeURIComponent(pod);
  let url = `${proto}://${location.host}/ws/k8s-api-logs/${cluster}/${nsEnc}/${podEnc}`;
  if (container) url += `?container=${encodeURIComponent(container)}`;
  logWs = new WebSocket(url);

  logWs.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === "log_start") {
        status.innerHTML = `<span class="status-dot ok"></span> Streaming K8s pod logs (API)...`;
      } else if (msg.type === "log") {
        appendLogData(msg.data);
      } else if (msg.type === "log_end") {
        status.innerHTML = `<span class="status-dot fail"></span> Log stream ended.`;
      } else if (msg.type === "log_error") {
        status.innerHTML = `<span class="status-dot fail"></span> Error: ${msg.message}`;
      }
    } catch (err) { console.error("K8s API log parse error", err); }
  };
  logWs.onerror = () => { status.innerHTML = `<span class="status-dot fail"></span> Connection error`; };
  logWs.onclose = () => {
    if (overlay.classList.contains("active")) {
      const current = status.textContent;
      if (!current.includes("Error") && !current.includes("ended")) {
        status.innerHTML = `<span class="status-dot fail"></span> Stream closed`;
      }
    }
  };
}


async function testEmail() {
  const msgEl = $("#emailConfigMsg");
  msgEl.className = "form-msg"; msgEl.style.display = "none";

  const recipient = prompt("Enter email address to send a test to:");
  if (!recipient || !recipient.includes("@")) return;

  const btn = $("#testEmailBtn");
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner-sm"></span> Sending...`;

  const res = await api("POST", "/api/alerts/email/test", { recipient });

  btn.disabled = false;
  btn.textContent = "Send Test Email";
  if (!res) return;

  msgEl.textContent = res.message || (res.ok ? "Sent!" : "Failed");
  msgEl.className = "form-msg " + (res.ok ? "ok" : "err");
  msgEl.style.display = "block";
}
