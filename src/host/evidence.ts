import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { Point, Policy, Coverage } from "../../contract/quality";
import { relativeFile } from "./source";

export type Settings = {
  policy: Policy;
  exclude: string[];
  coveragePath: string;
  coveragePathMappings: Record<string, string>;
  maxPoints: number;
  maxMiB: number;
  problems: boolean;
  gaps: string[];
};
type Read = (key: string) => unknown;
const strings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0 && x.length < 1024);
function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
export function settings(get: Read, defaults: Policy): Settings {
  const gaps: string[] = [];
  const invalid = (key: string) =>
    gaps.push("Check dunderstory.quality." + key + ". Invalid entries were skipped.");
  function entries<T>(key: string, valid: (v: unknown) => boolean) {
    const value = get(key) ?? {};
    if (!object(value)) {
      invalid(key);
      return {};
    }
    return Object.fromEntries(
      Object.entries(value).filter(([k, v]) => {
        if (k && valid(v)) return true;
        invalid(key + "." + k);
        return false;
      }),
    ) as Record<string, T>;
  }
  function array<T>(key: string, valid: (v: Record<string, unknown>) => boolean) {
    const value = get(key) ?? [];
    if (!Array.isArray(value)) {
      invalid(key);
      return [];
    }
    return value.filter((v) => {
      if (object(v) && valid(v)) return true;
      invalid(key);
      return false;
    }) as T[];
  }
  function patterns(key: string, base: string[]) {
    const v = get(key) ?? base;
    if (strings(v)) return v;
    invalid(key);
    return base;
  }
  const thresholds = {
    ...defaults.thresholds,
    ...entries<[number, number]>(
      "thresholds",
      (v) => Array.isArray(v) && v.length === 2 && v.every((x) => Number.isFinite(x) && x >= 0),
    ),
  };
  for (const [metric, [warning, high]] of Object.entries(thresholds)) {
    if (["cohesion", "coverage", "maintainability"].includes(metric) ? warning < high : warning > high) {
      invalid("thresholds." + metric);
      if (defaults.thresholds[metric]) thresholds[metric] = defaults.thresholds[metric];
      else delete thresholds[metric];
    }
  }
  const layers = entries<string[]>("layers", strings);
  const dependencyRules = array<Policy["dependencyRules"][number]>(
    "dependencyRules",
    (r) =>
      typeof r.from === "string" &&
      typeof r.to === "string" &&
      Object.hasOwn(layers, r.from) &&
      Object.hasOwn(layers, r.to) &&
      typeof r.allow === "boolean" &&
      strings(r.kinds) &&
      r.kinds.every((k) => ["call", "type", "import", "inherit", "use"].includes(k)),
  );
  const exceptions = array<Policy["exceptions"][number]>(
    "exceptions",
    (r) =>
      !!r.rule &&
      !!r.subject &&
      !!r.reason &&
      [r.rule, r.subject, r.reason].every((x) => typeof x === "string") &&
      (r.expiry === undefined || (typeof r.expiry === "string" && Number.isFinite(Date.parse(r.expiry)))),
  );
  const limit = (key: string, fallback: number, max: number) => {
    const v = get(key);
    if (typeof v === "number" && Number.isInteger(v) && v > 0 && v <= max) return v;
    if (v !== undefined) invalid(key);
    return fallback;
  };
  const path = get("coveragePath");
  return {
    policy: {
      thresholds,
      layers,
      dependencyRules,
      exceptions,
      testPatterns: patterns("testPatterns", defaults.testPatterns),
      enabledRules: {
        ...defaults.enabledRules,
        ...entries<boolean>("enabledRules", (v) => typeof v === "boolean"),
      },
    },
    exclude: patterns("exclude", []),
    coveragePath: typeof path === "string" ? path : "",
    coveragePathMappings: entries<string>("coveragePathMappings", (v) => typeof v === "string"),
    maxPoints: limit("history.maxPoints", 100, 1000),
    maxMiB: limit("history.maxMiB", 128, 2048),
    problems: get("problems.enabled") === true,
    gaps,
  };
}

export async function importCoverage(workspace: string, root: string, point: Point, options: Settings) {
  const gaps: string[] = [];
  const coverage: Record<string, Coverage> = {};
  if (!options.coveragePath) return { coverage, gaps };
  try {
    const path = options.coveragePath;
    if (isAbsolute(path) || path.includes("..") || path.includes(":") || path.startsWith("\\")) throw Error();
    const file = await realpath(resolve(workspace, path));
    if (!relativeFile(workspace, file)) throw Error();
    const info = await stat(file);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) throw Error();
    const data = JSON.parse(await readFile(file, "utf8"));
    if (!object(data.files)) throw Error();
    const date = Date.parse(data.meta?.timestamp);
    const timestamp = Number.isFinite(date) ? Math.min(date, info.mtimeMs) : info.mtimeMs;
    const mapped = new Map<string, unknown>();
    for (const [original, entry] of Object.entries(data.files)) {
      let name = original.replaceAll("\\", "/");
      const mappings = Object.entries(options.coveragePathMappings)
        .filter(([from]) => name.startsWith(from + "/"))
        .sort((a, b) => b[0].length - a[0].length);
      if (mappings.length) {
        const [from, to] = mappings[0];
        name = (to || ".") + name.slice(from.length);
      }
      if (name.startsWith("//") || name.split("/").includes("..")) continue;
      const relative = relativeFile(root, resolve(root, name));
      if (relative && Object.hasOwn(point.digests, relative))
        mapped.set(relative, mapped.has(relative) ? null : entry);
    }
    const owners = new Map<string, typeof point.snapshot.nodes>();
    for (const n of point.snapshot.nodes)
      if (n.source) {
        const group = owners.get(n.source.path) ?? [];
        group.push(n);
        owners.set(n.source.path, group);
      }
    let files = 0;
    for (const [path, entry] of mapped) {
      try {
        const nodes = owners.get(path);
        if (!nodes || !object(entry)) throw Error();
        const max = nodes.reduce((n, x) => Math.max(n, x.source!.endLine), 0);
        const lines = (v: unknown) => {
          if (!Array.isArray(v) || v.some((x) => !Number.isSafeInteger(x) || x < 1 || x > max)) throw Error();
          return new Set<number>(v);
        };
        const executed = lines(entry.executed_lines),
          missed = lines(entry.missing_lines),
          excluded = lines(entry.excluded_lines ?? []);
        const all = [...executed, ...missed].filter((n) => !excluded.has(n)).sort((a, b) => a - b);
        if ([...missed].some((n) => executed.has(n))) throw Error();
        const status =
          entry.source_sha256 === point.digests[path]
            ? "verified"
            : entry.source_sha256 !== undefined || (await stat(resolve(root, path))).mtimeMs > timestamp
              ? "stale"
              : "unverified";
        // Ranges are inclusive. A parent observes each executable line just once.
        const prefix = [0];
        for (const n of all) prefix.push(prefix.at(-1)! + Number(executed.has(n)));
        function lower(n: number) {
          let lo = 0,
            hi = all.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (all[mid] < n) lo = mid + 1;
            else hi = mid;
          }
          return lo;
        }
        for (const n of nodes) {
          const a = lower(n.source!.startLine),
            b = lower(n.source!.endLine + 1);
          coverage[n.id] = { covered: prefix[b] - prefix[a], total: b - a, status };
        }
        files++;
      } catch {
        gaps.push("Ambiguous or invalid coverage for " + path);
      }
    }
    gaps.push(
      "Coverage · " +
        files +
        " of " +
        Object.keys(point.digests).length +
        " files mapped · " +
        new Date(timestamp).toISOString().slice(0, 10) +
        ". Only matching source digests verify freshness.",
    );
  } catch {
    gaps.push("Coverage unavailable. Choose a valid coverage.py JSON report inside the workspace.");
  }
  return { coverage, gaps };
}
