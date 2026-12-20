import { execFile } from "node:child_process";

const metadataLimit = 16 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const regularMode = /^(?:100644|100755)$/;

function gitEnvironment(): NodeJS.ProcessEnv {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return {
    ...environment,
    GIT_ALLOW_PROTOCOL: "",
    // Git for Windows understands /dev/null but rejects Node's device namespace path.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

export class GitError extends Error {
  constructor(readonly code: string | number | undefined) {
    super(
      code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        ? "Git inventory exceeded the output limit. Narrow the analysis with exclusions or a smaller workspace."
        : "Git data is unavailable for this workspace.",
    );
  }
}

export async function git(
  cwd: string,
  args: string[],
  signal: AbortSignal,
  input?: string,
  maxBuffer = metadataLimit,
): Promise<Buffer> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "protocol.allow=never",
        "-c",
        "submodule.recurse=false",
        "-c",
        "diff.external=",
        "--no-pager",
        "-C",
        cwd,
        ...args,
      ],
      {
        encoding: "buffer",
        env: gitEnvironment(),
        maxBuffer,
        signal,
        windowsHide: true,
      },
      (error, stdout) => {
        if (signal.aborted) reject(signal.reason);
        else if (error) reject(new GitError(error.code ?? undefined));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => {
      /* The command result owns error reporting. */
    });
    child.stdin?.end(input);
  });
}

export function decode(bytes: Buffer): string | undefined {
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

export function* records(bytes: Buffer): IterableIterator<Buffer> {
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(0, start);
    if (end < 0) throw new GitError(undefined);
    yield bytes.subarray(start, end);
    start = end + 1;
  }
}

type Blob = { id: string; size: number };

export async function blobSizes(cwd: string, ids: string[], signal: AbortSignal): Promise<Map<string, Blob>> {
  const output = await git(cwd, ["cat-file", "--batch-check"], signal, `${ids.join("\n")}\n`);
  const blobs = new Map<string, Blob>();
  const lines = output.toString("ascii").trimEnd().split("\n");
  if (lines.length !== ids.length) throw new GitError(undefined);
  for (const [index, line] of lines.entries()) {
    const [id, type, size] = line.split(" ");
    if (id !== ids[index]) throw new GitError(undefined);
    if (type === "missing") continue;
    const bytes = Number(size);
    if (type !== "blob" || !Number.isSafeInteger(bytes) || bytes < 0) throw new GitError(undefined);
    blobs.set(id, { id, size: bytes });
  }
  return blobs;
}

export async function readBlobs(cwd: string, blobs: Blob[], signal: AbortSignal): Promise<Map<string, Buffer>> {
  const limit = blobs.reduce((sum, blob) => sum + blob.size + 96, 0);
  // Only objects with a verified, bounded size enter this batch. Git object IDs
  // identify immutable data, and replacement objects are disabled for both reads.
  const output = await git(
    cwd,
    ["cat-file", "--batch"],
    signal,
    `${blobs.map((blob) => blob.id).join("\n")}\n`,
    Math.max(limit, 64 * 1024),
  );
  const result = new Map<string, Buffer>();
  let offset = 0;
  for (const { id, size } of blobs) {
    const newline = output.indexOf(10, offset);
    if (newline < 0 || newline - offset > 95) throw new GitError(undefined);
    const header = output.toString("ascii", offset, newline);
    offset = newline + 1;
    if (header === `${id} missing`) continue;
    if (header !== `${id} blob ${size}` || output[offset + size] !== 10) throw new GitError(undefined);
    result.set(id, output.subarray(offset, offset + size));
    offset += size + 1;
  }
  if (offset !== output.length) throw new GitError(undefined);
  return result;
}
