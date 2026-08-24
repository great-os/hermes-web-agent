import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentRunner, DeepSeekClient } from "./agent.js";
import { Store } from "./store.js";
import { isInside, publicError } from "./utils.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(MODULE_DIR, "../public");
const VERSION = "0.1.0";
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

export async function createHermesServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || path.join(os.homedir(), ".hermes-web"));
  const publicDir = path.resolve(options.publicDir || DEFAULT_PUBLIC_DIR);
  const authToken = options.noAuth ? null : await loadOrCreateToken(dataDir, options.token);
  const defaultModel = options.defaultModel || process.env.DEEPSEEK_MODEL || "deepseek-v4-flash";
  const liteModel = options.liteModel || process.env.DEEPSEEK_LITE_MODEL || defaultModel;
  const store = options.store || new Store(dataDir);
  await store.init();
  const client = options.client || new DeepSeekClient();
  const runner = options.runner || new AgentRunner(store, client, { liteModel });

  const server = createServer(async (request, response) => {
    setSecurityHeaders(response);
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname === "/api/config" && request.method === "GET") {
        return sendJson(response, 200, {
          version: VERSION,
          authRequired: Boolean(authToken),
          authenticated: isAuthorized(request, url, authToken),
          apiConfigured: client.isConfigured(),
          defaultModel
        });
      }

      if (url.pathname.startsWith("/api/")) {
        if (!isAuthorized(request, url, authToken)) throw publicError("Authentication required.", 401, "unauthorized");
        return await handleApi({ request, response, url, store, runner, client, defaultModel });
      }
      return await serveStatic(response, publicDir, url.pathname);
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      const statusCode = Number(error.statusCode) || 500;
      sendJson(response, statusCode, {
        error: {
          code: error.code || "internal_error",
          message: statusCode >= 500 ? error.message || "Internal server error." : error.message
        }
      });
    }
  });

  return {
    server,
    store,
    runner,
    client,
    authToken,
    dataDir,
    async listen({ host = "0.0.0.0", port = 3030 } = {}) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      return server.address();
    },
    async close() {
      await runner.shutdown();
      if (!server.listening) return;
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  };
}

async function handleApi(context) {
  const { request, response, url, store, runner, client, defaultModel } = context;

  if (url.pathname === "/api/workspaces" && request.method === "GET") {
    return sendJson(response, 200, { workspaces: store.listWorkspaces() });
  }
  if (url.pathname === "/api/workspaces" && request.method === "POST") {
    const body = await readJsonBody(request);
    return sendJson(response, 201, { workspace: await store.addWorkspace(body.path, body.name) });
  }
  if (url.pathname === "/api/directories" && request.method === "GET") {
    return sendJson(response, 200, await browseDirectories(url.searchParams.get("path") || os.homedir()));
  }
  if (url.pathname === "/api/models" && request.method === "GET") {
    return sendJson(response, 200, { models: await client.listModels() });
  }
  if (url.pathname === "/api/sessions" && request.method === "GET") {
    return sendJson(response, 200, { sessions: store.listSessions(url.searchParams.get("workspaceId")) });
  }
  if (url.pathname === "/api/sessions" && request.method === "POST") {
    const body = await readJsonBody(request);
    const session = await store.createSession({
      workspaceId: body.workspaceId,
      model: body.model || defaultModel,
      allowShell: body.allowShell
    });
    return sendJson(response, 201, { session });
  }

  const workspaceMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)$/);
  if (workspaceMatch && request.method === "PATCH") {
    const body = await readJsonBody(request);
    return sendJson(response, 200, { workspace: await store.renameWorkspace(workspaceMatch[1], body.name) });
  }
  if (workspaceMatch && request.method === "DELETE") {
    await store.deleteWorkspace(workspaceMatch[1]);
    return sendEmpty(response, 204);
  }

  const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
  if (sessionMatch && request.method === "GET") {
    return sendJson(response, 200, { session: store.getSession(sessionMatch[1]) });
  }
  if (sessionMatch && request.method === "PATCH") {
    const body = await readJsonBody(request);
    return sendJson(response, 200, { session: await store.renameSession(sessionMatch[1], body.title) });
  }
  if (sessionMatch && request.method === "DELETE") {
    await store.deleteSession(sessionMatch[1]);
    return sendEmpty(response, 204);
  }

  const messageMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
  if (messageMatch && request.method === "POST") {
    const body = await readJsonBody(request);
    return sendJson(response, 202, { session: await runner.start(messageMatch[1], body.content) });
  }
  const stopMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/stop$/);
  if (stopMatch && request.method === "POST") {
    await runner.stop(stopMatch[1]);
    return sendJson(response, 202, { session: store.getSession(stopMatch[1]) });
  }
  const eventsMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
  if (eventsMatch && request.method === "GET") {
    return openEventStream(request, response, store, eventsMatch[1]);
  }

  throw publicError("Route not found.", 404, "not_found");
}

async function browseDirectories(inputPath) {
  let current;
  try {
    current = await realpath(path.resolve(inputPath));
    if (!(await stat(current)).isDirectory()) throw new Error("not_directory");
  } catch {
    throw publicError("Directory is not accessible.", 404, "not_found");
  }
  const entries = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const candidate = path.join(current, entry.name);
    try {
      if ((await stat(candidate)).isDirectory()) entries.push({ name: entry.name, path: candidate });
    } catch {
      // Ignore inaccessible entries.
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(current);
  return { current, parent: parent === current ? null : parent, entries: entries.slice(0, 1_000) };
}

function openEventStream(request, response, store, sessionId) {
  const currentSession = store.getSession(sessionId);
  const send = (event, data) => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });
  send("session", { session: currentSession });
  const onSession = (session) => {
    if (session.id === sessionId) send("session", { session });
  };
  store.on("session", onSession);
  const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 20_000);
  request.on("close", () => {
    clearInterval(heartbeat);
    store.off("session", onSession);
  });
}

async function serveStatic(response, publicDir, requestPath) {
  const relative = requestPath === "/" ? "index.html" : decodeURIComponent(requestPath.slice(1));
  const filePath = path.resolve(publicDir, relative);
  if (!isInside(publicDir, filePath)) throw publicError("Not found.", 404, "not_found");
  let info;
  try {
    info = await stat(filePath);
  } catch {
    throw publicError("Not found.", 404, "not_found");
  }
  if (!info.isFile()) throw publicError("Not found.", 404, "not_found");
  response.writeHead(200, {
    "Content-Type": MIME_TYPES[path.extname(filePath)] || "application/octet-stream",
    "Content-Length": info.size,
    "Cache-Control": "no-cache"
  });
  createReadStream(filePath).pipe(response);
}

async function readJsonBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 1_000_000) throw publicError("Request body is too large.", 413, "body_too_large");
    chunks.push(chunk);
  }
  try {
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  } catch {
    throw publicError("Request body must be valid JSON.");
  }
}

async function loadOrCreateToken(dataDir, configuredToken) {
  if (configuredToken || process.env.HERMES_WEB_TOKEN) return configuredToken || process.env.HERMES_WEB_TOKEN;
  const tokenPath = path.join(dataDir, "auth-token");
  await mkdir(dataDir, { recursive: true });
  try {
    const existing = (await readFile(tokenPath, "utf8")).trim();
    if (existing) return existing;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const token = randomBytes(24).toString("base64url");
  await writeFile(tokenPath, `${token}\n`, { mode: 0o600 });
  return token;
}

function isAuthorized(request, url, token) {
  if (!token) return true;
  const authorization = request.headers.authorization || "";
  const candidate = authorization.startsWith("Bearer ") ? authorization.slice(7) : url.searchParams.get("token") || "";
  const expectedHash = createHash("sha256").update(token).digest();
  const candidateHash = createHash("sha256").update(candidate).digest();
  return timingSafeEqual(expectedHash, candidateHash);
}

function setSecurityHeaders(response) {
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
}

function sendJson(response, statusCode, body) {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store"
  });
  response.end(payload);
}

function sendEmpty(response, statusCode) {
  response.writeHead(statusCode);
  response.end();
}

export function localUrls(address, token) {
  const port = typeof address === "object" ? address.port : address;
  const hosts = ["127.0.0.1"];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) hosts.push(entry.address);
    }
  }
  const suffix = token ? `/?token=${encodeURIComponent(token)}` : "/";
  return [...new Set(hosts)].map((host) => `http://${host}:${port}${suffix}`);
}
