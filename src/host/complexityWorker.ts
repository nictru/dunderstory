import { parentPort, workerData } from "node:worker_threads";
import type { Complexity } from "../../contract/protocol";

interface FunctionScore {
  name: string;
  complexity: number;
  line_start: number;
  line_end: number;
  line_complexities: { line: number; complexity: number }[];
}

type FileScores = Map<number, Complexity & { name: string; end: number }>;

export interface Scores {
  files: Map<string, FileScores>;
  failed: string[];
}

// Load the Node bindings beside their WASM file, outside both the webview and the extension host thread.
const engine: {
  code_complexity(text: string): { functions: FunctionScore[] };
} = require("./complexipy/complexipy_wasm.js");
const result: Scores = { files: new Map(), failed: [] };
for (const [path, text] of Object.entries(workerData as Record<string, string>)) {
  try {
    const file: FileScores = new Map();
    for (const fn of engine.code_complexity(text).functions) {
      const points = new Map<number, number>();
      for (const entry of fn.line_complexities) {
        if (entry.complexity) points.set(entry.line, (points.get(entry.line) ?? 0) + entry.complexity);
      }
      file.set(fn.line_start, {
        name: fn.name.split("::").at(-1)!,
        end: fn.line_end,
        score: fn.complexity,
        lines: [...points].map(([line, points]) => ({ line, points })),
      });
    }
    result.files.set(path, file);
  } catch {
    result.failed.push(path);
  }
}
parentPort!.postMessage(result);
