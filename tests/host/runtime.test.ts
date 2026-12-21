import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { managedEnvironment, ensureInterpreter } from "../../packages/vscode/src/host/runtime";
import { currentTarget, extractUv, hostTarget, installUv } from "../../packages/vscode/src/host/uv";

test("each supported host selects a locked download for its Python architecture and libc", async () => {
  const config = JSON.parse(await readFile("packages/vscode/dist/python/runtime.json", "utf8"));
  const targets = [
    hostTarget("darwin", "arm64"),
    hostTarget("darwin", "x64"),
    hostTarget("win32", "x64"),
    hostTarget("win32", "ia32"),
    hostTarget("linux", "x64"),
    hostTarget("linux", "x64", true),
    hostTarget("linux", "arm64"),
    hostTarget("linux", "arm64", true),
    hostTarget("linux", "arm"),
    hostTarget("linux", "ppc64"),
    hostTarget("linux", "s390x"),
    hostTarget("linux", "riscv64"),
  ];
  assert.deepEqual(targets.sort(), Object.keys(config.hosts).sort());
  assert.ok(targets.includes(currentTarget()));
  assert.equal(hostTarget("linux", "arm64", true), "linux-aarch64-musl");
  assert.equal(hostTarget("linux", "x64"), "linux-x86_64-gnu");
  assert.equal(hostTarget("win32", "arm64"), "windows-x86_64-none");
  assert.throws(() => hostTarget("freebsd", "x64"), /no managed runtime/);
  assert.throws(() => hostTarget("linux", "arm", true), /no managed runtime/);
});

test("the uv installer verifies the whole wheel before extracting the exact executable", async () => {
  const signal = new AbortController().signal;
  const entry = "uv-1.2.3.data/scripts/uv";
  const expected = new Uint8Array([11, 42, 21]);
  const bytes = zipSync({ [entry]: expected, "../../uv": new Uint8Array([88]), uv: new Uint8Array([9]) });
  const metadata = {
    url: "https://example.invalid/packages/uv.whl",
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  assert.deepEqual(await extractUv(bytes, metadata, entry, signal), expected);
  await assert.rejects(extractUv(bytes.subarray(1), metadata, entry, signal), /size or SHA-256/);
  await assert.rejects(extractUv(bytes, { ...metadata, sha256: "0".repeat(64) }, entry, signal), /SHA-256/);
  await assert.rejects(extractUv(bytes, metadata, entry + ".exe", signal), /no usable executable/);
  await assert.rejects(extractUv(bytes, metadata, entry, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(installUv("uv", "1.2.3", metadata, signal), /Invalid uv download/);
  await assert.rejects(
    installUv(
      "uv",
      "1.2.3",
      {
        ...metadata,
        url: "https://files.pythonhosted.org/packages/uv.whl",
        size: 2 ** 30,
      },
      signal,
    ),
    /Invalid uv download/,
  );
});

test("managed processes ignore project configuration and keep network and offline preferences", () => {
  const expected = {
    HOME: "/host",
    PATH: "/bin",
    HTTPS_PROXY: "https://proxy",
    UV_OFFLINE: "1",
    UV_SYSTEM_CERTS: "true",
  };
  assert.deepEqual(
    managedEnvironment({
      ...expected,
      UV_PYTHON: "3.11",
      UV_INDEX_URL: "other",
      UV_PYTHON_INSTALL_DIR: "other",
      UV_PYTHON_DOWNLOADS_JSON_URL: "other",
      UV_PYTHON_INSTALL_MIRROR: "other",
      UV_INSECURE_HOST: "other",
      PYTHONPATH: "project",
      PythonHome: "project",
      VIRTUAL_ENV: "project",
      CONDA_PREFIX: "project",
      PIP_TARGET: "/project",
      PIP_CONFIG_FILE: "other",
    }),
    expected,
  );
});

test("a cold offline host gets a retryable error without creating files or using PATH", async (t) => {
  const dependencies = await mkdtemp(join(tmpdir(), "dunderstory-offline-"));
  const before = process.env.UV_OFFLINE;
  t.after(async () => {
    if (before === undefined) delete process.env.UV_OFFLINE;
    else process.env.UV_OFFLINE = before;
    await rm(dependencies, { force: true, recursive: true });
  });
  process.env.UV_OFFLINE = "1";
  const runtime = { bundle: resolve("packages/vscode"), dependencies };
  await assert.rejects(ensureInterpreter(runtime, new AbortController().signal), /online setup.*offline/);
  await assert.rejects(ensureInterpreter(runtime, AbortSignal.abort()), { name: "AbortError" });
  assert.deepEqual(await readdir(dependencies), []);
});
