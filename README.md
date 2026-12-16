# 🤖 HyperAgent Studio – Web-UI für HyperAgent

Self-hosted Web-Oberfläche für [HyperAgent](https://github.com/hyperbrowserai/HyperAgent)
(`@hyperbrowser/agent`, AGPL-3.0) – KI-gesteuerte Browser-Automatisierung in natürlicher
Sprache, verpackt als **Proxmox-LXC mit Community-Scripts-Einzeiler**.

Repo: [github.com/HatchetMan111/HyperAgentServer](https://github.com/HatchetMan111/HyperAgentServer)

Kein CLI-Gefummel mehr: Aufgabe tippen, live zusehen, wie der Browser-Agent plant und
klickt, Ergebnis kopieren oder Action-Cache herunterladen.

## Was die UI kann

- **Neue Aufgabe:** natürliche Sprache + optionale Start-URL, Beispiel-Chips
- **Live-Timeline (SSE):** jeder Agent-Schritt mit Gedanken, Aktion, Parametern (aufklappbar)
  und Erfolg/Fehler-Meldung; Ergebnis erscheint direkt nach Abschluss
- **Steuerung:** Pause / Fortsetzen / Stopp (auch Warteschlange), Erneut ausführen, Löschen
- **Verlauf:** letzte 50 Aufgaben (JSON unter `data/runs.json`), persistiert über Neustarts
- **Einstellungen:** Provider/Modell, API-Keys (lokal gespeichert, in der UI maskiert),
  max. Schritte, Nebenläufigkeit (1–3), visueller Modus, DOM-Cache, CDP-Aktionen,
  Chrome-Argumente
- **Provider:** OpenAI, Anthropic Claude, Google Gemini, DeepSeek und OpenRouter
  (OpenAI-kompatibler Endpoint `https://openrouter.ai/api/v1`; Modell muss Tool-Calling können)
- **Action-Cache:** als JSON pro Aufgabe herunterladbar
- **Kein Login** – gedacht für LAN/VPN-Betrieb in einem isolierten Container

## Architektur

```
Browser (Web-UI, statisches HTML/CSS/JS)
        │  REST + SSE
        ▼
Node.js 22 · Express · @hyperbrowser/agent (v1.1.2)
        │  startet Google Chrome (Channel "chrome")
        ▼
Chrome (headless:false → läuft unter Xvfb) ──► Websites
        │
        ▼
LLM-API (OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter)
```

- **Backend:** `server/` (Express, JSON-Dateien für Einstellungen/Verlauf, kein Docker)
- **Frontend:** `static/` (kein Build-Schritt, kein Bundler)
- **Warum Xvfb?** Der lokale Browser-Provider von HyperAgent startet Chrome mit
  `headless: false` und `channel: "chrome"`. Der systemd-Service wrappt deshalb
  `xvfb-run`; es wird echtes Google Chrome benötigt.
- **Daten:** `/var/lib/hyperagent/data/{settings.json,runs.json}` (bleiben bei Updates erhalten)
- **Code:** `/opt/hyperagent`
- **Service:** `hyperagent-ui` (systemd, User `hyperagent`)

## Alles in einem LXC – Backend, Frontend und Browser

Der Einzeiler richtet **alles auf einmal** in einem einzigen LXC ein – es gibt keinen
separaten Backend-Container oder zusätzlichen Dienst:

| Bestandteil | Enthalten? | Wo / was |
|---|---|---|
| **Backend** | ✅ | `server/` – Express-API, Task-Runner mit `@hyperbrowser/agent`, SSE-Streaming, Warteschlange, JSON-Speicher |
| **Frontend/Web-UI** | ✅ | `static/` – HTML/CSS/JS ohne Build-Schritt, wird vom Backend ausgeliefert |
| **Runtime** | ✅ | Node.js 22, Google Chrome stable, Xvfb + Fonts |
| **Service** | ✅ | systemd-Unit `hyperagent-ui` (Autostart `onboot=1`, `Restart=always`) |
| **Konfiguration/Keys** | ⚠️ nur der Key | wird nach der Installation einmalig in der Web-UI hinterlegt (oder per Umgebungsvariable) |

Nach dem Lauf ist nur noch ein Schritt nötig: WebUI öffnen und den **API-Key** in den
Einstellungen speichern.

## Installation auf Proxmox VE

Auf dem Proxmox-Host als `root`:

```bash
bash -c "$(wget -qLO - https://raw.githubusercontent.com/HatchetMan111/HyperAgentServer/main/install/hyperagent.sh)"
```

> Alternativ lokal aus einem Checkout (kopiert `package.json`, `server/`, `static/`
> und `deploy/` direkt aus dem Ordner in den Container – praktisch für Entwicklung):
> ```bash
> bash install/hyperagent.sh
> ```

Der Installer:

1. erstellt einen **unprivilegierten Debian-12-LXC** (Default: 2 vCPU / 4 GB RAM /
   10 GB Disk, `nesting=1`, `onboot=1`, DHCP, Port **8786**)
2. lädt den App-Code (Backend + Frontend) nach `/opt/hyperagent`
3. installiert im Container Node.js 22, Google Chrome stable, Xvfb, Fonts, npm-Pakete
   inkl. `@hyperbrowser/agent`
4. richtet den systemd-Service `hyperagent-ui` ein
   (`xvfb-run -a -s "-screen 0 1920x1080x24" node /opt/hyperagent/server/index.js`)
5. prüft `systemctl is-active` und `http://127.0.0.1:8786/api/health`
6. gibt die fertige WebUI-URL aus

### Optionen (Env vor dem Befehl)

| Variable | Default | Bedeutung |
|---|---|---|
| `CTID` | nächste freie | Container-ID (bei Managed-CT → Update-Modus) |
| `PORT` | `8786` | WebUI-Port |
| `HN` | `hyperagent-ui` | Hostname des CT |
| `CORE_COUNT` / `RAM_SIZE` / `SWAP` / `DISK_SIZE` | `2` / `4096` / `1024` / `10` | Ressourcen |
| `STORAGE` / `TEMPLATE_STORAGE` | `local-lvm` / `local` | Storages |
| `BRG` / `NET_IP` / `NET_GW` | `vmbr0` / `dhcp` | Netzwerk |
| `TEMPLATE` | neuestes `debian-12-standard` | explizites Template |
| `FORCE=1` | – | Bestätigungsfrage überspringen |
| `DEBUG=1` | – | voller `bash -x`-Trace |

Beispiel: `CTID=150 PORT=8786 bash -c "$(wget -qLO - …)"`

### Idempotenz / Update

Der Einzeiler kann beliebig oft erneut ausgeführt werden:

- CT existiert und trägt den Marker `hyperagent-ui-managed` → **Update-Modus**
  (Code neu kopieren, `npm ci`, Service neu starten; `/var/lib/hyperagent/data` bleibt erhalten)
- CT existiert und gehört zu einem anderen Projekt → Installer weicht automatisch auf die
  nächste freie CT-ID aus

```bash
# Update (Beispiel CT 150):
CTID=150 bash -c "$(wget -qLO - https://raw.githubusercontent.com/HatchetMan111/HyperAgentServer/main/install/hyperagent.sh)"

# Deinstallation:
pct stop 150 && pct destroy 150
```

## Benutzung

1. WebUI öffnen: `http://<CT-IP>:8786`
2. **⚙️ Einstellungen** → Provider/Modell wählen, **API-Key** eingeben → *Speichern*
   (der Key wird lokal gespeichert und nur maskiert zurückgegeben; ohne Key zeigt die
   UI oben ein Banner und öffnet beim Startversuch direkt die Einstellungen)
3. Aufgabe formulieren – z. B. „Öffne https://example.com und nenne mir den Seitentitel“ –
   optional Start-URL setzen, **▶ Aufgabe starten**
4. Live-Timeline verfolgen; bei Bedarf **Pause**, **Fortsetzen**, **Stopp**
5. Ergebnis lesen/kopieren, **Action-Cache** herunterladen, **Erneut ausführen** oder löschen

Die komplette Aufgabe läuft im Backend: Das Frontend schickt den Task an
`POST /api/tasks`, das Backend startet HyperAgent mit Chrome unter Xvfb, streamt die
Schritte per SSE zurück in die Timeline und speichert Ergebnis + Verlauf unter
`/var/lib/hyperagent/data/`.

### API-Keys

Keys können auf zwei Wegen hinterlegt werden:

1. **UI-Einstellungen** (empfohlen) → `settings.json` unter `/var/lib/hyperagent/data`
   (chmod 600, gehört dem Service-User `hyperagent`; wird nie im Klartext ausgeliefert)
2. **Umgebungsvariablen** als Fallback: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
   `GEMINI_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`
   – z. B. in `/opt/hyperagent/.env` (systemd liest sie über `EnvironmentFile=`):

```dotenv
OPENAI_API_KEY=sk-...
```

Danach im Container `systemctl restart hyperagent-ui`. Ein in der UI gespeicherter Key
hat Vorrang vor der Umgebungsvariable. Über die Checkbox „Gespeicherten Key entfernen“
lässt sich ein gespeicherter Key wieder löschen (danach greift ggf. die Env-Variable).

### Einstellungen im Detail

| Einstellung | Bedeutung |
|---|---|
| Provider / Modell | LLM für neue Aufgaben; Modell ist frei editierbar (Datalist mit Vorschlägen) |
| Max. Schritte | Obergrenze pro Aufgabe (1–100; Default 30) |
| Gleichzeitige Aufgaben | 1–3 (Default 1; jede Aufgabe startet einen eigenen Chrome) |
| Visueller Modus | Screenshots + Overlays (teurer, robuster bei komplexen Layouts) |
| DOM-Cache | DOM-Snapshot zwischen Schritten wiederverwenden |
| CDP-Aktionen | native Chrome-DevTools-Aktionen (Default an; bei Problemen abschalten) |
| Chrome-Argumente | Default `--no-sandbox --disable-dev-shm-usage --disable-gpu` (LXC-tauglich; alternativ leer lassen, wenn Sandbox funktioniert) |

### API (für eigene Clients/Automation)

| Methode | Pfad | Zweck |
|---|---|---|
| `GET` | `/api/health` | Healthcheck (`ok`, Version, Modus, aktive/queued Aufgaben) |
| `GET` | `/api/settings` | Einstellungen + Provider-Katalog inkl. maskiertem Key-Status |
| `PUT` | `/api/settings` | Einstellungen ändern (`keys`, `removeKeys`, Defaults, `chromeArgs`) |
| `POST` | `/api/tasks` | Aufgabe starten (`task`, `url?`, `provider?`, `model?`, `maxSteps?`, `visualMode?`, `useDomCache?`, `cdpActions?`) |
| `GET` | `/api/tasks` | Verlauf (Zusammenfassungen) |
| `GET` | `/api/tasks/:id` | Detail inkl. Schritte |
| `GET` | `/api/tasks/:id/events` | SSE: `snapshot`, `step`, `status`, `complete` |
| `POST` | `/api/tasks/:id/pause` | pausieren |
| `POST` | `/api/tasks/:id/resume` | fortsetzen |
| `POST` | `/api/tasks/:id/cancel` | abbrechen (auch queued) |
| `DELETE` | `/api/tasks/:id` | beendete Aufgabe löschen |
| `GET` | `/api/tasks/:id/action-cache` | Action-Cache als JSON-Download |

## Entwicklung & Tests

```bash
npm install          # Express + @hyperbrowser/agent (Chrome nicht nötig für Mock)
npm run dev          # Server im Mock-Modus (Port 8786, Demo ohne Browser/LLM)
npm start            # Echtbetrieb (braucht Chrome+Xvfb+API-Key)
npm test             # 15 Tests (API + Real-Runner mit Fake-Agent, node --test, Temp-Datenordner)

bash harness/run.sh  # Installer-Tests gegen gemockte pct/pveam/pvesh + shellcheck
```

Stand: **15 npm-Tests grün**, **Harness 42/42 Checks grün** (Neuinstallation, Update,
Fremd-CT-Ausweich, Remote-Zweig, Validierung, `shellcheck` sauber).

## Verifiziert auf Proxmox

Der komplette Ablauf wurde auf **Proxmox VE 9.1** in einem unprivilegierten
Debian-12-LXC (CT 109, 2 vCPU / 4 GB RAM / 10 GB Disk, `nesting=1`) getestet:

- Einzeiler-Installation inkl. Update-Modus, Node.js v22.24.0, Google Chrome 159,
  Xvfb; Service `hyperagent-ui` aktiv, WebUI per HTTP 200 erreichbar
- Echter Chrome-Start unter Xvfb als Service-User `hyperagent` (Beispielseite geladen)
- End-to-End-Task über die Web-UI → Backend → HyperAgent → Chrome → LLM-Aufruf → SSE →
  Ergebnis + Action-Cache (mit lokalem OpenAI-kompatiblem Test-Endpunkt; für echte
  Provider einfach den API-Key in den Einstellungen hinterlegen)
- `pct reboot` des Containers: Service startet automatisch und ist nach wenigen Sekunden
  wieder `healthy`

Mock-Modus (`HYPERAGENT_MOCK=1`): simuliert eine Aufgabe mit 4 Schritten und einem
Demo-Ergebnis – ideal für UI-Entwicklung/Preview ohne API-Kosten.
Wichtige Env-Variablen: `PORT` (8786), `HOST` (0.0.0.0), `HYPERAGENT_DATA_DIR`
(Standard `./data`), `HYPERAGENT_MOCK=1`, `HYPERAGENT_MOCK_DELAY_MS`, `HYPERAGENT_DEBUG=1`
(aktiviert HyperAgent-Debug-Artefakte unter `<data>/debug/<taskId>`), `HYPERAGENT_HISTORY_LIMIT`.

## Logs & Troubleshooting

```bash
pct exec <CTID> -- systemctl status hyperagent-ui
pct exec <CTID> -- journalctl -u hyperagent-ui -f
pct exec <CTID> -- journalctl -u hyperagent-ui -n 100 --no-pager
pct exec <CTID> -- curl -s http://127.0.0.1:8786/api/health
```

- **„Kein API-Key für …“** → Key in den Einstellungen speichern oder Env-Variable setzen.
- **Chrome startet nicht:** Chrome-Argumente prüfen (Default enthält `--no-sandbox`,
  `--disable-dev-shm-usage`); Xvfb läuft über den Service. Bei Bedarf
  `google-chrome --version` im CT testen.
- **Agent hängt / wiederholt Fehlschläge:** `maxSteps` senken, `CDP-Aktionen` aus,
  ggf. `Visueller Modus` an; günstigeres Modell mit Tool-Calling wählen.
- **Aufgabe nach Neustart „Fehlgeschlagen“:** laufende Aufgaben werden beim Serverstart
  als unterbrochen markiert (Chrome-Session ist weg).
- **Kosten:** jeder Schritt ist ein LLM-Aufruf; Action-Cache + günstige Modelle senken sie.

## Sicherheitshinweise

- **Kein Login** – nur im LAN/VPN betreiben, nicht direkt ins Internet exponieren.
- Der LXC ist unprivilegiert und isoliert; API-Keys liegen nur im Container
  (`/var/lib/hyperagent/data/settings.json`, chmod 600 durch den Service).
- Chrome läuft im Container standardmäßig mit `--no-sandbox` (notwendig je nach
  LXC-Sandbox-Konfiguration). Falls die Sandbox im eigenen Setup funktioniert, kann das
  Flag in den Einstellungen entfernt werden.
- Automatisierte Zugriffe auf Websites können deren Nutzungsbedingungen berühren –
  Verantwortung liegt beim Betreiber.

## Lizenz

HyperAgent (`@hyperbrowser/agent`) steht unter **AGPL-3.0** (Copyright S2 Labs Inc.).
Diese UI ist ein eigenständiger Wrapper um die unveränderte npm-Abhängigkeit.
