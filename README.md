# 🤖 HyperAgent Studio – Web-UI für HyperAgent

Self-hosted Web-Oberfläche für [HyperAgent](https://github.com/hyperbrowserai/HyperAgent)
(`@hyperbrowser/agent`, AGPL-3.0) – KI-gesteuerte Browser-Automatisierung in natürlicher
Sprache, verpackt als **Proxmox-LXC mit Community-Scripts-Einzeiler**.

Repo: [github.com/HatchetMan111/HyperAgentServer](https://github.com/HatchetMan111/HyperAgentServer)

Kein CLI-Gefummel mehr: Aufgabe tippen, live zusehen, wie der Browser-Agent plant und
klickt, Ergebnis kopieren oder Action-Cache herunterladen.

## Was die UI kann

- **Neue Aufgabe:** natürliche Sprache + optionale Start-URL, Beispiel-Chips
- **Live-Ansicht des Browsers:** echte Chrome-Screenshots aus dem Container (Standard ca.
  alle 600 ms), **roter Kreis = Klick** des Agenten, eingeblendete letzte Aktion + aktuelle
  URL; funktioniert für Website-Tests ohne extra Browser. Bilder werden nur gestreamt,
  solange die Aufgabe in der UI geöffnet ist; der letzte Frame bleibt nach Abschluss sichtbar.
  Über die Checkbox **Live-Ansicht** im Composer bzw. in den Einstellungen abschaltbar.
- **Live-Timeline (SSE):** jeder Agent-Schritt mit Gedanken, Aktion, Parametern (aufklappbar)
  und Erfolg/Fehler-Meldung; Ergebnis erscheint direkt nach Abschluss
- **Steuerung:** Pause / Fortsetzen / Stopp (auch Warteschlange), Erneut ausführen, Löschen
- **Verlauf:** letzte 50 Aufgaben (JSON unter `data/runs.json`), persistiert über Neustarts
- **Einstellungen:** Provider/Modell, API-Keys (lokal gespeichert, in der UI maskiert),
  max. Schritte, Nebenläufigkeit (1–3), visueller Modus, DOM-Cache, CDP-Aktionen,
  Live-Ansicht, Chrome-Argumente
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
- **Live-Ansicht:** Der Runner capturert den Chrome-Tab per Playwright-Screenshot
  (JPEG, Standard alle 600 ms) nur solange ein SSE-Zuschauer `?frames=1` angefordert hat,
  injiziert vorher einen Klick-Marker-Listener in alle Frames und sendet die Bilder als
  `frame`-Events; die UI hält den letzten Frame pro Aufgabe im Speicher (max. 8 Aufgaben).
  Im Mock-Modus werden statt Chrome-Screenshots generierte SVG-Frames gezeigt.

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
4. Live-Timeline und **Live-Ansicht** verfolgen (Screenshots + roter Klick-Kreis + letzte
   Aktion); bei Bedarf **Pause**, **Fortsetzen**, **Stopp**
5. Ergebnis lesen/kopieren, **Action-Cache** herunterladen, **Erneut ausführen** oder löschen

Die komplette Aufgabe läuft im Backend: Das Frontend schickt den Task an
`POST /api/tasks`, das Backend startet HyperAgent mit Chrome unter Xvfb, streamt die
Schritte und Live-Frames per SSE zurück in die Timeline und speichert Ergebnis + Verlauf unter
`/var/lib/hyperagent/data/`.

### Live-Ansicht für Website-Tests

- Chrome läuft unter Xvfb im **Desktop-Viewport 1440×900** (der Runner ergänzt
  `--window-size=1440,900`, wenn in den Chrome-Argumenten kein eigenes `--window-size=…`
  steht). So testet der Agent nicht versehentlich eine schmale Tablet-Darstellung.
- Der **rote Klick-Kreis** wird per injiziertem `mousedown`-Listener (Capture-Phase,
  `aria-hidden`, 1,5 s sichtbar) in alle Frames gezeichnet, damit man Klicks auch bei
  aktiviertem `CDP-Aktionen` sieht.
- Die Screenshots werden erst beim Öffnen der Aufgabe angefordert und stoppen, sobald die
  Aufgabe beendet oder die Seite verlassen ist. `Live-Ansicht` lässt sich pro Aufgabe im
  Composer (aufklappbares „Erweitert“-Feld) oder global in den Einstellungen deaktivieren.
- Für schnellere/kleinere Frames: `LIVE_FRAME_INTERVAL_MS` (Default `600`, effektiv min.
  `150`) und `LIVE_FRAME_QUALITY` (JPEG-Qualität, Default `60`, 25–90) als Env-Variablen
  in `/opt/hyperagent/.env` setzen und `systemctl restart hyperagent-ui`.

### Beispiel-Prompts – so bekommst du genau das, was du willst

HyperAgent arbeitet am besten mit **Ziel + Start-URL + konkretem Ablauf + Umfang +
Erfolgskriterien + Berichtsformat + Stopp-Regel**. Jede Aktion ist ein eigener LLM-Aufruf
und ein Schritt. Formulierungen wie „klick für klick alles durchchecken“ führen schnell
dazu, dass die maximale Schrittzahl erreicht wird, bevor ein Bericht abgegeben wurde.

**Copy-Paste-Vorlage:**

```text
Ziel: <Was genau soll geprüft/gefunden werden?>
Start-URL: <https://...>
Vorgehen:
1. <Schritt 1>
2. <Schritt 2>
3. <Schritt 3>
Umfang: <Stichprobe statt „jedes Element einzeln“; z. B. 2–3 Felder, 2 Regler, 1 Button>
Erfolgskriterium: <Woran erkennt man, dass es funktioniert? Fehlermeldung? Ergebnis ändert sich?>
Bericht: <z. B. „Tabelle: Bereich | OK/Fehler | Beobachtung | Repro-Schritte“>
Regeln:
- Verwende nur Element-IDs, die in der aktuellen Elementliste stehen (niemals 0-0).
- Wiederhole eine fehlgeschlagene Aktion nicht identisch, sondern wähle einen anderen Weg.
- Schließe die Aufgabe mit einem kurzen Bericht ab.
```

#### 1. Einen Rechner gezielt testen (empfohlen: 30–50 Max. Schritte)

```text
Ziel: Prüfe den Heizkurven-Rechner auf https://www.lichtvalleyapps.de/heizkurve auf Funktionsfehler.
Vorgehen:
1. Schließe einen Cookie-/Hinweis-Dialog, falls er im Weg ist.
2. Setze 3 Textfelder mit realistischen Werten (z. B. Jahres-Heizenergie 20000, Energiepreis 0,14, Wohnfläche 150).
3. Bewege 3 Regler (z. B. Taktungen, Heizbetrieb-Stunden, Wohnzimmer).
4. Klicke 1–2 Buttons (z. B. „Einstellung prüfen“ und „Berechnen“).
5. Prüfe nach jeder Änderung, ob sich Ergebnis und/oder Diagramm sichtbar aktualisiert.
Umfang: Stichproben statt jedes Feld einzeln (ca. 10–15 Aktionen insgesamt).
Bericht: Liste „Funktioniert / Fehler“ mit Feld, beobachtetem Verhalten und ggf. Repro-Schritt.
Regeln: Nur echte Element-IDs aus der aktuellen Liste verwenden (niemals 0-0). Nach einem Fehler keinen identischen Retry, sondern anderen Weg wählen. Danach mit dem Bericht abschließen.
```

#### 2. Alle Rechner einer Übersicht prüfen (groß: 80–100 Max. Schritte oder aufteilen)

Besser pro Rechner eine eigene Aufgabe starten. Wenn es doch eine große Aufgabe sein
soll, hilft eine klare Stichproben- und Berichtsregel:

```text
Ziel: Prüfe alle Rechner auf https://www.lichtvalleyapps.de/live stichprobenartig.
Vorgehen:
1. Öffne die Rechner-Übersicht, schließe Cookie-/Hinweis-Dialoge.
2. Pro Rechner: Link öffnen, 2 Eingabefelder setzen, 1 Schalter umlegen, Berechnen-Button klicken und prüfen, ob sich das Ergebnis sichtbar ändert.
3. Zurück zur Übersicht und den nächsten Rechner öffnen.
Bericht: Tabelle mit Rechner-Name, URL, Status (OK/Fehler), Kurzbeschreibung; Fehler mit Repro-Schritten.
Regeln: Nicht jedes Feld einzeln testen (pro Rechner ca. 6–8 Aktionen). Nur echte Element-IDs aus der aktuellen Liste verwenden (niemals 0-0). Kein nextChunk/prevChunk mit Dummy-ID; zum Scrollen echte Elemente oder Tastendruck (z. B. press PageDown) nutzen. Erst nach dem Bericht abschließen.
```

> In der UI „Max. Schritte“ auf **80–100** setzen, wenn wirklich alle Rechner in einem Lauf
> geprüft werden sollen. Für zuverlässige Ergebnisse lieber je Rechner eine Aufgabe mit
> 30–50 Schritten starten und danach „Erneut ausführen“ nutzen.

#### 3. Formular oder Bedienablauf auf Fehler prüfen

```text
Öffne https://www.lichtvalleyapps.de/<seite>.
Führe diesen Ablauf aus: 1) <Schritt>, 2) <Schritt>, 3) <Schritt>.
Beobachte nach jedem Schritt, ob sich die Seite sichtbar ändert oder eine Fehlermeldung erscheint.
Wenn ein Fehler auftritt: notiere Schritt, Element, sichtbare Meldung und prüfe kurz eine Alternative (z. B. anderes Feld oder direkte URL), statt denselben Klick zu wiederholen.
Ergebnis: Kurzbericht mit „Funktioniert / Fehler“ + Repro-Schritten, dann abschließen.
```

#### 4. Daten/Inhalte von einer Seite sammeln

```text
Öffne https://<URL> und extrahiere <Tabelle/Liste/Artikel> mit den Feldern <Feld 1, Feld 2, ...>.
Klicke nur Links, die für die Daten nötig sind (z. B. „Mehr laden“); keine Logins oder Formulare ausfüllen.
Fehlende Werte als „nicht gefunden“ markieren. Gib das Ergebnis als Markdown-Tabelle aus und schließe danach ab.
```

#### 5. Wiederkehrender Check (z. B. Preis oder Verfügbarkeit)

```text
Öffne https://<URL>/<produkt> und prüfe, ob <Bedingung, z. B. Preis unter 50 € / „Auf Lager“>.
Nenne Preis, Verfügbarkeit, URL und Zeitpunkt. Wenn die Seite nicht erreichbar ist oder sich die Struktur geändert hat, beschreibe kurz das Problem. Danach abschließen.
```

Für wiederkehrende Prüfungen denselben präzisen Prompt über **Erneut ausführen** starten
(oder per REST-API `POST /api/tasks` anstoßen).

#### Häufige Fehler und wie der Prompt sie vermeidet

| Meldung / Problem | Ursache | Besserer Prompt / Fix |
|---|---|---|
| „Aufgabe vor Abschluss beendet (z. B. maximale Schrittzahl erreicht)“ | Aufgabe zu groß für `maxSteps`; jedes Feld/jeder Klick kostet einen Schritt | `Max. Schritte` auf 80–100 erhöhen **oder** Aufgabe aufteilen; „Stichproben statt jedes Feld einzeln“ und „max. ca. 10–15 Aktionen“ ergänzen |
| `elementId "0-0" not present in current DOM` | Modell kopiert die Dummy-ID `0-0` aus HyperAgents Scroll-Beispiel | „Niemals 0-0; nur echte Element-IDs aus der aktuellen Liste; zum Scrollen press PageDown oder echte scrollbare Elemente“ in die Aufgabe schreiben; ggf. anderes Modell testen |
| Agent wiederholt denselben Fehler | Modell bleibt in einer Schleife hängen; HyperAgent bricht nach 5 Fehlschlägen/Waits ab | „Nach einem Fehler nicht identisch wiederholen, sondern anderen Weg wählen (anderes Element, direkte URL, Tastendruck)“ |
| Bericht fehlt trotz vieler Schritte | Agent hat bis zum Limit geklickt, aber nie `complete` erreicht | Berichtsformat und Abschlussregel explizit nennen; kleinere Aufgabe/Limit passend wählen |
| Seite braucht Login / Cookie-Zustand | Jede Aufgabe startet einen frischen Browser ohne gespeicherte Cookies/Logins | Keine Aufgaben mit Login planen; Cookie-/Hinweis-Dialog im Prompt schließen lassen |

**Faustregeln für gute Prompts:**
- **Ziel und Umfang** nennen: welche Seite, welche Elemente, wie viele Stichproben.
- **Erfolgskriterium** definieren: „Ergebnis ändert sich sichtbar“, „Meldung erscheint“, „Preis wird angezeigt“.
- **Bericht vorab festlegen**: gewünschtes Format (Liste/Tabelle) und wann Schluss ist.
- **Nicht zu kleinteilig**: „klick für klick jedes Element“ nur bei sehr hohem `maxSteps` (80–100) und am besten pro Seite/Rechner getrennt.
- **Nur echte Element-IDs**, keine Prompt-Beispiele wie `0-0`; bei Fehlern anderen Weg statt identischer Wiederholung.
- **Live-Ansicht** zum Mitverfolgen nutzen: so siehst du sofort, ob der Agent hängt oder den falschen Link klickt, und kannst abbrechen.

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
| Live-Ansicht | Chrome-Screenshots + Klick-Kreis + Aktions-Overlay im UI-Panel streamen (Default an) |
| Chrome-Argumente | Default `--no-sandbox --disable-dev-shm-usage --disable-gpu` (LXC-tauglich; alternativ leer lassen, wenn Sandbox funktioniert). Zusätzlich wird `--window-size=1440,900` angehängt, sofern nicht bereits ein eigenes `--window-size=…` enthalten ist. |

### API (für eigene Clients/Automation)

| Methode | Pfad | Zweck |
|---|---|---|
| `GET` | `/api/health` | Healthcheck (`ok`, Version, Modus, aktive/queued Aufgaben) |
| `GET` | `/api/settings` | Einstellungen + Provider-Katalog inkl. maskiertem Key-Status |
| `PUT` | `/api/settings` | Einstellungen ändern (`keys`, `removeKeys`, Defaults, `chromeArgs`) |
| `POST` | `/api/tasks` | Aufgabe starten (`task`, `url?`, `provider?`, `model?`, `maxSteps?`, `visualMode?`, `useDomCache?`, `cdpActions?`, `liveView?`) |
| `GET` | `/api/tasks` | Verlauf (Zusammenfassungen) |
| `GET` | `/api/tasks/:id` | Detail inkl. Schritte |
| `GET` | `/api/tasks/:id/events` | SSE: `snapshot`, `step`, `status`, `complete`; mit `?frames=1` zusätzlich `frame` (`{id, ts, mime, data(Base64), url}` – JPEG in Echt, SVG im Mock) |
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
npm test             # 18 Tests (API + Real-Runner mit Fake-Agent, node --test, Temp-Datenordner)

bash harness/run.sh  # Installer-Tests gegen gemockte pct/pveam/pvesh + shellcheck
```

Stand: **18 npm-Tests grün**, **Harness 42/42 Checks grün** (Neuinstallation, Update,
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
- **Live-Ansicht mit echtem Chrome + lokalem Fake-LLM:** Task „Seite öffnen → Test-Button
  klicken → abschließen“ über die UI gestartet; `frame`-Events enthielten echte
  JPEG-Screenshots im Desktop-Viewport (1440×813), die UI zeigte URL, Aktions-Overlay
  (`actElement`, danach `complete`), 3 Schritte und das Ergebnis; im Screenshot-Stream
  wurde der rote Klick-Kreis pixelbasiert nachgewiesen – sowohl mit 150-ms- als auch mit
  dem Default-Intervall 600 ms. Ohne `?frames=1` wurden keine Frames gesendet.
- `pct reboot` des Containers: Service startet automatisch und ist nach wenigen Sekunden
  wieder `healthy`

Mock-Modus (`HYPERAGENT_MOCK=1`): simuliert eine Aufgabe mit 4 Schritten und einem
Demo-Ergebnis – ideal für UI-Entwicklung/Preview ohne API-Kosten (inkl. SVG-Demo-Frames
für die Live-Ansicht).
Wichtige Env-Variablen: `PORT` (8786), `HOST` (0.0.0.0), `HYPERAGENT_DATA_DIR`
(Standard `./data`), `HYPERAGENT_MOCK=1`, `HYPERAGENT_MOCK_DELAY_MS`, `HYPERAGENT_DEBUG=1`
(aktiviert HyperAgent-Debug-Artefakte unter `<data>/debug/<taskId>`), `HYPERAGENT_HISTORY_LIMIT`,
`LIVE_FRAME_INTERVAL_MS` (Default 600, min. 150), `LIVE_FRAME_QUALITY` (Default 60, 25–90).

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
- **Keine Live-Bilder:** Checkbox „Live-Ansicht“ aktiv? Die Aufgabe muss in der UI geöffnet
  sein (nur dann werden Frames angefordert); im Mock-Modus erscheinen SVG-Demo-Frames.
  Bei sehr langsamer Verbindung `LIVE_FRAME_QUALITY` senken oder Intervall erhöhen.
- **Kosten:** jeder Schritt ist ein LLM-Aufruf; Action-Cache + günstige Modelle senken sie.
  Die Live-Ansicht verursacht keine LLM-Kosten, nur lokale Chrome-Screenshots.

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
