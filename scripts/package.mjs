import { createVSIX } from "@vscode/vsce";
import { resolve } from "node:path";
import { access } from "node:fs/promises";
import manifest from "../packages/vscode/package.json" with { type: "json" };

for (const file of [
  "icon.png",
  "extension.js",
  "map.js",
  "map.css",
  "python/bootstrap.py",
  "python/requirements.txt",
  "python/platforms.json",
  "python/runtime.json",
  `python/dunderstory-${manifest.version}-py3-none-any.whl`,
]) {
  await access("packages/vscode/dist/" + file);
}
const packagePath = `${manifest.name}-${manifest.version}.vsix`;
await createVSIX({
  cwd: resolve("packages/vscode"),
  packagePath: resolve(packagePath),
  dependencies: false,
  skipLicense: true,
  allowMissingRepository: true,
});
console.log("Created", packagePath);
