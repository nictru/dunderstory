import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { isSnapshot, type Snapshot } from "../../contract/protocol";
import type { Scores } from "./complexityWorker";

function score(extension: string, sources: Record<string, string>, signal: AbortSignal): Promise<Scores> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(extension, "dist", "complexityWorker.js"), {
      workerData: sources,
      execArgv: [],
    });
    const stop = () => void worker.terminate();
    const timer = setTimeout(stop, 15_000);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      reject(new Error("Complexipy exited without a result."));
    });
  });
}

export async function enrichSnapshot(data: unknown, extension: string, signal: AbortSignal): Promise<Snapshot> {
  const { snapshot, sources } = data as { snapshot?: unknown; sources?: Record<string, string> };
  if (
    !isSnapshot(snapshot) ||
    !sources ||
    typeof sources !== "object" ||
    Object.values(sources).some((source) => typeof source !== "string")
  ) {
    throw new Error("Invalid response from the Dunderstory scanner.");
  }
  if (Object.keys(sources).length === 0) return snapshot;
  try {
    const { files, failed } = await score(extension, sources, signal);
    signal.throwIfAborted();
    for (const path of failed) {
      snapshot.issues.push({ code: "complexity", path, message: "Complexipy could not score this file." });
    }
    for (const node of snapshot.nodes) {
      if (!node.source || (node.kind !== "function" && node.kind !== "method")) continue;
      const { path, startLine, endLine } = node.source;
      const fn = files.get(path)?.get(startLine);
      if (fn?.name === node.name && fn.end === endLine) {
        node.complexity = {
          score: fn.score,
          lines: fn.lines.filter(({ line }) => line >= startLine && line <= endLine),
        };
      }
    }
  } catch {
    signal.throwIfAborted();
    snapshot.issues.push({
      code: "complexity",
      message: "Complexipy unavailable or timed out. Retry or choose a smaller folder.",
    });
  }
  return snapshot;
}
