import assert from "node:assert/strict";
import test from "node:test";
import { runProcess } from "../../packages/vscode/src/host/process";
import { readResponse } from "../../packages/vscode/src/host/python";

function child(
  script: string,
  options: Partial<{ timeout: number; outputLimit: number; signal: AbortSignal }> = {},
) {
  return runProcess({
    executable: process.execPath,
    args: ["-e", script],
    cwd: process.cwd(),
    input: JSON.stringify({ v: 1, root: "/project/á shop" }),
    timeout: 2_000,
    outputLimit: 4096,
    signal: new AbortController().signal,
    ...options,
  });
}

test("real child preserves UTF-8 requests, stderr and nonzero fatal responses", async () => {
  const result = await child("process.stdin.pipe(process.stdout); process.stderr.write('diagnostic');");
  assert.deepEqual(readResponse(result), { v: 1, root: "/project/á shop" });
  assert.equal(result.stderr, "diagnostic");
  const fatal = await child(
    "console.log(JSON.stringify({v:1,error:{code:'runner',message:'No files could be parsed.'}})); process.exitCode = 5;",
  );
  assert.equal(fatal.code, 5);
  assert.throws(() => readResponse(fatal), /No files could be parsed/);
});

test("real child rejects invalid JSON, invalid UTF-8, excess output and timeout", async () => {
  const invalidJson = await child("process.stdout.write('}');");
  assert.throws(() => readResponse(invalidJson), /invalid JSON/);
  await assert.rejects(child("process.stdout.write(Buffer.from([255]));"), /invalid UTF-8/);
  await assert.rejects(
    child("process.stdout.write('x'.repeat(1024)); setInterval(() => {}, 1000);", { outputLimit: 100 }),
    /size limit/,
  );
  await assert.rejects(child("setInterval(() => {}, 1000);", { timeout: 150 }), /timed out/);
});

test("real child is stopped on abort", async () => {
  const controller = new AbortController();
  const scan = child("setInterval(() => {}, 1000);", { signal: controller.signal });
  controller.abort();
  await assert.rejects(scan, /canceled/);
});
