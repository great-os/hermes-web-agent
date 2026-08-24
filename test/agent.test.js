import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentRunner, DeepSeekClient } from "../src/agent.js";
import { Store } from "../src/store.js";

test("agent persists a native tool-call loop and final response", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hermes-agent-data-"));
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), "hermes-agent-workspace-"));
  const store = new Store(dataDir);
  await store.init();
  const workspace = await store.addWorkspace(workspacePath, "Test");
  const session = await store.createSession({ workspaceId: workspace.id, model: "deepseek-test" });
  let calls = 0;
  let titleModel;
  let firstRequest;
  const client = {
    async generateTitle({ model }) {
      titleModel = model;
      return "Create result file";
    },
    async complete(request) {
      calls += 1;
      if (calls === 1) firstRequest = request;
      if (calls === 1) {
        return {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "write_file", arguments: "{\"path\":\"result.txt\",\"content\":\"ok\"}" } }]
          },
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        };
      }
      return {
        message: { role: "assistant", content: "Created result.txt." },
        usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 }
      };
    }
  };
  const runner = new AgentRunner(store, client, { liteModel: "deepseek-lite-test" });
  await runner.start(session.id, "Create the result file");
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("agent timeout")), 2_000);
    store.on("session", (updated) => {
      if (updated.id === session.id && updated.status === "completed") {
        clearTimeout(timeout);
        resolve();
      }
    });
  });

  assert.equal(await readFile(path.join(workspacePath, "result.txt"), "utf8"), "ok");
  const completed = store.getSession(session.id);
  assert.equal(completed.status, "completed");
  assert.equal(completed.messages[1].tool_calls[0].id, "call_1");
  assert.equal(completed.messages[2].tool_call_id, "call_1");
  assert.equal(completed.usage.totalTokens, 39);
  assert.equal(completed.title, "Create result file");
  assert.equal(titleModel, "deepseek-lite-test");
  assert.equal(firstRequest.messages[0].content, [
    `You are Hermes Web Agent. Workspace: ${workspace.path}. Tools: workspace file tools and Bash; use relative file paths.`,
    "Inspect, complete, and verify the task. Report only confirmed results."
  ].join("\n"));
});

test("title generation uses the lite model without agent tools", async () => {
  let payload;
  const client = new DeepSeekClient({
    apiKey: "test-key",
    fetchImpl: async (_url, options) => {
      payload = JSON.parse(options.body);
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "  \"Fix login tests\"  " } }] }));
    }
  });

  const title = await client.generateTitle({ model: "deepseek-lite-test", prompt: "Please fix the failing login tests" });

  assert.equal(title, "Fix login tests");
  assert.equal(payload.model, "deepseek-lite-test");
  assert.equal(payload.max_tokens, 64);
  assert.deepEqual(payload.thinking, { type: "disabled" });
  assert.equal("tools" in payload, false);
  assert.equal("tool_choice" in payload, false);
});

test("title generation does not block the agent run", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hermes-title-data-"));
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), "hermes-title-workspace-"));
  const store = new Store(dataDir);
  await store.init();
  const workspace = await store.addWorkspace(workspacePath, "Async title");
  const session = await store.createSession({ workspaceId: workspace.id, model: "deepseek-test" });
  let releaseTitle;
  const titleResult = new Promise((resolve) => { releaseTitle = resolve; });
  const client = {
    generateTitle: async () => titleResult,
    complete: async () => ({ message: { role: "assistant", content: "Main work completed." }, usage: {} })
  };
  const runner = new AgentRunner(store, client, { liteModel: "deepseek-lite-test" });
  const completed = waitForSession(store, session.id, (updated) => updated.status === "completed");

  await runner.start(session.id, "Do the main work");
  await completed;
  assert.equal(store.getSession(session.id).title, "New session");

  const titled = waitForSession(store, session.id, (updated) => updated.title === "Main work");
  releaseTitle("Main work");
  await titled;
  assert.equal(store.getSession(session.id).title, "Main work");
});

test("stopping during a tool call leaves a resumable message sequence", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hermes-stop-data-"));
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), "hermes-stop-workspace-"));
  const store = new Store(dataDir);
  await store.init();
  const workspace = await store.addWorkspace(workspacePath, "Stop test");
  const session = await store.createSession({ workspaceId: workspace.id, model: "deepseek-test", allowShell: true });
  const client = {
    async complete() {
      return {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "slow_call", type: "function", function: { name: "bash", arguments: "{\"command\":\"sleep 30\"}" } }]
        },
        usage: {}
      };
    }
  };
  const runner = new AgentRunner(store, client);
  await runner.start(session.id, "Run slowly");
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("tool did not start")), 2_000);
    store.on("session", (updated) => {
      if (updated.id === session.id && updated.timeline.some((item) => item.type === "tool" && item.status === "running")) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
  await runner.stop(session.id);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("agent did not stop")), 2_000);
    store.on("session", (updated) => {
      if (updated.id === session.id && updated.status === "stopped") {
        clearTimeout(timeout);
        resolve();
      }
    });
  });

  const stopped = store.getSession(session.id);
  const toolResult = stopped.messages.find((message) => message.role === "tool" && message.tool_call_id === "slow_call");
  assert.match(toolResult.content, /stopped by user/i);
});

function waitForSession(store, sessionId, predicate) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      store.off("session", onSession);
      reject(new Error("session update timeout"));
    }, 2_000);
    const onSession = (session) => {
      if (session.id !== sessionId || !predicate(session)) return;
      clearTimeout(timeout);
      store.off("session", onSession);
      resolve(session);
    };
    store.on("session", onSession);
  });
}
