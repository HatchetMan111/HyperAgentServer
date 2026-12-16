"use strict";

(() => {
  const $ = (id) => document.getElementById(id);

  const ACTIVE_STATUSES = new Set(["queued", "running", "paused"]);
  const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

  const state = {
    settings: null,
    providers: [],
    runtime: { mock: false, debug: false, active: 0, queued: 0, version: "1.0.0" },
    runs: [],
    selectedRunId: null,
    currentRun: null,
    eventSource: null,
    eventSourceRunId: null,
    frames: new Map(),
  };

  let tasksSeq = 0;
  let selectSeq = 0;

  /* ── Helpers ─────────────────────────────────────────── */

  function esc(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function icon(name, cls = "") {
    return `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  }

  function getProvider(id) {
    return (state.providers || []).find((p) => p.id === id) || null;
  }

  function providerLabel(id) {
    const p = getProvider(id);
    return p ? p.label : id || "–";
  }

  function isTerminalStatus(status) {
    return TERMINAL_STATUSES.has(status);
  }

  // Neue Runs tragen liveView immer explizit; alte Runs aus der Zeit vor der
  // Live-Ansicht haben das Feld nicht und sollen kein leeres Panel zeigen.
  function hasLiveView(run) {
    if (!run) return false;
    if (run.liveView === false) return false;
    if (run.liveView === true) return true;
    return !isTerminalStatus(run.status);
  }

  function statusLabel(status) {
    const labels = {
      queued: "In Warteschlange",
      running: "Läuft",
      paused: "Pausiert",
      completed: "Abgeschlossen",
      failed: "Fehlgeschlagen",
      cancelled: "Abgebrochen",
    };
    return labels[status] || status || "Unbekannt";
  }

  function fmtDate(iso) {
    if (!iso) return "–";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "–";
    return new Intl.DateTimeFormat("de-DE", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  }

  function fmtRelative(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    const diff = Date.now() - date.getTime();
    if (Number.isNaN(diff)) return "";
    const sec = Math.max(0, Math.round(diff / 1000));
    if (sec < 50) return "gerade eben";
    const min = Math.round(sec / 60);
    if (min < 60) return `vor ${min} Min.`;
    const hours = Math.round(min / 60);
    if (hours < 24) return `vor ${hours} Std.`;
    const days = Math.round(hours / 24);
    if (days < 7) return `vor ${days} ${days === 1 ? "Tag" : "Tagen"}`;
    return fmtDate(iso);
  }

  function fmtDuration(ms) {
    if (ms == null || Number.isNaN(Number(ms))) return "–";
    const value = Math.max(0, Number(ms));
    if (value < 1000) return `${Math.round(value)} ms`;
    if (value < 60000) {
      return `${(value / 1000).toFixed(1).replace(".", ",")} s`;
    }
    const minutes = Math.floor(value / 60000);
    const seconds = Math.round((value % 60000) / 1000);
    return `${minutes} Min. ${seconds} s`;
  }

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(path, { ...options, headers });
    const contentType = response.headers.get("content-type") || "";
    let data = null;
    if (contentType.includes("application/json")) {
      try {
        data = await response.json();
      } catch (_err) {
        data = null;
      }
    }
    if (!response.ok) {
      const error = new Error(
        (data && data.error) || `Anfrage fehlgeschlagen (HTTP ${response.status})`
      );
      error.status = response.status;
      error.code = data && data.code;
      error.provider = data && data.provider;
      error.data = data;
      throw error;
    }
    return data;
  }

  function toast(message, type = "info", timeout = 4200) {
    const container = $("toast-container");
    if (!container) return;
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    const iconName = type === "error" ? "alert" : type === "success" ? "check" : "spark";
    el.innerHTML = `${icon(iconName)}<span>${esc(message)}</span>`;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transform = "translateY(6px)";
      el.style.transition = "opacity .18s ease, transform .18s ease";
      setTimeout(() => el.remove(), 220);
    }, timeout);
  }

  function handleApiError(err) {
    console.error(err);
    toast(err && err.message ? err.message : "Unbekannter Fehler.", "error", 5500);
    if (err && err.code === "MISSING_KEY") {
      openSettings(err.provider || undefined);
    }
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_err) {
      // Fallback unten
    }
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "readonly");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.focus();
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_err) {
      ok = false;
    }
    area.remove();
    return ok;
  }

  /* ── Settings & provider UI ──────────────────────────── */

  function populateProviderSelect(select) {
    const previous = select.value;
    select.innerHTML = state.providers
      .map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`)
      .join("");
    if (previous && getProvider(previous)) select.value = previous;
  }

  function updateDatalist(providerId, datalist) {
    const provider = getProvider(providerId);
    datalist.innerHTML = (provider ? provider.models : [])
      .map((model) => `<option value="${esc(model)}"></option>`)
      .join("");
  }

  function applyProviderToComposer(providerId, initialModel) {
    const provider = getProvider(providerId);
    if (!provider) return;
    if (initialModel === undefined) {
      $("model-input").value = provider.defaultModel;
    } else {
      $("model-input").value = initialModel || provider.defaultModel;
    }
    updateDatalist(providerId, $("model-list"));
  }

  function applySettingsData(data, { resetComposer = false } = {}) {
    state.settings = data.settings;
    state.providers = data.providers || [];
    state.runtime = { ...state.runtime, ...(data.runtime || {}) };

    populateProviderSelect($("provider-select"));
    populateProviderSelect($("settings-provider"));

    if (resetComposer) {
      $("provider-select").value = state.settings.provider;
      applyProviderToComposer(state.settings.provider, state.settings.model);
      $("max-steps").value = state.settings.maxSteps;
      $("visual-mode").checked = !!state.settings.visualMode;
      $("use-dom-cache").checked = !!state.settings.useDomCache;
      $("cdp-actions").checked = state.settings.cdpActions !== false;
      $("live-view").checked = state.settings.liveView !== false;
    } else {
      // Sicherstellen, dass das Composer-Modell einen gültigen Provider hat
      if (!getProvider($("provider-select").value)) {
        $("provider-select").value = state.settings.provider;
        applyProviderToComposer(state.settings.provider, state.settings.model);
      } else {
        updateDatalist($("provider-select").value, $("model-list"));
      }
    }

    if (state.settings.provider === $("provider-select").value && resetComposer) {
      $("model-input").value = state.settings.model;
    }

    $("footer-version").textContent = `v${state.runtime.version || "1.0.0"}`;
    updateProviderBadge();
    updateRuntimeBadge();
    updateKeyBanner();
    updateComposerFoot();
  }

  function selectedComposerProvider() {
    return getProvider($("provider-select").value);
  }

  function updateProviderBadge() {
    const provider = selectedComposerProvider();
    const model = $("model-input").value.trim();
    $("provider-badge-text").textContent = provider
      ? `${provider.label}${model ? ` · ${model}` : ""}`
      : "–";
  }

  function updateRuntimeBadge() {
    const badge = $("runtime-badge");
    const text = $("runtime-badge-text");
    if (state.runtime.mock) {
      badge.className = "pill runtime-pill mock";
      text.textContent = "Demo-Modus";
      return;
    }
    const activeCount = state.runs.filter((r) =>
      ["running", "paused"].includes(r.status)
    ).length;
    const queuedCount = state.runs.filter((r) => r.status === "queued").length;
    if (activeCount > 0) {
      badge.className = "pill runtime-pill busy";
      text.textContent = queuedCount
        ? `${activeCount} aktiv · ${queuedCount} wartet`
        : `${activeCount} aktiv`;
    } else if (queuedCount > 0) {
      badge.className = "pill runtime-pill busy";
      text.textContent = `${queuedCount} in Warteschlange`;
    } else {
      badge.className = "pill runtime-pill idle";
      text.textContent = "Bereit";
    }
  }

  function updateKeyBanner() {
    const banner = $("key-banner");
    const provider = selectedComposerProvider();
    if (state.runtime.mock) {
      banner.classList.add("hidden");
      return;
    }
    if (provider && !provider.key.set) {
      $("key-banner-text").innerHTML = `Kein API-Key für <strong>${esc(provider.label)}</strong> hinterlegt – bitte in den Einstellungen speichern oder <code>${esc(provider.envKey)}</code> als Umgebungsvariable setzen.`;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
  }

  function updateComposerFoot() {
    const foot = $("composer-foot");
    foot.className = "composer-foot";
    if (state.runtime.mock) {
      foot.textContent =
        "Demo-Modus aktiv – Aufgaben werden ohne Browser und LLM simuliert.";
      foot.classList.add("mock");
      return;
    }
    const provider = selectedComposerProvider();
    if (!provider) {
      foot.textContent = "Provider wird geladen …";
      return;
    }
    if (provider.key.set) {
      const source = provider.key.source === "env" ? "aus Umgebung" : "gespeichert";
      foot.textContent = `API-Key vorhanden (${source}, ${provider.key.hint || "…"}) – bereit.`;
    } else {
      foot.textContent =
        "Kein API-Key hinterlegt – bitte in den Einstellungen speichern.";
      foot.classList.add("warn");
    }
  }

  function runtimeInfoText() {
    const lines = [];
    lines.push(
      state.runtime.mock
        ? "Modus: Demo (HYPERAGENT_MOCK=1) – Aufgaben werden simuliert, kein Browser und kein LLM."
        : "Modus: Echtbetrieb – HyperAgent startet Google Chrome unter Xvfb."
    );
    lines.push(
      "Keys werden lokal in data/settings.json gespeichert oder per Umgebungsvariable gesetzt: OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, DEEPSEEK_API_KEY, OPENROUTER_API_KEY."
    );
    lines.push(
      "LLM-Kosten entstehen pro Schritt. Jede Aufgabe mit Action-Cache lässt sich als JSON herunterladen."
    );
    return lines.join("\n");
  }

  function renderSettingsProviderFields(providerId, { keepModel = false } = {}) {
    const provider = getProvider(providerId);
    if (!provider) return;
    updateDatalist(providerId, $("settings-model-list"));
    if (!keepModel) $("settings-model").value = provider.defaultModel;

    const keyStatus = $("settings-key-status");
    const input = $("settings-key");
    const removeWrap = $("settings-remove-key-wrap");
    const removeBox = $("settings-remove-key");

    input.value = "";
    removeBox.checked = false;

    if (provider.key.set) {
      keyStatus.textContent = `• gesetzt (${provider.key.source === "env" ? "Umgebung" : "gespeichert"}) ${provider.key.hint || ""}`.trim();
      keyStatus.className = "key-status set";
      input.placeholder = `${provider.key.source === "env" ? "Aus Umgebung" : "Gespeichert"} (${provider.key.hint || "…"}) – leer lassen zum Behalten`;
      removeWrap.classList.toggle("hidden", provider.key.source !== "saved");
    } else {
      keyStatus.textContent = "• nicht gesetzt";
      keyStatus.className = "key-status missing";
      input.placeholder = `Key eingeben (z. B. ${provider.envKey} …)`;
      removeWrap.classList.add("hidden");
    }

    let help = "";
    if (provider.id === "openrouter") {
      help +=
        "OpenRouter nutzt den OpenAI-kompatiblen Endpoint https://openrouter.ai/api/v1. ";
    }
    help += `Alternativ Umgebungsvariable ${provider.envKey} setzen. Wird nur lokal gespeichert und in der UI maskiert angezeigt.`;
    $("settings-key-help").textContent = help;
  }

  function openSettings(preferredProviderId) {
    if (!state.settings) return;
    const settings = state.settings;
    const providerId =
      preferredProviderId && getProvider(preferredProviderId)
        ? preferredProviderId
        : settings.provider;
    $("settings-provider").value = providerId;
    const provider = getProvider(providerId);
    const model = providerId === settings.provider ? settings.model : provider.defaultModel;
    $("settings-model").value = model;
    renderSettingsProviderFields(providerId, { keepModel: true });

    $("settings-max-steps").value = settings.maxSteps;
    $("settings-concurrency").value = settings.concurrency;
    $("settings-visual-mode").checked = !!settings.visualMode;
    $("settings-use-dom-cache").checked = !!settings.useDomCache;
    $("settings-cdp-actions").checked = settings.cdpActions !== false;
    $("settings-live-view").checked = settings.liveView !== false;
    $("settings-chrome-args").value = settings.chromeArgs || "";
    $("settings-runtime-info").textContent = runtimeInfoText();

    $("settings-modal").classList.remove("hidden");
    document.body.classList.add("modal-open");
  }

  function closeSettings() {
    $("settings-modal").classList.add("hidden");
    document.body.classList.remove("modal-open");
  }

  async function saveSettings(event) {
    event.preventDefault();
    const providerId = $("settings-provider").value;
    const model = $("settings-model").value.trim();
    if (!model) {
      toast("Bitte einen Modellnamen angeben.", "error");
      $("settings-model").focus();
      return;
    }
    const maxSteps = Number.parseInt($("settings-max-steps").value, 10);
    if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 100) {
      toast("Max. Schritte muss zwischen 1 und 100 liegen.", "error");
      return;
    }
    const concurrency = Number.parseInt($("settings-concurrency").value, 10);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3) {
      toast("Gleichzeitige Aufgaben muss zwischen 1 und 3 liegen.", "error");
      return;
    }

    const keyValue = $("settings-key").value.trim();
    const removeBox = $("settings-remove-key");
    const removeWrap = $("settings-remove-key-wrap");
    const removeChecked = !removeWrap.classList.contains("hidden") && removeBox.checked;
    if (keyValue && removeChecked) {
      toast("Bitte entweder einen neuen Key eingeben oder den gespeicherten entfernen.", "error");
      return;
    }

    const payload = {
      provider: providerId,
      model,
      maxSteps,
      concurrency,
      visualMode: $("settings-visual-mode").checked,
      useDomCache: $("settings-use-dom-cache").checked,
      cdpActions: $("settings-cdp-actions").checked,
      liveView: $("settings-live-view").checked,
      chromeArgs: $("settings-chrome-args").value.trim(),
    };
    if (keyValue) payload.keys = { [providerId]: keyValue };
    if (removeChecked) payload.removeKeys = [providerId];

    const saveBtn = $("settings-save");
    saveBtn.disabled = true;
    try {
      const data = await api("/api/settings", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      applySettingsData(data, { resetComposer: true });
      closeSettings();
      toast("Einstellungen gespeichert.", "success", 2800);
    } catch (err) {
      handleApiError(err);
    } finally {
      saveBtn.disabled = false;
    }
  }

  /* ── History ─────────────────────────────────────────── */

  async function refreshTasks() {
    const seq = ++tasksSeq;
    try {
      const { runs } = await api("/api/tasks");
      if (seq !== tasksSeq) return;
      state.runs = runs || [];
      renderHistory();
      updateRuntimeBadge();
    } catch (err) {
      console.warn("[ui] Aufgabenliste konnte nicht geladen werden:", err);
    }
  }

  function renderHistory() {
    const list = $("history-list");
    $("history-count").textContent = String(state.runs.length);
    $("history-empty").classList.toggle("hidden", state.runs.length > 0);
    list.innerHTML = state.runs
      .map((run) => {
        const active = ACTIVE_STATUSES.has(run.status);
        return `<button type="button" class="history-item ${run.id === state.selectedRunId ? "selected" : ""}" data-id="${esc(run.id)}">
          <span class="hi-dot status-${esc(run.status)}"></span>
          <span class="hi-body">
            <span class="hi-task">${esc(run.task)}</span>
            <span class="hi-meta">
              <span>${esc(providerLabel(run.provider))}</span>
              <span>·</span>
              <span>${esc(fmtRelative(run.createdAt))}</span>
              ${active ? `<span>·</span><span class="hi-live">${esc(statusLabel(run.status))}</span>` : ""}
            </span>
          </span>
        </button>`;
      })
      .join("");
  }

  /* ── Run view ────────────────────────────────────────── */

  function showEmptyState() {
    state.currentRun = null;
    state.selectedRunId = null;
    closeEventSource();
    $("run-view").classList.add("hidden");
    $("empty-state").classList.remove("hidden");
    renderHistory();
  }

  function closeEventSource() {
    if (state.eventSource) {
      try {
        state.eventSource.close();
      } catch (_err) {
        // ignorieren
      }
    }
    state.eventSource = null;
    state.eventSourceRunId = null;
  }

  async function selectRun(id) {
    if (!id) return;
    const seq = ++selectSeq;
    state.selectedRunId = id;
    closeEventSource();
    renderHistory();
    $("empty-state").classList.add("hidden");
    $("run-view").classList.remove("hidden");
    try {
      const { run } = await api(`/api/tasks/${encodeURIComponent(id)}`);
      if (seq !== selectSeq || state.selectedRunId !== id) return;
      state.currentRun = run;
      renderRunFull();
      if (!isTerminalStatus(run.status)) openEventSource(id);
    } catch (err) {
      if (seq !== selectSeq) return;
      handleApiError(err);
      showEmptyState();
    }
  }

  function openEventSource(id) {
    closeEventSource();
    let es;
    const wantsFrames =
      state.currentRun &&
      state.currentRun.id === id &&
      hasLiveView(state.currentRun);
    try {
      es = new EventSource(
        `/api/tasks/${encodeURIComponent(id)}/events${wantsFrames ? "?frames=1" : ""}`
      );
    } catch (err) {
      console.warn("[ui] EventSource nicht verfügbar:", err);
      return;
    }
    state.eventSource = es;
    state.eventSourceRunId = id;

    const isCurrent = () =>
      state.selectedRunId === id && state.currentRun && state.currentRun.id === id;

    es.addEventListener("snapshot", (event) => {
      if (!isCurrent()) return;
      try {
        const data = JSON.parse(event.data);
        if (data && data.run) {
          state.currentRun = data.run;
          renderRunFull();
        }
      } catch (err) {
        console.warn("[ui] snapshot konnte nicht gelesen werden:", err);
      }
    });

    es.addEventListener("step", (event) => {
      if (!isCurrent()) return;
      try {
        const data = JSON.parse(event.data);
        if (!data || !data.step) return;
        const steps = state.currentRun.steps || (state.currentRun.steps = []);
        if (!steps.some((s) => s.idx === data.step.idx)) {
          steps.push(data.step);
          appendStepCard(data.step);
        }
        updateLiveAction();
      } catch (err) {
        console.warn("[ui] step-Event konnte nicht gelesen werden:", err);
      }
    });

    es.addEventListener("frame", (event) => {
      if (!isCurrent()) return;
      try {
        const data = JSON.parse(event.data);
        if (!data) return;
        storeLiveFrame(id, data);
      } catch (err) {
        console.warn("[ui] frame-Event konnte nicht gelesen werden:", err);
      }
    });

    es.addEventListener("status", (event) => {
      if (!isCurrent()) return;
      try {
        const data = JSON.parse(event.data);
        if (!data) return;
        state.currentRun.status = data.status;
        if (data.startedAt) state.currentRun.startedAt = data.startedAt;
        if (data.finishedAt) state.currentRun.finishedAt = data.finishedAt;
        if (Object.prototype.hasOwnProperty.call(data, "error")) {
          state.currentRun.error = data.error;
        }
        renderRunHeader();
        renderRunError();
        updateTimelinePlaceholder();
        updateLiveBrowser();
        refreshTasks();
      } catch (err) {
        console.warn("[ui] status-Event konnte nicht gelesen werden:", err);
      }
    });

    es.addEventListener("complete", (event) => {
      try {
        const data = JSON.parse(event.data);
        if (!isCurrent()) {
          refreshTasks();
          return;
        }
        if (data && data.run) {
          state.currentRun = data.run;
          closeEventSource();
          renderRunFull();
          refreshTasks();
        }
      } catch (err) {
        console.warn("[ui] complete-Event konnte nicht gelesen werden:", err);
      }
    });

    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED && state.eventSource === es) {
        state.eventSource = null;
        state.eventSourceRunId = null;
      }
    };
  }

  function renderRunFull() {
    const run = state.currentRun;
    if (!run) {
      showEmptyState();
      return;
    }
    $("empty-state").classList.add("hidden");
    $("run-view").classList.remove("hidden");
    renderRunHeader();
    renderRunError();
    updateLiveBrowser();
    renderResult();
    renderStepsFull();
    updateLiveIndicator();
  }

  function renderRunHeader() {
    const run = state.currentRun;
    if (!run) return;
    const pill = $("run-status");
    pill.className = `status-pill status-${run.status}`;
    $("run-status-text").textContent = statusLabel(run.status);
    $("run-id").textContent = `#${String(run.id || "").slice(0, 8)}`;
    $("run-task").textContent = run.task || "";

    const chips = [];
    chips.push(
      `<span class="meta-chip">${icon("spark")}<strong>${esc(providerLabel(run.provider))}</strong>${run.model ? ` · ${esc(run.model)}` : ""}</span>`
    );
    if (run.url) {
      chips.push(
        `<span class="meta-chip link-chip" title="${esc(run.url)}">${icon("link")}<span>${esc(run.url)}</span></span>`
      );
    }
    chips.push(
      `<span class="meta-chip">${icon("clock")}${esc(fmtDate(run.createdAt))}</span>`
    );
    const duration =
      run.durationMs != null
        ? run.durationMs
        : run.startedAt
          ? Math.max(0, Date.now() - Date.parse(run.startedAt))
          : null;
    if (duration != null) {
      chips.push(
        `<span class="meta-chip">${icon("activity")}<span data-duration>${esc(fmtDuration(duration))}</span></span>`
      );
    }
    chips.push(
      `<span class="meta-chip">max. ${esc(String(run.maxSteps ?? "–"))} Schritte</span>`
    );
    if (run.visualMode) chips.push(`<span class="meta-chip">visuell</span>`);
    $("run-meta").innerHTML = chips.join("");

    renderRunButtons();
  }

  function renderRunButtons() {
    const run = state.currentRun;
    if (!run) return;
    const terminal = isTerminalStatus(run.status);

    const pauseBtn = $("pause-btn");
    if (run.status === "running") {
      pauseBtn.classList.remove("hidden");
      pauseBtn.classList.add("btn-warn");
      pauseBtn.innerHTML = `${icon("pause")}<span>Pause</span>`;
    } else if (run.status === "paused") {
      pauseBtn.classList.remove("hidden");
      pauseBtn.classList.remove("btn-warn");
      pauseBtn.innerHTML = `${icon("play")}<span>Fortsetzen</span>`;
    } else {
      pauseBtn.classList.add("hidden");
    }

    const cancelBtn = $("cancel-btn");
    if (ACTIVE_STATUSES.has(run.status)) {
      cancelBtn.classList.remove("hidden");
      cancelBtn.innerHTML = `${icon("stop")}<span>${run.status === "queued" ? "Entfernen" : "Stopp"}</span>`;
    } else {
      cancelBtn.classList.add("hidden");
    }

    const rerunBtn = $("rerun-btn");
    rerunBtn.classList.toggle("hidden", !terminal);
    rerunBtn.innerHTML = `${icon("refresh")}<span>Erneut ausführen</span>`;

    const deleteBtn = $("delete-btn");
    deleteBtn.classList.toggle("hidden", !terminal);
    deleteBtn.innerHTML = `${icon("trash")}<span>Löschen</span>`;
  }

  function renderRunError() {
    const run = state.currentRun;
    const box = $("run-error");
    if (!run || !run.error) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    const warn =
      run.status === "cancelled" ||
      (run.status === "failed" && /maximale Schrittzahl/i.test(run.error));
    box.classList.toggle("warn", warn);
    box.innerHTML = `${icon("alert")}<span>${esc(run.error)}</span>`;
    box.classList.remove("hidden");
  }

  function renderResult() {
    const run = state.currentRun;
    const box = $("result-box");
    const hasOutput = !!(run && run.output);
    box.classList.toggle("hidden", !hasOutput);
    $("run-output").textContent = hasOutput ? run.output : "";

    const cacheLink = $("cache-link");
    if (run && run.hasActionCache) {
      cacheLink.href = `/api/tasks/${encodeURIComponent(run.id)}/action-cache`;
      cacheLink.classList.remove("hidden");
    } else {
      cacheLink.classList.add("hidden");
    }
    $("copy-output-btn").disabled = !hasOutput;
  }

  function stepCardHtml(step) {
    const actionType = (step.action && step.action.type) || "unknown";
    const params = step.action ? step.action.params : null;
    let hasParams = false;
    let paramsJson = "";
    if (params !== null && params !== undefined) {
      if (typeof params === "object" && !Array.isArray(params) && Object.keys(params).length === 0) {
        hasParams = false;
      } else {
        hasParams = true;
        try {
          paramsJson = JSON.stringify(params, null, 2);
        } catch (_err) {
          paramsJson = String(params);
        }
      }
    }
    const success = step.success === true;
    return `<article class="step-card ${success ? "ok" : "fail"}">
      <div class="step-num">${Number(step.idx) + 1}</div>
      <div class="step-body">
        <div class="step-top">
          <span class="action-pill">${esc(actionType)}</span>
          <span class="step-status ${success ? "ok" : "fail"}">${icon(success ? "check" : "x")}${success ? "erfolgreich" : "fehlgeschlagen"}</span>
        </div>
        ${step.thoughts ? `<p class="step-thoughts">${esc(step.thoughts)}</p>` : ""}
        ${step.memory ? `<p class="step-memory"><span>Notiz</span>${esc(step.memory)}</p>` : ""}
        ${step.message ? `<div class="step-message">${icon("terminal")}<span>${esc(step.message)}</span></div>` : ""}
        ${hasParams ? `<details class="step-details"><summary>Aktionsparameter anzeigen</summary><pre>${esc(paramsJson)}</pre></details>` : ""}
      </div>
    </article>`;
  }

  function renderStepsFull() {
    const run = state.currentRun;
    const timeline = $("steps-timeline");
    const steps = run && Array.isArray(run.steps) ? run.steps : [];
    timeline.innerHTML = steps.map(stepCardHtml).join("");
    updateStepCount();
    updateTimelinePlaceholder();
    if (run && ["running", "paused"].includes(run.status) && steps.length > 0) {
      requestAnimationFrame(() => {
        timeline.scrollTop = timeline.scrollHeight;
      });
    } else {
      timeline.scrollTop = 0;
    }
  }

  function appendStepCard(step) {
    const timeline = $("steps-timeline");
    const nearBottom =
      timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 130;
    timeline.insertAdjacentHTML("beforeend", stepCardHtml(step));
    updateStepCount();
    updateTimelinePlaceholder();
    if (nearBottom || timeline.children.length === 1) {
      requestAnimationFrame(() => {
        timeline.scrollTo({ top: timeline.scrollHeight, behavior: "smooth" });
      });
    }
  }

  function updateStepCount() {
    const steps = state.currentRun && Array.isArray(state.currentRun.steps) ? state.currentRun.steps : [];
    $("step-count").textContent = String(steps.length);
  }

  function updateTimelinePlaceholder() {
    const run = state.currentRun;
    const placeholder = $("timeline-empty");
    const steps = run && Array.isArray(run.steps) ? run.steps : [];
    if (steps.length > 0) {
      placeholder.classList.add("hidden");
      return;
    }
    let text = "Noch keine Schritte – der Agent startet gleich …";
    if (run) {
      if (run.status === "queued") text = "Wartet in der Warteschlange …";
      else if (run.status === "paused") text = "Pausiert – noch keine Schritte ausgeführt.";
      else if (run.status === "completed") text = "Keine Schritte aufgezeichnet.";
      else if (run.status === "failed") text = "Keine Schritte aufgezeichnet.";
      else if (run.status === "cancelled") text = "Vor dem ersten Schritt abgebrochen.";
    }
    placeholder.textContent = text;
    placeholder.classList.remove("hidden");
  }

  function updateLiveIndicator() {
    const indicator = $("live-indicator");
    const run = state.currentRun;
    if (!run || !["running", "paused"].includes(run.status)) {
      indicator.classList.add("hidden");
      return;
    }
    indicator.classList.remove("hidden");
    indicator.classList.toggle("paused", run.status === "paused");
    $("live-indicator-text").textContent =
      run.status === "paused" ? "pausiert" : "läuft live";
  }

  function formatClock(ts) {
    try {
      return new Intl.DateTimeFormat("de-DE", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).format(new Date(ts));
    } catch (_err) {
      return "";
    }
  }

  function storeLiveFrame(runId, frame) {
    if (!frame || !frame.data) return;
    const mime = frame.mime || "image/jpeg";
    state.frames.set(runId, {
      src: `data:${mime};base64,${frame.data}`,
      url: frame.url || "",
      ts: frame.ts || Date.now(),
    });
    while (state.frames.size > 8) {
      const oldest = state.frames.keys().next().value;
      state.frames.delete(oldest);
    }
    if (state.selectedRunId === runId) updateLiveBrowser();
  }

  function updateLiveAction() {
    const run = state.currentRun;
    const actionEl = $("live-action");
    if (!run || !hasLiveView(run)) {
      actionEl.classList.add("hidden");
      actionEl.innerHTML = "";
      return;
    }
    const steps = Array.isArray(run.steps) ? run.steps : [];
    const last = steps.length ? steps[steps.length - 1] : null;
    if (!last) {
      actionEl.classList.add("hidden");
      actionEl.innerHTML = "";
      return;
    }
    const type = (last.action && last.action.type) || "unknown";
    const text = last.thoughts || last.message || "";
    actionEl.innerHTML = `<span class="action-pill">${esc(type)}</span><span class="live-action-text">${esc(text)}</span>`;
    actionEl.classList.remove("hidden");
  }

  function updateLiveBrowser() {
    const run = state.currentRun;
    const panel = $("live-browser");
    if (!run) {
      panel.classList.add("hidden");
      return;
    }
    const enabled = hasLiveView(run);
    panel.classList.toggle("hidden", !enabled);
    if (!enabled) return;

    const frame = state.frames.get(run.id);
    const img = $("live-frame");
    const placeholder = $("live-placeholder");
    const urlEl = $("live-url");
    const timeEl = $("live-time");
    const pill = $("live-pill");

    if (frame) {
      if (img.getAttribute("src") !== frame.src) img.src = frame.src;
      img.classList.remove("hidden");
      placeholder.classList.add("hidden");
      const url = frame.url || run.url || "about:blank";
      urlEl.textContent = url;
      urlEl.title = url;
      timeEl.textContent = formatClock(frame.ts);
    } else {
      img.classList.add("hidden");
      img.removeAttribute("src");
      placeholder.classList.remove("hidden");
      let text = "Warte auf Browser-Bild …";
      if (run.status === "queued") {
        text = "Browser startet, sobald die Aufgabe dran ist …";
      } else if (run.status === "paused") {
        text = "Pausiert – noch kein Browser-Bild empfangen.";
      } else if (isTerminalStatus(run.status)) {
        text = "Keine Live-Ansicht verfügbar (Aufgabe beendet).";
      }
      $("live-placeholder-text").textContent = text;
      urlEl.textContent = run.url || "";
      urlEl.title = run.url || "";
      timeEl.textContent = "";
    }

    const live = ["running", "paused"].includes(run.status);
    pill.classList.toggle("hidden", !live);
    pill.classList.toggle("paused", run.status === "paused");
    updateLiveAction();
  }

  function mergeRunUpdate(updated) {
    if (!updated) return;
    if (state.currentRun && state.currentRun.id === updated.id) {
      state.currentRun = { ...state.currentRun, ...updated };
      renderRunHeader();
      renderRunError();
      renderResult();
      renderStepsFull();
      updateLiveBrowser();
      updateLiveIndicator();
    }
    refreshTasks();
  }

  /* ── Actions ─────────────────────────────────────────── */

  function setStartBusy(busy) {
    $("start-btn").disabled = busy;
    $("start-btn-label").textContent = busy ? "Startet …" : "Aufgabe starten";
  }

  async function handleStartSubmit(event) {
    event.preventDefault();
    const task = $("task-input").value.trim();
    if (!task) {
      toast("Bitte zuerst eine Aufgabe eingeben.", "error");
      $("task-input").focus();
      return;
    }
    if (!state.runtime.mock) {
      const provider = selectedComposerProvider();
      if (provider && !provider.key.set) {
        toast(
          `Kein API-Key für ${provider.label} hinterlegt – bitte in den Einstellungen speichern.`,
          "error"
        );
        openSettings(provider.id);
        return;
      }
    }
    const payload = {
      task,
      url: $("url-input").value.trim(),
      provider: $("provider-select").value,
      model: $("model-input").value.trim(),
      maxSteps: Number.parseInt($("max-steps").value, 10) || 30,
      visualMode: $("visual-mode").checked,
      useDomCache: $("use-dom-cache").checked,
      cdpActions: $("cdp-actions").checked,
      liveView: $("live-view").checked,
    };

    setStartBusy(true);
    try {
      const { run } = await api("/api/tasks", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      $("task-input").value = "";
      $("url-input").value = "";
      updateCharCount();
      await refreshTasks();
      await selectRun(run.id);
      toast("Aufgabe gestartet.", "success", 2400);
    } catch (err) {
      handleApiError(err);
    } finally {
      setStartBusy(false);
    }
  }

  async function togglePause() {
    const run = state.currentRun;
    if (!run) return;
    const action = run.status === "paused" ? "resume" : "pause";
    try {
      const { run: updated } = await api(
        `/api/tasks/${encodeURIComponent(run.id)}/${action}`,
        { method: "POST" }
      );
      mergeRunUpdate(updated);
    } catch (err) {
      handleApiError(err);
    }
  }

  async function cancelCurrent() {
    const run = state.currentRun;
    if (!run) return;
    try {
      const { run: updated } = await api(
        `/api/tasks/${encodeURIComponent(run.id)}/cancel`,
        { method: "POST" }
      );
      mergeRunUpdate(updated);
      toast(
        run.status === "queued" ? "Aufgabe aus der Warteschlange entfernt." : "Aufgabe wird gestoppt.",
        "info",
        2200
      );
    } catch (err) {
      handleApiError(err);
    }
  }

  async function rerunCurrent() {
    const run = state.currentRun;
    if (!run) return;
    const payload = {
      task: run.task,
      url: run.url || "",
      provider: run.provider,
      model: run.model,
      maxSteps: run.maxSteps,
      visualMode: !!run.visualMode,
      useDomCache: !!run.useDomCache,
      cdpActions: run.cdpActions !== false,
      liveView: run.liveView !== false,
    };
    try {
      const { run: created } = await api("/api/tasks", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      await refreshTasks();
      await selectRun(created.id);
      toast("Aufgabe neu gestartet.", "success", 2400);
    } catch (err) {
      handleApiError(err);
    }
  }

  async function deleteCurrent() {
    const run = state.currentRun;
    if (!run) return;
    if (!window.confirm("Diese Aufgabe wirklich aus dem Verlauf löschen?")) return;
    try {
      await api(`/api/tasks/${encodeURIComponent(run.id)}`, { method: "DELETE" });
      state.selectedRunId = null;
      state.currentRun = null;
      closeEventSource();
      await refreshTasks();
      if (state.runs.length > 0) {
        await selectRun(state.runs[0].id);
      } else {
        showEmptyState();
      }
      toast("Aufgabe gelöscht.", "success", 2200);
    } catch (err) {
      handleApiError(err);
    }
  }

  async function copyCurrentOutput() {
    const run = state.currentRun;
    if (!run || !run.output) return;
    const ok = await copyText(run.output);
    toast(
      ok
        ? "Ergebnis in die Zwischenablage kopiert."
        : "Kopieren nicht möglich – bitte markieren und kopieren.",
      ok ? "success" : "error",
      2600
    );
  }

  function updateCharCount() {
    $("char-count").textContent = String($("task-input").value.length);
  }

  function tickDuration() {
    const run = state.currentRun;
    if (!run || run.status !== "running" || !run.startedAt) return;
    const el = document.querySelector("[data-duration]");
    if (!el) return;
    const elapsed = Math.max(0, Date.now() - Date.parse(run.startedAt));
    if (Number.isFinite(elapsed)) el.textContent = fmtDuration(elapsed);
  }

  /* ── Events & Init ───────────────────────────────────── */

  function bindEvents() {
    $("settings-btn").addEventListener("click", () => openSettings());
    $("key-banner-btn").addEventListener("click", () => {
      const provider = selectedComposerProvider();
      openSettings(provider ? provider.id : undefined);
    });

    $("task-form").addEventListener("submit", handleStartSubmit);
    $("task-input").addEventListener("input", updateCharCount);
    $("task-input").addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        $("task-form").requestSubmit();
      }
    });
    document.querySelectorAll(".chip[data-example]").forEach((chip) => {
      chip.addEventListener("click", () => {
        $("task-input").value = chip.dataset.example || "";
        updateCharCount();
        $("task-input").focus();
      });
    });

    $("provider-select").addEventListener("change", () => {
      const providerId = $("provider-select").value;
      applyProviderToComposer(providerId);
      updateProviderBadge();
      updateKeyBanner();
      updateComposerFoot();
    });
    $("model-input").addEventListener("input", () => {
      updateProviderBadge();
    });

    $("pause-btn").addEventListener("click", togglePause);
    $("cancel-btn").addEventListener("click", cancelCurrent);
    $("rerun-btn").addEventListener("click", rerunCurrent);
    $("delete-btn").addEventListener("click", deleteCurrent);
    $("copy-output-btn").addEventListener("click", copyCurrentOutput);

    $("history-list").addEventListener("click", (event) => {
      const item = event.target.closest(".history-item");
      if (!item) return;
      const id = item.dataset.id;
      if (id) selectRun(id);
    });

    $("settings-close").addEventListener("click", closeSettings);
    $("settings-cancel").addEventListener("click", closeSettings);
    $("settings-modal").addEventListener("click", (event) => {
      if (event.target === $("settings-modal")) closeSettings();
    });
    $("settings-form").addEventListener("submit", saveSettings);
    $("settings-provider").addEventListener("change", () => {
      renderSettingsProviderFields($("settings-provider").value, {
        keepModel: false,
      });
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !$("settings-modal").classList.contains("hidden")) {
        closeSettings();
      }
    });
  }

  async function init() {
    bindEvents();
    updateCharCount();
    setInterval(tickDuration, 1000);
    try {
      const data = await api("/api/settings");
      applySettingsData(data, { resetComposer: true });
      await refreshTasks();
      const active = state.runs.find((run) => ACTIVE_STATUSES.has(run.status));
      if (active) {
        await selectRun(active.id);
      } else if (state.runs.length > 0) {
        await selectRun(state.runs[0].id);
      } else {
        showEmptyState();
      }
    } catch (err) {
      console.error(err);
      toast(
        "Verbindung zum HyperAgent-Backend fehlgeschlagen. Läuft der Service?",
        "error",
        7000
      );
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
