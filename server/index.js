"use strict";

const http = require("node:http");
const { createApp } = require("./app");

const { app, config } = createApp();
const server = http.createServer(app);

server.listen(config.port, config.host, () => {
  const mode = config.mock ? " (MOCK-MODUS – Demo ohne Browser/LLM)" : "";
  console.log(
    `HyperAgent UI v${config.version}${mode} läuft auf http://${config.host}:${config.port}`
  );
  console.log(`Datenordner: ${config.dataDir}`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[server] ${signal} empfangen – beende...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
