import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { runProcess } from "./process";
import { currentTarget, installUv, isExecutable, type Wheel } from "./uv";

export interface Interpreter {
  executable: string;
  version: string;
  uv: string;
}

interface Manifest {
  python: string;
  uv: string;
  hosts: Record<string, Wheel>;
}

type Install = (signal: AbortSignal, report: (message: string) => void) => Promise<Interpreter>;
export interface RuntimeOptions {
  bundle: string;
  dependencies: string;
  setup?: (signal: AbortSignal, install: Install) => PromiseLike<Interpreter>;
}

// Ignore project environments, alternate registries, interpreter redirects and uv
// download overrides. Keep OS proxy/certificate settings and explicit offline mode.
export function managedEnvironment(env = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !/^(?:UV_|PIP_|PYTHON|CONDA_|VIRTUAL_ENV)/i.test(key) || /^UV_(OFFLINE|SYSTEM_CERTS)$/i.test(key),
    ),
  );
}

async function probe(runtime: RuntimeOptions, interpreter: Interpreter, signal: AbortSignal) {
  let data: unknown;
  try {
    const result = await runProcess({
      executable: interpreter.executable,
      args: [
        "-I",
        "-S",
        "-B",
        join(runtime.bundle, "dist", "python", "bootstrap.py"),
        "--probe",
        runtime.dependencies,
      ],
      cwd: runtime.bundle,
      env: managedEnvironment(),
      input: "",
      timeout: 10_000,
      outputLimit: 4096,
      signal,
    });
    if (result.code === 0) data = JSON.parse(result.stdout);
  } catch {
    signal.throwIfAborted();
  }
  const [version, compatible, system, ready]: unknown[] = Array.isArray(data) ? data : [];
  if (typeof version !== "string")
    throw Error(
      "Dunderstory’s private Python could not start. Check that extension storage allows executables and retry.",
    );
  if (version !== interpreter.version)
    throw Error("Dunderstory requires its pinned Python " + interpreter.version + ". Retry setup.");
  if (compatible !== true)
    throw Error("No compatible Complexipy wheel for Python " + version + " on " + String(system) + ".");
  return { interpreter, ready: ready === true };
}

export async function ensureInterpreter(runtime: RuntimeOptions, signal: AbortSignal): Promise<Interpreter> {
  signal.throwIfAborted();
  if (!isAbsolute(runtime.dependencies)) throw Error("Dunderstory requires absolute extension storage.");

  const manifest: Manifest = JSON.parse(
    await readFile(join(runtime.bundle, "dist", "python", "runtime.json"), "utf8"),
  );
  const host = currentTarget();
  const wheel = manifest.hosts[host];
  if (!wheel || !/^[0-9a-f]{64}$/.test(wheel.sha256))
    throw Error("Missing uv download for " + host + ". Verify the Dunderstory installation.");
  const root = join(runtime.dependencies, "runtime");
  const uv = join(root, "uv-" + wheel.sha256.slice(0, 16), process.platform === "win32" ? "uv.exe" : "uv");
  const directory = join(root, "python");
  const target = "cpython-" + manifest.python + "-" + host;
  const env = { ...managedEnvironment(), UV_PYTHON_INSTALL_DIR: directory };
  const common = { cwd: runtime.bundle, input: "", outputLimit: 16_384, env };

  async function find(signal: AbortSignal) {
    const result = await runProcess({
      ...common,
      signal,
      executable: uv,
      timeout: 15_000,
      label: "Looking up Dunderstory’s Python",
      args: [
        "--no-config",
        "--no-cache",
        "--offline",
        "--managed-python",
        "--no-python-downloads",
        "python",
        "find",
        "--no-project",
        "--system",
        "--resolve-links",
        target,
      ],
    });
    if (result.code !== 0) return;
    const path = result.stdout.trim();
    if (!isAbsolute(path)) throw Error("uv did not return an absolute Python path.");
    const executable = await realpath(path);
    const local = relative(await realpath(directory), executable);
    if (isAbsolute(local) || local === ".." || local.startsWith(".." + sep))
      throw Error("uv returned a Python outside Dunderstory’s private installation.");
    return probe(runtime, { executable, version: manifest.python, uv }, signal);
  }

  const installed = await isExecutable(uv);
  const cached = installed ? await find(signal) : undefined;
  if (cached?.ready) return cached.interpreter;

  const install: Install = async (signal, report) => {
    signal.throwIfAborted();
    if (!installed) {
      report("Downloading uv " + manifest.uv + " from PyPI…");
      await installUv(uv, manifest.uv, wheel, signal);
    }
    let found = cached;
    if (!found) {
      report("Installing private CPython " + manifest.python + " on the workspace host…");
      const result = await runProcess({
        ...common,
        signal,
        executable: uv,
        timeout: 240_000,
        label: "Installing Dunderstory’s Python",
        args: [
          "--no-config",
          "--no-cache",
          "--no-progress",
          "python",
          "install",
          "--install-dir",
          directory,
          "--no-bin",
          "--no-registry",
          target,
        ],
      });
      if (result.code === 0) found = await find(signal);
      if (!found)
        throw Error(
          "uv could not install CPython " +
            manifest.python +
            ". Check GitHub access and disk space on the workspace host, then retry.",
        );
    }
    if (!found.ready) {
      report("Installing Griffe and Complexipy from locked wheels…");
      const result = await runProcess({
        ...common,
        signal,
        executable: found.interpreter.executable,
        timeout: 125_000,
        label: "Installing Dunderstory’s dependencies",
        args: [
          "-I",
          "-S",
          "-B",
          join(runtime.bundle, "dist", "python", "bootstrap.py"),
          "--prepare",
          runtime.dependencies,
          uv,
        ],
      });
      if (result.code !== 0)
        throw Error(
          result.stderr || "Could not install Dunderstory’s dependencies. Check PyPI access and retry.",
        );
    }
    return found.interpreter;
  };
  return runtime.setup ? runtime.setup(signal, install) : install(signal, () => {});
}
