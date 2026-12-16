"use strict";

const path = require("node:path");

const PROJECT_ROOT = path.resolve(__dirname, "..");

// .env im Projektordner ist optional (Service nutzt zusätzlich EnvironmentFile).
try {
  require("dotenv").config({ path: path.join(PROJECT_ROOT, ".env") });
} catch (_err) {
  // dotenv ist beim ersten Start vor `npm install` evtl. noch nicht da.
}

const PROVIDERS = [
  {
    id: "openai",
    label: "OpenAI",
    envKey: "OPENAI_API_KEY",
    defaultModel: "gpt-4o",
    models: ["gpt-4o", "gpt-4.1", "gpt-4.1-mini", "o4-mini"],
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    envKey: "ANTHROPIC_API_KEY",
    defaultModel: "claude-sonnet-4-0",
    models: ["claude-sonnet-4-0", "claude-3-7-sonnet-latest", "claude-3-5-sonnet-latest"],
  },
  {
    id: "gemini",
    label: "Google Gemini",
    envKey: "GEMINI_API_KEY",
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro"],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    envKey: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    envKey: "OPENROUTER_API_KEY",
    defaultModel: "openai/gpt-4o",
    models: [
      "openai/gpt-4o",
      "google/gemini-2.5-flash",
      "anthropic/claude-sonnet-4-0",
      "deepseek/deepseek-chat",
    ],
  },
];

const DEFAULT_SETTINGS = Object.freeze({
  provider: "openai",
  model: "gpt-4o",
  maxSteps: 30,
  concurrency: 1,
  visualMode: false,
  useDomCache: false,
  cdpActions: true,
  liveView: true,
  chromeArgs: "--no-sandbox --disable-dev-shm-usage --disable-gpu",
  keys: {},
});

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function createConfig(overrides = {}) {
  const env = process.env;
  const providers = PROVIDERS;
  const providerById = (id) => providers.find((p) => p.id === id) || null;

  const config = {
    projectRoot: PROJECT_ROOT,
    staticDir: path.join(PROJECT_ROOT, "static"),
    dataDir:
      overrides.dataDir ||
      (env.HYPERAGENT_DATA_DIR
        ? path.resolve(env.HYPERAGENT_DATA_DIR)
        : path.join(PROJECT_ROOT, "data")),
    port: overrides.port ?? parsePositiveInt(env.PORT, 8786),
    host: overrides.host ?? env.HOST ?? "0.0.0.0",
    mock: overrides.mock ?? env.HYPERAGENT_MOCK === "1",
    mockDelayMs:
      overrides.mockDelayMs ?? parsePositiveInt(env.HYPERAGENT_MOCK_DELAY_MS, 650),
    liveFrameIntervalMs:
      overrides.liveFrameIntervalMs ??
      parsePositiveInt(env.LIVE_FRAME_INTERVAL_MS, 600),
    liveFrameQuality:
      overrides.liveFrameQuality ?? parsePositiveInt(env.LIVE_FRAME_QUALITY, 60),
    debug: overrides.debug ?? env.HYPERAGENT_DEBUG === "1",
    historyLimit: parsePositiveInt(
      overrides.historyLimit ?? env.HYPERAGENT_HISTORY_LIMIT,
      50
    ),
    version: require("../package.json").version,
    providers,
    providerById,
    envKeyFor: (providerId) => {
      const provider = providerById(providerId);
      return provider ? env[provider.envKey] || "" : "";
    },
  };

  return config;
}

module.exports = { createConfig, PROVIDERS, DEFAULT_SETTINGS };
