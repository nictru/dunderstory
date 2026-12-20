import { enrichSnapshot } from "./complexity";
import { spawn } from "node:child_process";
import * as path from "node:path";
import { TextDecoder } from "node:util";
import { isFatal, isSnapshot, type Snapshot, type Request } from "../../contract/protocol";

import { isFacts, type Facts } from "../../contract/quality";

const scanTimeout = 30_000;
const responseLimit = 32 * 1024 * 1024;

interface ProcessOptions {
  executable: string;
  args: string[];
  cwd: string;
  input: string | Buffer;
  timeout: number;
  outputLimit: number;
  signal: AbortSignal;
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runProcess(options: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    options.signal.throwIfAborted();
    const child = spawn(options.executable, options.args, {
      cwd: options.cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const output: Buffer[] = [];
    const diagnostics: Buffer[] = [];
    let outputSize = 0;
    let diagnosticSize = 0;
    let failure: Error | undefined;

    function stop(error: Error): void {
      if (failure) return;
      failure = error;
      child.kill("SIGKILL");
    }

    function onAbort(): void {
      stop(new Error("Scan canceled."));
    }

    const timer = setTimeout(() => {
      stop(
        new Error(
          `Python timed out after ${options.timeout / 1_000} seconds. Choose a smaller folder and try again.`,
        ),
      );
    }, options.timeout);

    options.signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      failure ??= error;
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      outputSize += chunk.length;
      if (outputSize > options.outputLimit) {
        stop(
          new Error("Python exceeded the Dunderstory response size limit. Choose a smaller folder and try again."),
        );
      } else {
        output.push(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const remaining = 4096 - diagnosticSize;
      if (remaining <= 0) return;
      const taken = chunk.subarray(0, remaining);
      diagnostics.push(taken);
      diagnosticSize += taken.length;
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      // The child's exit and JSON can still explain an early pipe close.
      if (error.code !== "EPIPE") stop(error);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      if (failure) {
        reject(failure);
        return;
      }
      try {
        resolve({
          code,
          stdout: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(output)),
          stderr: Buffer.concat(diagnostics).toString("utf8").trim(),
        });
      } catch {
        reject(
          new Error("Python returned invalid UTF-8. Verify the Dunderstory extension installation and retry."),
        );
      }
    });
    child.stdin.end(options.input);
  });
}

interface Interpreter {
  executable: string;
  version: string;
}

async function selectInterpreter(setting: string, cwd: string, signal: AbortSignal): Promise<Interpreter> {
  if (setting && !path.isAbsolute(setting)) {
    throw new Error(
      "Set dunderstory.pythonPath to the absolute path of a Python 3.11+ executable on the workspace host.",
    );
  }
  const launchers = setting
    ? [{ executable: setting, args: [] }]
    : [
        ...(process.platform === "win32" ? [{ executable: "py", args: ["-3"] }] : []),
        { executable: "python3", args: [] },
        { executable: "python", args: [] },
      ];

  for (const launcher of launchers) {
    try {
      const result = await runProcess({
        ...launcher,
        args: [
          ...launcher.args,
          "-I",
          "-S",
          "-c",
          "import json, sys; print(json.dumps(['.'.join(map(str, sys.version_info[:3])), sys.executable]))",
        ],
        cwd,
        input: "",
        timeout: 3_000,
        outputLimit: 4096,
        signal,
      });
      if (result.code !== 0) continue;
      const probe: unknown = JSON.parse(result.stdout);
      if (!Array.isArray(probe)) continue;
      const [version, executable]: unknown[] = probe;
      if (typeof version !== "string" || typeof executable !== "string" || !path.isAbsolute(executable)) continue;
      const supported = /^3\.(\d+)\.\d+$/.exec(version);
      if (supported && Number(supported[1]) >= 11) return { executable, version };
    } catch {
      signal.throwIfAborted();
    }
  }
  throw new Error(
    setting
      ? "The executable in dunderstory.pythonPath could not run as Python 3.11+. Set the host’s Python path or an empty string to use PATH. For remote workspaces, use Remote Settings."
      : "Dunderstory needs Python 3.11+ on the workspace host. Install it on PATH or set dunderstory.pythonPath to its absolute executable path, then retry.",
  );
}

export async function scanWithPython(
  root: string,
  extensionPath: string,
  setting: string,
  signal: AbortSignal,
): Promise<unknown> {
  const interpreter = await selectInterpreter(setting, extensionPath, signal);
  console.info(`[Dunderstory] Scanning with Python ${interpreter.version}`);
  const request: Request = { v: 1, root };
  try {
    const result = await runProcess({
      ...interpreter,
      args: ["-I", "-S", path.join(extensionPath, "dist", "python", "runner.py"), "--with-sources"],
      cwd: extensionPath,
      input: JSON.stringify(request),
      timeout: scanTimeout,
      // Separate 32 MiB budgets for the snapshot and local, transient complexity input.
      outputLimit: 2 * responseLimit + 1024,
      signal,
    });
    return await enrichSnapshot(readResponse(result), extensionPath, signal);
  } catch (error) {
    signal.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Python ${interpreter.version}: ${message}`);
  }
}

export function readResponse(result: ProcessResult): unknown {
  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    if (result.code !== 0 && result.stderr) throw new Error(result.stderr);
    throw new Error("The Dunderstory runner returned invalid JSON. Verify the extension installation and retry.");
  }
  if (result.code !== 0) {
    if (isFatal(data)) throw new Error(data.error.message);
    throw new Error("The Dunderstory runner failed. Verify the extension installation and retry.");
  }
  return data;
}

export async function analyzeFiles(
  root: string,
  files: Map<string, Buffer>,
  extensionPath: string,
  setting: string,
  signal: AbortSignal,
): Promise<{ snapshot: Snapshot; facts: Record<string, Facts>; grammar: string }> {
  if (!path.isAbsolute(root)) throw new Error("Analysis root must be absolute.");
  let total = 0;
  const ordered = [...files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const skipped = new Set([
    ".git",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "env",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".tox",
    ".nox",
    "node_modules",
    "build",
    "dist",
  ]);
  for (const [name, bytes] of ordered) {
    if (
      !Buffer.isBuffer(bytes) ||
      !name.endsWith(".py") ||
      name.includes("\\") ||
      name.split("/").some((p) => !p || p === "." || p === ".." || skipped.has(p)) ||
      bytes.length > 2 * 1024 * 1024
    )
      throw new Error("Invalid admitted Python file.");
    total += bytes.length;
  }
  if (total > responseLimit) throw new Error("Analysis input exceeds 32 MiB.");
  const manifest = Buffer.from(
    JSON.stringify({ root, files: ordered.map(([name, bytes]) => ({ path: name, size: bytes.length })) }),
  );
  if (manifest.length > 4 * 1024 * 1024) throw new Error("Analysis manifest exceeds limit.");
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(manifest.length);
  const interpreter = await selectInterpreter(setting, extensionPath, signal);
  const response = await runProcess({
    executable: interpreter.executable,
    args: ["-I", "-S", path.join(extensionPath, "dist", "python", "runner.py"), "--framed"],
    cwd: extensionPath,
    input: Buffer.concat([prefix, manifest, ...ordered.map(([, bytes]) => bytes)]),
    timeout: scanTimeout,
    outputLimit: 2 * responseLimit + 1024,
    signal,
  });
  const data = readResponse(response);
  if (!data || typeof data !== "object") throw new Error("Invalid analysis response.");
  const value = data as Record<string, unknown>;
  if (
    !isSnapshot(value.snapshot) ||
    typeof value.grammar !== "string" ||
    !/^3\.\d+$/.test(value.grammar) ||
    !value.facts ||
    typeof value.facts !== "object" ||
    Array.isArray(value.facts)
  )
    throw new Error("Invalid analysis response.");
  const ids = new Set(value.snapshot.nodes.map((node) => node.id));
  const facts = value.facts as Record<string, unknown>;
  for (const [id, raw] of Object.entries(facts)) {
    if (!ids.has(id) || !isFacts(raw)) throw Error("Invalid analysis facts.");
  }
  const snapshot = await enrichSnapshot(data, extensionPath, signal);
  return { snapshot, facts: facts as Record<string, Facts>, grammar: value.grammar };
}
