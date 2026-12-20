import { Worker } from "node:worker_threads";
import { join } from "node:path";
import type { Health, Point, Changes, Policy } from "../../contract/quality";
import type { ReviewView } from "../../contract/review";
import { Store, digest, project } from "./history/store";
import { read, commitDate, type Repo, type History } from "./repository";
import { analyzeFiles } from "./python";
import { importCoverage, type Settings } from "./evidence";

export interface Result {
  health: Health;
  changes?: Changes;
  architecture: ReviewView["architecture"];
}
export interface Runtime {
  extension: string;
  python: string;
  workspace: string;
  storage?: string;
  authority?: string;
}
export function score(runtime: Runtime, point: Point, policy: Policy, signal: AbortSignal, base?: Point) {
  signal.throwIfAborted();
  return new Promise<Result>((resolve, reject) => {
    const worker = new Worker(join(runtime.extension, "dist", "qualityWorker.js"), {
      workerData: { point, policy, base },
      execArgv: [],
    });
    const stop = () => void worker.terminate();
    const timeout = setTimeout(stop, 30000);
    signal.addEventListener("abort", stop, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      reject(Error("Quality calculation interrupted. Retry or narrow the analysis using exclusions."));
    });
  });
}

export function churn(rows: History) {
  const counts: Record<string, number> = Object.create(null);
  const recent = rows.slice(0, 30);
  for (const row of recent) for (const path of new Set(row.paths)) counts[path] = (counts[path] ?? 0) + 1;
  return { counts, commits: recent.length };
}

export class Points {
  store?: Store;
  warnings: string[] = [];
  private prior?: Point;
  private lastPython?: string;
  private population = "";
  constructor(
    readonly repo: Repo,
    readonly runtime: Runtime,
    public options: Settings,
  ) {
    this.configure(options);
  }
  configure(options: Settings) {
    this.options = options;
    this.warnings = [...options.gaps];
    this.population = digest(JSON.stringify([this.repo.prefix, [...options.exclude].sort()]));
    if (this.runtime.storage)
      this.store = new Store(
        this.runtime.storage,
        JSON.stringify([this.runtime.authority, this.repo.root]),
        options.maxPoints,
        options.maxMiB,
      );
    else this.warnings.push("Workspace storage unavailable. Named checkpoints are disabled.");
  }
  async get(signal: AbortSignal, commit?: string, date?: string): Promise<Point> {
    const { runtime, repo, options, store, population } = this;
    const cacheKey = "git-" + digest(JSON.stringify([population, commit, this.prior?.grammar, "facts-2"]));
    if (commit && store) {
      const found = await store.load(cacheKey).catch(() => undefined);
      if (found?.point.id === commit && found.point.population === population) return found.point;
    }
    const { files, issues } = await read(repo, commit, options.exclude, signal);
    const digests = Object.fromEntries([...files].map(([path, data]) => [path, digest(data)]));
    const id = commit ?? "saved-" + digest(JSON.stringify([digests, issues, population])).slice(0, 16);
    const reuse =
      !commit &&
      this.prior?.id === id &&
      this.prior.population === population &&
      this.lastPython === runtime.python &&
      this.prior.snapshot.issues.length === 0;
    const { snapshot, facts, grammar } = reuse
      ? this.prior!
      : await analyzeFiles(repo.root, files, runtime.extension, runtime.python, signal);
    signal.throwIfAborted();
    snapshot.filesSeen += issues.length;
    for (const issue of issues)
      snapshot.issues.push({
        code: "input",
        message: issue.message,
        ...(issue.path.endsWith(".py") ? { path: issue.path } : {}),
      });
    const point: Point = {
      id,
      date: date ?? (commit ? await commitDate(repo, commit, signal) : new Date().toISOString()),
      population,
      grammar,
      snapshot,
      facts,
      digests,
      coverage: {},
      analyzer: "2",
      metricVersion: "1",
      resolution: "1",
    };
    if (commit) {
      const safe = project(point);
      if (store && !snapshot.issues.length)
        await store.save(safe, "", cacheKey, signal).catch(() => {
          if (!this.warnings.includes("History cache unavailable."))
            this.warnings.push("History cache unavailable.");
        });
      return safe;
    }
    const evidence = await importCoverage(runtime.workspace, repo.root, point, options);
    signal.throwIfAborted();
    point.coverage = evidence.coverage;
    this.warnings.push(...evidence.gaps);
    this.prior = point;
    this.lastPython = runtime.python;
    return point;
  }
}
