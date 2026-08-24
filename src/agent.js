import { readFile } from "node:fs/promises";
import path from "node:path";
import { createId, now, publicError } from "./utils.js";
import { executeTool, TOOL_DEFINITIONS } from "./tools.js";

const DEFAULT_MAX_ITERATIONS = 30;

export class DeepSeekClient {
  constructor(options = {}) {
    this.apiKey = options.apiKey ?? process.env.DEEPSEEK_API_KEY;
    this.baseUrl = (options.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/$/, "");
    this.fetch = options.fetchImpl ?? globalThis.fetch;
  }

  isConfigured() {
    return Boolean(this.apiKey);
  }

  async listModels(signal) {
    this.#assertConfigured();
    const response = await this.fetch(`${this.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
      signal
    });
    const body = await parseResponse(response);
    if (!response.ok) throw apiError(response, body);
    return (body.data || []).map((item) => item.id).filter(Boolean);
  }

  async complete({ model, messages, tools, signal, maxTokens = 8192, thinking }) {
    this.#assertConfigured();
    let lastError;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const payload = { model, messages, max_tokens: maxTokens };
        if (thinking) payload.thinking = thinking;
        if (tools?.length) {
          payload.tools = tools;
          payload.tool_choice = "auto";
        }
        const response = await this.fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(payload),
          signal
        });
        const body = await parseResponse(response);
        if (!response.ok) {
          const error = apiError(response, body);
          if ((response.status === 429 || response.status >= 500) && attempt < 2) {
            lastError = error;
            await wait(500 * 2 ** attempt, signal);
            continue;
          }
          throw error;
        }
        const message = body.choices?.[0]?.message;
        if (!message) throw new Error("DeepSeek returned no assistant message.");
        return { message, usage: body.usage || {} };
      } catch (error) {
        if (error.name === "AbortError") throw error;
        lastError = error;
        if (attempt < 2 && error instanceof TypeError) {
          await wait(500 * 2 ** attempt, signal);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  }

  async generateTitle({ model, prompt, signal }) {
    const { message } = await this.complete({
      model,
      messages: [
        {
          role: "system",
          content: "Write a concise title for a coding-agent session from the user's first message. Match the user's language. Return only the title, without quotes or punctuation, in at most eight words and 64 characters."
        },
        { role: "user", content: prompt }
      ],
      signal,
      maxTokens: 64,
      thinking: { type: "disabled" }
    });
    const title = String(message.content || "")
      .trim()
      .replace(/^title:\s*/i, "")
      .replace(/^[\"'`]|[\"'`]$/g, "")
      .replace(/\s+/g, " ")
      .slice(0, 64)
      .trim();
    if (!title) throw new Error("DeepSeek returned an empty session title.");
    return title;
  }

  #assertConfigured() {
    if (!this.apiKey) throw publicError("DEEPSEEK_API_KEY is not set on the server.", 503, "api_key_missing");
  }
}

export class AgentRunner {
  constructor(store, client, options = {}) {
    this.store = store;
    this.client = client;
    this.liteModel = options.liteModel || process.env.DEEPSEEK_LITE_MODEL || process.env.DEEPSEEK_MODEL || "deepseek-v4-flash";
    this.maxIterations = options.maxIterations || Number(process.env.HERMES_WEB_MAX_ITERATIONS) || DEFAULT_MAX_ITERATIONS;
    this.active = new Map();
  }

  isRunning(sessionId) {
    return this.active.has(sessionId);
  }

  async start(sessionId, prompt) {
    if (this.active.has(sessionId)) throw publicError("This session is already running.", 409, "session_running");
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) throw publicError("Message is required.");
    const session = this.store.getSession(sessionId);
    const content = prompt.trim();
    const isFirstPrompt = !session.messages.some((message) => message.role === "user");
    const controller = new AbortController();
    this.active.set(sessionId, controller);

    try {
      await this.store.updateSession(sessionId, (draft) => {
        const timestamp = now();
        draft.status = "queued";
        draft.error = null;
        draft.messages.push({ role: "user", content });
        draft.timeline.push({ id: createId("message"), type: "user", content, createdAt: timestamp });
      });
    } catch (error) {
      this.active.delete(sessionId);
      throw error;
    }

    if (isFirstPrompt) void this.#generateTitle(sessionId, content);
    void this.#run(sessionId, controller).finally(() => this.active.delete(sessionId));
    return this.store.getSession(sessionId);
  }

  async #generateTitle(sessionId, prompt) {
    if (typeof this.client.generateTitle !== "function") return;
    try {
      const title = await this.client.generateTitle({ model: this.liteModel, prompt });
      await this.store.updateSession(sessionId, (draft) => {
        if (draft.title === "New session") draft.title = title;
      });
    } catch {
      // Title generation is auxiliary and must not interrupt the agent run.
    }
  }

  async stop(sessionId) {
    const controller = this.active.get(sessionId);
    if (!controller) throw publicError("This session is not running.", 409, "session_not_running");
    await this.store.updateSession(sessionId, (draft) => {
      draft.status = "stopping";
    });
    controller.abort();
  }

  async shutdown() {
    const sessionIds = [...this.active.keys()];
    await Promise.allSettled(sessionIds.map((sessionId) => this.stop(sessionId)));
  }

  async #run(sessionId, controller) {
    try {
      await this.store.updateSession(sessionId, (draft) => {
        draft.status = "running";
      });
      let session = this.store.getSession(sessionId);
      const workspace = this.store.getWorkspace(session.workspaceId);
      const systemPrompt = await buildSystemPrompt(workspace.path, session.allowShell);

      for (let iteration = 0; iteration < this.maxIterations; iteration += 1) {
        const apiMessages = [{ role: "system", content: systemPrompt }, ...session.messages];
        const tools = session.allowShell ? TOOL_DEFINITIONS : TOOL_DEFINITIONS.filter((item) => item.function.name !== "bash");
        const { message, usage } = await this.client.complete({
          model: session.model,
          messages: apiMessages,
          tools,
          signal: controller.signal
        });
        const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

        if (toolCalls.length === 0) {
          const content = String(message.content || "").trim() || "Completed without a textual response.";
          await this.store.updateSession(sessionId, (draft) => {
            draft.messages.push({ role: "assistant", content });
            draft.timeline.push({ id: createId("message"), type: "assistant", content, createdAt: now() });
            addUsage(draft.usage, usage);
            draft.status = "completed";
            draft.error = null;
          });
          return;
        }

        const assistantMessage = {
          role: "assistant",
          content: message.content || null,
          tool_calls: toolCalls
        };
        const activityIds = new Map();
        await this.store.updateSession(sessionId, (draft) => {
          draft.messages.push(assistantMessage);
          if (message.content) {
            draft.timeline.push({ id: createId("message"), type: "assistant", content: message.content, createdAt: now() });
          }
          for (const call of toolCalls) {
            const activityId = createId("tool");
            activityIds.set(call.id, activityId);
            draft.timeline.push({
              id: activityId,
              type: "tool",
              name: call.function?.name || "unknown",
              input: call.function?.arguments || "{}",
              output: null,
              status: "running",
              createdAt: now()
            });
          }
          addUsage(draft.usage, usage);
        });

        for (const call of toolCalls) {
          if (controller.signal.aborted) throw abortError();
          let output;
          let failed = false;
          try {
            const args = JSON.parse(call.function?.arguments || "{}");
            output = await executeTool(call.function?.name, args, {
              workspacePath: workspace.path,
              allowShell: session.allowShell,
              signal: controller.signal
            });
          } catch (error) {
            if (error.name === "AbortError") throw error;
            failed = true;
            output = `Tool error: ${error.message}`;
          }
          output = String(output).slice(0, 80_000);
          await this.store.updateSession(sessionId, (draft) => {
            draft.messages.push({ role: "tool", tool_call_id: call.id, content: output });
            const activity = draft.timeline.find((item) => item.id === activityIds.get(call.id));
            if (activity) {
              activity.output = output;
              activity.status = failed ? "error" : "completed";
              activity.completedAt = now();
            }
          });
        }
        session = this.store.getSession(sessionId);
      }
      throw new Error(`Agent reached the ${this.maxIterations}-iteration limit.`);
    } catch (error) {
      const stopped = controller.signal.aborted || error.name === "AbortError";
      await this.store.updateSession(sessionId, (draft) => {
        repairIncompleteToolCalls(draft, stopped ? "Tool execution stopped by user." : `Tool execution interrupted: ${error.message}`);
        draft.status = stopped ? "stopped" : "error";
        draft.error = stopped ? null : error.message;
        draft.timeline.push({
          id: createId("event"),
          type: "notice",
          level: stopped ? "warning" : "error",
          content: stopped ? "Stopped by user." : error.message,
          createdAt: now()
        });
      });
    }
  }
}

function repairIncompleteToolCalls(session, output) {
  let assistantIndex = -1;
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    if (session.messages[index].role === "assistant" && session.messages[index].tool_calls?.length) {
      assistantIndex = index;
      break;
    }
    if (session.messages[index].role === "user") return;
  }
  if (assistantIndex === -1) return;

  const calls = session.messages[assistantIndex].tool_calls;
  const answered = new Set(
    session.messages.slice(assistantIndex + 1)
      .filter((message) => message.role === "tool")
      .map((message) => message.tool_call_id)
  );
  for (const call of calls) {
    if (answered.has(call.id)) continue;
    session.messages.push({ role: "tool", tool_call_id: call.id, content: output });
    const activity = [...session.timeline].reverse().find((item) => item.type === "tool" && item.status === "running" && item.name === call.function?.name);
    if (activity) {
      activity.output = output;
      activity.status = "error";
      activity.completedAt = now();
    }
  }
}

async function buildSystemPrompt(workspacePath, allowShell) {
  let instructions = "";
  try {
    instructions = (await readFile(path.join(workspacePath, "AGENTS.md"), "utf8")).slice(0, 40_000);
  } catch (error) {
    if (error.code !== "ENOENT") instructions = `[Could not read AGENTS.md: ${error.message}]`;
  }
  return [
    `You are Hermes Web Agent. Workspace: ${workspacePath}. Tools: workspace file tools${allowShell ? " and Bash" : ""}; use relative file paths.`,
    "Inspect, complete, and verify the task. Report only confirmed results.",
    instructions ? `\nAGENTS.md:\n${instructions}` : ""
  ].filter(Boolean).join("\n");
}

function addUsage(target, usage) {
  target.promptTokens += Number(usage.prompt_tokens || 0);
  target.completionTokens += Number(usage.completion_tokens || 0);
  target.totalTokens += Number(usage.total_tokens || 0);
}

async function parseResponse(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: { message: text.slice(0, 1_000) || "Invalid JSON response" } };
  }
}

function apiError(response, body) {
  const message = body?.error?.message || `DeepSeek request failed with HTTP ${response.status}.`;
  const error = new Error(message);
  error.statusCode = response.status;
  return error;
}

function wait(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(abortError());
    }, { once: true });
  });
}

function abortError() {
  return new DOMException("The operation was aborted.", "AbortError");
}
