import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHermesServer } from "../src/server.js";

test("server protects APIs and manages workspace/session resources", async (context) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hermes-server-data-"));
  const workspacePath = await mkdtemp(path.join(os.tmpdir(), "hermes-server-workspace-"));
  const client = { isConfigured: () => true, listModels: async () => ["deepseek-test"] };
  const app = await createHermesServer({ dataDir, token: "test-token", client });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  context.after(() => app.close());
  const base = `http://127.0.0.1:${address.port}`;

  assert.equal((await fetch(`${base}/api/workspaces`)).status, 401);
  const headers = { Authorization: "Bearer test-token", "Content-Type": "application/json" };
  const workspaceResponse = await fetch(`${base}/api/workspaces`, {
    method: "POST",
    headers,
    body: JSON.stringify({ path: workspacePath, name: "Web test" })
  });
  assert.equal(workspaceResponse.status, 201);
  const workspace = (await workspaceResponse.json()).workspace;

  const sessionResponse = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId: workspace.id, title: "User supplied title", model: "deepseek-test", allowShell: false })
  });
  assert.equal(sessionResponse.status, 201);
  const session = (await sessionResponse.json()).session;
  assert.equal(session.title, "New session");
  assert.equal(session.allowShell, false);
  const defaultSessionResponse = await fetch(`${base}/api/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId: workspace.id, model: "deepseek-test" })
  });
  assert.equal((await defaultSessionResponse.json()).session.allowShell, true);
  const fetched = await fetch(`${base}/api/sessions/${session.id}`, { headers });
  assert.equal((await fetched.json()).session.workspaceId, workspace.id);
  assert.equal((await fetch(`${base}/`)).status, 200);
});
