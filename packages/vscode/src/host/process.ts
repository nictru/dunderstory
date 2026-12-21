import { execFile, spawn } from "node:child_process";
import * as path from "node:path";
import { TextDecoder } from "node:util";
interface ProcessOptions {
  executable: string;
  args: string[];
  cwd: string;
  input: string | Buffer;
  timeout: number;
  outputLimit: number;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  label?: string;
}

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runProcess(options: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    options.signal.throwIfAborted();
    const child = spawn(options.executable, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const output: Buffer[] = [];
    const diagnostics: Buffer[] = [];
    let outputSize = 0;
    let diagnosticSize = 0;
    let failure: Error | undefined;

    let forceKill: NodeJS.Timeout | undefined;
    function stop(error: Error): void {
      if (failure) return;
      failure = error;
      // The bridge can currently be waiting for an installer or a local Git read.
      const pid = child.pid;
      if (!pid || child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === "win32") {
        const command = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
        execFile(
          command,
          ["/pid", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: 3000 },
          (error) => {
            if (error) child.kill();
          },
        );
      } else {
        try {
          process.kill(-pid, "SIGTERM");
          forceKill = setTimeout(() => {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              /* Already exited. */
            }
          }, 1000);
        } catch {
          child.kill("SIGKILL");
        }
      }
    }

    function onAbort(): void {
      stop(new Error("Scan canceled."));
    }

    const timer = setTimeout(() => {
      stop(new Error(`${options.label ?? "Python"} timed out after ${options.timeout / 1_000} seconds.`));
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
          new Error(
            "Python exceeded the Dunderstory response size limit. Choose a smaller folder and try again.",
          ),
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
      clearTimeout(forceKill);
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
          new Error(
            "Python returned invalid UTF-8. Verify the Dunderstory extension installation and retry.",
          ),
        );
      }
    });
    child.stdin.end(options.input);
  });
}
