import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeTool } from "../src/tools.js";

async function fixture() {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hermes-tools-"));
  await mkdir(path.join(workspace, "src"));
  await writeFile(path.join(workspace, "src", "hello.txt"), "hello\nworld\n", "utf8");
  return workspace;
}

test("file tools read, search, replace, and write inside a workspace", async () => {
  const workspacePath = await fixture();
  const context = { workspacePath, allowShell: false };
  assert.match(await executeTool("read_file", { path: "src/hello.txt" }, context), /1: hello/);
  assert.match(await executeTool("search_files", { path: ".", query: "world" }, context), /src\/hello.txt:2/);
  await executeTool("replace_in_file", { path: "src/hello.txt", old_text: "world", new_text: "agent" }, context);
  await executeTool("write_file", { path: "new/file.txt", content: "done" }, context);
  assert.equal(await readFile(path.join(workspacePath, "src", "hello.txt"), "utf8"), "hello\nagent\n");
  assert.equal(await readFile(path.join(workspacePath, "new", "file.txt"), "utf8"), "done");
});

test("file tools reject traversal and symlink escapes", async () => {
  const workspacePath = await fixture();
  const outside = await mkdtemp(path.join(os.tmpdir(), "hermes-outside-"));
  await writeFile(path.join(outside, "secret.txt"), "secret", "utf8");
  await symlink(outside, path.join(workspacePath, "escape"));
  const context = { workspacePath, allowShell: false };
  await assert.rejects(() => executeTool("read_file", { path: "../secret.txt" }, context), /escapes the workspace/);
  await assert.rejects(() => executeTool("read_file", { path: "escape/secret.txt" }, context), /outside the workspace/);
  await assert.rejects(() => executeTool("write_file", { path: "escape/new.txt", content: "bad" }, context), /outside the workspace/);
});

test("bash tool runs in the workspace and respects session permission", async () => {
  const workspacePath = await fixture();
  await assert.rejects(
    () => executeTool("bash", { command: "pwd" }, { workspacePath, allowShell: false }),
    /disabled/
  );
  const result = await executeTool("bash", { command: "printf '%s' \"$PWD\"" }, { workspacePath, allowShell: true });
  assert.match(result, new RegExp(workspacePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
