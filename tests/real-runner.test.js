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
  "OPENROUTER_BASE_URL",
]) {
  delete process.env[key];
}

// ── Fake @hyperbrowser/agent (wird vom Runner lazy per require geladen) ────
const fake = {
  instances: [],
  closedCount: 0,
  behavior: "success",
  gotoError: null,
  lastTask: null,
};

class FakeEmitter {
  constructor() {
    this.handlers = new Map();
  }
  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(fn);
  }
  addListener(event, fn) {
    this.on(event, fn);
  }
  emit(event, ...args) {
    for (const fn of this.handlers.get(event) || []) fn(...args);
  }
}

class FakeHyperAgent {
  constructor(config) {
    this.config = config;
    this.closed = false;
    this.newPageCalls = 0;
    this.screenshotCalls = 0;
    this.gotoCalls = [];
    this.context = null;
    fake.instances.push(this);
  }

  async newPage() {
    this.newPageCalls += 1;
    const page = {
      goto: async (url, opts) => {
        this.gotoCalls.push({ url, opts });
        if (fake.gotoError) throw new Error(fake.gotoError);
      },
      isClosed: () => false,
      url: () => "https://example.com/",
      frames: () => [],
      screenshot: async () => {
        this.screenshotCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return Buffer.from("FAKEJPEGDATA");
      },
    };
    this.page = page;
    this.context = { pages: () => [page] };
    return page;
  }

  async executeTaskAsync(task, params, initPage) {
    const emitter = new FakeEmitter();
    const state = { status: "running", done: false };

    const finish = (result) => {
      if (state.done) return;
      state.done = true;
      state.status = result.status;
      if (typeof params.onComplete === "function") params.onComplete(result);
    };

    const control = {
      id: "fake-task",
      getStatus: () => state.status,
      pause: () => {
        if (state.status === "running") state.status = "paused";
        return state.status;
      },
      resume: () => {
        if (state.status === "paused") state.status = "running";
        return state.status;
      },
      cancel: () => {
        if (state.status !== "completed") state.status = "cancelled";
        setTimeout(
          () =>
            finish({
              taskId: "fake-task",
              status: "cancelled",
              steps: [],
              output: "",
              actionCache: null,
            }),
          5
        );
        return state.status;
      },
      emitter,
    };

    fake.lastTask = { task, params, initPage, control, emitter, state, agent: this };

    const behavior = fake.behavior;

    if (behavior === "success") {
      setTimeout(() => {
        if (state.status === "cancelled" || state.status === "failed") return;
        params.onStep({
          idx: 0,
          agentOutput: {
            thoughts: "Fake-Gedanke",
            memory: "Fake-Notiz",
            action: { type: "goToUrl", params: { url: "https://example.com" } },
          },
          actionOutput: { success: true, message: "Fake-Schritt" },
        });
        setTimeout(() => {
          if (state.status === "cancelled" || state.status === "failed") return;
          state.status = "completed";
          finish({
            taskId: "fake-task",
            status: "completed",
            steps: [],
            output: "Fake Ergebnis",
            actionCache: {
              taskId: "fake-task",
              createdAt: new Date().toISOString(),
              status: "completed",
              steps: [{ stepIndex: 0, actionType: "goToUrl", success: true }],
            },
          });
        }, 10);
      }, 5);
    } else if (behavior === "slow-complete") {
      setTimeout(() => {
        params.onStep({
          idx: 0,
          agentOutput: {
            thoughts: "Fertig",
            memory: "Fertig",
            action: { type: "complete", params: { success: true, text: "Spätes Ergebnis" } },
          },
          actionOutput: { success: true, message: "Task Complete" },
        });
        // Wie HyperAgent: Status ist schon completed, onComplete kommt später.
        state.status = "completed";
        setTimeout(() => {
          finish({
            taskId: "fake-task",
            status: "completed",
            steps: [],
            output: "Spätes Ergebnis",
            actionCache: {
              taskId: "fake-task",
              createdAt: new Date().toISOString(),
              status: "completed",
              steps: [],
            },
          });
        }, 600);
      }, 5);
    } else if (behavior === "cancelable") {
      setTimeout(() => {
        params.onStep({
          idx: 0,
          agentOutput: {
            thoughts: "Warte auf Abbruch",
            memory: "",
            action: { type: "wait", params: {} },
          },
          actionOutput: { success: true, message: "Warte" },
        });
      }, 5);
    } else if (behavior === "error") {
      setTimeout(() => {
        state.status = "failed";
        emitter.emit("error", new Error("LLM kaputt"));
      }, 5);
    } else if (behavior === "failed-status") {
      setTimeout(() => {
        params.onStep({
          idx: 0,
          agentOutput: {
            thoughts: "Fehlversuch",
            memory: "",
            action: { type: "wait", params: {} },
          },
          actionOutput: { success: false, message: "Element nicht gefunden" },
        });
        state.status = "failed";
        finish({
          taskId: "fake-task",
          status: "failed",
          steps: [],
          output: "",
          actionCache: null,
        });
      }, 5);
    }

    return control;
  }

  async closeAgent() {
    this.closed = true;
    fake.closedCount += 1;
  }
}

const agentModulePath = require.resolve("@hyperbrowser/agent");
require.cache[agentModulePath] = {
  id: agentModulePath,
  filename: agentModulePath,
  loaded: true,
  exports: { HyperAgent: FakeHyperAgent },
};

function resetFake(behavior = "success") {
  fake.instances.length = 0;
  fake.closedCount = 0;
  fake.behavior = behavior;
  fake.gotoError = null;
  fake.lastTask = null;
}

async function startTestApp(options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hyperagent-real-test-"));
  const { app, manager } = createApp({
    dataDir,
    host: "127.0.0.1",
    mock: false,
    liveFrameIntervalMs: options.liveFrameIntervalMs ?? 40,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    dataDir,
    async close() {
      manager.closed = true;
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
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
  return { res, data };
}

async function waitForRun(baseUrl, id, predicate, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { data } = await request(baseUrl, `/api/tasks/${id}`);
    if (data && data.run && predicate(data.run)) return data.run;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timeout beim Warten auf Aufgabe ${id}`);
}

async function storeKey(app, provider, key) {
  const res = await request(app.baseUrl, "/api/settings", {
    method: "PUT",
    body: JSON.stringify({ keys: { [provider]: key } }),
  });
  assert.equal(res.res.status, 200);
}

async function waitForClosed(timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (fake.closedCount > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timeout beim Warten auf closeAgent");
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

test("Echter Runner (Fake-Agent): Provider/URL/Schritte/Output/ActionCache/Close", async () => {
  resetFake("success");
  const app = await startTestApp();
  try {
    await storeKey(app, "deepseek", "sk-deep-1234");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        task: "Teste die echte Strecke",
        url: "https://start.example/page",
        provider: "deepseek",
        model: "deepseek-reasoner",
        maxSteps: 7,
        visualMode: true,
        useDomCache: true,
        cdpActions: false,
      }),
    });
    assert.equal(created.res.status, 201);
    const run = await waitForRun(
      app.baseUrl,
      created.data.run.id,
      (r) => r.status === "completed"
    );

    assert.equal(fake.instances.length, 1);
    const agent = fake.instances[0];
    assert.equal(agent.config.llm.provider, "deepseek");
    assert.equal(agent.config.llm.model, "deepseek-reasoner");
    assert.equal(agent.config.llm.apiKey, "sk-deep-1234");
    assert.equal(agent.config.browserProvider, "Local");
    assert.equal(agent.config.cdpActions, false);
    assert.equal(agent.config.debug, false);
    assert.deepEqual(agent.config.localConfig.args, [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--window-size=1440,900",
    ]);
    assert.equal(agent.newPageCalls, 1);
    assert.equal(agent.gotoCalls.length, 1);
    assert.equal(agent.gotoCalls[0].url, "https://start.example/page");
    assert.equal(agent.gotoCalls[0].opts.waitUntil, "load");

    const last = fake.lastTask;
    assert.equal(last.task, "Teste die echte Strecke");
    assert.equal(last.initPage, agent.page);
    assert.equal(last.params.maxSteps, 7);
    assert.equal(last.params.enableVisualMode, true);
    assert.equal(last.params.useDomCache, true);
    assert.equal(typeof last.params.onStep, "function");
    assert.equal(typeof last.params.onComplete, "function");

    assert.equal(run.output, "Fake Ergebnis");
    assert.equal(run.error, null);
    assert.equal(run.steps.length, 1);
    assert.equal(run.steps[0].thoughts, "Fake-Gedanke");
    assert.equal(run.steps[0].memory, "Fake-Notiz");
    assert.equal(run.steps[0].action.type, "goToUrl");
    assert.deepEqual(run.steps[0].action.params, { url: "https://example.com" });
    assert.equal(run.steps[0].success, true);
    assert.equal(run.steps[0].message, "Fake-Schritt");
    assert.equal(run.hasActionCache, true);
    assert.ok(run.durationMs >= 0);
    await waitForClosed();
    assert.equal(agent.closed, true);
    assert.equal(fake.closedCount, 1);

    const cache = await request(app.baseUrl, `/api/tasks/${run.id}/action-cache`);
    assert.equal(cache.res.status, 200);
    assert.equal(cache.data.taskId, "fake-task");
    assert.equal(cache.data.steps.length, 1);
  } finally {
    await app.close();
  }
});

test("Echter Runner: OpenRouter-Mapping, ohne Start-URL, Defaults", async () => {
  resetFake("success");
  const app = await startTestApp();
  try {
    await storeKey(app, "openrouter", "sk-or-9999");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        task: "OpenRouter-Test",
        provider: "openrouter",
        model: "openai/gpt-4o",
      }),
    });
    assert.equal(created.res.status, 201);
    const run = await waitForRun(
      app.baseUrl,
      created.data.run.id,
      (r) => r.status === "completed"
    );
    assert.equal(run.url, "");
    const agent = fake.instances[0];
    assert.equal(agent.config.llm.provider, "openai");
    assert.equal(agent.config.llm.baseURL, "https://openrouter.ai/api/v1");
    assert.equal(agent.config.llm.model, "openai/gpt-4o");
    assert.equal(agent.config.llm.apiKey, "sk-or-9999");
    assert.equal(agent.newPageCalls, 1);
    assert.equal(fake.lastTask.initPage, agent.page);
    assert.equal(fake.lastTask.params.maxSteps, 30);
    assert.equal(fake.lastTask.params.enableVisualMode, false);
    assert.equal(fake.lastTask.params.useDomCache, false);
    assert.equal(agent.config.cdpActions, true);
    await waitForClosed();
  } finally {
    await app.close();
  }
});

test("Echter Runner: liveView=false legt keine Seite an", async () => {
  resetFake("success");
  const app = await startTestApp();
  try {
    await storeKey(app, "openai", "sk-openai-1234");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Ohne Live-Ansicht", liveView: false }),
    });
    assert.equal(created.res.status, 201);
    assert.equal(created.data.run.liveView, false);
    const run = await waitForRun(
      app.baseUrl,
      created.data.run.id,
      (r) => r.status === "completed"
    );
    assert.equal(run.liveView, false);
    const agent = fake.instances[0];
    assert.equal(agent.newPageCalls, 0);
    assert.equal(fake.lastTask.initPage, undefined);
    await waitForClosed();
  } finally {
    await app.close();
  }
});

test("Live-Ansicht: frame-Events mit Screenshot bei frames=1", async () => {
  resetFake("slow-complete");
  const app = await startTestApp({ liveFrameIntervalMs: 30 });
  try {
    await storeKey(app, "openai", "sk-openai-1234");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Live-Frame-Test" }),
    });
    const id = created.data.run.id;
    const raw = await collectSse(
      `${app.baseUrl}/api/tasks/${id}/events?frames=1`,
      5000
    );
    const events = parseSse(raw);
    const frames = events.filter((e) => e.event === "frame");
    assert.ok(frames.length >= 1, "mindestens ein frame-Event erwartet");
    assert.equal(frames[0].data.id, id);
    assert.equal(frames[0].data.mime, "image/jpeg");
    assert.equal(frames[0].data.url, "https://example.com/");
    assert.equal(
      Buffer.from(frames[0].data.data, "base64").toString(),
      "FAKEJPEGDATA"
    );
    const complete = events.find((e) => e.event === "complete");
    assert.equal(complete.data.run.status, "completed");
    assert.ok(fake.instances[0].screenshotCalls >= 1);
    await waitForClosed();

    // Ohne frames=1 wird kein Live-Viewer registriert → keine frame-Events
    resetFake("slow-complete");
    const created2 = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Ohne Frame-Abo" }),
    });
    const raw2 = await collectSse(
      `${app.baseUrl}/api/tasks/${created2.data.run.id}/events`,
      5000
    );
    const events2 = parseSse(raw2);
    assert.equal(events2.filter((e) => e.event === "frame").length, 0);
    assert.equal(fake.instances[0].screenshotCalls, 0);
    await waitForClosed();
  } finally {
    await app.close();
  }
});

test("Echter Runner: onComplete kommt verzögert nach Status completed → Output bleibt erhalten", async () => {
  resetFake("slow-complete");
  const app = await startTestApp();
  try {
    await storeKey(app, "openai", "sk-openai-1234");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Slow-Complete-Test" }),
    });
    const run = await waitForRun(
      app.baseUrl,
      created.data.run.id,
      (r) => r.status === "completed"
    );
    assert.equal(run.output, "Spätes Ergebnis");
    assert.equal(run.error, null);
    assert.equal(run.steps.length, 1);
    assert.equal(run.steps[0].action.type, "complete");
    await waitForClosed();
    assert.equal(fake.instances[0].closed, true);
  } finally {
    await app.close();
  }
});

test("Echter Runner: Fehler über error-Emitter", async () => {
  resetFake("error");
  const app = await startTestApp();
  try {
    await storeKey(app, "openai", "sk-openai-1234");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Fehler-Test" }),
    });
    const run = await waitForRun(
      app.baseUrl,
      created.data.run.id,
      (r) => r.status === "failed"
    );
    assert.equal(run.error, "LLM kaputt");
    assert.equal(run.steps.length, 0);
    assert.ok(run.finishedAt);
    await waitForClosed();
    assert.equal(fake.instances[0].closed, true);
    assert.equal(fake.closedCount, 1);
  } finally {
    await app.close();
  }
});

test("Echter Runner: failed-Status nutzt letzten Schritt als Fehlermeldung", async () => {
  resetFake("failed-status");
  const app = await startTestApp();
  try {
    await storeKey(app, "openai", "sk-openai-1234");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Fail-Status-Test" }),
    });
    const run = await waitForRun(
      app.baseUrl,
      created.data.run.id,
      (r) => r.status === "failed"
    );
    assert.match(run.error, /Task fehlgeschlagen: Element nicht gefunden/);
    assert.equal(run.steps.length, 1);
    assert.equal(run.steps[0].success, false);
    await waitForClosed();
    assert.equal(fake.instances[0].closed, true);
  } finally {
    await app.close();
  }
});

test("Echter Runner: Abbrechen während des Laufs", async () => {
  resetFake("cancelable");
  const app = await startTestApp();
  try {
    await storeKey(app, "openai", "sk-openai-1234");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({ task: "Cancel-Test" }),
    });
    const id = created.data.run.id;
    await waitForRun(app.baseUrl, id, (r) => r.steps.length >= 1);
    const cancelled = await request(app.baseUrl, `/api/tasks/${id}/cancel`, {
      method: "POST",
    });
    assert.equal(cancelled.res.status, 200);
    assert.equal(cancelled.data.run.status, "cancelled");
    const final = await waitForRun(
      app.baseUrl,
      id,
      (r) => r.status === "cancelled" && !!r.finishedAt
    );
    assert.equal(final.error, null);
    assert.equal(final.steps.length, 1);
    await waitForClosed();
    assert.equal(fake.instances[0].closed, true);
  } finally {
    await app.close();
  }
});

test("Echter Runner: Browser-Fehler beim Öffnen der Start-URL", async () => {
  resetFake("success");
  fake.gotoError = "net::ERR_NAME_NOT_RESOLVED";
  const app = await startTestApp();
  try {
    await storeKey(app, "openai", "sk-openai-1234");
    const created = await request(app.baseUrl, "/api/tasks", {
      method: "POST",
      body: JSON.stringify({
        task: "URL-Fehler-Test",
        url: "https://gibt-es-nicht.invalid",
      }),
    });
    const run = await waitForRun(
      app.baseUrl,
      created.data.run.id,
      (r) => r.status === "failed"
    );
    assert.match(run.error, /ERR_NAME_NOT_RESOLVED/);
    assert.equal(fake.instances.length, 1);
    await waitForClosed();
    assert.equal(fake.instances[0].closed, true);
  } finally {
    await app.close();
  }
});
