"use strict";

const EventEmitter = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { ApiError, normalizeTaskInput } = require("./validation");
const { isTerminal, clip, sanitizeStep, toDetail } = require("./dto");

function nowIso() {
  return new Date().toISOString();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Wird in jede Seite/jeden Frame injiziert: zeichnet bei Klicks einen roten
// Kreis, damit man in der Live-Ansicht sieht, wohin der Agent klickt.
// (Wird von Playwright in den Browser-Kontext serialisiert und dort ausgeführt.)
function installClickFxInFrame() {
  if (window.__haClickFxInstalled) return;
  window.__haClickFxInstalled = true;
  const show = (event) => {
    try {
      const target = document.body || document.documentElement;
      if (!target) return;
      const el = document.createElement("div");
      el.setAttribute("aria-hidden", "true");
      el.style.position = "fixed";
      el.style.left = `${event.clientX}px`;
      el.style.top = `${event.clientY}px`;
      el.style.width = "34px";
      el.style.height = "34px";
      el.style.margin = "-17px 0 0 -17px";
      el.style.border = "4px solid #ff1744";
      el.style.borderRadius = "50%";
      el.style.background = "rgba(255, 23, 68, 0.2)";
      el.style.boxSizing = "border-box";
      el.style.pointerEvents = "none";
      el.style.zIndex = "2147483647";
      target.appendChild(el);
      try {
        el.animate(
          [
            { transform: "scale(0.35)", opacity: 1 },
            { transform: "scale(1)", opacity: 0.9, offset: 0.35 },
            { transform: "scale(1.8)", opacity: 0 },
          ],
          { duration: 1500, easing: "ease-out" }
        );
      } catch (_err) {
        // Web Animations API nicht verfügbar – Kreis bleibt kurz sichtbar
      }
      setTimeout(() => el.remove(), 1600);
    } catch (_err) {
      // Overlay ist optional – Fehler nicht an den Agenten weiterreichen
    }
  };
  window.addEventListener("mousedown", show, true);
}

class TaskManager extends EventEmitter {
  constructor({ config, store }) {
    super();
    this.config = config;
    this.store = store;
    this.controls = new Map();
    this.queue = [];
    this.active = 0;
    this.closed = false;
    this.liveViewers = new Map();
  }

  emitEvent(id, type, payload) {
    this.emit("event", { id, type, payload });
  }

  addLiveViewer(id) {
    this.liveViewers.set(id, (this.liveViewers.get(id) || 0) + 1);
  }

  removeLiveViewer(id) {
    const count = (this.liveViewers.get(id) || 0) - 1;
    if (count <= 0) this.liveViewers.delete(id);
    else this.liveViewers.set(id, count);
  }

  hasLiveViewers(id) {
    return (this.liveViewers.get(id) || 0) > 0;
  }

  startTask(body) {
    const input = normalizeTaskInput(body, this.store.settings, this.config);
    const apiKey = this.store.resolveApiKey(input.provider);
    if (!this.config.mock && !apiKey) {
      const provider = this.config.providerById(input.provider);
      throw new ApiError(
        400,
        `Kein API-Key für ${provider ? provider.label : input.provider} hinterlegt. Bitte in den Einstellungen speichern (${provider ? provider.envKey : "Env-Variable"} oder UI).`,
        { code: "MISSING_KEY", extra: { provider: input.provider } }
      );
    }

    const run = {
      id: crypto.randomUUID(),
      ...input,
      status: "queued",
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      output: "",
      error: null,
      steps: [],
      actionCache: null,
    };

    this.store.createRun(run);
    this.queue.push(run.id);
    this.schedule();
    return this.store.getRun(run.id);
  }

  notifySettingsChanged() {
    this.schedule();
  }

  schedule() {
    if (this.closed) return;
    const concurrency = Math.max(
      1,
      Math.min(3, Number(this.store.settings.concurrency) || 1)
    );
    while (this.active < concurrency && this.queue.length > 0) {
      const id = this.queue.shift();
      const run = this.store.getRun(id);
      if (!run || run.status !== "queued") continue;
      this.active += 1;
      this.execute(id)
        .catch((err) => {
          console.error(`[runner] Unerwarteter Fehler bei Aufgabe ${id}:`, err);
        })
        .finally(() => {
          this.controls.delete(id);
          this.active = Math.max(0, this.active - 1);
          this.schedule();
        });
    }
  }

  pause(id) {
    const run = this.store.getRun(id);
    if (!run) {
      throw new ApiError(404, "Aufgabe nicht gefunden.", { code: "NOT_FOUND" });
    }
    if (isTerminal(run.status)) {
      throw new ApiError(409, "Aufgabe ist bereits beendet.", {
        code: "TASK_FINISHED",
      });
    }
    if (run.status === "queued") {
      throw new ApiError(409, "Aufgabe wartet noch in der Warteschlange.", {
        code: "TASK_QUEUED",
      });
    }
    if (run.status === "paused") return toDetail(run);

    const control = this.controls.get(id);
    if (control) {
      control.pauseRequested = true;
      if (control.task) {
        try {
          control.task.pause();
        } catch (_err) {
          // ignorieren – Status wird unten gesetzt
        }
      }
    }
    const updated = this.store.updateRun(id, { status: "paused" });
    this.emitEvent(id, "status", { id, status: "paused", startedAt: updated.startedAt });
    return toDetail(updated);
  }

  resume(id) {
    const run = this.store.getRun(id);
    if (!run) {
      throw new ApiError(404, "Aufgabe nicht gefunden.", { code: "NOT_FOUND" });
    }
    if (run.status !== "paused") {
      throw new ApiError(409, "Aufgabe ist nicht pausiert.", {
        code: "NOT_PAUSED",
      });
    }
    const control = this.controls.get(id);
    if (control) {
      control.pauseRequested = false;
      if (control.task) {
        try {
          control.task.resume();
        } catch (_err) {
          // ignorieren
        }
      }
    }
    const updated = this.store.updateRun(id, { status: "running" });
    this.emitEvent(id, "status", { id, status: "running", startedAt: updated.startedAt });
    return toDetail(updated);
  }

  cancel(id) {
    const run = this.store.getRun(id);
    if (!run) {
      throw new ApiError(404, "Aufgabe nicht gefunden.", { code: "NOT_FOUND" });
    }
    if (isTerminal(run.status)) return toDetail(run);

    if (run.status === "queued") {
      this.queue = this.queue.filter((queuedId) => queuedId !== id);
      const updated = this.store.updateRun(id, {
        status: "cancelled",
        finishedAt: nowIso(),
        durationMs: 0,
        error: null,
      });
      this.emitEvent(id, "status", { id, status: "cancelled" });
      this.emitEvent(id, "complete", { run: toDetail(updated) });
      return toDetail(updated);
    }

    const control = this.controls.get(id);
    if (control) {
      control.cancelRequested = true;
      if (control.task) {
        try {
          control.task.cancel();
        } catch (_err) {
          // ignorieren
        }
      }
    }
    const updated = this.store.updateRun(id, { status: "cancelled", error: null });
    this.emitEvent(id, "status", { id, status: "cancelled" });
    return toDetail(updated);
  }

  deleteTask(id) {
    const run = this.store.getRun(id);
    if (!run) {
      throw new ApiError(404, "Aufgabe nicht gefunden.", { code: "NOT_FOUND" });
    }
    if (!isTerminal(run.status)) {
      throw new ApiError(409, "Laufende Aufgabe muss zuerst gestoppt werden.", {
        code: "TASK_ACTIVE",
      });
    }
    this.store.deleteRun(id);
    return true;
  }

  async execute(runId) {
    const run = this.store.getRun(runId);
    if (!run || isTerminal(run.status)) return;

    const control = {
      runId,
      agent: null,
      task: null,
      cancelRequested: false,
      pauseRequested: false,
      finalized: false,
      livePage: null,
      livePromise: null,
      liveCaptureStopped: false,
    };
    this.controls.set(runId, control);

    try {
      const updated = this.store.updateRun(runId, {
        status: "running",
        startedAt: nowIso(),
      });
      this.emitEvent(runId, "status", {
        id: runId,
        status: "running",
        startedAt: updated.startedAt,
      });

      if (this.config.mock) {
        await this.executeMock(runId, control);
      } else {
        await this.executeReal(runId, control);
      }
    } catch (err) {
      if (!control.finalized) {
        const message =
          control.cancelRequested
            ? null
            : err && err.message
              ? err.message
              : String(err);
        this.finishRun(
          runId,
          {
            status: control.cancelRequested ? "cancelled" : "failed",
            error: message,
          },
          control
        );
      }
    } finally {
      control.liveCaptureStopped = true;
      if (control.livePromise) {
        try {
          await control.livePromise;
        } catch (_err) {
          // Capture-Fehler sind nicht kritisch
        }
        control.livePromise = null;
      }
      if (control.agent) {
        try {
          await control.agent.closeAgent();
        } catch (err) {
          console.warn(
            "[runner] closeAgent fehlgeschlagen:",
            err && err.message ? err.message : err
          );
        }
        control.agent = null;
      }
    }
  }

  finishRun(runId, patch, control) {
    if (control && control.finalized) return; // bereits abgeschlossen
    if (control) {
      control.finalized = true;
      control.liveCaptureStopped = true;
    }
    const run = this.store.getRun(runId);
    if (!run) return;

    const now = nowIso();
    const started = run.startedAt ? Date.parse(run.startedAt) : NaN;
    const finished = Date.parse(now);
    const durationMs = Number.isFinite(started)
      ? Math.max(0, finished - started)
      : 0;

    const updates = {
      status: patch.status,
      finishedAt: now,
      durationMs,
      error: patch.error ?? null,
    };
    if (patch.output !== undefined) updates.output = patch.output;
    if (patch.actionCache !== undefined) updates.actionCache = patch.actionCache;

    const updated = this.store.updateRun(runId, updates);
    if (!updated) return;

    this.emitEvent(runId, "status", {
      id: runId,
      status: updated.status,
      finishedAt: updated.finishedAt,
      error: updated.error,
    });
    this.emitEvent(runId, "complete", { run: toDetail(updated) });
  }

  async waitForTask(task, waitForSignal) {
    // HyperAgent setzt den Task-Status u. a. bei "complete" bereits VOR dem
    // abschließenden onComplete-Callback (dazwischen laufen noch Action,
    // DOM-Settle und onStep). Deshalb nicht sofort bei terminalem Status
    // abschließen, sondern primär auf das Signal (onComplete/Fehler) warten;
    // der Poll ist nur ein Notfall-Fallback, falls das Signal verloren geht.
    const TERMINAL_GRACE_MS = 10000;
    let interval = null;
    try {
      await new Promise((resolve) => {
        let done = false;
        let terminalSince = null;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        waitForSignal.then(finish);
        interval = setInterval(() => {
          let status = null;
          try {
            status = task && typeof task.getStatus === "function" ? task.getStatus() : null;
          } catch (_err) {
            status = null;
          }
          if (status && isTerminal(status)) {
            if (terminalSince === null) {
              terminalSince = Date.now();
            } else if (Date.now() - terminalSince >= TERMINAL_GRACE_MS) {
              finish();
            }
          } else {
            terminalSince = null;
          }
        }, 200);
      });
    } finally {
      if (interval) clearInterval(interval);
    }
  }

  pickLivePage(agent, control) {
    try {
      const context = agent && agent.context;
      if (context && typeof context.pages === "function") {
        const pages = context.pages();
        for (let i = pages.length - 1; i >= 0; i -= 1) {
          const candidate = pages[i];
          try {
            if (
              candidate &&
              (typeof candidate.isClosed !== "function" || !candidate.isClosed())
            ) {
              return candidate;
            }
          } catch (_err) {
            // weiter suchen
          }
        }
      }
    } catch (_err) {
      // Fallback auf die initiale Seite
    }
    const page = control.livePage;
    if (!page) return null;
    try {
      if (typeof page.isClosed === "function" && page.isClosed()) return null;
    } catch (_err) {
      return null;
    }
    return page;
  }

  async installClickFx(page) {
    if (!page || typeof page.frames !== "function") return;
    let frames = [];
    try {
      frames = page.frames();
    } catch (_err) {
      return;
    }
    for (const frame of frames) {
      try {
        await frame.evaluate(installClickFxInFrame);
      } catch (_err) {
        // Frame kann während der Navigation verschwinden
      }
    }
  }

  async waitLiveInterval(control, ms) {
    const deadline = Date.now() + ms;
    while (
      !control.liveCaptureStopped &&
      !control.finalized &&
      Date.now() < deadline
    ) {
      await delay(Math.min(100, Math.max(10, deadline - Date.now())));
    }
  }

  async runLiveCapture(runId, agent, control) {
    const interval = Math.max(150, Number(this.config.liveFrameIntervalMs) || 600);
    const quality = Math.min(
      90,
      Math.max(25, Number(this.config.liveFrameQuality) || 60)
    );
    while (!control.liveCaptureStopped && !control.finalized) {
      const run = this.store.getRun(runId);
      if (!run || isTerminal(run.status)) break;
      if (this.hasLiveViewers(runId)) {
        try {
          const page = this.pickLivePage(agent, control);
          if (page) {
            await this.installClickFx(page);
            const buffer = await page.screenshot({
              type: "jpeg",
              quality,
              timeout: 4000,
              caret: "hide",
              animations: "allow",
              scale: "css",
            });
            if (buffer && buffer.length && !control.liveCaptureStopped) {
              let url = "";
              try {
                url = typeof page.url === "function" ? page.url() : "";
              } catch (_err) {
                url = "";
              }
              this.emitEvent(runId, "frame", {
                id: runId,
                ts: Date.now(),
                mime: "image/jpeg",
                data: buffer.toString("base64"),
                url,
              });
            }
          }
        } catch (_err) {
          // Seite navigiert/geschlossen oder Screenshot-Timeout: nächster Tick
        }
      }
      await this.waitLiveInterval(control, interval);
    }
  }

  emitMockFrame(runId, run) {
    const current = this.store.getRun(runId);
    const stepCount = current && Array.isArray(current.steps) ? current.steps.length : 0;
    const url = escapeXml(run.url || "https://example.com/");
    const task = escapeXml(clip(run.task, 78));
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#101b31"/><stop offset="1" stop-color="#0a111e"/></linearGradient></defs>
<rect width="1280" height="720" fill="url(#g)"/>
<rect x="40" y="38" width="1200" height="66" rx="16" fill="#16243d"/>
<circle cx="82" cy="71" r="10" fill="#ff5f57"/><circle cx="116" cy="71" r="10" fill="#febc2e"/><circle cx="150" cy="71" r="10" fill="#28c840"/>
<rect x="190" y="50" width="1010" height="42" rx="21" fill="#0b1321"/>
<text x="220" y="78" fill="#9db2d6" font-family="Arial, Helvetica, sans-serif" font-size="22">${url}</text>
<text x="640" y="305" text-anchor="middle" fill="#e8eef9" font-family="Arial, Helvetica, sans-serif" font-size="42" font-weight="700">Demo-Modus – kein echter Browser</text>
<text x="640" y="365" text-anchor="middle" fill="#8898b3" font-family="Arial, Helvetica, sans-serif" font-size="25">Schritt ${stepCount} · ${task}</text>
<text x="640" y="430" text-anchor="middle" fill="#6d8cff" font-family="Arial, Helvetica, sans-serif" font-size="20">Live-Ansicht zeigt im Echtbetrieb echte Chrome-Screenshots</text>
</svg>`;
    this.emitEvent(runId, "frame", {
      id: runId,
      ts: Date.now(),
      mime: "image/svg+xml",
      data: Buffer.from(svg).toString("base64"),
      url: run.url || "https://example.com/",
    });
  }

  async executeReal(runId, control) {
    let HyperAgent;
    try {
      ({ HyperAgent } = require("@hyperbrowser/agent"));
    } catch (_err) {
      this.finishRun(
        runId,
        {
          status: "failed",
          error:
            "Paket @hyperbrowser/agent ist nicht installiert. Bitte im Projektordner `npm install` ausführen.",
        },
        control
      );
      return;
    }

    const run = this.store.getRun(runId);
    if (!run) return;
    if (control.cancelRequested) {
      this.finishRun(runId, { status: "cancelled", error: null }, control);
      return;
    }

    const settings = this.store.settings;
    const providerInfo = this.config.providerById(run.provider);
    const apiKey = this.store.resolveApiKey(run.provider);
    if (!apiKey) {
      this.finishRun(
        runId,
        {
          status: "failed",
          error: `Kein API-Key für ${providerInfo ? providerInfo.label : run.provider} hinterlegt.`,
        },
        control
      );
      return;
    }

    const llm =
      run.provider === "openrouter"
        ? {
            provider: "openai",
            model: run.model,
            apiKey,
            baseURL:
              process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
          }
        : { provider: run.provider, model: run.model, apiKey };

    const chromeArgs = String(settings.chromeArgs || "")
      .split(/\s+/)
      .filter(Boolean);
    // Desktop-Viewport für Website-Tests (unter Xvfb sonst nahezu quadratisch).
    // Über eigene --window-size=... in den Chrome-Argumenten überschreibbar.
    if (!chromeArgs.some((arg) => arg.startsWith("--window-size"))) {
      chromeArgs.push("--window-size=1440,900");
    }
    const debug = !!this.config.debug;

    const agent = new HyperAgent({
      llm,
      browserProvider: "Local",
      localConfig: { args: chromeArgs },
      debug,
      cdpActions: run.cdpActions,
    });
    control.agent = agent;

    let initPage = null;
    const wantsLiveView = run.liveView !== false;
    if (run.url || wantsLiveView) {
      initPage = await agent.newPage();
      control.livePage = initPage;
      if (wantsLiveView) {
        control.liveCaptureStopped = false;
        control.livePromise = this.runLiveCapture(runId, agent, control);
      }
      if (control.cancelRequested) {
        this.finishRun(runId, { status: "cancelled", error: null }, control);
        return;
      }
      if (run.url) {
        await initPage.goto(run.url, { waitUntil: "load", timeout: 45000 });
      }
    }
    if (control.cancelRequested) {
      this.finishRun(runId, { status: "cancelled", error: null }, control);
      return;
    }

    let completion = null;
    let emittedError = null;
    let signalWake = null;
    let signaled = false;
    const waitForSignal = new Promise((resolve) => {
      signalWake = () => {
        if (signaled) return;
        signaled = true;
        resolve();
      };
    });

    const onStep = (step) => {
      const dto = sanitizeStep(step);
      const current = this.store.getRun(runId);
      if (!current) return;
      const steps = Array.isArray(current.steps) ? current.steps.slice() : [];
      steps.push(dto);
      const updated = this.store.updateRun(runId, { steps });
      this.emitEvent(runId, "step", {
        id: runId,
        step: dto,
        stepCount: updated.steps.length,
      });
    };

    const taskParams = {
      maxSteps: run.maxSteps,
      useDomCache: run.useDomCache,
      enableVisualMode: run.visualMode,
      onStep,
      onComplete: (output) => {
        completion = output || null;
        signalWake();
      },
    };
    if (debug) {
      const debugDir = path.join(this.config.dataDir, "debug", runId);
      fs.mkdirSync(debugDir, { recursive: true });
      taskParams.debugDir = debugDir;
    }

    const task = await agent.executeTaskAsync(run.task, taskParams, initPage || undefined);
    control.task = task;

    if (task && task.emitter) {
      const handler = (err) => {
        emittedError = err || new Error("Unbekannter Agent-Fehler");
        signalWake();
      };
      if (typeof task.emitter.on === "function") task.emitter.on("error", handler);
      else if (typeof task.emitter.addListener === "function") {
        task.emitter.addListener("error", handler);
      }
    }

    if (control.cancelRequested) {
      try {
        task.cancel();
      } catch (_err) {
        // ignorieren
      }
    } else if (control.pauseRequested) {
      try {
        task.pause();
      } catch (_err) {
        // ignorieren
      }
    }

    if (!completion && !emittedError) {
      await this.waitForTask(task, waitForSignal);
    }

    if (completion) {
      let finalStatus = "failed";
      if (control.cancelRequested) finalStatus = "cancelled";
      else if (completion.status === "completed") finalStatus = "completed";
      else if (completion.status === "cancelled") finalStatus = "cancelled";
      else if (completion.status === "failed") finalStatus = "failed";

      const output =
        typeof completion.output === "string"
          ? completion.output
          : completion.output == null
            ? ""
            : String(completion.output);
      let error = null;
      if (finalStatus === "failed") {
        const latest = this.store.getRun(runId);
        const lastStep =
          latest && Array.isArray(latest.steps) && latest.steps.length
            ? latest.steps[latest.steps.length - 1]
            : null;
        error =
          (emittedError && (emittedError.message || String(emittedError))) ||
          (lastStep && lastStep.message
            ? `Task fehlgeschlagen: ${lastStep.message}`
            : "Der Agent hat die Aufgabe als fehlgeschlagen beendet.");
      } else if (finalStatus === "cancelled" && !control.cancelRequested) {
        error =
          "Aufgabe vor Abschluss beendet (z. B. maximale Schrittzahl erreicht).";
      }
      this.finishRun(
        runId,
        {
          status: finalStatus,
          output,
          error,
          actionCache: completion.actionCache || null,
        },
        control
      );
      return;
    }

    if (emittedError) {
      const finalStatus = control.cancelRequested ? "cancelled" : "failed";
      this.finishRun(
        runId,
        {
          status: finalStatus,
          error:
            finalStatus === "failed"
              ? emittedError.message || String(emittedError)
              : null,
        },
        control
      );
      return;
    }

    // Fallback: Task war terminal, ohne dass onComplete/Fehler-Callback gefeuert hat.
    let status = "failed";
    try {
      status = task.getStatus() || "failed";
    } catch (_err) {
      status = "failed";
    }
    if (control.cancelRequested || status === "cancelled") {
      this.finishRun(
        runId,
        {
          status: "cancelled",
          error: control.cancelRequested
            ? null
            : "Aufgabe vor Abschluss beendet (z. B. maximale Schrittzahl erreicht).",
        },
        control
      );
    } else if (status === "completed") {
      const current = this.store.getRun(runId);
      this.finishRun(
        runId,
        { status: "completed", output: (current && current.output) || "", error: null },
        control
      );
    } else {
      this.finishRun(
        runId,
        { status: "failed", error: "Der Agent wurde ohne Ergebnis beendet." },
        control
      );
    }
  }

  buildMockSteps(run) {
    const startUrl = run.url || "https://example.com";
    const shortTask = clip(run.task, 140);
    return [
      {
        idx: 0,
        agentOutput: {
          thoughts:
            "Ich öffne die Startseite und verschaffe mir einen ersten Überblick über den Seitenaufbau.",
          memory: "Browser gestartet",
          action: { type: "goToUrl", params: { url: startUrl } },
        },
        actionOutput: { success: true, message: `Seite geladen: ${startUrl}` },
      },
      {
        idx: 1,
        agentOutput: {
          thoughts:
            "Ich lese die relevanten Inhalte und suche nach den Informationen für die Aufgabe.",
          memory: "Seite analysiert",
          action: {
            type: "extract",
            params: { instruction: `Informationen zu: ${shortTask}` },
          },
        },
        actionOutput: {
          success: true,
          message: "Relevante Informationen extrahiert (Demo)",
        },
      },
      {
        idx: 2,
        agentOutput: {
          thoughts:
            "Ich prüfe das Zwischenergebnis und fasse die gefundenen Punkte zusammen.",
          memory: "Extraktion abgeschlossen",
          action: { type: "scroll", params: { direction: "down" } },
        },
        actionOutput: { success: true, message: "Seite gescrollt (Demo)" },
      },
      {
        idx: 3,
        agentOutput: {
          thoughts:
            "Alle nötigen Informationen liegen vor – ich schließe die Aufgabe ab.",
          memory: "Ergebnis bereit",
          action: { type: "complete", params: { output: "Demo-Ergebnis" } },
        },
        actionOutput: { success: true, message: "Aufgabe abgeschlossen (Demo)" },
      },
    ];
  }

  async executeMock(runId, control) {
    const run = this.store.getRun(runId);
    if (!run) return;

    const delayMs = Math.max(0, Number(this.config.mockDelayMs) || 0);
    const steps = this.buildMockSteps(run);
    const actionCache = {
      taskId: runId,
      createdAt: nowIso(),
      status: "completed",
      steps: [],
    };

    const getRun = () => this.store.getRun(runId);
    const isCancelled = () =>
      control.cancelRequested || (getRun() && getRun().status === "cancelled");

    const responsiveSleep = async (ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (isCancelled()) return false;
        if (getRun() && getRun().status === "paused") {
          await delay(50);
          continue;
        }
        await delay(Math.min(40, Math.max(0, deadline - Date.now())));
      }
      return !isCancelled();
    };

    for (const rawStep of steps) {
      while (!isCancelled() && getRun() && getRun().status === "paused") {
        await delay(50);
      }
      if (isCancelled()) break;
      if (!(await responsiveSleep(delayMs))) break;
      while (!isCancelled() && getRun() && getRun().status === "paused") {
        await delay(50);
      }
      if (isCancelled()) break;

      const dto = sanitizeStep(rawStep);
      const current = getRun();
      if (!current) return;
      const currentSteps = Array.isArray(current.steps) ? current.steps.slice() : [];
      currentSteps.push(dto);
      const updated = this.store.updateRun(runId, { steps: currentSteps });

      actionCache.steps.push({
        stepIndex: dto.idx,
        instruction: dto.thoughts,
        elementId: null,
        method: dto.action.type,
        arguments: [],
        actionParams: dto.action.params || undefined,
        frameIndex: 0,
        xpath: null,
        actionType: dto.action.type,
        success: dto.success,
        message: dto.message,
      });

      this.emitEvent(runId, "step", {
        id: runId,
        step: dto,
        stepCount: updated.steps.length,
      });
      if (run.liveView !== false && this.hasLiveViewers(runId)) {
        this.emitMockFrame(runId, run);
      }
    }

    if (isCancelled()) {
      this.finishRun(
        runId,
        {
          status: "cancelled",
          error: null,
          actionCache: { ...actionCache, status: "cancelled" },
        },
        control
      );
      return;
    }

    const latest = getRun();
    const stepCount =
      latest && Array.isArray(latest.steps) ? latest.steps.length : 0;
    const output =
      `Demo-Modus: Aufgabe „${run.task}“ wurde simuliert abgeschlossen.\n\n` +
      `Provider: ${run.provider}\nModell: ${run.model}\nSchritte: ${stepCount}\n\n` +
      `Hinweis: HYPERAGENT_MOCK=1 – es wurde kein echter Browser gestartet und kein LLM aufgerufen.`;

    this.finishRun(
      runId,
      { status: "completed", output, error: null, actionCache },
      control
    );
  }
}

module.exports = { TaskManager };
