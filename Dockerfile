# ── Stage 1: Build ──────────────────────────────────────────────────────────
FROM node:26-alpine AS builder

WORKDIR /app

# Node 25+ no longer bundles corepack: install it from npm first.
RUN npm install -g corepack@latest && corepack enable && corepack prepare pnpm@9.15.4 --activate

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src/ ./src/

RUN pnpm build

# ── Stage 2: Runtime ────────────────────────────────────────────────────────
FROM ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV VNC_RESOLUTION=1280x720x24
# Outside any home directory: root installs Chromium, the runtime user launches it.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright

# Install system dependencies
# Every package is pinned so two builds of the same commit get the same versions;
# novnc in particular, because the noVNC patch below edits its vnc_lite.html.
# Packages from jammy-updates/jammy-security are superseded when Ubuntu ships a
# new update: bump the pin then (`apt-cache policy <pkg>` shows the candidate).
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb=2:21.1.4-2ubuntu1.7~22.04.16 \
    x11vnc=0.9.16-8 \
    novnc=1:1.0.0-5 \
    python3-novnc=1:1.0.0-5 \
    websockify=0.10.0+dfsg1-2build1 \
    fluxbox=1.3.5-2.1 \
    supervisor=4.2.1-1ubuntu1 \
    ca-certificates=20261130ubuntu0.22.04.1 \
    curl=7.81.0-1ubuntu1.30 \
    fonts-liberation=1:1.07.4-11 \
    libnss3=2:3.98-0ubuntu0.22.04.5 \
    libatk-bridge2.0-0=2.38.0-3 \
    libdrm2=2.4.113-2~ubuntu0.22.04.1 \
    libxcomposite1=1:0.4.5-1build2 \
    libxdamage1=1:1.1.5-2build2 \
    libxrandr2=2:1.5.2-1build1 \
    libgbm1=23.2.1-1ubuntu3.1~22.04.4 \
    libasound2=1.2.6.1-1ubuntu1.4 \
    libpangocairo-1.0-0=1.50.6+ds-2ubuntu1.1 \
    libgtk-3-0=3.24.33-1ubuntu2.2 \
    libxshmfence1=1.3-1build4 \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js 26 (pinned: the nodesource repository keeps older 26.x builds)
RUN curl -fsSL https://deb.nodesource.com/setup_26.x | bash - \
    && apt-get install -y nodejs=26.15.0-1nodesource1 \
    && rm -rf /var/lib/apt/lists/*

# Everything in the container runs as this user (see USER below). The uid is fixed
# because operators chown mounted profiles to it: changing it breaks their volumes.
RUN groupadd --gid 1000 browser \
    && useradd --uid 1000 --gid browser --create-home --shell /usr/sbin/nologin browser

WORKDIR /app

# Copy built files from builder
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./

# Copy web UI, config, and the fluxbox window-manager rules
COPY web/ ./web/
COPY fluxbox/ /home/browser/.fluxbox/
COPY config.example.json ./config.json
COPY supervisord.conf /etc/supervisor/conf.d/supervisord.conf

# Install Playwright Chromium with dependencies
RUN npx playwright-core install --with-deps chromium

# Patch noVNC: hide status bar, fix backgrounds and overflow.
# sed exits 0 even when nothing matches, so check that both edits applied.
RUN sed -i 's|<div id="noVNC_status_bar">|<div id="noVNC_status_bar" style="display:none">|' /usr/share/novnc/vnc_lite.html \
    && sed -i 's|</head>|<style>html,body{margin:0;padding:0;overflow:hidden;width:100%;height:100%;background:#000;border-radius:0!important}</style></head>|' /usr/share/novnc/vnc_lite.html \
    && grep -q '<div id="noVNC_status_bar" style="display:none">' /usr/share/novnc/vnc_lite.html \
    && grep -q 'overflow:hidden;width:100%;height:100%;background:#000' /usr/share/novnc/vnc_lite.html

# What the runtime user has to write: its home, the Chrome profile, and the config
# file PUT /api/config rewrites. A new named volume mounted on the profile directory
# takes its ownership from here. Xvfb cannot create /tmp/.X11-unix unless it is root.
RUN mkdir -p /data/chrome-profile /tmp/.X11-unix \
    && chmod 1777 /tmp/.X11-unix \
    && chown -R browser:browser /home/browser /data /app/config.json

# The `browser` user, by number so the host can tell it is not root.
USER 1000:1000

EXPOSE 9746

# /api/health, not /api/status: status only proves this process answers, so a
# Chrome that fails every launch used to report healthy forever. A browser the
# idle reaper stopped on purpose stays healthy; one that cannot start does not.
HEALTHCHECK --interval=10s --timeout=5s --start-period=15s --retries=3 \
    CMD curl -sf -o /dev/null http://localhost:9746/api/health || exit 1

# No VOLUME for /data/chrome-profile, deliberately.
#
# The profile is worth keeping for an interactive browser and the compose file beside this
# Dockerfile names a volume for exactly that. Declaring it here instead did something
# different and unwanted: it gave an *anonymous* volume to every consumer that had decided
# not to have one. Touchstone is one — its sidecar must start cold, because a session cookie
# surviving between audits makes an unprotected app look protected on the one check that
# catches that — and its compose declares no volume, its store listing promises no stored
# profile, and it had a persistent profile anyway from 2026-08-23. A profile that outlives
# the container is also what leaves a `SingletonLock` pointing at a host that no longer
# exists, which `clearSessionState()` exists to clean up after.
#
# Persistence is a decision for whoever runs the image, so it is spelled in a compose file.

CMD ["/usr/bin/supervisord", "-c", "/etc/supervisor/conf.d/supervisord.conf"]
