import "./contract.mjs";
import { build } from "esbuild";
import { cp, rm } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const vscode = "packages/vscode";
const dist = join(vscode, "dist");
await rm(dist, { recursive: true, force: true });
execFileSync("uv", ["run", "--locked", "python", "-I", "scripts/build-python.py"], { stdio: "inherit" });
await Promise.all([
  cp("README.md", join(vscode, "README.md")),
  cp("THIRD_PARTY_NOTICES.md", join(vscode, "THIRD_PARTY_NOTICES.md")),
  build({
    bundle: true,
    platform: "node",
    target: "node20",
    external: ["vscode"],
    entryPoints: [join(vscode, "src/host/extension.ts")],
    outfile: join(dist, "extension.js"),
  }),
  build({
    bundle: true,
    platform: "browser",
    loader: { ".png": "file" },
    assetNames: "[name]",
    target: "chrome128",
    entryPoints: [join(vscode, "src/map/index.ts")],
    outfile: join(dist, "map.js"),
  }),
]);
