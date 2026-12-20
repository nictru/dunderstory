import "./contract.mjs";
import { build } from "esbuild";
import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

// uv verifies the wheel against uv.lock. Copy only the library and its license.
const [library, license] = JSON.parse(
  execFileSync(
    "uv",
    [
      "run",
      "--frozen",
      "python",
      "-I",
      "-c",
      `
from importlib.metadata import distribution
import json
dist = distribution("griffelib")
assert dist.version == "2.4.1"
license = next(f for f in dist.files if str(f).endswith(".dist-info/licenses/LICENSE"))
print(json.dumps([str(dist.locate_file("griffe")), str(dist.locate_file(license))]))
`,
    ],
    { encoding: "utf8" },
  ),
);
await rm("dist", { recursive: true, force: true });
const vendor = "dist/python/vendor";
await mkdir(vendor, { recursive: true });
const copyOptions = { recursive: true, filter: (path) => !path.endsWith("__pycache__") && !path.endsWith(".pyc") };
await Promise.all([
  cp("python", "dist/python", copyOptions),
  cp(library, join(vendor, "griffe"), copyOptions),
  cp(license, join(vendor, "LICENSE-griffelib")),
  build({
    bundle: true,
    platform: "node",
    target: "node20",
    external: ["vscode"],
    entryPoints: ["src/host/extension.ts"],
    outfile: "dist/extension.js",
  }),
  build({
    bundle: true,
    platform: "browser",
    loader: { ".png": "file" },
    assetNames: "[name]",
    target: "chrome128",
    entryPoints: ["src/map/index.ts"],
    outfile: "dist/map.js",
  }),
]);
