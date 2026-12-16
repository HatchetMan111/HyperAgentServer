#!/usr/bin/env bash
# ============================================================================
#  HyperAgent Studio – Proxmox VE One-Click-Installer (Community-Scripts-Stil)
#  https://github.com/HatchetMan111/HyperAgentServer
# ============================================================================
# Erstellt einen unprivilegierten Debian-12-LXC und installiert darin:
#   - Node.js 22 + @hyperbrowser/agent (v1.1.2)
#   - Google Chrome stable + Xvfb (lokaler Browser-Modus von HyperAgent)
#   - die Web-UI „HyperAgent Studio“ (Express-Backend + statisches Frontend)
#   - systemd-Service `hyperagent-ui` auf Port 8786
#
# Einzeiler (auf dem Proxmox-Host als root):
#   bash -c "$(wget -qLO - https://raw.githubusercontent.com/HatchetMan111/HyperAgentServer/main/install/hyperagent.sh)"
#
# Lokal aus einem Checkout (kopiert den Code direkt in den CT):
#   bash install/hyperagent.sh
#
# Update einer bestehenden Installation (CT wird über Beschreibung erkannt):
#   CTID=150 bash -c "$(wget -qLO - https://raw.githubusercontent.com/HatchetMan111/HyperAgentServer/main/install/hyperagent.sh)"
#
# Umgebungsvariablen (optional):
#   CTID=150            Container-ID (Default: nächste freie)
#   PORT=8786           WebUI-Port
#   HN=hyperagent-ui    Hostname des Containers
#   CORE_COUNT=2 RAM_SIZE=4096 SWAP=1024 DISK_SIZE=10
#   STORAGE=local-lvm   TEMPLATE_STORAGE=local
#   BRG=vmbr0 NET_IP=dhcp NET_GW=
#   TEMPLATE=           explizites Debian-12-Template
#   FORCE=1             Bestätigungsfrage überspringen
#   DEBUG=1             bash -x Trace
# ============================================================================
set -Eeuo pipefail

APP="HyperAgent Studio"
SCRIPT_FILE="hyperagent.sh"
SERVICE_NAME="hyperagent-ui"
HN="${HN:-hyperagent-ui}"
PORT="${PORT:-8786}"
CORE_COUNT="${CORE_COUNT:-2}"
RAM_SIZE="${RAM_SIZE:-4096}"
SWAP="${SWAP:-1024}"
DISK_SIZE="${DISK_SIZE:-10}"
STORAGE="${STORAGE:-local-lvm}"
TEMPLATE_STORAGE="${TEMPLATE_STORAGE:-local}"
TEMPLATE="${TEMPLATE:-}"
BRG="${BRG:-vmbr0}"
NET_IP="${NET_IP:-dhcp}"
NET_GW="${NET_GW:-}"
CT_MARK="hyperagent-ui-managed"
REPO_NAME="HatchetMan111/HyperAgentServer"
REPO_RAW="${REPO_RAW:-https://raw.githubusercontent.com/${REPO_NAME}/main}"
ARCHIVE_URL="${ARCHIVE_URL:-https://github.com/${REPO_NAME}/archive/refs/heads/main.tar.gz}"
LOG_FILE="${LOG_FILE:-/tmp/hyperagent-ui-install.log}"

GN=$'\033[1;92m' CL=$'\033[0m' RD=$'\033[01;31m' YW=$'\033[33m' BL=$'\033[36m' DGN=$'\033[32m'

msg_info()  { echo -e "${YW}⏳ $1${CL}"; }
msg_ok()    { echo -e "${GN}✅ $1${CL}"; }
msg_error() { echo -e "${RD}❌ $1${CL}" >&2; }
die()       { msg_error "$1"; exit 1; }

on_error() {
  local exit_code="${1:-1}"
  local line_no="${2:-?}"
  local cmd="${3:-?}"
  echo ""
  msg_error "Installation fehlgeschlagen (Exit-Code ${exit_code}, Zeile ${line_no})."
  echo -e "${YW}── Fehlerkette ─────────────────────────────────────────────${CL}"
  echo -e "  Fehlgeschlagener Befehl : ${cmd}"
  echo -e "  Zeile / Exit-Code       : ${line_no} / ${exit_code}"
  if [[ -f "${LOG_FILE}" ]]; then
    echo -e "  Letzte Log-Auszüge (${LOG_FILE}):"
    tail -n 25 "${LOG_FILE}" 2>/dev/null | sed 's/^/    | /' || true
  fi
  if [[ -n "${CTID:-}" ]] && pct status "$CTID" &>/dev/null; then
    echo -e "${YW}── Container-Diagnose (CT ${CTID}) ─────────────────────────${CL}"
    pct exec "$CTID" -- bash -c "journalctl -u ${SERVICE_NAME} -n 25 --no-pager 2>/dev/null || true" 2>/dev/null | sed 's/^/    | /' || true
    echo -e "  Inspektion : pct enter ${CTID}"
    echo -e "  Aufräumen  : pct stop ${CTID} && pct destroy ${CTID}"
  fi
  echo -e "${YW}── Debugging ───────────────────────────────────────────────${CL}"
  echo -e "  Vollständiger Trace: DEBUG=1 bash -c \"\$(wget -qLO - ${REPO_RAW}/install/${SCRIPT_FILE})\""
  exit "${exit_code}"
}
trap 'on_error "$?" "$LINENO" "$BASH_COMMAND"' ERR

if [[ "${DEBUG:-0}" == "1" ]]; then
  set -x
fi

header_info() {
  cat <<'EOF'
  _   _                       _                    _
 | | | |_   _ _ __  ___ _ __ / \   __ _  ___ _ __ | |_
 | |_| | | | | '_ \/ _ \ '__/ _ \ / _` |/ _ \ '_ \| __|
 |  _  | |_| | |_) |  __/ | / ___ \ (_| |  __/ | | | |_
 |_| |_|\__, | .__/ \___|_|/_/   \_\__, |\___|_| |_|\__|
        |___/|_|                    |___/   Studio (Web-UI)
EOF
  echo -e "\n"
}

validate_inputs() {
  if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
    die "PORT ist ungültig: ${PORT} (erwartet 1–65535)."
  fi
  if [[ ! "$HN" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]]; then
    die "Hostname ist ungültig: ${HN}"
  fi
  local pair name val min max
  for pair in "CORE_COUNT:${CORE_COUNT}:1:32" "RAM_SIZE:${RAM_SIZE}:1024:65536" \
              "SWAP:${SWAP}:0:65536" "DISK_SIZE:${DISK_SIZE}:6:200"; do
    IFS=: read -r name val min max <<<"$pair"
    if [[ ! "$val" =~ ^[0-9]+$ ]] || (( val < min || val > max )); then
      die "${name} ist ungültig: ${val} (erwartet ${min}–${max})."
    fi
  done
  if [[ -n "${CTID:-}" && ! "$CTID" =~ ^[0-9]+$ ]]; then
    die "CTID ist ungültig: ${CTID}"
  fi
  if [[ -n "$TEMPLATE" && ! "$TEMPLATE" =~ ^[A-Za-z0-9._-]+$ ]]; then
    die "TEMPLATE enthält unerlaubte Zeichen: ${TEMPLATE}"
  fi
  if [[ ! "$STORAGE" =~ ^[A-Za-z0-9._-]+$ || ! "$TEMPLATE_STORAGE" =~ ^[A-Za-z0-9._-]+$ ]]; then
    die "STORAGE/TEMPLATE_STORAGE enthalten unerlaubte Zeichen."
  fi
  if [[ ! "$BRG" =~ ^[A-Za-z0-9._-]+$ ]]; then
    die "BRG enthält unerlaubte Zeichen: ${BRG}"
  fi
}

find_next_id() {
  local id=""
  if command -v pvesh >/dev/null 2>&1; then
    id="$(pvesh get /cluster/nextid 2>/dev/null | tr -d '[:space:]"')" || true
  fi
  if [[ "$id" =~ ^[0-9]+$ ]] && (( id >= 100 )); then
    echo "$id"
    return 0
  fi
  local used candidate=200
  used="$(pct list 2>/dev/null | awk 'NR>1 {print $1}')" || true
  while grep -qx "$candidate" <<<"$used"; do
    candidate=$((candidate + 1))
  done
  echo "$candidate"
}

ct_hostname_of() {
  pct config "$1" 2>/dev/null | awk -F': ' '/^hostname:/ {print $2; exit}' || true
}

ensure_template() {
  if [[ -z "$TEMPLATE" ]]; then
    pveam update >/dev/null 2>&1 || true
    TEMPLATE="$(pveam available --section system 2>/dev/null | awk '/debian-12-standard/ {print $2}' | sort -V | tail -n 1)" || true
  fi
  [[ -n "$TEMPLATE" ]] || die "Kein debian-12-standard-Template gefunden. Setze TEMPLATE=<name>."
  if ! pveam list "$TEMPLATE_STORAGE" 2>/dev/null | grep -qF "$TEMPLATE"; then
    msg_info "Lade Template ${TEMPLATE} nach ${TEMPLATE_STORAGE} (kann etwas dauern) ..."
    pveam download "$TEMPLATE_STORAGE" "$TEMPLATE" >/dev/null || die "Template-Download fehlgeschlagen: ${TEMPLATE}"
  fi
}

wait_for_container_running() {
  local i
  for i in $(seq 1 20); do
    if pct status "$CTID" 2>/dev/null | grep -q "status: running"; then
      return 0
    fi
    sleep 1
  done
  die "Container ${CTID} startet nicht (Status: $(pct status "$CTID" 2>&1 || true))."
}

wait_for_network() {
  local tries="${WAIT_RETRIES:-45}" i
  msg_info "Warte auf Netzwerk/DNS im Container ..."
  for ((i = 1; i <= tries; i++)); do
    if pct exec "$CTID" -- bash -c 'getent hosts deb.debian.org >/dev/null 2>&1' >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  die "Container ${CTID} hat kein Netzwerk/DNS (deb.debian.org nicht auflösbar). Prüfe Bridge/DHCP."
}

locate_local_checkout() {
  LOCAL_ROOT=""
  local script_path="${BASH_SOURCE[0]:-}"
  if [[ -n "$script_path" && -f "$script_path" ]]; then
    local dir
    dir="$(cd "$(dirname "$script_path")" && pwd)"
    if [[ -f "${dir}/../package.json" && -f "${dir}/../server/index.js" ]]; then
      LOCAL_ROOT="$(cd "${dir}/.." && pwd)"
    fi
  fi
}

deploy_code() {
  if [[ -n "${LOCAL_ROOT:-}" ]]; then
    msg_info "Kopiere Anwendung aus lokalem Checkout (${LOCAL_ROOT}) in den Container ..."
    tar -C "$LOCAL_ROOT" -czf - \
      package.json package-lock.json server static deploy README.md \
      | pct exec "$CTID" -- bash -c 'set -e; mkdir -p /opt/hyperagent; rm -rf /opt/hyperagent/server /opt/hyperagent/static /opt/hyperagent/deploy; tar -xzf - -C /opt/hyperagent'
  else
    msg_info "Lade Anwendung aus ${REPO_NAME} in den Container ..."
    # Im frischen Debian-LXC ist wget vorhanden, curl dagegen nicht.
    pct exec "$CTID" -- bash -c "set -euo pipefail; tmp=\$(mktemp); if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 --max-time 180 '${ARCHIVE_URL}' -o \"\$tmp\"; else wget -q --timeout=60 --tries=3 -O \"\$tmp\" '${ARCHIVE_URL}'; fi; test -s \"\$tmp\"; mkdir -p /opt/hyperagent; rm -rf /opt/hyperagent/server /opt/hyperagent/static /opt/hyperagent/deploy; tar -xzf \"\$tmp\" --strip-components=1 -C /opt/hyperagent; rm -f \"\$tmp\""
  fi
}

get_ct_ip() {
  local ip=""
  if [[ "$NET_IP" != "dhcp" ]]; then
    ip="${NET_IP%%/*}"
  else
    ip="$(pct exec "$CTID" -- hostname -I 2>/dev/null | awk '{print $1}')" || true
  fi
  echo "${ip:-<CONTAINER-IP>}"
}

print_summary() {
  local mode="$1" ct_ip="$2"
  echo ""
  if [[ "$mode" == "update" ]]; then
    msg_ok "${APP} erfolgreich aktualisiert (CT ${CTID}, onboot=1)"
  else
    msg_ok "${APP} erfolgreich installiert (CT ${CTID}, onboot=1)"
  fi
  echo -e "  ${BL}WebUI${CL}     : http://${ct_ip}:${PORT}"
  echo -e "  ${BL}Container${CL} : CT ${CTID} (${HN}), ${CORE_COUNT} vCPU / ${RAM_SIZE} MB RAM / ${DISK_SIZE} GB Disk"
  echo -e "  ${BL}Code${CL}      : /opt/hyperagent · Daten: /var/lib/hyperagent/data (bleiben bei Updates erhalten)"
  echo -e "  ${BL}Service${CL}   : ${SERVICE_NAME} (systemd, Chrome + Xvfb)"
  echo -e "  ${BL}Nächster Schritt${CL}: WebUI öffnen → ⚙️ Einstellungen → API-Key speichern (OpenAI, Anthropic, Gemini, DeepSeek oder OpenRouter)."
  echo -e "  ${BL}Logs${CL}      : pct exec ${CTID} -- journalctl -u ${SERVICE_NAME} -f"
  echo -e "  ${BL}Update${CL}    : CTID=${CTID} bash -c \"\$(wget -qLO - ${REPO_RAW}/install/${SCRIPT_FILE})\""
}

# ── Hauptablauf ─────────────────────────────────────────────────────────────

header_info
echo -e "${DGN}${APP} – Proxmox LXC Installer${CL}"
echo -e "${DGN}Repo: ${REPO_RAW}${CL}"
echo ""

[[ $EUID -eq 0 || "${ALLOW_NONROOT:-0}" == "1" ]] || die "Bitte als root auf dem Proxmox-VE-Host ausführen."
command -v pct >/dev/null 2>&1 || die "pct nicht gefunden – dieses Script gehört auf einen Proxmox-VE-Host."
command -v pveam >/dev/null 2>&1 || die "pveam nicht gefunden – kein Proxmox-VE-Host?"
command -v curl >/dev/null 2>&1 || die "curl wird benötigt."

validate_inputs
locate_local_checkout

MODE="install"
if [[ -z "${CTID:-}" ]]; then
  CTID="$(find_next_id)"
fi

if pct status "$CTID" &>/dev/null; then
  if pct config "$CTID" 2>/dev/null | grep -q "${CT_MARK}"; then
    MODE="update"
    msg_info "CT ${CTID} ist eine bestehende ${APP}-Installation → Update-Modus"
    if pct status "$CTID" 2>/dev/null | grep -q "status: stopped"; then
      msg_info "Starte gestoppten Container ..."
      pct start "$CTID"
      wait_for_container_running
    fi
    CUR_HN="$(ct_hostname_of "$CTID")"
    if [[ -n "$CUR_HN" && "$CUR_HN" != "$HN" ]]; then
      msg_info "Benenne Container um: ${CUR_HN} → ${HN}"
      pct set "$CTID" --hostname "$HN" >/dev/null 2>&1 || msg_error "Hostname konnte nicht gesetzt werden (weiter)."
    fi
  else
    OLD_CTID="$CTID"
    CTID="$(find_next_id)"
    while pct status "$CTID" &>/dev/null; do
      CTID=$((CTID + 1))
    done
    msg_error "CT ${OLD_CTID} existiert bereits und gehört nicht zu ${APP}."
    msg_ok "Verwende stattdessen die nächste freie CT-ID: ${CTID}"
  fi
fi

if [[ "$MODE" == "install" ]]; then
  echo -e "${DGN}Einstellungen:${CL}"
  echo -e "  CT-ID     : ${CTID}"
  echo -e "  Hostname  : ${HN}"
  echo -e "  Ressourcen: ${CORE_COUNT} vCPU / ${RAM_SIZE} MB RAM / ${DISK_SIZE} GB Disk (${STORAGE})"
  echo -e "  Netzwerk  : ${BRG} (${NET_IP}${NET_GW:+, gw=${NET_GW}})"
  echo -e "  WebUI     : Port ${PORT}"
  if [[ "${FORCE:-0}" != "1" && -t 0 ]]; then
    read -rp "Installation starten? [j/N]: " CONFIRM
    [[ "${CONFIRM,,}" == "j" || "${CONFIRM,,}" == "y" ]] || die "Abgebrochen."
  fi

  ensure_template
  msg_info "Erstelle LXC-Container ${CTID} (Debian 12, unprivilegiert, nesting=1, onboot=1) ..."
  NET_OPTS="name=eth0,bridge=${BRG},ip=${NET_IP}"
  if [[ -n "$NET_GW" ]]; then
    NET_OPTS+=",gw=${NET_GW}"
  fi
  pct create "$CTID" "${TEMPLATE_STORAGE}:vztmpl/${TEMPLATE}" \
    --hostname "$HN" \
    --cores "$CORE_COUNT" \
    --memory "$RAM_SIZE" \
    --swap "$SWAP" \
    --rootfs "${STORAGE}:${DISK_SIZE}" \
    --net0 "$NET_OPTS" \
    --unprivileged 1 \
    --features nesting=1 \
    --onboot 1 \
    --ostype debian \
    --description "${CT_MARK}: ${APP} Web-UI (Port ${PORT})" >/dev/null
  msg_ok "Container ${CTID} erstellt"

  msg_info "Starte Container ..."
  pct start "$CTID"
  wait_for_container_running
  msg_ok "Container läuft"
fi

wait_for_network
deploy_code

msg_info "Installiere HyperAgent Studio im Container (Node 22, Chrome, Xvfb, npm-Pakete – einige Minuten) ..."
pct exec "$CTID" -- env APP_DIR=/opt/hyperagent DATA_DIR=/var/lib/hyperagent PORT="$PORT" \
  bash /opt/hyperagent/deploy/install-inner.sh 2>&1 | tee -a "$LOG_FILE"

if ! pct exec "$CTID" -- systemctl is-active "$SERVICE_NAME" 2>/dev/null | grep -qx "active"; then
  die "Service ${SERVICE_NAME} ist im Container nicht aktiv."
fi

CT_IP="$(get_ct_ip)"
print_summary "$MODE" "$CT_IP"
