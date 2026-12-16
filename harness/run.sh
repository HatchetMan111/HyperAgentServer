#!/usr/bin/env bash
# ============================================================================
#  HyperAgentServer – Harness (Tests ohne echten Proxmox-Host)
# ============================================================================
# Prüft:
#   1. bash -n / shellcheck für Installer, Inner-Script und Harness
#   2. Host-Installer gegen gemockte pct/pveam/pvesh-Binaries:
#      - Neuinstallation (CT-Anlage, Flags, innerer Lauf, Summary)
#      - Update-Modus (kein pct create, gestoppter CT wird gestartet, Hostname-Sync)
#      - Fremder CT → Ausweichen auf nächste freie ID
#      - Remote-Zweig (kein lokaler Checkout → Download im CT)
#      - Eingabe-Validierung (ungültiger Port)
# ============================================================================
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

PASS=0
FAIL=0

ok()   { printf '  ✅ %s\n' "$1"; PASS=$((PASS + 1)); }
fail() { printf '  ❌ %s\n' "$1"; FAIL=$((FAIL + 1)); }

assert_contains() {
  local file="$1" needle="$2" desc="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then
    ok "$desc"
  else
    fail "$desc"
    printf '     – fehlt in %s: %s\n' "$file" "$needle"
  fi
}

assert_not_contains() {
  local file="$1" needle="$2" desc="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then
    fail "$desc"
    printf '     – unerwartet in %s: %s\n' "$file" "$needle"
  else
    ok "$desc"
  fi
}

assert_file_contains() {
  local file="$1" needle="$2" desc="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then
    ok "$desc"
  else
    fail "$desc"
    printf '     – fehlt in %s: %s\n' "$file" "$needle"
  fi
}

# ── 1. Statische Checks ────────────────────────────────────────────────────
echo "── Statische Checks ──"
for f in install/hyperagent.sh deploy/install-inner.sh harness/run.sh; do
  if bash -n "$ROOT/$f" 2>"$TMP/syntax.err"; then
    ok "bash -n $f"
  else
    fail "bash -n $f"
    cat "$TMP/syntax.err" | sed 's/^/     /'
  fi
done

if command -v shellcheck >/dev/null 2>&1; then
  for f in install/hyperagent.sh deploy/install-inner.sh harness/run.sh; do
    if shellcheck -S warning "$ROOT/$f" >"$TMP/sc.out" 2>&1; then
      ok "shellcheck $f"
    else
      fail "shellcheck $f"
      sed 's/^/     /' "$TMP/sc.out"
    fi
  done
else
  echo "  ℹ️  shellcheck nicht installiert – übersprungen"
fi

# ── Mocks aufbauen ─────────────────────────────────────────────────────────
BIN="$TMP/bin"
mkdir -p "$BIN"

cat >"$BIN/pvesh" <<'MOCK'
#!/usr/bin/env bash
echo "pvesh $*" >> "$MOCK_STATE/calls.log"
if [[ "${1:-}" == "get" && "${2:-}" == "/cluster/nextid" ]]; then
  echo "${MOCK_NEXTID:-140}"
  exit 0
fi
exit 0
MOCK

cat >"$BIN/pveam" <<'MOCK'
#!/usr/bin/env bash
echo "pveam $*" >> "$MOCK_STATE/calls.log"
case "${1:-}" in
  available) echo "system debian-12-standard_12.7-1_amd64.tar.zst" ;;
  list) echo "local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst" ;;
  update|download) ;;
esac
exit 0
MOCK

cat >"$BIN/pct" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
echo "pct $*" >> "$MOCK_STATE/calls.log"
cmd="${1:-}"
shift || true
case "$cmd" in
  status)
    id="${1:-}"
    if [[ ! -d "$MOCK_STATE/cts/$id" ]]; then
      echo "Configuration file for CT $id does not exist" >&2
      exit 1
    fi
    echo "status: $(cat "$MOCK_STATE/cts/$id/status" 2>/dev/null || echo running)"
    ;;
  config)
    id="${1:-}"
    [[ -d "$MOCK_STATE/cts/$id" ]] || exit 1
    cat "$MOCK_STATE/cts/$id/config"
    ;;
  create)
    id="${1:-}"; shift || true
    mkdir -p "$MOCK_STATE/cts/$id"
    hostname="" desc="" rootfs=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --hostname) hostname="${2:-}"; shift 2 ;;
        --description) desc="${2:-}"; shift 2 ;;
        --rootfs) rootfs="${2:-}"; shift 2 ;;
        *) shift ;;
      esac
    done
    printf 'hostname: %s\ndescription: %s\nrootfs: %s\n' "$hostname" "$desc" "$rootfs" > "$MOCK_STATE/cts/$id/config"
    echo "stopped" > "$MOCK_STATE/cts/$id/status"
    echo "event: create $id" >> "$MOCK_STATE/events.log"
    ;;
  start)
    id="${1:-}"
    mkdir -p "$MOCK_STATE/cts/$id"
    echo "running" > "$MOCK_STATE/cts/$id/status"
    echo "event: start $id" >> "$MOCK_STATE/events.log"
    ;;
  stop)
    id="${1:-}"
    if [[ -d "$MOCK_STATE/cts/$id" ]]; then echo "stopped" > "$MOCK_STATE/cts/$id/status"; fi
    ;;
  set)
    id="${1:-}"; shift || true
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--hostname" ]]; then
        sed -i "s/^hostname:.*/hostname: ${2:-}/" "$MOCK_STATE/cts/$id/config"
        shift 2
      else
        shift
      fi
    done
    ;;
  list)
    echo "ID   Status  Lock  Name"
    for d in "$MOCK_STATE"/cts/*; do
      [[ -d "$d" ]] || continue
      id="$(basename "$d")"
      hn="$(awk -F': ' '/^hostname:/ {print $2}' "$d/config" 2>/dev/null || true)"
      echo "$id running 0 $hn"
    done
    ;;
  exec)
    id="${1:-}"; shift || true
    if [[ "${1:-}" == "--" ]]; then shift; fi
    if [[ ! -t 0 ]]; then cat >/dev/null 2>&1 || true; fi
    echo "pct exec $id -- $*" >> "$MOCK_STATE/events.log"
    joined="$*"
    case "$joined" in
      *"getent hosts deb.debian.org"*) exit 0 ;;
      *"hostname -I"*) echo "${MOCK_CT_IP:-10.120.1.199}"; exit 0 ;;
      *"systemctl is-active"*) echo "active"; exit 0 ;;
      *"install-inner.sh"*)
        echo "INNER_RUN: $joined"
        echo "event: inner-run" >> "$MOCK_STATE/events.log"
        exit 0
        ;;
      *"journalctl"*) echo "(mock journal)"; exit 0 ;;
      *) exit 0 ;;
    esac
    ;;
  *)
    exit 0
    ;;
esac
MOCK

chmod +x "$BIN/pvesh" "$BIN/pveam" "$BIN/pct"

# Helfer: Installer mit Mock-Umgebung ausführen
run_case() {
  local case_dir="$1" script_path="$2"
  shift 2
  mkdir -p "$case_dir/state/cts"
  local rc=0
  env PATH="$BIN:$PATH" \
      MOCK_STATE="$case_dir/state" \
      ALLOW_NONROOT=1 \
      FORCE=1 \
      WAIT_RETRIES=1 \
      LOG_FILE="$case_dir/install.log" \
      MOCK_CT_IP="10.120.1.199" \
      MOCK_NEXTID="${MOCK_NEXTID:-140}" \
      "$@" \
      bash "$script_path" < /dev/null > "$case_dir/out.log" 2>&1 || rc=$?
  echo "$rc" > "$case_dir/rc"
  return 0
}

precreate_ct() {
  local state="$1" id="$2" hostname="$3" description="$4" status="$5"
  mkdir -p "$state/cts/$id"
  printf 'hostname: %s\ndescription: %s\n' "$hostname" "$description" > "$state/cts/$id/config"
  echo "$status" > "$state/cts/$id/status"
  : > "$state/calls.log"
  : > "$state/events.log"
}

# ── 2. Neuinstallation ─────────────────────────────────────────────────────
echo "── Fall 1: Neuinstallation ──"
C="$TMP/c1"
run_case "$C" "$ROOT/install/hyperagent.sh" CTID=140 PORT=8787 MOCK_NEXTID=140
if [[ "$(cat "$C/rc")" == "0" ]]; then ok "Exit-Code 0"; else fail "Exit-Code 0 (ist $(cat "$C/rc"))"; tail -20 "$C/out.log" | sed 's/^/     /'; fi
assert_contains "$C/out.log" "erfolgreich installiert" "Summary: installiert"
assert_contains "$C/out.log" "http://10.120.1.199:8787" "Summary: WebUI-URL"
assert_contains "$C/state/calls.log" "pct create 140" "pct create 140 aufgerufen"
assert_contains "$C/state/calls.log" "--hostname hyperagent-ui" "Hostname hyperagent-ui"
assert_contains "$C/state/calls.log" "--features nesting=1" "Nesting aktiviert"
assert_contains "$C/state/calls.log" "--unprivileged 1" "Unprivilegiert"
assert_contains "$C/state/calls.log" "--onboot 1" "Autostart onboot"
assert_contains "$C/state/calls.log" "debian-12-standard_12.7-1_amd64.tar.zst" "Debian-12-Template verwendet"
assert_contains "$C/state/calls.log" "PORT=8787" "PORT an Inner-Script übergeben"
assert_contains "$C/state/events.log" "event: inner-run" "Inner-Installer lief"
assert_contains "$C/state/cts/140/config" "hyperagent-ui-managed" "CT-Marker gesetzt"
assert_contains "$C/state/cts/140/config" "hostname: hyperagent-ui" "CT-Hostname gesetzt"
if [[ "$(cat "$C/state/cts/140/status")" == "running" ]]; then ok "CT läuft"; else fail "CT läuft"; fi

# ── 3. Update-Modus ────────────────────────────────────────────────────────
echo "── Fall 2: Update bestehender Installation ──"
C="$TMP/c2"
precreate_ct "$C/state" 140 "alter-name" "hyperagent-ui-managed" "stopped"
run_case "$C" "$ROOT/install/hyperagent.sh" CTID=140 PORT=8788 MOCK_NEXTID=140
if [[ "$(cat "$C/rc")" == "0" ]]; then ok "Exit-Code 0"; else fail "Exit-Code 0 (ist $(cat "$C/rc"))"; tail -20 "$C/out.log" | sed 's/^/     /'; fi
assert_contains "$C/out.log" "Update-Modus" "Update-Modus erkannt"
assert_contains "$C/out.log" "erfolgreich aktualisiert" "Summary: aktualisiert"
assert_contains "$C/out.log" "http://10.120.1.199:8788" "Summary: WebUI-URL (neuer Port)"
assert_not_contains "$C/state/calls.log" "pct create" "kein pct create beim Update"
assert_contains "$C/state/calls.log" "pct start 140" "gestoppter CT gestartet"
assert_contains "$C/state/calls.log" "pct set 140 --hostname hyperagent-ui" "Hostname synchronisiert"
assert_contains "$C/state/events.log" "event: inner-run" "Inner-Installer lief"
assert_contains "$C/state/cts/140/config" "hostname: hyperagent-ui" "Hostname in Config aktualisiert"

# ── 4. Fremder CT → nächste freie ID ───────────────────────────────────────
echo "── Fall 3: CT-ID-Kollision mit fremdem Projekt ──"
C="$TMP/c3"
precreate_ct "$C/state" 141 "fremdprojekt" "other-project-managed" "running"
run_case "$C" "$ROOT/install/hyperagent.sh" CTID=141 PORT=8789 MOCK_NEXTID=145
if [[ "$(cat "$C/rc")" == "0" ]]; then ok "Exit-Code 0"; else fail "Exit-Code 0 (ist $(cat "$C/rc"))"; tail -20 "$C/out.log" | sed 's/^/     /'; fi
assert_contains "$C/out.log" "existiert bereits und gehört nicht" "Kollision gemeldet"
assert_contains "$C/out.log" "nächste freie CT-ID: 145" "Ausweich-ID 145"
assert_contains "$C/state/calls.log" "pct create 145" "CT 145 erstellt"
assert_not_contains "$C/state/calls.log" "pct create 141" "CT 141 unangetastet"

# ── 5. Remote-Zweig (kein lokaler Checkout) ────────────────────────────────
echo "── Fall 4: Remote-Zweig ohne lokalen Checkout ──"
C="$TMP/c4"
mkdir -p "$TMP/solo/install"
cp "$ROOT/install/hyperagent.sh" "$TMP/solo/install/hyperagent.sh"
run_case "$C" "$TMP/solo/install/hyperagent.sh" CTID=146 PORT=8790 MOCK_NEXTID=146
if [[ "$(cat "$C/rc")" == "0" ]]; then ok "Exit-Code 0"; else fail "Exit-Code 0 (ist $(cat "$C/rc"))"; tail -20 "$C/out.log" | sed 's/^/     /'; fi
assert_contains "$C/state/events.log" "archive/refs/heads/main.tar.gz" "Download-URL im CT verwendet"
assert_contains "$C/state/events.log" "wget -q --timeout=60" "wget-Fallback für frisches Debian-LXC"
assert_contains "$C/state/events.log" "event: inner-run" "Inner-Installer lief"
assert_contains "$C/out.log" "erfolgreich installiert" "Summary: installiert"

# ── 6. Validierung ─────────────────────────────────────────────────────────
echo "── Fall 5: Eingabe-Validierung ──"
C="$TMP/c5"
run_case "$C" "$ROOT/install/hyperagent.sh" CTID=147 PORT=abc MOCK_NEXTID=147
if [[ "$(cat "$C/rc")" != "0" ]]; then ok "ungültiger Port bricht ab"; else fail "ungültiger Port bricht ab"; fi
assert_contains "$C/out.log" "PORT ist ungültig" "klare Fehlermeldung"
assert_not_contains "$C/state/calls.log" "pct create" "kein Container angelegt"

echo ""
echo "══════════════════════════════════════════"
echo "  Harness-Ergebnis: ${PASS} bestanden, ${FAIL} fehlgeschlagen"
echo "══════════════════════════════════════════"
if (( FAIL > 0 )); then
  exit 1
fi
exit 0
