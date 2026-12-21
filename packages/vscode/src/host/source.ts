import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import type { Source } from "../../../../contract/protocol";
import { NavigationProblem } from "./session";

export function relativeFile(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  if (relative === "" || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
    return undefined;
  return relative.split(path.sep).join("/");
}

export function sourceLine(source: Source, lineCount: number): number {
  if (source.endLine > lineCount) {
    throw new NavigationProblem(
      "This file has changed since Dunderstory scanned it. Refresh the map and try again.",
      "refresh",
    );
  }
  return source.startLine - 1;
}

export async function sourceFile(root: string, relative: string) {
  const file = path.resolve(root, ...relative.split("/"));
  if (relativeFile(root, file) !== relative) {
    throw new NavigationProblem("The saved source path is outside the explored folder.", "refresh");
  }
  try {
    const canonical = await realpath(file);
    if (relativeFile(root, canonical) !== relative) {
      throw new NavigationProblem("The saved source path has changed. Refresh the map and try again.", "refresh");
    }
    const metadata = await stat(canonical, { bigint: true });
    if (!metadata.isFile()) throw new Error("Source is not a regular file.");
    return { canonical, metadata };
  } catch (error) {
    if (error instanceof NavigationProblem) throw error;
    throw new NavigationProblem(
      "The saved source file is missing or unreadable. Refresh the map and try again.",
      "refresh",
    );
  }
}
