import { createVSIX } from "@vscode/vsce";
import { access } from "node:fs/promises";
import manifest from "../package.json" with { type: "json" };

for (const file of [
  "icon.png",
  "extension.js",
  "map.js",
  "map.css",
  "complexityWorker.js",
  "qualityWorker.js",
  "python/facts.py",
  "complexipy/complexipy_wasm_bg.wasm",
  "complexipy/complexipy_wasm.js",
  "python/relationships.py",
  "python/runner.py",
  "python/vendor/griffe/__init__.py",
]) {
  await access("dist/" + file);
}
const packagePath = `${manifest.name}-${manifest.version}.vsix`;
await createVSIX({ packagePath, dependencies: false, skipLicense: true, allowMissingRepository: true });
console.log("Created", packagePath);
