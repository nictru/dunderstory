import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function testProfile() {
  // Some desktop hosts set this for child Node processes. VS Code needs Electron.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const mac = "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
  const executable =
    process.env.VSCODE_EXECUTABLE_PATH || (existsSync(mac) ? mac : await downloadAndUnzipVSCode());
  const folder = await mkdtemp(join(tmpdir(), "dunderstory-vscode-"));
  const workspace = join(folder, "project");
  const profile = join(folder, "profile");
  const extensions = join(folder, "extensions");
  await cp("fixtures/shop-project", workspace, { recursive: true });
  await mkdir(join(profile, "User"), { recursive: true });
  await writeFile(
    join(profile, "User/settings.json"),
    JSON.stringify({
      "dunderstory.pythonPath": process.env.DUNDERSTORY_TEST_PYTHON || "",
      "telemetry.telemetryLevel": "off",
      "extensions.autoCheckUpdates": false,
      "extensions.autoUpdate": false,
      "extensions.ignoreRecommendations": true,
      "workbench.startupEditor": "none",
      "window.menuStyle": "custom",
      "workbench.secondarySideBar.defaultVisibility": "hidden",
      "files.simpleDialog.enable": true,
      "workbench.tips.enabled": false,
      "chat.disableAIFeatures": true,
      "git.enabled": false,
      "update.mode": "none",
    }),
  );
  const flags = ["--user-data-dir=" + profile, "--extensions-dir=" + extensions];
  return {
    executable,
    workspace,
    profile,
    flags,
    close: () => rm(folder, { recursive: true, force: true, maxRetries: 4 }),
  };
}
