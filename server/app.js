"use strict";

const express = require("express");
const path = require("node:path");
const { createConfig } = require("./config");
const { Store } = require("./store");
const { TaskManager } = require("./runner");
const { ApiError, normalizeSettingsPatch } = require("./validation");
const { isTerminal, toDetail } = require("./dto");

function createApp(overrides = {}) {
  const config = createConfig(overrides);
  const store = new Store({ config });
  const manager = new TaskManager({ config, store });
  const app = express();

  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    next();
  });
  app.use(express.json({ limit: "1mb" }));

  const api = express.Router();

  const publicSettingsPayload = () => {
    const publicData = store.getPublicSettings();
    return {
      ...publicData,
      runtime: {
        mock: config.mock,
        debug: config.debug,
        active: manager.active,
        queued: manager.queue.length,
        version: config.version,
      },
    };
  };

  api.get("/health", (_req, res) => {
    res.json({
      ok: true,
      name: "hyperagent-ui",
      version: config.version,
      mock: config.mock,
      active: manager.active,
      queued: manager.queue.length,
    });
  });

  api.get("/settings", (_req, res) => {
    res.json(publicSettingsPayload());
  });

  api.put("/settings", (req, res) => {
    const patch = normalizeSettingsPatch(
      req.body,
      store.settings,
      config
    );
    store.applySettingsPatch(patch);
    manager.notifySettingsChanged();
    res.json(publicSettingsPayload());
  });

  api.get("/tasks", (_req, res) => {
    res.json({ runs: store.listRuns() });
  });

  api.post("/tasks", (req, res) => {
    const run = manager.startTask(req.body);
    res.status(201).json({ run: toDetail(run) });
  });

  api.get("/tasks/:id", (req, res) => {
    const run = store.getRun(req.params.id);
    if (!run) {
      throw new ApiError(404, "Aufgabe nicht gefunden.", { code: "NOT_FOUND" });
    }
    res.json({ run: toDetail(run) });
  });

  api.get("/tasks/:id/action-cache", (req, res) => {
    const run = store.getRun(req.params.id);
    if (!run) {
      throw new ApiError(404, "Aufgabe nicht gefunden.", { code: "NOT_FOUND" });
    }
    if (!run.actionCache) {
      throw new ApiError(404, "Für diese Aufgabe ist kein Action-Cache vorhanden.", {
        code: "NO_ACTION_CACHE",
      });
    }
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="hyperagent-action-cache-${run.id}.json"`
    );
    res.type("application/json").send(JSON.stringify(run.actionCache, null, 2));
  });

  api.post("/tasks/:id/pause", (req, res) => {
    res.json({ run: manager.pause(req.params.id) });
  });

  api.post("/tasks/:id/resume", (req, res) => {
    res.json({ run: manager.resume(req.params.id) });
  });

  api.post("/tasks/:id/cancel", (req, res) => {
    res.json({ run: manager.cancel(req.params.id) });
  });

  api.delete("/tasks/:id", (req, res) => {
    manager.deleteTask(req.params.id);
    res.json({ ok: true, id: req.params.id });
  });

  api.get("/tasks/:id/events", (req, res) => {
    const id = req.params.id;
    const run = store.getRun(id);
    if (!run) {
      throw new ApiError(404, "Aufgabe nicht gefunden.", { code: "NOT_FOUND" });
    }

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    let closed = false;
    const send = (event, data) => {
      if (closed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch (_err) {
        closed = true;
      }
    };

    const current = store.getRun(id);
    send("snapshot", { run: toDetail(current) });
    if (isTerminal(current.status)) {
      send("complete", { run: toDetail(current) });
      res.end();
      return;
    }

    const wantsFrames = req.query.frames === "1" || req.query.frames === "true";
    if (wantsFrames) manager.addLiveViewer(id);

    const heartbeat = setInterval(() => {
      if (closed) return;
      try {
        res.write(": keepalive\n\n");
      } catch (_err) {
        closed = true;
      }
    }, 15000);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      manager.off("event", onEvent);
      if (wantsFrames) manager.removeLiveViewer(id);
    };

    const onEvent = (evt) => {
      if (!evt || evt.id !== id) return;
      send(evt.type, evt.payload);
      if (evt.type === "complete") {
        closed = true;
        cleanup();
        try {
          res.end();
        } catch (_err) {
          // Verbindung bereits geschlossen
        }
      }
    };

    manager.on("event", onEvent);
    req.on("close", () => {
      closed = true;
      cleanup();
    });
  });

  api.use((_req, _res, next) => {
    next(new ApiError(404, "API-Endpunkt nicht gefunden.", { code: "NOT_FOUND" }));
  });

  app.use("/api", api);

  app.use(
    express.static(config.staticDir, {
      index: "index.html",
      maxAge: 0,
      etag: true,
    })
  );

  app.get(/^(?!\/api(?:\/|$)).*/, (_req, res) => {
    res.sendFile(path.join(config.staticDir, "index.html"));
  });

  app.use((err, _req, res, _next) => {
    if (res.headersSent) return;
    if (err instanceof ApiError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...err.extra,
      });
      return;
    }
    if (err && err.type === "entity.parse.failed") {
      res.status(400).json({
        error: "Ungültiges JSON im Request.",
        code: "INVALID_JSON",
      });
      return;
    }
    console.error("[server] Unerwarteter Fehler:", err);
    res.status(500).json({
      error: "Interner Serverfehler.",
      code: "INTERNAL_ERROR",
    });
  });

  return { app, config, store, manager };
}

module.exports = { createApp };
