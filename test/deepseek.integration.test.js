import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentRunner, DeepSeekClient } from "../src/agent.js";
import { Store } from "../src/store.js";

test("DeepSeek completes a real workspace tool loop", {
  skip: process.env.RUN_DEEPSEEK_INTEGRATION !== "1" || !process.env.DEEPSEEK_API_KEY,
  timeout: 90_000
}, async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hermes-deepseek-data-"));
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), "hermes-deepseek-workspace-"));
  const store = new Store(dataDir);
  await store.init();
  const workspace = await store.addWorkspace(workspacePath, "DeepSeek integration");
  const client = new DeepSeekClient();
  const models = await client.listModels();
  const model = process.env.DEEPSEEK_MODEL || models.find((item) => item.includes("flash")) || models[0];
  const session = await store.createSession({ workspaceId: workspace.id, model, allowShell: false });
  const runner = new AgentRunner(store, client, { maxIterations: 5 });

  await runner.start(session.id, "Use write_file to create proof.txt with the exact content: deepseek tool call works");
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("DeepSeek integration timeout")), 80_000);
    store.on("session", (updated) => {
      if (updated.id !== session.id || ["queued", "running", "stopping"].includes(updated.status)) return;
      clearTimeout(timeout);
      if (updated.status === "completed") resolve();
      else reject(new Error(updated.error || `Unexpected session status: ${updated.status}`));
    });
  });

  assert.equal(await readFile(path.join(workspacePath, "proof.txt"), "utf8"), "deepseek tool call works");
  assert.equal(store.getSession(session.id).status, "completed");
});
