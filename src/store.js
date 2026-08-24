import { EventEmitter } from "node:events";
import { mkdir, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson, cleanText, createId, now, publicError, readJson } from "./utils.js";

const ACTIVE_STATUSES = new Set(["queued", "running", "stopping"]);

export class Store extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dataDir = path.resolve(dataDir);
    this.indexPath = path.join(this.dataDir, "index.json");
    this.sessionsDir = path.join(this.dataDir, "sessions");
    this.index = { version: 1, workspaces: [], sessions: [] };
    this.sessions = new Map();
    this.writeQueue = Promise.resolve();
  }

  async init() {
    await mkdir(this.sessionsDir, { recursive: true });
    this.index = await readJson(this.indexPath, this.index);

    let repaired = false;
    const loadedMetadata = [];
    for (const metadata of this.index.sessions) {
      const session = await readJson(this.#sessionPath(metadata.id), null);
      if (!session) {
        repaired = true;
        continue;
      }
      if (ACTIVE_STATUSES.has(session.status)) {
        session.status = "interrupted";
        session.error = "The server stopped while this turn was running.";
        session.updatedAt = now();
        session.timeline.push({
          id: createId("event"),
          type: "notice",
          level: "warning",
          content: session.error,
          createdAt: session.updatedAt
        });
        await atomicWriteJson(this.#sessionPath(session.id), session);
        Object.assign(metadata, this.#metadata(session));
        repaired = true;
      }
      this.sessions.set(session.id, session);
      loadedMetadata.push(metadata);
    }
    this.index.sessions = loadedMetadata;

    if (repaired || !(await this.#indexExists())) await this.#saveIndex();
  }

  listWorkspaces() {
    return structuredClone(this.index.workspaces);
  }

  getWorkspace(id) {
    const workspace = this.index.workspaces.find((item) => item.id === id);
    if (!workspace) throw publicError("Workspace not found.", 404, "not_found");
    return structuredClone(workspace);
  }

  async addWorkspace(inputPath, inputName) {
    return this.#mutate(async () => {
      if (!inputPath || typeof inputPath !== "string") {
        throw publicError("Choose a workspace directory.");
      }
      let canonicalPath;
      try {
        canonicalPath = await realpath(path.resolve(inputPath));
        if (!(await stat(canonicalPath)).isDirectory()) throw new Error("not_directory");
      } catch {
        throw publicError("The workspace path is not an accessible directory.");
      }

      const existing = this.index.workspaces.find((item) => item.path === canonicalPath);
      if (existing) return structuredClone(existing);

      const timestamp = now();
      const workspace = {
        id: createId("workspace"),
        name: cleanText(inputName || path.basename(canonicalPath), 80) || canonicalPath,
        path: canonicalPath,
        createdAt: timestamp,
        updatedAt: timestamp
      };
      this.index.workspaces.push(workspace);
      await this.#saveIndex();
      this.emit("workspaces");
      return structuredClone(workspace);
    });
  }

  async renameWorkspace(id, name) {
    return this.#mutate(async () => {
      const workspace = this.index.workspaces.find((item) => item.id === id);
      if (!workspace) throw publicError("Workspace not found.", 404, "not_found");
      workspace.name = cleanText(name, 80);
      if (!workspace.name) throw publicError("Workspace name is required.");
      workspace.updatedAt = now();
      await this.#saveIndex();
      this.emit("workspaces");
      return structuredClone(workspace);
    });
  }

  async deleteWorkspace(id) {
    return this.#mutate(async () => {
      const index = this.index.workspaces.findIndex((item) => item.id === id);
      if (index === -1) throw publicError("Workspace not found.", 404, "not_found");
      if (this.index.sessions.some((session) => session.workspaceId === id)) {
        throw publicError("Delete this workspace's sessions first.", 409, "workspace_not_empty");
      }
      this.index.workspaces.splice(index, 1);
      await this.#saveIndex();
      this.emit("workspaces");
    });
  }

  listSessions(workspaceId) {
    return structuredClone(
      this.index.sessions
        .filter((item) => !workspaceId || item.workspaceId === workspaceId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    );
  }

  getSession(id) {
    const session = this.sessions.get(id);
    if (!session) throw publicError("Session not found.", 404, "not_found");
    return structuredClone(session);
  }

  async createSession({ workspaceId, model, allowShell = true }) {
    return this.#mutate(async () => {
      const workspace = this.index.workspaces.find((item) => item.id === workspaceId);
      if (!workspace) throw publicError("Workspace not found.", 404, "not_found");
      const timestamp = now();
      const session = {
        id: createId("session"),
        workspaceId,
        title: "New session",
        model: cleanText(model, 100),
        allowShell: Boolean(allowShell),
        status: "idle",
        error: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        messages: [],
        timeline: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      };
      this.sessions.set(session.id, session);
      this.index.sessions.push(this.#metadata(session));
      await Promise.all([
        atomicWriteJson(this.#sessionPath(session.id), session),
        this.#saveIndex()
      ]);
      this.emit("sessions", workspaceId);
      this.emit("session", structuredClone(session));
      return structuredClone(session);
    });
  }

  async updateSession(id, updater) {
    return this.#mutate(async () => {
      const current = this.sessions.get(id);
      if (!current) throw publicError("Session not found.", 404, "not_found");
      const session = structuredClone(current);
      await updater(session);
      session.updatedAt = now();
      this.sessions.set(id, session);
      const metadata = this.index.sessions.find((item) => item.id === id);
      Object.assign(metadata, this.#metadata(session));
      await Promise.all([
        atomicWriteJson(this.#sessionPath(id), session),
        this.#saveIndex()
      ]);
      this.emit("sessions", session.workspaceId);
      this.emit("session", structuredClone(session));
      return structuredClone(session);
    });
  }

  async renameSession(id, title) {
    return this.updateSession(id, (session) => {
      session.title = cleanText(title, 100);
      if (!session.title) throw publicError("Session title is required.");
    });
  }

  async deleteSession(id) {
    return this.#mutate(async () => {
      const session = this.sessions.get(id);
      if (!session) throw publicError("Session not found.", 404, "not_found");
      if (ACTIVE_STATUSES.has(session.status)) {
        throw publicError("Stop the running session before deleting it.", 409, "session_running");
      }
      this.sessions.delete(id);
      this.index.sessions = this.index.sessions.filter((item) => item.id !== id);
      await this.#saveIndex();
      await unlink(this.#sessionPath(id)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      this.emit("sessions", session.workspaceId);
    });
  }

  #metadata(session) {
    return {
      id: session.id,
      workspaceId: session.workspaceId,
      title: session.title,
      model: session.model,
      allowShell: session.allowShell,
      status: session.status,
      error: session.error,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.timeline.filter((item) => item.type === "user" || item.type === "assistant").length
    };
  }

  #sessionPath(id) {
    if (!/^session_[a-f0-9-]+$/.test(id)) throw publicError("Invalid session id.");
    return path.join(this.sessionsDir, `${id}.json`);
  }

  async #indexExists() {
    try {
      await stat(this.indexPath);
      return true;
    } catch {
      return false;
    }
  }

  async #saveIndex() {
    await atomicWriteJson(this.indexPath, this.index);
  }

  #mutate(operation) {
    const result = this.writeQueue.then(operation, operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }
}
