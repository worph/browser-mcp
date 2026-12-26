// Auth: the server checks AUTH_TOKEN (open /?token=... once to set its cookie), see src/auth.ts

// Status polling
async function loadStatus() {
  try {
    const res = await fetch("/api/status");
    const data = await res.json();

    // Drawer badge
    const browserEl = document.getElementById("browser-status");
    if (data.running) {
      browserEl.textContent = "running";
      browserEl.className = "status-badge badge-green";
    } else {
      browserEl.textContent = "stopped";
      browserEl.className = "status-badge badge-red";
    }

    // Floating pill
    const browserPill = document.getElementById("browser-pill");
    browserPill.textContent = data.running ? "Browser: running" : "Browser: stopped";
    browserPill.className = "status-pill " + (data.running ? "pill-green" : "pill-red");

    // Page info
    const urlEl = document.getElementById("page-url");
    urlEl.textContent = data.url ? "URL: " + data.url : "";

    const titleEl = document.getElementById("page-title");
    titleEl.textContent = data.title ? "Title: " + data.title : "";
  } catch {
    // ignore polling errors
  }
}

// Config management
async function loadConfig() {
  try {
    const res = await fetch("/api/config");
    const cfg = await res.json();

    document.getElementById("cfg-default-url").value = cfg.browser.defaultUrl;
    document.getElementById("cfg-port").value = cfg.port;
    document.getElementById("cfg-vp-width").value = cfg.browser.viewport.width;
    document.getElementById("cfg-vp-height").value = cfg.browser.viewport.height;
    document.getElementById("cfg-vnc-res").value = cfg.vnc.resolution;
  } catch (err) {
    console.error("Failed to load config:", err);
  }
}

async function saveConfig() {
  const body = {
    port: parseInt(document.getElementById("cfg-port").value, 10),
    browser: {
      defaultUrl: document.getElementById("cfg-default-url").value,
      viewport: {
        width: parseInt(document.getElementById("cfg-vp-width").value, 10),
        height: parseInt(document.getElementById("cfg-vp-height").value, 10),
      },
    },
    vnc: {
      resolution: document.getElementById("cfg-vnc-res").value,
    },
  };

  try {
    const res = await fetch("/api/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      alert("Config saved");
    } else {
      const err = await res.json();
      alert("Error: " + JSON.stringify(err));
    }
  } catch (err) {
    alert("Failed to save config: " + err);
  }
}

// Browser actions
async function navigateTo() {
  const url = document.getElementById("nav-url").value;
  if (!url) return;
  try {
    const res = await fetch("/api/navigate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const data = await res.json();
    if (res.ok) {
      loadStatus();
    } else {
      alert("Error: " + (data.error || JSON.stringify(data)));
    }
  } catch (err) {
    alert("Failed to navigate: " + err);
  }
}

async function takeScreenshot() {
  try {
    const res = await fetch("/api/screenshot");
    if (res.ok) {
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank");
    } else {
      alert("Failed to take screenshot");
    }
  } catch (err) {
    alert("Screenshot error: " + err);
  }
}

async function reloadPage() {
  try {
    const res = await fetch("/api/evaluate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ script: "location.reload()" }),
    });
    const data = await res.json();
    if (res.ok) {
      loadStatus();
    } else {
      alert("Error: " + (data.error || JSON.stringify(data)));
    }
  } catch (err) {
    alert("Reload error: " + err);
  }
}

// MCP info
async function loadMcpInfo() {
  const el = document.getElementById("mcp-info");
  try {
    const res = await fetch("/api/mcp-server-info");
    const data = await res.json();
    el.innerHTML = `
      <p class="info-text">Endpoint: <code></code></p>
      <p class="info-text" style="margin-top:4px;">${data.tools.length} tools available</p>
      <p class="info-text" style="margin-top:8px;">Claude Desktop config:</p>
      <pre></pre>
    `;
    // Both carry the configured hostname, which is free text: never parse it as HTML.
    el.querySelector("code").textContent = data.httpUrl;
    el.querySelector("pre").textContent = JSON.stringify(data.claudeConfig, null, 2);
  } catch (err) {
    console.error("Failed to load MCP info:", err);
    el.innerHTML = `<p class="info-text">Failed to load MCP info</p>`;
  }
}

// noVNC embed with auto-scaling
async function initVnc() {
  const vncFrame = document.getElementById("vnc-frame");
  let password = "";
  try {
    const res = await fetch("/api/vnc-password");
    const data = await res.json();
    password = data.password || "";
  } catch {
    // ignore — will connect without password
  }
  vncFrame.src = `/vnc/vnc_lite.html?path=vnc/websockify&scale=true&resize=true&autoconnect=true&reconnect=true&reconnect_delay=1000&password=${encodeURIComponent(password)}`;

  // Hide the noVNC control bar once the iframe loads
  vncFrame.addEventListener("load", () => {
    try {
      const iframeDoc = vncFrame.contentDocument || vncFrame.contentWindow.document;
      const style = iframeDoc.createElement("style");
      style.textContent = `
        #noVNC_control_bar, #noVNC_control_bar_anchor,
        #noVNC_control_bar_handle, #noVNC_transition,
        .noVNC_corner { display: none !important; }
      `;
      iframeDoc.head.appendChild(style);
    } catch (e) {
      // Cross-origin — can't inject styles
    }
  });
}

// Drawer toggle
function toggleDrawer() {
  document.getElementById("drawer").classList.toggle("open");
}

// Handle Enter key on URL input
document.getElementById("nav-url").addEventListener("keydown", function (e) {
  if (e.key === "Enter") navigateTo();
});

// Init
loadStatus();
loadConfig();
loadMcpInfo();
initVnc();
setInterval(loadStatus, 5000);
