"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createApp } = require("../server/app");

for (const key of [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
]) {
  delete process.env[key];
}

async function startTestApp(options = {}) {
  const dataDir =
    options.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), "hyperagent-test-"));
  const { app, config, store, manager } = createApp({
    dataDir,
    host: "127.0.0.1",
    mock: options.mock !== undefined ? options.mock : true,
    mockDelayMs: options.mockDelayMs !== undefined ? options.mockDelayMs : 5,
    historyLimit: options.historyLimit || 50,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    dataDir,
    config,
    store,
    manager,
    server,
    async close({ keepData = false } = {}) {
      manager.closed = true;
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      if (!keepData) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function request(baseUrl, urlPath, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { ...options, headers });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_err) {
    data = text;
  }
  return { res, data, text };
}

async function waitForRun(baseUrl, id, predicate, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { data } = await request(baseUrl, `/api/tasks/${id}`);
    if (data && data.run && predicate(data.run)) return data.run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timeout beim Warten auf Aufgabe ${id}`);
}

function collectSse(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error("SSE-Timeout"));
      }, timeoutMs);
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolve(body);
      });
      res.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    req.on("error", (err) => reject(err));
  });
}

function parseSse(text) {
  return text
    .split("\n\n")
    .map((block) => {
      let event = "message";
      const dataParts = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataParts.push(line.slice(5).trim());
      }
      if (!dataParts.length) return null;
      let data = null;
      try {
        data = JSON.parse(dataParts.join("\n"));
      } catch (_err) {
        data = dataParts.join("\n");
      }
      return { event, data };
    })
    .filter(Boolean);
}

test("Health, statisches Frontend und API-404", async () => {
  const app = await startTestApp();
  try {
    const health = await request(app.baseUrl, "/api/health");
    assert.equal(health.res.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.mock, true);

    const index = await request(app.baseUrl, "/");
    assert.equal(index.res.status, 200);
    assert.match(index.res.headers.get("content-type"), /text\/html/);
    assert.match(index.text, /HyperAgent/);
    assert.match(index.text, /id="task-form"/);

    const missing = await request(app.baseUrl, "/api/gibts-nicht");
    assert.equal(missing.res.status, 404);
    assert.equal(missing.data.code, "NOT_FOUND");
  } finally {
    await app.close();
  }
});

test("Einstellungen: Key maskieren, speichern, Env-Fallback, entfernen, validieren", async () => {
  const app = await startTestApp({ mock: false });
  try {
    let settings = await request(app.baseUrl, "/api/settings");
    assert.equal(settings.res.status, 200);
    assert.equal(settings.data.settings.provider, "openai");
    assert.equal(settings.data.settings.liveView, true);
    assert.equal(settings.data.settings.keys, undefined);
    const openai = settings.data.providers.find((p) => p.id === "openai");
    assert.equal(openai.key.set, false);

    const secret = "sk-secret-abcdef123456";
    let updated = await request(app.baseUrl, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-reasoner",
        maxSteps: 17,
        concurrency: 2,
        visualMode: true,
        useDomCache: true,
        cdpActions: false,
        liveView: false,
        chromeArgs: "--no-sandbox",
        keys: { deepseek: secret },
      }),
    });
    assert.equal(updated.res.status, 200);
    assert.equal(updated.data.settings.provider, "deepseek");
    assert.equal(updated.data.settings.model, "deepseek-reasoner");
    assert.equal(updated.data.settings.maxSteps, 17);
    assert.equal(updated.data.settings.concurrency, 2);
    assert.equal(updated.data.settings.visualMode, true);
    assert.equal(updated.data.settings.cdpActions, false);
    assert.equal(updated.data.settings.liveView, false);
    const deepseek = updated.data.providers.find((p) => p.id === "deepseek");
    assert.equal(deepseek.key.set, true);
    assert.equal(deepseek.key.source, "saved");
    assert.equal(deepseek.key.hint, "…3456");
    assert.ok(!updated.text.includes(secret), "API-Antwort darf den Key nicht enthalten");
    assert.ok(!JSON.stringify(updated.data.settings).includes(secret));

    const savedFile = fs.readFileSync(path.join(app.dataDir, "settings.json"), "utf8");
    assert.ok(savedFile.includes(secret), "Key muss lokal gespeichert sein");

    const again = await request(app.baseUrl, "/api/settings");
    assert.ok(!again.text.includes(secret));
    assert.equal(again.data.settings.provider, "deepseek");

    // Env-Fallback greift, wenn kein gespeicherter Key vorhanden ist
    process.env.DEEPSEEK_API_KEY = "env-key-9876";
    try {
      const removed = await request(app.baseUrl, "/api/settings", {
        method: "PUT",
        body: JSON.stringify({ removeKeys: ["deepseek"] }),
      });
      assert.equal(removed.res.status, 200);
      const ds = removed.data.providers.find((p) => p.id === "deepseek");
      assert.equal(ds.key.set, true);
      assert.equal(ds.key.source, "env");
      assert.equal(ds.key.hint, "…9876");
      assert.ok(!removed.text.includes("env-key-9876"));
    } finally {
      delete process.env.DEEPSEEK_API_KEY;
    }

    const validations = [
      [{ provider: "unbekannt" }, "INVALID_PROVIDER", 400],
      [{ maxSteps: 0 }, "INVALID_FIELD", 400],
      [{ concurrency: 9 }, "INVALID_FIELD", 400],
      [{ chromeArgs: "a\nb" }, "INVALID_CHROME_ARGS", 400],
      [{ model: " " }, "INVALID_MODEL", 400],
      [{ liveView: "ja" }, "INVALID_SETTINGS", 400],
      [
        { keys: { openai: "sk-1234" }, removeKeys: ["openai"] },
        "KEY_CONFLICT",
        400,
      ],
      [{ keys: { openai: 123 } }, "INVALID_KEYS", 400],
    ];
    for (const [payload, code, status] of validations) {
      const res = await request(app.baseUrl, "/api/settings", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      assert.equal(res.res.status, status, JSON.stringify(payload));
      assert.equal(res.data.code, code, JSON.stringify(payload));
    }

    // Provider-Wechsel ohne Modell setzt das Default-Modell des Providers
    const switched = await request(app.baseUrl, "/api/settings", {
      method: "PUT",
      body: JSON.stringify({ provider: "gemini" }),
    });
    assert.equal(switched.data.settings.model, "gemini-2.5-flash");
  } finally {
    await app.close();
  }
});

test("Validierung: fehlender Key, ungültige Eingaben", async () => {
  const app = await startTestApp({ mock: false });
  try {
    const noKey = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Test Aufgabe" }),
    });
    assert.equal(noKey.res.status, 400);
    assert.equal(noKey.data.code, "MISSING_KEY");
    assert.equal(noKey.data.provider, "openai");

    const emptyTask = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "   " }),
    });
    assert.equal(emptyTask.res.status, 400);
    assert.equal(emptyTask.data.code, "INVALID_TASK");

    const badUrl = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Test", url: "ftp://example.com" }),
    });
    assert.equal(badUrl.res.status, 400);
    assert.equal(badUrl.data.code, "INVALID_URL");

    const badProvider = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Test", provider: "gibt-es-nicht" }),
    });
    assert.equal(badProvider.res.status, 400);
    assert.equal(badProvider.data.code, "INVALID_PROVIDER");

    const badSteps = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Test", maxSteps: 1000 }),
    });
    assert.equal(badSteps.res.status, 400);
    assert.equal(badSteps.data.code, "INVALID_FIELD");

    const invalidJson = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{kaputt",
    });
    assert.equal(invalidJson.res.status, 400);
    assert.equal(invalidJson.data.code, "INVALID_JSON");
  } finally {
    await app.close();
  }
});

test("Mock-Aufgabe: Lebenszyklus, Schritte, Output, Action-Cache, Löschen", async () => {
  const app = await startTestApp({ mock: true, mockDelayMs: 4 });
  try {
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        task: "Öffne example.com und nenne den Titel",
        url: "example.com",
        maxSteps: 12,
        visualMode: true,
      }),
    });
    assert.equal(created.res.status, 201);
    const run = created.data.run;
    assert.equal(run.url, "https://example.com");
    assert.equal(run.maxSteps, 12);
    assert.equal(run.visualMode, true);
    assert.ok(["queued", "running"].includes(run.status));

    const done = await waitForRun(
      app.baseUrl,
      run.id,
      (r) => r.status === "completed"
    );
    assert.equal(done.steps.length, 4);
    assert.equal(done.error, null);
    assert.match(done.output, /Demo-Modus/);
    assert.match(done.output, /Schritte: 4/);
    assert.ok(done.durationMs >= 0);
    assert.ok(done.finishedAt);
    assert.equal(done.hasActionCache, true);
    assert.equal(done.actionCache, undefined);
    assert.equal(done.steps[0].action.type, "goToUrl");
    assert.equal(done.steps[0].success, true);
    assert.equal(done.steps[0].action.params.url, "https://example.com");
    assert.equal(done.steps[3].action.type, "complete");

    const cache = await request(app.baseUrl, `/api/tasks/${run.id}/action-cache`);
    assert.equal(cache.res.status, 200);
    assert.match(cache.res.headers.get("content-type"), /application\/json/);
    assert.match(
      cache.res.headers.get("content-disposition") || "",
      /attachment/
    );
    assert.equal(cache.data.taskId, run.id);
    assert.equal(cache.data.steps.length, 4);

    const list = await request(app.baseUrl, "/api/tasks");
    assert.equal(list.data.runs.length, 1);
    assert.equal(list.data.runs[0].id, run.id);
    assert.equal(list.data.runs[0].stepCount, 4);
    assert.match(list.data.runs[0].outputPreview, /Demo-Modus/);
    assert.equal(list.data.runs[0].steps, undefined);

    const del = await request(app.baseUrl, `/api/tasks/${run.id}`, {
      method: "DELETE",
    });
    assert.equal(del.res.status, 200);
    assert.equal(del.data.ok, true);
    const gone = await request(app.baseUrl, `/api/tasks/${run.id}`);
    assert.equal(gone.res.status, 404);
  } finally {
    await app.close();
  }
});

test("SSE: snapshot, step und complete Events", async () => {
  const app = await startTestApp({ mock: true, mockDelayMs: 50 });
  try {
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "SSE Test", maxSteps: 5 }),
    });
    const id = created.data.run.id;
    const raw = await collectSse(`${app.baseUrl}/api/tasks/${id}/events`);
    const events = parseSse(raw);
    const names = events.map((e) => e.event);
    assert.ok(names.includes("snapshot"), `Events: ${names.join(",")}`);
    assert.ok(names.includes("complete"), `Events: ${names.join(",")}`);
    assert.ok(
      events.filter((e) => e.event === "step").length >= 1,
      "Mindestens ein step-Event erwartet"
    );
    const complete = events.find((e) => e.event === "complete");
    assert.equal(complete.data.run.status, "completed");
    assert.equal(complete.data.run.steps.length, 4);
    assert.match(complete.data.run.output, /Demo-Modus/);

    // Bereits abgeschlossene Aufgabe liefert snapshot + complete und schließt.
    const raw2 = await collectSse(`${app.baseUrl}/api/tasks/${id}/events`);
    const events2 = parseSse(raw2);
    assert.deepEqual(events2.map((e) => e.event), ["snapshot", "complete"]);
  } finally {
    await app.close();
  }
});

test("SSE: Demo-Modus liefert SVG-Frames bei frames=1", async () => {
  const app = await startTestApp({ mock: true, mockDelayMs: 30 });
  try {
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Demo-Frame-Test" }),
    });
    const id = created.data.run.id;
    const raw = await collectSse(`${app.baseUrl}/api/tasks/${id}/events?frames=1`);
    const events = parseSse(raw);
    const frames = events.filter((e) => e.event === "frame");
    assert.ok(frames.length >= 1, "mindestens ein Demo-Frame erwartet");
    assert.equal(frames[0].data.mime, "image/svg+xml");
    const svg = Buffer.from(frames[0].data.data, "base64").toString("utf8");
    assert.match(svg, /<svg/);
    assert.match(svg, /Demo-Frame-Test/);
    const complete = events.find((e) => e.event === "complete");
    assert.equal(complete.data.run.status, "completed");
  } finally {
    await app.close();
  }
});

test("Warteschlange, Pause/Fortsetzen, Abbrechen (queued + running)", async () => {
  const app = await startTestApp({ mock: true, mockDelayMs: 60 });
  try {
    const createdA = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Aufgabe A" }),
    });
    const createdB = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Aufgabe B" }),
    });
    const idA = createdA.data.run.id;
    const idB = createdB.data.run.id;

    const runningA = await waitForRun(app.baseUrl, idA, (r) => r.status === "running");
    assert.equal(runningA.steps.length, 0);

    const queuedB = await waitForRun(app.baseUrl, idB, (r) => r.status === "queued");
    assert.equal(queuedB.status, "queued");

    // Pausieren
    const paused = await request(app.baseUrl, `/api/tasks/${idA}/pause`, {
      method: "POST",
    });
    assert.equal(paused.res.status, 200);
    assert.equal(paused.data.run.status, "paused");
    const stepsAtPause = paused.data.run.steps.length;
    await new Promise((resolve) => setTimeout(resolve, 180));
    const stillPaused = await waitForRun(app.baseUrl, idA, (r) => r.status === "paused");
    assert.equal(stillPaused.steps.length, stepsAtPause);

    // Pausieren einer wartenden Aufgabe ist nicht erlaubt
    const pauseQueued = await request(app.baseUrl, `/api/tasks/${idB}/pause`, {
      method: "POST",
    });
    assert.equal(pauseQueued.res.status, 409);
    assert.equal(pauseQueued.data.code, "TASK_QUEUED");

    // Fortsetzen und abschließen
    const resumed = await request(app.baseUrl, `/api/tasks/${idA}/resume`, {
      method: "POST",
    });
    assert.equal(resumed.data.run.status, "running");
    const doneA = await waitForRun(
      app.baseUrl,
      idA,
      (r) => r.status === "completed",
      5000
    );
    assert.equal(doneA.steps.length, 4);

    // B lief inzwischen ebenfalls durch (Warteschlange) – oder wartet noch; beides ok
    const doneB = await waitForRun(
      app.baseUrl,
      idB,
      (r) => r.status === "completed",
      5000
    );
    assert.equal(doneB.steps.length, 4);

    // Queued-Abbruch
    const createdC = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Aufgabe C" }),
    });
    const createdD = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Aufgabe D" }),
    });
    const idC = createdC.data.run.id;
    const idD = createdD.data.run.id;
    const cancelQueued = await request(app.baseUrl, `/api/tasks/${idD}/cancel`, {
      method: "POST",
    });
    assert.equal(cancelQueued.res.status, 200);
    assert.equal(cancelQueued.data.run.status, "cancelled");

    // Running-Abbruch
    await waitForRun(app.baseUrl, idC, (r) => r.status === "running");
    const cancelRunning = await request(app.baseUrl, `/api/tasks/${idC}/cancel`, {
      method: "POST",
    });
    assert.equal(cancelRunning.data.run.status, "cancelled");
    const finalC = await waitForRun(
      app.baseUrl,
      idC,
      (r) => r.status === "cancelled" && !!r.finishedAt,
      4000
    );
    assert.equal(finalC.error, null);
    const finalD = await waitForRun(
      app.baseUrl,
      idD,
      (r) => r.status === "cancelled" && !!r.finishedAt,
      4000
    );
    assert.equal(finalD.error, null);

    // Aktive Aufgabe darf nicht gelöscht werden
    const createdE = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Aufgabe E" }),
    });
    const idE = createdE.data.run.id;
    await waitForRun(app.baseUrl, idE, (r) => r.status === "running");
    const deleteActive = await request(app.baseUrl, `/api/tasks/${idE}`, {
      method: "DELETE",
    });
    assert.equal(deleteActive.res.status, 409);
    assert.equal(deleteActive.data.code, "TASK_ACTIVE");
    await request(app.baseUrl, `/api/tasks/${idE}/cancel`, { method: "POST" });
    await waitForRun(app.baseUrl, idE, (r) => r.status === "cancelled" && !!r.finishedAt);
  } finally {
    await app.close();
  }
});

test("Persistenz, Server-Neustart markiert laufende Aufgabe als interrupted", async () => {
  const first = await startTestApp({ mock: true, mockDelayMs: 3 });
  let dataDir = first.dataDir;
  try {
    const created = await request(first.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Persistenz-Test" }),
    });
    const id = created.data.run.id;
    await waitForRun(first.baseUrl, id, (r) => r.status === "completed");
    await first.close({ keepData: true });

    const runsFile = path.join(dataDir, "runs.json");
    const parsed = JSON.parse(fs.readFileSync(runsFile, "utf8"));
    const now = new Date().toISOString();
    parsed.runs.unshift({
      id: "fake-running",
      task: "Lief beim Neustart noch",
      url: "",
      provider: "openai",
      model: "gpt-4o",
      maxSteps: 30,
      visualMode: false,
      useDomCache: false,
      cdpActions: true,
      status: "running",
      createdAt: now,
      startedAt: now,
      finishedAt: null,
      durationMs: null,
      output: "",
      error: null,
      steps: [],
      actionCache: null,
    });
    fs.writeFileSync(runsFile, JSON.stringify(parsed, null, 2));

    const second = await startTestApp({ dataDir, mock: true });
    try {
      const old = await request(second.baseUrl, `/api/tasks/${id}`);
      assert.equal(old.res.status, 200);
      assert.equal(old.data.run.status, "completed");

      const interrupted = await request(second.baseUrl, "/api/tasks/fake-running");
      assert.equal(interrupted.res.status, 200);
      assert.equal(interrupted.data.run.status, "failed");
      assert.match(interrupted.data.run.error, /neu gestartet/);
      assert.ok(interrupted.data.run.finishedAt);
    } finally {
      await second.close({ keepData: false });
      dataDir = null;
    }
  } finally {
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Verlauf wird auf historyLimit begrenzt (aktive bleiben)", async () => {
  const app = await startTestApp({ mock: true, mockDelayMs: 2, historyLimit: 2 });
  try {
    for (const task of ["Eins", "Zwei", "Drei"]) {
      const created = await request(app.baseUrl, "/api/tasks", {
        method: "POST",
        body: JSON.stringify({ task }),
      });
      await waitForRun(app.baseUrl, created.data.run.id, (r) => r.status === "completed");
    }
    const list = await request(app.baseUrl, "/api/tasks");
    assert.equal(list.data.runs.length, 2);
    assert.equal(list.data.runs[0].task, "Drei");
    assert.equal(list.data.runs[1].task, "Zwei");
  } finally {
    await app.close();
  }
});
