import { runTests } from "@vscode/test-electron";
import { build } from "esbuild";
import { resolve } from "node:path";
import { testProfile } from "./vscode.mjs";

const extensionTestsPath = resolve(".build/integration.cjs");
await build({
  entryPoints: ["tests/integration/run.ts"],
  outfile: extensionTestsPath,
  bundle: true,
  platform: "node",
  target: "node20",
  external: ["vscode"],
});
const env = await testProfile();
try {
  await runTests({
    vscodeExecutablePath: env.executable,
    extensionDevelopmentPath: resolve("packages/vscode"),
    extensionTestsPath,
    extensionTestsEnv: { DUNDERSTORY_TEST_STORAGE: resolve(env.profile, "test-storage") },
    launchArgs: [env.workspace, ...env.flags, "--disable-extensions", "--disable-telemetry"],
  });
} finally {
  await env.close();
}
