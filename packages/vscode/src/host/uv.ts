import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { get } from "node:https";
import { dirname, join } from "node:path";
import { unzip } from "fflate";

export interface Wheel {
  url: string;
  sha256: string;
  size: number;
}

const maxWheel = 32 * 1024 * 1024;
const maxBinary = 96 * 1024 * 1024;

export function hostTarget(platform: string, arch: string, musl = false): string {
  if (platform === "darwin") {
    if (arch === "arm64") return "macos-aarch64-none";
    if (arch === "x64") return "macos-x86_64-none";
  }
  if (platform === "win32") {
    // Complexipy publishes x64 wheels for Windows. Use the same architecture
    // for both tools on Windows on Arm with x64 emulation.
    if (arch === "x64" || arch === "arm64") return "windows-x86_64-none";
    if (arch === "ia32") return "windows-x86-none";
  }
  if (platform === "linux") {
    const libc = musl ? "musl" : "gnu";
    if (arch === "arm64") return "linux-aarch64-" + libc;
    if (arch === "x64") return "linux-x86_64-" + libc;
    if (!musl && arch === "arm") return "linux-armv7-gnueabihf";
    if (!musl && arch === "ppc64") return "linux-powerpc64le-gnu";
    if (!musl && arch === "s390x") return "linux-s390x-gnu";
    if (!musl && arch === "riscv64") return "linux-riscv64gc-gnu";
  }
  throw Error(
    "Dunderstory has no managed runtime for " +
      platform +
      "/" +
      arch +
      ". Check the operating system and architecture of the workspace host.",
  );
}

export function currentTarget(): string {
  const report =
    process.platform === "linux"
      ? (process.report.getReport() as { header?: { glibcVersionRuntime?: string } })
      : undefined;
  return hostTarget(process.platform, process.arch, !!report && !report.header?.glibcVersionRuntime);
}

function download(wheel: Wheel, signal: AbortSignal): Promise<Buffer> {
  const url = new URL(wheel.url);
  if (
    url.origin !== "https://files.pythonhosted.org" ||
    !url.pathname.startsWith("/packages/") ||
    url.username ||
    url.password ||
    !Number.isSafeInteger(wheel.size) ||
    wheel.size <= 0 ||
    wheel.size > maxWheel
  )
    throw Error("Invalid uv download in the Dunderstory extension.");
  if (/^(1|true|yes)$/i.test(process.env.UV_OFFLINE ?? ""))
    throw Error("Dunderstory needs one online setup on the workspace host. uv is unavailable offline.");
  const deadline = AbortSignal.timeout(120_000);
  const stop = AbortSignal.any([signal, deadline]);
  return new Promise((resolve, reject) => {
    const request = get(url, { signal: stop }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(
          Error("Could not download uv from files.pythonhosted.org (HTTP " + response.statusCode + ")."),
        );
        return;
      }
      const body = Buffer.allocUnsafe(wheel.size);
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        if (size + chunk.length > wheel.size) {
          response.destroy(Error("The uv download exceeded its expected size."));
          return;
        }
        chunk.copy(body, size);
        size += chunk.length;
      });
      response.on("error", reject);
      response.on("end", () => resolve(body.subarray(0, size)));
    });
    request.on("error", (error: NodeJS.ErrnoException) => {
      reject(
        Error(
          "Could not download uv from files.pythonhosted.org (" +
            (deadline.aborted ? "timed out" : (error.code ?? "network error")) +
            "). Check the workspace host's connection and retry.",
        ),
      );
    });
  });
}

export async function extractUv(
  archive: Uint8Array,
  wheel: Wheel,
  entry: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  signal.throwIfAborted();
  if (
    archive.byteLength !== wheel.size ||
    createHash("sha256").update(archive).digest("hex") !== wheel.sha256
  )
    throw Error("The uv download failed its size or SHA-256 check. Retry setup.");
  // Only inflate the verified native executable. Never extract paths from the archive.
  return new Promise((resolve, reject) => {
    const cancel = unzip(
      archive,
      { filter: (file) => file.name === entry && file.originalSize <= maxBinary },
      (error, files) => {
        signal.removeEventListener("abort", abort);
        if (error || !files?.[entry]?.length) reject(Error("The pinned uv wheel has no usable executable."));
        else resolve(files[entry]);
      },
    );
    function abort() {
      cancel();
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function isExecutable(file: string) {
  try {
    const info = await lstat(file);
    return info.isFile() && info.size > 0 && (process.platform === "win32" || (info.mode & 0o100) !== 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function installUv(file: string, version: string, wheel: Wheel, signal: AbortSignal) {
  const archive = await download(wheel, signal);
  const name = process.platform === "win32" ? "uv.exe" : "uv";
  const bytes = await extractUv(archive, wheel, "uv-" + version + ".data/scripts/" + name, signal);
  signal.throwIfAborted();
  const directory = dirname(file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(directory, "install-"));
  try {
    const executable = join(temp, name);
    await writeFile(executable, bytes, { flag: "wx", mode: 0o700, signal });
    signal.throwIfAborted();
    try {
      await rename(executable, file);
    } catch (error) {
      // Windows can keep another window's newly installed executable open.
      if (!(await isExecutable(file))) throw error;
    }
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
