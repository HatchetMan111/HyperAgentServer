"use strict";

class ApiError extends Error {
  constructor(status, message, options = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = options.code || "BAD_REQUEST";
    this.extra = options.extra || {};
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function intInRange(value, field, min, max) {
  let n = value;
  if (typeof n === "string" && n.trim() !== "") n = Number(n);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ApiError(
      400,
      `${field} muss eine ganze Zahl zwischen ${min} und ${max} sein.`,
      { code: "INVALID_FIELD", extra: { field } }
    );
  }
  return n;
}

function normalizeSettingsPatch(body, currentSettings, config) {
  if (!isPlainObject(body)) {
    throw new ApiError(400, "Ungültige Einstellungen.", {
      code: "INVALID_SETTINGS",
    });
  }

  const updates = {};

  if ("provider" in body) {
    if (typeof body.provider !== "string" || !config.providerById(body.provider)) {
      throw new ApiError(400, "Unbekannter LLM-Provider.", {
        code: "INVALID_PROVIDER",
        extra: { field: "provider" },
      });
    }
    updates.provider = body.provider;
  }

  if ("model" in body) {
    if (
      typeof body.model !== "string" ||
      !body.model.trim() ||
      body.model.trim().length > 200
    ) {
      throw new ApiError(400, "Bitte einen gültigen Modellnamen angeben.", {
        code: "INVALID_MODEL",
        extra: { field: "model" },
      });
    }
    updates.model = body.model.trim();
  } else if (updates.provider && updates.provider !== currentSettings.provider) {
    updates.model = config.providerById(updates.provider).defaultModel;
  }

  if ("maxSteps" in body) {
    updates.maxSteps = intInRange(body.maxSteps, "maxSteps", 1, 100);
  }
  if ("concurrency" in body) {
    updates.concurrency = intInRange(body.concurrency, "concurrency", 1, 3);
  }

  for (const field of ["visualMode", "useDomCache", "cdpActions", "liveView"]) {
    if (field in body) {
      if (typeof body[field] !== "boolean") {
        throw new ApiError(400, `${field} muss true oder false sein.`, {
          code: "INVALID_SETTINGS",
          extra: { field },
        });
      }
      updates[field] = body[field];
    }
  }

  if ("chromeArgs" in body) {
    if (
      typeof body.chromeArgs !== "string" ||
      body.chromeArgs.length > 300 ||
      /[\r\n]/.test(body.chromeArgs)
    ) {
      throw new ApiError(
        400,
        "Chrome-Argumente sind ungültig (max. 300 Zeichen, keine Zeilenumbrüche).",
        { code: "INVALID_CHROME_ARGS", extra: { field: "chromeArgs" } }
      );
    }
    updates.chromeArgs = body.chromeArgs.trim();
  }

  const keys = {};
  if ("keys" in body) {
    if (!isPlainObject(body.keys)) {
      throw new ApiError(400, "keys muss ein Objekt sein.", {
        code: "INVALID_KEYS",
      });
    }
    for (const [providerId, rawValue] of Object.entries(body.keys)) {
      if (!config.providerById(providerId)) {
        throw new ApiError(400, `Unbekannter Provider in keys: ${providerId}`, {
          code: "INVALID_KEYS",
        });
      }
      if (rawValue === undefined || rawValue === null || rawValue === "") continue;
      if (typeof rawValue !== "string") {
        throw new ApiError(400, "API-Keys müssen Text sein.", {
          code: "INVALID_KEYS",
        });
      }
      const trimmed = rawValue.trim();
      if (!trimmed) continue;
      if (trimmed.length > 500 || /[\r\n]/.test(trimmed)) {
        throw new ApiError(400, "Der API-Key ist ungültig.", {
          code: "INVALID_KEYS",
        });
      }
      keys[providerId] = trimmed;
    }
  }

  const removeKeys = [];
  if ("removeKeys" in body) {
    if (!Array.isArray(body.removeKeys)) {
      throw new ApiError(400, "removeKeys muss eine Liste sein.", {
        code: "INVALID_KEYS",
      });
    }
    for (const providerId of body.removeKeys) {
      if (!config.providerById(providerId)) {
        throw new ApiError(400, `Unbekannter Provider in removeKeys: ${providerId}`, {
          code: "INVALID_KEYS",
        });
      }
      if (!removeKeys.includes(providerId)) removeKeys.push(providerId);
    }
  }

  for (const providerId of removeKeys) {
    if (keys[providerId]) {
      throw new ApiError(
        400,
        "Für einen Provider kann nicht gleichzeitig ein Key gesetzt und entfernt werden.",
        { code: "KEY_CONFLICT", extra: { provider: providerId } }
      );
    }
  }

  return {
    updates,
    keys: Object.keys(keys).length > 0 ? keys : null,
    removeKeys,
  };
}

function normalizeTaskInput(body, settings, config) {
  if (!isPlainObject(body)) {
    throw new ApiError(400, "Ungültige Aufgabenbeschreibung.", {
      code: "INVALID_TASK",
    });
  }

  const task = typeof body.task === "string" ? body.task.trim() : "";
  if (!task) {
    throw new ApiError(400, "Bitte eine Aufgabe eingeben.", {
      code: "INVALID_TASK",
      extra: { field: "task" },
    });
  }
  if (task.length > 8000) {
    throw new ApiError(400, "Die Aufgabe ist zu lang (max. 8000 Zeichen).", {
      code: "INVALID_TASK",
      extra: { field: "task" },
    });
  }

  let url = typeof body.url === "string" ? body.url.trim() : "";
  if (url) {
    if (!/^https?:\/\//i.test(url)) {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        throw new ApiError(400, "Die Start-URL muss http:// oder https:// verwenden.", {
          code: "INVALID_URL",
          extra: { field: "url" },
        });
      }
      url = `https://${url}`;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_err) {
      throw new ApiError(400, "Die Start-URL ist ungültig.", {
        code: "INVALID_URL",
        extra: { field: "url" },
      });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ApiError(400, "Die Start-URL muss http:// oder https:// verwenden.", {
        code: "INVALID_URL",
        extra: { field: "url" },
      });
    }
    if (url.length > 2000) {
      throw new ApiError(400, "Die Start-URL ist zu lang.", {
        code: "INVALID_URL",
        extra: { field: "url" },
      });
    }
  }

  const provider =
    typeof body.provider === "string" && body.provider
      ? body.provider
      : settings.provider;
  const providerInfo = config.providerById(provider);
  if (!providerInfo) {
    throw new ApiError(400, `Unbekannter LLM-Provider: ${provider}`, {
      code: "INVALID_PROVIDER",
      extra: { field: "provider" },
    });
  }

  let model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) {
    model =
      provider === settings.provider ? settings.model : providerInfo.defaultModel;
  }
  if (model.length > 200) {
    throw new ApiError(400, "Der Modellname ist zu lang.", {
      code: "INVALID_MODEL",
      extra: { field: "model" },
    });
  }

  const maxSteps =
    body.maxSteps === undefined || body.maxSteps === null || body.maxSteps === ""
      ? settings.maxSteps
      : intInRange(body.maxSteps, "maxSteps", 1, 100);

  const boolOr = (value, fallback) =>
    typeof value === "boolean" ? value : fallback;

  return {
    task,
    url,
    provider,
    model,
    maxSteps,
    visualMode: boolOr(body.visualMode, settings.visualMode),
    useDomCache: boolOr(body.useDomCache, settings.useDomCache),
    cdpActions: boolOr(body.cdpActions, settings.cdpActions),
    liveView: boolOr(body.liveView, settings.liveView),
  };
}

module.exports = { ApiError, isPlainObject, normalizeSettingsPatch, normalizeTaskInput };
