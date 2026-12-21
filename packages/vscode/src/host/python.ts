import * as path from "node:path";
import { runProcess, type ProcessResult } from "./process";
import { managedEnvironment, ensureInterpreter, type Interpreter, type RuntimeOptions } from "./runtime";
import { isFatal, isSnapshot } from "../../../../contract/protocol";
import { isFacts, type Point } from "../../../../contract/quality";

const responseLimit = 192 * 1024 * 1024;

export function readResponse(result: ProcessResult): unknown {
  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    if (result.code !== 0 && result.stderr) throw new Error(result.stderr);
    throw new Error(
      "The Dunderstory runner returned invalid JSON. Verify the Dunderstory installation and retry.",
    );
  }
  if (result.code !== 0) {
    if (isFatal(data)) throw new Error(data.error.message);
    throw new Error("The Dunderstory runner failed. Verify the Dunderstory installation and retry.");
  }
  return data;
}

export interface Runtime extends RuntimeOptions {
  workspace: string;
  storage?: string;
  authority?: string;
}

export class Python {
  private interpreter?: Interpreter;

  constructor(readonly runtime: Runtime) {}

  async call<T>(operation: string, payload: object, signal: AbortSignal): Promise<T> {
    const { bundle, dependencies } = this.runtime;
    const interpreter = (this.interpreter ??= await ensureInterpreter(this.runtime, signal));
    const request = JSON.stringify({ v: 1, operation, ...payload });
    if (Buffer.byteLength(request) > responseLimit)
      throw Error("Analysis exceeds the request size limit. Narrow the scope using exclusions.");
    try {
      const process = await runProcess({
        executable: interpreter.executable,
        args: [
          "-I",
          "-S",
          "-B",
          path.join(bundle, "dist", "python", "bootstrap.py"),
          dependencies,
          interpreter.uv,
        ],
        env: managedEnvironment(),
        cwd: bundle,
        input: request,
        timeout: operation === "analyze" || operation === "snapshot" ? 125_000 : 45_000,
        outputLimit: responseLimit,
        signal,
      });
      const value = readResponse(process);
      if (!value || typeof value !== "object" || !("v" in value) || value.v !== 1 || !("result" in value))
        throw Error("Unexpected analysis response. Verify the Dunderstory installation.");
      return value.result as T;
    } catch (error) {
      signal.throwIfAborted();
      this.interpreter = undefined;
      throw new Error(
        "Python " + interpreter.version + " · " + (error instanceof Error ? error.message : String(error)),
      );
    }
  }
}

export function validatePoint(point: Point) {
  if (
    !point ||
    !isSnapshot(point.snapshot) ||
    !/^3\.\d+$/.test(point.grammar) ||
    !point.facts ||
    typeof point.facts !== "object" ||
    Array.isArray(point.facts)
  )
    throw Error("Invalid analysis response.");
  const ids = new Set(point.snapshot.nodes.map((node) => node.id));
  for (const [id, raw] of Object.entries(point.facts)) {
    if (!ids.has(id) || !isFacts(raw)) throw Error("Invalid analysis facts.");
  }
}
