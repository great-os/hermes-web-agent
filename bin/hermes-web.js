#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createHermesServer, localUrls } from "../src/server.js";

const VERSION = "0.1.0";

function parseArguments(argv) {
  const options = {
    host: process.env.HERMES_WEB_HOST || "0.0.0.0",
    port: Number(process.env.HERMES_WEB_PORT) || 3030,
    dataDir: process.env.HERMES_WEB_HOME || path.join(os.homedir(), ".hermes-web"),
    noAuth: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--host") options.host = argv[++index];
    else if (argument === "--port") options.port = Number(argv[++index]);
    else if (argument === "--data-dir") options.dataDir = argv[++index];
    else if (argument === "--no-auth") options.noAuth = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--version" || argument === "-v") options.version = true;
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (!options.host) throw new Error("--host requires a value.");
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error("--port must be between 0 and 65535.");
  if (!options.dataDir) throw new Error("--data-dir requires a value.");
  return options;
}

function printHelp() {
  console.log(`Hermes Web Agent ${VERSION}

Usage: hermes-web [options]

Options:
  --host <address>   Listen address (default: 0.0.0.0)
  --port <number>    Listen port (default: 3030)
  --data-dir <path>  Persistent data directory (default: ~/.hermes-web)
  --no-auth          Disable bearer-token authentication
  -h, --help         Show help
  -v, --version      Show version

Environment:
  DEEPSEEK_API_KEY       Required for agent runs
  DEEPSEEK_BASE_URL      API base URL (default: https://api.deepseek.com)
  DEEPSEEK_MODEL         Default model (default: deepseek-v4-flash)
  DEEPSEEK_LITE_MODEL    Model used to title sessions (default: DEEPSEEK_MODEL)
  HERMES_WEB_TOKEN       Fixed Web UI access token
  HERMES_WEB_HOST        Listen address
  HERMES_WEB_PORT        Listen port
  HERMES_WEB_HOME        Persistent data directory
  HERMES_WEB_BASH        Bash executable (default: bash from PATH)`);
}

let options;
try {
  options = parseArguments(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

if (options?.help) {
  printHelp();
} else if (options?.version) {
  console.log(VERSION);
} else if (options) {
  const app = await createHermesServer(options);
  const address = await app.listen(options);
  console.log(`Hermes Web Agent ${VERSION}`);
  console.log(`Data: ${app.dataDir}`);
  console.log(`DeepSeek: ${app.client.isConfigured() ? "configured" : "DEEPSEEK_API_KEY is missing"}`);
  for (const url of localUrls(address, app.authToken)) console.log(`Open: ${url}`);
  if (!app.authToken) console.warn("Warning: authentication is disabled.");

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n${signal}: stopping...`);
    await app.close();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}
