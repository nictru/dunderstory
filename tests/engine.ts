import { resolve } from "node:path";
import { Dunderstory } from "../packages/vscode/src/host/project";

export function testRuntime(workspace: string) {
  return { workspace, bundle: resolve("packages/vscode"), dependencies: resolve(".build/test-deps") };
}

export async function scanWithPython(root: string, signal: AbortSignal) {
  const engine = await Dunderstory.open(root, testRuntime(root), signal);
  return (await engine.get(signal)).snapshot;
}
