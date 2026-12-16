"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DEFAULT_SETTINGS } = require("./config");
const { isTerminal, toSummary } = require("./dto");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function maskKey(key) {
  if (!key) return null;
  if (key.length <= 4) return "…";
  return `…${key.slice(-4)}`;
}

function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

class Store {
  constructor({ config }) {
    this.config = config;
    this.dataDir = config.dataDir;
    this.settingsFile = path.join(this.dataDir, "settings.json");
    this.runsFile = path.join(this.dataDir, "runs.json");
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.settings = this.loadSettings();
    this.runs = this.loadRuns();
    this.markInterrupted();
  }

  loadSettings() {
    const defaults = clone(DEFAULT_SETTINGS);
    if (!fs.existsSync(this.settingsFile)) return defaults;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsFile, "utf8"));
      return this.normalizeLoadedSettings(parsed, defaults);
    } catch (err) {
      this.backupCorrupt(this.settingsFile, err);
      return defaults;
    }
  }

  normalizeLoadedSettings(parsed, defaults) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }
    const settings = { ...defaults };
    const provider = this.config.providerById(parsed.provider);
    if (provider) {
      settings.provider = provider.id;
      if (typeof parsed.model === "string" && parsed.model.trim()) {
        settings.model = parsed.model.trim().slice(0, 200);
      } else {
        settings.model = provider.defaultModel;
      }
    }
    if (Number.isInteger(parsed.maxSteps) && parsed.maxSteps >= 1 && parsed.maxSteps <= 100) {
      settings.maxSteps = parsed.maxSteps;
    }
    if (
      Number.isInteger(parsed.concurrency) &&
      parsed.concurrency >= 1 &&
      parsed.concurrency <= 3
    ) {
      settings.concurrency = parsed.concurrency;
    }
    for (const field of ["visualMode", "useDomCache", "cdpActions", "liveView"]) {
      if (typeof parsed[field] === "boolean") settings[field] = parsed[field];
    }
    if (
      typeof parsed.chromeArgs === "string" &&
      parsed.chromeArgs.length <= 300 &&
      !/[\r\n]/.test(parsed.chromeArgs)
    ) {
      settings.chromeArgs = parsed.chromeArgs.trim();
    }
    if (parsed.keys && typeof parsed.keys === "object" && !Array.isArray(parsed.keys)) {
      settings.keys = {};
      for (const [providerId, value] of Object.entries(parsed.keys)) {
        if (
          this.config.providerById(providerId) &&
          typeof value === "string" &&
          value.trim() &&
          value.length <= 500 &&
          !/[\r\n]/.test(value)
        ) {
          settings.keys[providerId] = value.trim();
        }
      }
    }
    return settings;
  }

  loadRuns() {
    if (!fs.existsSync(this.runsFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.runsFile, "utf8"));
      const runs = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed && parsed.runs)
          ? parsed.runs
          : [];
      return runs.filter(
        (run) => run && typeof run === "object" && typeof run.id === "string"
      );
    } catch (err) {
      this.backupCorrupt(this.runsFile, err);
      return [];
    }
  }

  backupCorrupt(filePath, err) {
    console.warn(`[store] ${path.basename(filePath)} unlesbar (${err.message}) – lege Backup an.`);
    try {
      fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
    } catch (_renameErr) {
      // Ignorieren – Datei bleibt liegen und wird beim nächsten Speichern ersetzt.
    }
  }

  markInterrupted() {
    let changed = false;
    const now = new Date().toISOString();
    for (const run of this.runs) {
      if (!isTerminal(run.status) && run.status !== "queued") {
        const started = run.startedAt ? Date.parse(run.startedAt) : NaN;
        const finished = Date.parse(now);
        run.status = "failed";
        run.error = "Server wurde neu gestartet, bevor die Aufgabe abgeschlossen war.";
        run.finishedAt = now;
        if (Number.isFinite(started)) run.durationMs = Math.max(0, finished - started);
        changed = true;
      } else if (run.status === "queued") {
        run.status = "failed";
        run.error = "Server wurde neu gestartet, bevor die Aufgabe gestartet werden konnte.";
        run.finishedAt = now;
        run.durationMs = 0;
        changed = true;
      }
    }
    if (changed) this.saveRuns();
  }

  saveSettings() {
    atomicWriteJson(this.settingsFile, this.settings);
  }

  saveRuns() {
    atomicWriteJson(this.runsFile, { runs: this.runs });
  }

  getPublicSettings() {
    const { keys, ...publicSettings } = this.settings;
    return {
      settings: publicSettings,
      providers: this.config.providers.map((provider) => ({
        id: provider.id,
        label: provider.label,
        envKey: provider.envKey,
        defaultModel: provider.defaultModel,
        models: provider.models,
        key: this.keyStatus(provider.id),
      })),
    };
  }

  keyStatus(providerId) {
    const saved = this.settings.keys[providerId];
    if (saved) {
      return { set: true, source: "saved", hint: maskKey(saved) };
    }
    const envKey = this.config.envKeyFor(providerId);
    if (envKey) {
      return { set: true, source: "env", hint: maskKey(envKey) };
    }
    return { set: false, source: null, hint: null };
  }

  resolveApiKey(providerId) {
    return this.settings.keys[providerId] || this.config.envKeyFor(providerId) || "";
  }

  applySettingsPatch(patch) {
    const next = {
      ...this.settings,
      ...(patch.updates || {}),
      keys: { ...(this.settings.keys || {}) },
    };
    if (patch.keys) {
      for (const [providerId, key] of Object.entries(patch.keys)) {
        next.keys[providerId] = key;
      }
    }
    for (const providerId of patch.removeKeys || []) {
      delete next.keys[providerId];
    }
    this.settings = next;
    this.saveSettings();
    return this.settings;
  }

  getRun(id) {
    return this.runs.find((run) => run.id === id) || null;
  }

  listRuns() {
    return this.runs.map(toSummary);
  }

  createRun(run) {
    this.runs.unshift(run);
    this.prune();
    this.saveRuns();
    return run;
  }

  updateRun(id, patch) {
    const run = this.getRun(id);
    if (!run) return null;
    Object.assign(run, patch);
    this.saveRuns();
    return run;
  }

  deleteRun(id) {
    const index = this.runs.findIndex((run) => run.id === id);
    if (index === -1) return false;
    this.runs.splice(index, 1);
    this.saveRuns();
    return true;
  }

  prune() {
    const limit = this.config.historyLimit;
    if (this.runs.length <= limit) return;
    for (let i = this.runs.length - 1; i >= 0 && this.runs.length > limit; i -= 1) {
      if (isTerminal(this.runs[i].status)) {
        this.runs.splice(i, 1);
      }
    }
  }
}

module.exports = { Store, maskKey };
