#!/usr/bin/env bash
# ============================================================================
#  HyperAgent Studio – Installation INNERHALB des LXC-Containers
# ============================================================================
# Wird vom Host-Installer (install/hyperagent.sh) per `pct exec` aufgerufen.
# Läuft als root im Container und ist idempotent (Update-fähig):
#   - App-Code liegt unter /opt/hyperagent (vom Host entpackt)
#   - Daten liegen unter /var/lib/hyperagent/data (bleiben bei Updates erhalten)
#   - Service: hyperagent-ui (systemd, Node 22, Chrome unter Xvfb)
#
# Env:
#   PORT=8786   APP_DIR=/opt/hyperagent   DATA_DIR=/var/lib/hyperagent
# ============================================================================
set -Eeuo pipefail

APP_DIR="${APP_DIR:-/opt/hyperagent}"
DATA_DIR="${DATA_DIR:-/var/lib/hyperagent}"
PORT="${PORT:-8786}"
SERVICE="hyperagent-ui"
LOG_FILE="${LOG_FILE:-/tmp/hyperagent-ui-inner.log}"
APP_USER="hyperagent"

if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "❌ Ungültiger PORT: ${PORT}" >&2
  exit 1
fi

log()  { echo "[inner] $*"; }
ok()   { echo "✅ $*"; }
warn() { echo "⚠️  $*"; }
die()  { echo "❌ $*" >&2; exit 1; }

if [[ "${EUID}" -ne 0 ]]; then
  die "Installation im Container muss als root laufen."
fi
[[ -f "${APP_DIR}/package.json" ]] || die "App-Code fehlt in ${APP_DIR} (package.json nicht gefunden)."

export DEBIAN_FRONTEND=noninteractive
APT_OPTS=(-o Dpkg::Options::=--force-confold -o Dpkg::Options::=--force-confdef -y -qq)

# ── 1. Systempakete ────────────────────────────────────────────────────────
log "Aktualisiere Paketlisten und installiere Basiswerkzeuge ..."
apt-get update -qq
apt-get install "${APT_OPTS[@]}" \
  curl ca-certificates gnupg wget xvfb xauth \
  fonts-liberation fonts-noto-color-emoji >/dev/null

# ── 2. Node.js 22 ──────────────────────────────────────────────────────────
NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
fi
if (( NODE_MAJOR < 20 )); then
  log "Installiere Node.js 22 (NodeSource) ..."
  curl -fsSL --retry 3 --max-time 60 https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh
  bash /tmp/nodesource_setup.sh >/dev/null
  apt-get install "${APT_OPTS[@]}" nodejs >/dev/null
  rm -f /tmp/nodesource_setup.sh
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
fi
if (( NODE_MAJOR < 20 )); then
  die "Node.js ≥ 20 konnte nicht installiert werden (gefunden: $(node -v 2>/dev/null || echo 'keins'))."
fi
ok "Node.js $(node -v) / npm $(npm -v)"

# ── 3. Google Chrome stable ────────────────────────────────────────────────
if ! command -v google-chrome >/dev/null 2>&1; then
  log "Installiere Google Chrome stable ..."
  curl -fsSL --retry 3 --max-time 180 \
    https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    -o /tmp/google-chrome.deb
  apt-get install "${APT_OPTS[@]}" /tmp/google-chrome.deb >/dev/null
  rm -f /tmp/google-chrome.deb
fi
command -v google-chrome >/dev/null 2>&1 || die "Google Chrome wurde nicht installiert."
ok "Google Chrome $(google-chrome --version)"

# ── 4. Service-Benutzer + Datenverzeichnis ─────────────────────────────────
if ! id "$APP_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --create-home --shell /usr/sbin/nologin "$APP_USER"
fi
mkdir -p "$DATA_DIR/data" "$APP_DIR"
chown -R "$APP_USER:$APP_USER" "$DATA_DIR"
chmod 750 "$DATA_DIR"
# App-Code darf nur root schreiben; Service liest ihn (.env bleibt unangetastet).
chown -R root:root "$APP_DIR/server" "$APP_DIR/static" "$APP_DIR/deploy" 2>/dev/null || true
chmod -R a+rX "$APP_DIR/server" "$APP_DIR/static" "$APP_DIR/deploy" 2>/dev/null || true
chmod a+r "$APP_DIR/package.json" "$APP_DIR/package-lock.json" 2>/dev/null || true

# ── 5. npm-Abhängigkeiten ──────────────────────────────────────────────────
log "Installiere npm-Abhängigkeiten (inkl. @hyperbrowser/agent) ..."
cd "$APP_DIR"
if [[ -f package-lock.json ]]; then
  npm ci --omit=dev --no-audit --no-fund >/dev/null
else
  npm install --omit=dev --no-audit --no-fund >/dev/null
fi
ok "npm-Abhängigkeiten installiert"

# ── 6. systemd-Unit ────────────────────────────────────────────────────────
[[ -f "${APP_DIR}/deploy/hyperagent-ui.service" ]] || die "Service-Template fehlt: ${APP_DIR}/deploy/hyperagent-ui.service"
sed "s|@PORT@|${PORT}|g" "${APP_DIR}/deploy/hyperagent-ui.service" > "/etc/systemd/system/${SERVICE}.service"
chmod 644 "/etc/systemd/system/${SERVICE}.service"
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1

# ── 7. (Neu-)Start + Healthcheck ───────────────────────────────────────────
log "Starte Service ${SERVICE} ..."
systemctl restart "$SERVICE"

HEALTH_OK=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health" 2>/dev/null | grep -q '"ok":true'; then
    HEALTH_OK=1
    break
  fi
  sleep 1
done

if ! systemctl is-active --quiet "$SERVICE"; then
  echo "❌ Service ${SERVICE} ist nicht aktiv. Letzte Logs:" >&2
  journalctl -u "$SERVICE" -n 40 --no-pager >&2 || true
  exit 1
fi
if (( HEALTH_OK != 1 )); then
  echo "❌ WebUI antwortet nicht auf http://127.0.0.1:${PORT}/api/health. Letzte Logs:" >&2
  journalctl -u "$SERVICE" -n 40 --no-pager >&2 || true
  exit 1
fi

ok "Service: active | WebUI: HTTP 200 (Port ${PORT})"
ok "Installation im Container abgeschlossen (Daten: ${DATA_DIR}/data)"
exit 0
