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

class TaskManager extends EventEmitter {
  constructor({ config, store }) {
    super();
    this.config = config;
    this.store = store;
    this.controls = new Map();
    this.queue = [];
    this.active = 0;
    this.closed = false;
  }

  emitEvent(id, type, payload) {
    this.emit("event", { id, type, payload });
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
    if (control) control.finalized = true;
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
    if (run.url) {
      initPage = await agent.newPage();
      if (control.cancelRequested) {
        this.finishRun(runId, { status: "cancelled", error: null }, control);
        return;
      }
      await initPage.goto(run.url, { waitUntil: "load", timeout: 45000 });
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
