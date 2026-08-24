import { spawn } from "node:child_process";
import { lstat, mkdir, readdir, readFile, realpath, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isInside, publicError } from "./utils.js";

const MAX_READ_BYTES = 200_000;
const MAX_TOOL_OUTPUT = 80_000;
const IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".next", "dist", "build", "coverage"]);

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "List files and directories inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Workspace-relative directory. Defaults to ." },
          depth: { type: "integer", minimum: 1, maximum: 4, description: "Recursive depth. Defaults to 1." }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file with line numbers.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 }
        },
        required: ["path"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description: "Search UTF-8 files by literal text inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          path: { type: "string", description: "Workspace-relative directory. Defaults to ." },
          max_results: { type: "integer", minimum: 1, maximum: 200 }
        },
        required: ["query"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or fully overwrite a UTF-8 file inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" }
        },
        required: ["path", "content"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "replace_in_file",
      description: "Replace exact text in a UTF-8 file. By default the old text must occur exactly once.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string" },
          new_text: { type: "string" },
          replace_all: { type: "boolean" }
        },
        required: ["path", "old_text", "new_text"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "make_directory",
      description: "Create a directory and any missing parents inside the workspace.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "delete_path",
      description: "Delete one file or one empty directory inside the workspace. Recursive deletion is not supported.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false
      }
    }
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "Run a Bash command in the workspace. This tool is available only when the user enabled Bash access for the session.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          timeout_ms: { type: "integer", minimum: 1000, maximum: 600000 }
        },
        required: ["command"],
        additionalProperties: false
      }
    }
  }
];

export async function executeTool(name, args, context) {
  const workspace = await realpath(context.workspacePath);
  switch (name) {
    case "list_directory":
      return listDirectory(workspace, args.path || ".", Math.min(Math.max(args.depth || 1, 1), 4));
    case "read_file":
      return readTextFile(workspace, args);
    case "search_files":
      return searchFiles(workspace, args);
    case "write_file":
      return writeTextFile(workspace, args);
    case "replace_in_file":
      return replaceInFile(workspace, args);
    case "make_directory":
      return makeDirectory(workspace, args.path);
    case "delete_path":
      return deletePath(workspace, args.path);
    case "bash":
      if (!context.allowShell) throw publicError("Bash access is disabled for this session.", 403, "shell_disabled");
      return runBash(workspace, args, context.signal);
    default:
      throw publicError(`Unknown tool: ${name}`);
  }
}

async function resolveWorkspacePath(workspace, requestedPath, allowMissing = false) {
  if (typeof requestedPath !== "string" || !requestedPath.trim()) throw publicError("A relative path is required.");
  if (path.isAbsolute(requestedPath)) throw publicError("Paths must be relative to the workspace.");
  const target = path.resolve(workspace, requestedPath);
  if (!isInside(workspace, target)) throw publicError("Path escapes the workspace.", 403, "path_outside_workspace");

  let probe = target;
  while (true) {
    try {
      const canonical = await realpath(probe);
      if (!isInside(workspace, canonical)) throw publicError("Path resolves outside the workspace.", 403, "path_outside_workspace");
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(probe);
      if (parent === probe) throw error;
      probe = parent;
    }
  }

  if (!allowMissing) {
    try {
      const canonical = await realpath(target);
      if (!isInside(workspace, canonical)) throw publicError("Path resolves outside the workspace.", 403, "path_outside_workspace");
    } catch (error) {
      if (error.code === "ENOENT") throw publicError("Path does not exist.", 404, "not_found");
      throw error;
    }
  }
  return target;
}

async function listDirectory(workspace, requestedPath, depth) {
  const root = await resolveWorkspacePath(workspace, requestedPath);
  if (!(await stat(root)).isDirectory()) throw publicError("Path is not a directory.");
  const lines = [];

  async function walk(directory, level) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries.slice(0, 500)) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(workspace, absolute) || ".";
      lines.push(`${entry.isDirectory() ? "d" : entry.isSymbolicLink() ? "l" : "f"} ${relative}`);
      if (entry.isDirectory() && level < depth && !IGNORED_DIRECTORIES.has(entry.name)) await walk(absolute, level + 1);
      if (lines.length >= 2_000) return;
    }
  }

  await walk(root, 1);
  return lines.join("\n") || "Directory is empty.";
}

async function readTextFile(workspace, args) {
  const target = await resolveWorkspacePath(workspace, args.path);
  const info = await stat(target);
  if (!info.isFile()) throw publicError("Path is not a file.");
  if (info.size > MAX_READ_BYTES) throw publicError(`File is larger than ${MAX_READ_BYTES} bytes.`);
  const content = await readFile(target, "utf8");
  const lines = content.split("\n");
  const start = Math.max(args.start_line || 1, 1);
  const end = Math.min(args.end_line || lines.length, lines.length, start + 1_999);
  return lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join("\n");
}

async function searchFiles(workspace, args) {
  if (typeof args.query !== "string" || !args.query) throw publicError("Search text is required.");
  const root = await resolveWorkspacePath(workspace, args.path || ".");
  const limit = Math.min(Math.max(args.max_results || 100, 1), 200);
  const results = [];

  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (results.length >= limit) return;
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await walk(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(absolute);
      if (info.size > MAX_READ_BYTES) continue;
      let content;
      try {
        content = await readFile(absolute, "utf8");
      } catch {
        continue;
      }
      if (content.includes("\u0000")) continue;
      content.split("\n").forEach((line, index) => {
        if (results.length < limit && line.includes(args.query)) {
          results.push(`${path.relative(workspace, absolute)}:${index + 1}:${line.slice(0, 500)}`);
        }
      });
    }
  }

  if ((await stat(root)).isDirectory()) await walk(root);
  else {
    const content = await readFile(root, "utf8");
    content.split("\n").forEach((line, index) => {
      if (line.includes(args.query) && results.length < limit) results.push(`${path.relative(workspace, root)}:${index + 1}:${line.slice(0, 500)}`);
    });
  }
  return results.join("\n") || "No matches.";
}

async function writeTextFile(workspace, args) {
  if (typeof args.content !== "string") throw publicError("File content must be text.");
  const target = await resolveWorkspacePath(workspace, args.path, true);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, args.content, "utf8");
  return `Wrote ${Buffer.byteLength(args.content)} bytes to ${path.relative(workspace, target)}.`;
}

async function replaceInFile(workspace, args) {
  if (!args.old_text) throw publicError("old_text cannot be empty.");
  const target = await resolveWorkspacePath(workspace, args.path);
  const info = await stat(target);
  if (info.size > MAX_READ_BYTES) throw publicError(`File is larger than ${MAX_READ_BYTES} bytes.`);
  const content = await readFile(target, "utf8");
  const occurrences = content.split(args.old_text).length - 1;
  if (occurrences === 0) throw publicError("old_text was not found.");
  if (!args.replace_all && occurrences !== 1) throw publicError(`old_text occurs ${occurrences} times; provide more context or use replace_all.`);
  const next = args.replace_all ? content.split(args.old_text).join(args.new_text) : content.replace(args.old_text, args.new_text);
  await writeFile(target, next, "utf8");
  return `Replaced ${args.replace_all ? occurrences : 1} occurrence(s) in ${args.path}.`;
}

async function makeDirectory(workspace, requestedPath) {
  const target = await resolveWorkspacePath(workspace, requestedPath, true);
  await mkdir(target, { recursive: true });
  return `Created ${path.relative(workspace, target)}.`;
}

async function deletePath(workspace, requestedPath) {
  const target = await resolveWorkspacePath(workspace, requestedPath);
  if (target === workspace) throw publicError("The workspace root cannot be deleted.", 403);
  const info = await lstat(target);
  if (info.isSymbolicLink() || info.isFile()) await unlink(target);
  else if (info.isDirectory()) await rmdir(target);
  else throw publicError("Only files, symbolic links, and empty directories can be deleted.");
  return `Deleted ${requestedPath}.`;
}

async function runBash(workspace, args, signal) {
  if (!args.command || typeof args.command !== "string") throw publicError("Command is required.");
  const timeout = Math.min(Math.max(args.timeout_ms || 120_000, 1_000), 600_000);
  const bash = process.env.HERMES_WEB_BASH || "bash";
  return new Promise((resolve, reject) => {
    const child = spawn(bash, ["-lc", args.command], {
      cwd: workspace,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      signal
    });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let forceKillTimer;
    const capture = (kind) => (chunk) => {
      const current = kind === "stdout" ? stdout : stderr;
      if (Buffer.byteLength(current) >= MAX_TOOL_OUTPUT) {
        truncated = true;
        return;
      }
      const next = current + chunk.toString("utf8");
      if (kind === "stdout") stdout = next.slice(0, MAX_TOOL_OUTPUT);
      else stderr = next.slice(0, MAX_TOOL_OUTPUT);
    };
    child.stdout.on("data", capture("stdout"));
    child.stderr.on("data", capture("stderr"));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    }, timeout);
    child.on("error", reject);
    child.on("close", (code, processSignal) => {
      clearTimeout(timer);
      clearTimeout(forceKillTimer);
      const output = [
        `exit_code: ${code ?? "null"}`,
        processSignal ? `signal: ${processSignal}` : null,
        timedOut ? `timed_out: true (${timeout} ms)` : null,
        stdout ? `stdout:\n${stdout}` : null,
        stderr ? `stderr:\n${stderr}` : null,
        truncated ? "[output truncated]" : null
      ].filter(Boolean).join("\n");
      resolve(output || "Command completed without output.");
    });
  });
}
