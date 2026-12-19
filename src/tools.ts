import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { NanoGptToolDefinition } from "./api.js";

const MAX_READ_CHARS = 48_000;
const DEFAULT_READ_LINES = 400;
const MAX_DIR_ENTRIES = 300;
const MAX_SEARCH_RESULTS = 100;
const MAX_COMMAND_OUTPUT_CHARS = 32_000;
const DEFAULT_COMMAND_TIMEOUT_SEC = 120;
const MAX_COMMAND_TIMEOUT_SEC = 600;
const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  ".turbo",
  ".cache",
]);

export type AcpToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "other";

export interface ToolPermissionRequest {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: AcpToolKind;
  readonly rawInput: Record<string, unknown>;
  readonly locations?: ReadonlyArray<{ readonly path: string }>;
}

export type PermissionDecision = "allow_once" | "allow_always" | "reject_once" | "reject_always" | "cancelled";

export interface ToolApprovalState {
  alwaysAllowEdits: boolean;
  alwaysAllowCommands: boolean;
}

export interface ToolExecutionResult {
  readonly status: "completed" | "failed";
  readonly kind: AcpToolKind;
  readonly title: string;
  readonly resultText: string;
  readonly locations?: ReadonlyArray<{ readonly path: string; readonly line?: number }>;
  readonly diff?: {
    readonly path: string;
    readonly oldText: string | null;
    readonly newText: string;
  };
  readonly rawOutput?: unknown;
}

export const BUILTIN_TOOLS: ReadonlyArray<NanoGptToolDefinition> = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a text file from the workspace with 1-based line numbers. Use offset and limit for large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path (relative to cwd or absolute)." },
          offset: { type: "integer", description: "1-based starting line number (optional)." },
          limit: { type: "integer", description: "Maximum lines to read (default 400)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create a new file or overwrite an existing file with full content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path." },
          content: { type: "string", description: "Complete file contents to write." },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Replace a substring in an existing file. Supply enough surrounding context so old_string matches uniquely (or set replace_all: true).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Target file path." },
          old_string: { type: "string", description: "Exact text to replace." },
          new_string: { type: "string", description: "Replacement text." },
          replace_all: { type: "boolean", description: "Replace every occurrence when true." },
        },
        required: ["path", "old_string", "new_string"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and directories inside a directory (defaults to workspace cwd).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Directory path (optional)." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "glob",
      description: "Find workspace files matching a glob pattern such as '**/*.ts' or 'src/*.tsx'.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern to match relative file paths." },
          path: { type: "string", description: "Optional base directory." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search file contents in the workspace for a regex or literal text pattern.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regex or text pattern." },
          path: { type: "string", description: "Optional file or directory to scope the search." },
          glob: { type: "string", description: "Optional file glob filter such as '*.ts'." },
          case_insensitive: { type: "boolean", description: "Case-insensitive search when true." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run a shell command in the workspace directory and return its stdout, stderr, and exit code.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run." },
          cwd: { type: "string", description: "Optional working directory." },
          timeout_seconds: {
            type: "integer",
            description: "Optional timeout in seconds (default 120, max 600).",
          },
        },
        required: ["command"],
      },
    },
  },
];

export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set(
  BUILTIN_TOOLS.map((t) => t.function.name),
);

export function toolKindForName(name: string): AcpToolKind {
  switch (name) {
    case "read_file":
    case "list_dir":
      return "read";
    case "write_file":
    case "edit_file":
      return "edit";
    case "glob":
    case "grep":
      return "search";
    case "run_command":
      return "execute";
    default:
      return "other";
  }
}

export function toolTitleForCall(name: string, args: Record<string, unknown>): string {
  const filePath = typeof args["path"] === "string" ? args["path"].trim() : "";
  switch (name) {
    case "read_file":
      return filePath ? `Read ${filePath}` : "Read file";
    case "write_file":
      return filePath ? `Write ${filePath}` : "Write file";
    case "edit_file":
      return filePath ? `Edit ${filePath}` : "Edit file";
    case "list_dir":
      return filePath ? `List ${filePath}` : "List directory";
    case "glob": {
      const pattern = typeof args["pattern"] === "string" ? args["pattern"] : "";
      return pattern ? `Find files matching ${pattern}` : "Find files";
    }
    case "grep": {
      const pattern = typeof args["pattern"] === "string" ? args["pattern"] : "";
      return pattern ? `Search for ${pattern}` : "Search files";
    }
    case "run_command": {
      const cmd = typeof args["command"] === "string" ? args["command"].trim() : "";
      return cmd ? `Run ${cmd.slice(0, 120)}` : "Run command";
    }
    default:
      return name;
  }
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  return typeof args[key] === "string" ? args[key] : undefined;
}

function numberArg(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  let source = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        source += "(?:.*/)?";
        i += 2;
      } else {
        source += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      source += "[^/]*";
    } else if (ch === "?") {
      source += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  source += "$";
  return new RegExp(source);
}

function compileSearchRegex(pattern: string, caseInsensitive: boolean): RegExp {
  try {
    return new RegExp(pattern, caseInsensitive ? "i" : "");
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseInsensitive ? "i" : "");
  }
}

function isInsideRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function resolveWorkspacePath(
  cwd: string,
  rawPath: string | undefined,
  additionalDirectories: ReadonlyArray<string>,
): Promise<{ readonly resolved: string; readonly insideWorkspace: boolean }> {
  const target = rawPath && rawPath.trim().length > 0 ? path.resolve(cwd, rawPath.trim()) : path.resolve(cwd);
  const roots = [path.resolve(cwd), ...additionalDirectories.map((d) => path.resolve(d))];
  const canonicalRoots = await Promise.all(roots.map((r) => fs.realpath(r).catch(() => r)));
  const canonicalTarget = await fs
    .realpath(target)
    .catch(async () =>
      path.join(
        await fs.realpath(path.dirname(target)).catch(() => path.dirname(target)),
        path.basename(target),
      ),
    );
  const insideWorkspace = canonicalRoots.some((root) => isInsideRoot(canonicalTarget, root));
  return { resolved: target, insideWorkspace };
}

async function collectFiles(
  baseDir: string,
  maxDepth: number,
  maxFiles: number,
): Promise<ReadonlyArray<{ readonly relativePath: string; readonly fullPath: string }>> {
  const results: Array<{ readonly relativePath: string; readonly fullPath: string }> = [];
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (results.length >= maxFiles || depth > maxDepth) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (entry.isDirectory() && SKIPPED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relativePath, depth + 1);
      } else if (entry.isFile()) {
        results.push({ relativePath, fullPath });
      }
    }
  };
  await walk(baseDir, "", 0);
  return results;
}

export async function executeBuiltinTool(input: {
  readonly toolCallId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly cwd: string;
  readonly additionalDirectories: ReadonlyArray<string>;
  readonly approvalState: ToolApprovalState;
  readonly requestPermission: (req: ToolPermissionRequest) => Promise<PermissionDecision>;
  readonly onOutputChunk?: (chunk: string) => void;
  readonly signal?: AbortSignal;
}): Promise<ToolExecutionResult> {
  const kind = toolKindForName(input.name);
  const title = toolTitleForCall(input.name, input.args);

  switch (input.name) {
    case "read_file": {
      const rawPath = stringArg(input.args, "path");
      if (!rawPath?.trim()) {
        return {
          status: "failed",
          kind,
          title,
          resultText: "Error: Missing required parameter `path`.",
        };
      }
      const { resolved } = await resolveWorkspacePath(input.cwd, rawPath, input.additionalDirectories);
      try {
        const text = await fs.readFile(resolved, "utf8");
        const lines = text.split("\n");
        const offset = Math.max(1, Math.floor(numberArg(input.args, "offset") ?? 1));
        const limit = Math.max(
          1,
          Math.min(2000, Math.floor(numberArg(input.args, "limit") ?? DEFAULT_READ_LINES)),
        );
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const numbered = slice.map((line, i) => `${offset + i}: ${line}`).join("\n");
        const body =
          numbered.length > MAX_READ_CHARS
            ? `${numbered.slice(0, MAX_READ_CHARS)}\n...[truncated]`
            : numbered;
        const footer =
          offset - 1 + slice.length < lines.length
            ? `\n(Showing lines ${offset}-${offset + slice.length - 1} of ${lines.length})`
            : "";
        return {
          status: "completed",
          kind,
          title,
          resultText: `${body}${footer}`,
          locations: [{ path: resolved, line: offset }],
          rawOutput: { path: resolved, lineCount: lines.length },
        };
      } catch (err) {
        return {
          status: "failed",
          kind,
          title,
          resultText: `Error reading ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    case "write_file": {
      const rawPath = stringArg(input.args, "path");
      const content = stringArg(input.args, "content");
      if (!rawPath?.trim() || content === undefined) {
        return {
          status: "failed",
          kind,
          title,
          resultText: "Error: Missing required parameters `path` and `content`.",
        };
      }
      const { resolved, insideWorkspace } = await resolveWorkspacePath(
        input.cwd,
        rawPath,
        input.additionalDirectories,
      );
      const existing = await fs.readFile(resolved, "utf8").catch(() => null);
      if (!input.approvalState.alwaysAllowEdits || !insideWorkspace) {
        const decision = await input.requestPermission({
          toolCallId: input.toolCallId,
          title: `${existing === null ? "Create" : "Overwrite"} ${rawPath}${insideWorkspace ? "" : " (outside workspace)"}`,
          kind: "edit",
          rawInput: input.args,
          locations: [{ path: resolved }],
        });
        if (decision === "allow_always" && insideWorkspace) {
          input.approvalState.alwaysAllowEdits = true;
        } else if (decision !== "allow_once" && decision !== "allow_always") {
          return {
            status: "failed",
            kind,
            title,
            resultText: `User denied writing ${rawPath}.`,
            locations: [{ path: resolved }],
          };
        }
      }
      try {
        await fs.mkdir(path.dirname(resolved), { recursive: true });
        await fs.writeFile(resolved, content, "utf8");
        return {
          status: "completed",
          kind,
          title,
          resultText: `Wrote ${content.length} bytes to ${rawPath}.`,
          locations: [{ path: resolved }],
          diff: { path: resolved, oldText: existing, newText: content },
        };
      } catch (err) {
        return {
          status: "failed",
          kind,
          title,
          resultText: `Error writing ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
          locations: [{ path: resolved }],
        };
      }
    }

    case "edit_file": {
      const rawPath = stringArg(input.args, "path");
      const oldString = stringArg(input.args, "old_string");
      const newString = stringArg(input.args, "new_string");
      const replaceAll = input.args["replace_all"] === true;
      if (!rawPath?.trim() || oldString === undefined || newString === undefined) {
        return {
          status: "failed",
          kind,
          title,
          resultText: "Error: Missing required parameters `path`, `old_string`, and `new_string`.",
        };
      }
      if (oldString.length === 0) {
        return {
          status: "failed",
          kind,
          title,
          resultText: "Error: `old_string` must not be empty.",
        };
      }
      const { resolved, insideWorkspace } = await resolveWorkspacePath(
        input.cwd,
        rawPath,
        input.additionalDirectories,
      );
      let existing: string;
      try {
        existing = await fs.readFile(resolved, "utf8");
      } catch (err) {
        return {
          status: "failed",
          kind,
          title,
          resultText: `Error reading ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const firstIndex = existing.indexOf(oldString);
      if (firstIndex === -1) {
        return {
          status: "failed",
          kind,
          title,
          resultText: `Error: Could not find \`old_string\` in ${rawPath}.`,
          locations: [{ path: resolved }],
        };
      }
      if (!replaceAll && existing.indexOf(oldString, firstIndex + 1) !== -1) {
        return {
          status: "failed",
          kind,
          title,
          resultText: `Error: \`old_string\` matched multiple locations in ${rawPath}. Provide more context or set replace_all: true.`,
          locations: [{ path: resolved }],
        };
      }
      const updated = replaceAll
        ? existing.split(oldString).join(newString)
        : existing.slice(0, firstIndex) + newString + existing.slice(firstIndex + oldString.length);

      if (!input.approvalState.alwaysAllowEdits || !insideWorkspace) {
        const decision = await input.requestPermission({
          toolCallId: input.toolCallId,
          title: `Edit ${rawPath}${insideWorkspace ? "" : " (outside workspace)"}`,
          kind: "edit",
          rawInput: input.args,
          locations: [{ path: resolved }],
        });
        if (decision === "allow_always" && insideWorkspace) {
          input.approvalState.alwaysAllowEdits = true;
        } else if (decision !== "allow_once" && decision !== "allow_always") {
          return {
            status: "failed",
            kind,
            title,
            resultText: `User denied editing ${rawPath}.`,
            locations: [{ path: resolved }],
          };
        }
      }
      try {
        await fs.writeFile(resolved, updated, "utf8");
        return {
          status: "completed",
          kind,
          title,
          resultText: `Edited ${rawPath}.`,
          locations: [{ path: resolved }],
          diff: { path: resolved, oldText: existing, newText: updated },
        };
      } catch (err) {
        return {
          status: "failed",
          kind,
          title,
          resultText: `Error writing ${rawPath}: ${err instanceof Error ? err.message : String(err)}`,
          locations: [{ path: resolved }],
        };
      }
    }

    case "list_dir": {
      const rawPath = stringArg(input.args, "path");
      const { resolved } = await resolveWorkspacePath(input.cwd, rawPath, input.additionalDirectories);
      try {
        const entries = await fs.readdir(resolved, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        const limited = entries.slice(0, MAX_DIR_ENTRIES);
        const lines = limited.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
        if (entries.length > MAX_DIR_ENTRIES) {
          lines.push(`...(${entries.length - MAX_DIR_ENTRIES} more entries)`);
        }
        return {
          status: "completed",
          kind,
          title,
          resultText: lines.join("\n") || "(empty directory)",
          locations: [{ path: resolved }],
        };
      } catch (err) {
        return {
          status: "failed",
          kind,
          title,
          resultText: `Error listing ${rawPath ?? "."}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    case "glob": {
      const pattern = stringArg(input.args, "pattern");
      if (!pattern?.trim()) {
        return {
          status: "failed",
          kind,
          title,
          resultText: "Error: Missing required parameter `pattern`.",
        };
      }
      const { resolved } = await resolveWorkspacePath(
        input.cwd,
        stringArg(input.args, "path"),
        input.additionalDirectories,
      );
      const regex = globToRegExp(pattern.trim());
      const files = await collectFiles(resolved, 12, 4_000);
      const matches = files
        .filter((f) => regex.test(f.relativePath))
        .slice(0, MAX_SEARCH_RESULTS)
        .map((f) => f.relativePath);
      return {
        status: "completed",
        kind,
        title,
        resultText: matches.length > 0 ? matches.join("\n") : "(no matching files)",
      };
    }

    case "grep": {
      const pattern = stringArg(input.args, "pattern");
      if (!pattern?.trim()) {
        return {
          status: "failed",
          kind,
          title,
          resultText: "Error: Missing required parameter `pattern`.",
        };
      }
      const { resolved } = await resolveWorkspacePath(
        input.cwd,
        stringArg(input.args, "path"),
        input.additionalDirectories,
      );
      const regex = compileSearchRegex(pattern, input.args["case_insensitive"] === true);
      const fileGlob = stringArg(input.args, "glob");
      const globRegex = fileGlob?.trim() ? globToRegExp(fileGlob.trim()) : undefined;

      const stat = await fs.stat(resolved).catch(() => undefined);
      const targets = stat?.isFile()
        ? [{ relativePath: path.relative(input.cwd, resolved) || path.basename(resolved), fullPath: resolved }]
        : await collectFiles(resolved, 10, 1_500);

      const matches: Array<string> = [];
      for (const file of targets) {
        if (matches.length >= MAX_SEARCH_RESULTS) break;
        if (globRegex && !globRegex.test(file.relativePath)) continue;
        const content = await fs.readFile(file.fullPath, "utf8").catch(() => undefined);
        if (!content || content.includes("\0")) continue;
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          if (regex.test(lines[i]!)) {
            matches.push(`${file.relativePath}:${i + 1}: ${lines[i]!.slice(0, 300)}`);
            if (matches.length >= MAX_SEARCH_RESULTS) break;
          }
        }
      }
      return {
        status: "completed",
        kind,
        title,
        resultText: matches.length > 0 ? matches.join("\n") : "(no matches)",
      };
    }

    case "run_command": {
      const command = stringArg(input.args, "command");
      if (!command?.trim()) {
        return {
          status: "failed",
          kind,
          title,
          resultText: "Error: Missing required parameter `command`.",
        };
      }
      const { resolved: commandCwd } = await resolveWorkspacePath(
        input.cwd,
        stringArg(input.args, "cwd"),
        input.additionalDirectories,
      );
      const timeoutSec = Math.max(
        1,
        Math.min(
          MAX_COMMAND_TIMEOUT_SEC,
          Math.floor(numberArg(input.args, "timeout_seconds") ?? DEFAULT_COMMAND_TIMEOUT_SEC),
        ),
      );

      if (!input.approvalState.alwaysAllowCommands) {
        const decision = await input.requestPermission({
          toolCallId: input.toolCallId,
          title: `Run: ${command.trim()}`,
          kind: "execute",
          rawInput: input.args,
        });
        if (decision === "allow_always") {
          input.approvalState.alwaysAllowCommands = true;
        } else if (decision !== "allow_once") {
          return {
            status: "failed",
            kind,
            title,
            resultText: `User denied command: ${command}`,
          };
        }
      }

      const isWin = process.platform === "win32";
      const shell = isWin ? (process.env["ComSpec"] ?? "cmd.exe") : (process.env["SHELL"] ?? "/bin/sh");
      const shellArgs = isWin ? ["/d", "/s", "/c", command] : ["-lc", command];

      return await new Promise<ToolExecutionResult>((resolve) => {
        const child = spawn(shell, shellArgs, {
          cwd: commandCwd,
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });

        let output = "";
        let truncated = false;
        let timedOut = false;
        let aborted = false;

        const append = (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          input.onOutputChunk?.(text);
          if (output.length < MAX_COMMAND_OUTPUT_CHARS) {
            const remaining = MAX_COMMAND_OUTPUT_CHARS - output.length;
            output += text.slice(0, remaining);
            if (text.length > remaining) truncated = true;
          } else {
            truncated = true;
          }
        };

        child.stdout.on("data", append);
        child.stderr.on("data", append);

        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        }, timeoutSec * 1000);

        const onAbort = () => {
          aborted = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        };
        input.signal?.addEventListener("abort", onAbort, { once: true });

        child.on("error", (err) => {
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", onAbort);
          resolve({
            status: "failed",
            kind,
            title,
            resultText: `Command failed to start: ${err.message}`,
          });
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", onAbort);
          const exitCode = code ?? (timedOut || aborted ? 124 : 1);
          const suffix = truncated ? "\n...[output truncated]" : "";
          const prefix = timedOut
            ? `Command timed out after ${timeoutSec}s (exit ${exitCode}).\n`
            : aborted
              ? `Command cancelled (exit ${exitCode}).\n`
              : `Exit code: ${exitCode}\n`;
          resolve({
            status: exitCode === 0 && !timedOut && !aborted ? "completed" : "failed",
            kind,
            title,
            resultText: `${prefix}${output.trim() || "(no output)"}${suffix}`,
            rawOutput: { exitCode, stdout: output },
          });
        });
      });
    }

    default:
      return {
        status: "failed",
        kind,
        title,
        resultText: `Error: Unknown tool \`${input.name}\`.`,
      };
  }
}
