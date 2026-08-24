import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Store } from "../src/store.js";

test("store persists workspaces and sessions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hermes-store-"));
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), "hermes-workspace-"));
  const store = new Store(root);
  await store.init();
  const workspace = await store.addWorkspace(workspacePath, "Example");
  const session = await store.createSession({ workspaceId: workspace.id, model: "deepseek-test", allowShell: true });
  await store.updateSession(session.id, (draft) => {
    draft.status = "running";
    draft.timeline.push({ type: "user", content: "hello" });
  });

  const reloaded = new Store(root);
  await reloaded.init();
  assert.equal(reloaded.listWorkspaces()[0].path, await realpath(workspacePath));
  assert.equal(reloaded.getSession(session.id).status, "interrupted");
  assert.equal(reloaded.getSession(session.id).allowShell, true);
  assert.match(reloaded.getSession(session.id).timeline.at(-1).content, /server stopped/i);
});

test("workspace paths are canonical and deduplicated", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hermes-store-"));
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), "hermes-workspace-"));
  const store = new Store(root);
  await store.init();
  const first = await store.addWorkspace(workspacePath, "First");
  const second = await store.addWorkspace(`${workspacePath}/.`, "Second");
  assert.equal(first.id, second.id);
  assert.equal(store.listWorkspaces().length, 1);
});

test("new sessions enable Bash by default and can opt out", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hermes-store-"));
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), "hermes-workspace-"));
  const store = new Store(root);
  await store.init();
  const workspace = await store.addWorkspace(workspacePath, "Bash defaults");

  const enabled = await store.createSession({ workspaceId: workspace.id, model: "deepseek-test" });
  const disabled = await store.createSession({ workspaceId: workspace.id, model: "deepseek-test", allowShell: false });

  assert.equal(enabled.allowShell, true);
  assert.equal(disabled.allowShell, false);
});
