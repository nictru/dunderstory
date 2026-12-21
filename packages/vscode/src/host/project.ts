import { resolve } from "node:path";
import type { Changes, Finding, Health, Impact, Point, Policy } from "../../../../contract/quality";
import type { ReviewView } from "../../../../contract/review";
import { digest, Store } from "./history/store";
import { Python, validatePoint, type Runtime } from "./python";

interface Repo {
  root: string;
  focus: string;
  git: boolean;
  gitRoot: string | null;
  prefix: string;
}
interface Settings {
  policy: Policy;
  exclude: string[];
  coveragePath: string;
  coverageRoot?: string;
  maxPoints: number;
  maxMiB: number;
  gaps: string[];
}
interface Scope {
  repo: Repo;
  options: Settings;
  population: string;
}
export interface Result {
  health: Health;
  changes?: Changes;
  architecture: ReviewView["architecture"];
}
type Commit = { id: string; date: string; paths: string[] };
export type History = Commit[] & { shallow?: boolean };
export type Baseline = { kind: "head" | "commit" | "branch" | "checkpoint"; id: string };
type Override = (key: string) => unknown;
type Run = { signal: AbortSignal; churn?: boolean };
type Capture = Pick<Scope, "options" | "population"> & {
  warnings: string[];
  point?: Point;
  result?: Result;
  unchanged?: boolean;
};

function overrides(read?: Override) {
  if (!read) return {};
  const names = [
    "thresholds",
    "testPatterns",
    "enabledRules",
    "layers",
    "dependencyRules",
    "exceptions",
    "exclude",
    "coveragePath",
    "coveragePathMappings",
    "history.maxPoints",
    "history.maxMiB",
  ];
  return Object.fromEntries(names.map((key) => [key, read(key)]));
}

// The editor owns cancellation, the live snapshot and workspace-local checkpoints.
// All repository reads and analysis requests go through the packaged Python API.
export class Dunderstory {
  static async open(
    selection: string,
    runtime: Runtime & { override?: Override },
    signal = new AbortController().signal,
  ) {
    const python = new Python(runtime);
    const scope = await python.call<Scope>(
      "scope",
      {
        selection: resolve(selection),
        workspace: runtime.workspace,
        overrides: overrides(runtime.override),
      },
      signal,
    );
    return new Dunderstory(scope, python, runtime, runtime.override);
  }

  readonly repo: Repo;
  options: Settings;
  store?: Store;
  warnings: string[] = [];
  private prior?: Point;
  private population: string;

  private constructor(
    scope: Scope,
    private readonly python: Python,
    readonly runtime: Runtime,
    private readonly override?: Override,
  ) {
    this.repo = scope.repo;
    this.options = scope.options;
    this.population = scope.population;
    this.configure(scope);
  }

  private configure({ options, population }: Pick<Scope, "options" | "population">) {
    this.options = options;
    this.population = population;
    if (this.runtime.storage)
      this.store = new Store(
        this.runtime.storage,
        JSON.stringify([this.runtime.authority, this.repo.root]),
        options.maxPoints,
        options.maxMiB,
      );
  }

  private request<T>(operation: string, data: object, signal: AbortSignal) {
    return this.python.call<T>(
      operation,
      {
        selection: this.repo.root,
        workspace: this.runtime.workspace,
        repo: this.repo,
        overrides: overrides(this.override),
        ...data,
      },
      signal,
    );
  }

  private async saved({ signal, churn = false }: Run, analyze: boolean) {
    const prior =
      !this.prior?.snapshot.issues.length && !this.prior?.churn && !this.options.coveragePath
        ? this.prior
        : undefined;
    const response = await this.request<Capture>(
      analyze ? "analyze" : "snapshot",
      { churn, priorId: prior?.id },
      signal,
    );
    signal.throwIfAborted();
    const point = response.unchanged ? prior : (response.result?.health.point ?? response.point);
    if (!point) throw Error("Missing saved snapshot.");
    if (point !== prior) validatePoint(point);
    this.configure(response);
    this.warnings = response.warnings;
    this.prior = point;
    return { point, result: response.result };
  }

  async analyze(run: Run) {
    const { point, result } = await this.saved(run, true);
    return result ?? this.score(point, run.signal);
  }

  async get(signal: AbortSignal, commit?: string, date?: string): Promise<Point> {
    if (!commit) return (await this.saved({ signal }, false)).point;
    const key = "git-" + digest(JSON.stringify([this.population, commit, this.prior?.grammar, "native-1"]));
    const cached = await this.store?.load(key).catch(() => undefined);
    signal.throwIfAborted();
    if (cached?.point.id === commit && cached.point.population === this.population) return cached.point;
    const { point } = await this.request<Capture>("snapshot", { commit, date }, signal);
    signal.throwIfAborted();
    if (!point || point.id !== commit || point.population !== this.population)
      throw Error("Analysis settings changed. Refresh the map first.");
    validatePoint(point);
    if (this.store && !point.snapshot.issues.length)
      await this.store.save(point, "", key, signal).catch(() => {
        if (!this.warnings.includes("History cache unavailable."))
          this.warnings.push("History cache unavailable.");
      });
    return point;
  }

  async score(point: Point, signal: AbortSignal, base?: Point, rows?: History) {
    const response = await this.python.call<{ result: Result; churn?: Point["churn"] }>(
      "score",
      {
        point,
        policy: this.options.policy,
        base,
        rows: rows?.slice(0, 30),
      },
      signal,
    );
    signal.throwIfAborted();
    response.result.health.point = response.churn ? { ...point, churn: response.churn } : point;
    return response.result;
  }

  refs(signal: AbortSignal) {
    return this.request<string[]>("refs", {}, signal);
  }
  resolve(ref: string, mergeBase: boolean, signal: AbortSignal) {
    return this.request<string>("resolve", { ref, mergeBase }, signal);
  }
  async history(limit: number, since: string | undefined, until: string | undefined, signal: AbortSignal) {
    const { rows, shallow } = await this.request<{ rows: Commit[]; shallow: boolean }>(
      "history",
      { limit, since, until },
      signal,
    );
    return Object.assign(rows, { shallow });
  }
  async addChurn(point: Point, signal: AbortSignal, commit?: string) {
    const result = await this.request<{ churn?: Point["churn"]; warnings: string[] }>(
      "churn",
      { commit },
      signal,
    );
    signal.throwIfAborted();
    if (result.churn) point.churn = result.churn;
    this.warnings.push(...result.warnings);
  }

  async compare(baseline: Baseline, { signal, churn = false, target }: Run & { target: Point }) {
    let base: Point;
    let label: string;
    if (baseline.kind === "checkpoint") {
      const saved = await this.store?.load(baseline.id);
      if (!saved) throw Error("Checkpoint unavailable.");
      base = saved.point;
      label = saved.label;
    } else {
      const id = await this.resolve(baseline.id, baseline.kind === "branch", signal);
      base = await this.get(signal, id);
      if (churn) await this.addChurn(base, signal, id);
      label =
        (baseline.kind === "head" ? "HEAD · " : baseline.kind === "branch" ? "Common ancestor · " : "") +
        id.slice(0, 10);
    }
    const result = await this.score(target, signal, base);
    return { ...result, base, label };
  }

  impact(
    health: Health,
    id: string,
    kinds: string[],
    depth: number,
    includeTests: boolean,
    offset: number,
    signal: AbortSignal,
  ) {
    const { snapshot } = health.point;
    const nodes = snapshot.nodes.map(({ id, parentId, kind }) => ({ id, parentId, kind }));
    return this.python.call<Impact[]>(
      "impact",
      {
        health: {
          point: { snapshot: { nodes, relationships: snapshot.relationships } },
          testIds: health.testIds,
        },
        id,
        kinds,
        depth,
        includeTests,
        offset,
        limit: 101,
      },
      signal,
    );
  }

  report(
    health: Health,
    changes: Changes | undefined,
    selection: string | undefined,
    finding: Finding | undefined,
    signal: AbortSignal,
  ) {
    return this.python.call<string>("report", { health, changes, selection, finding }, signal);
  }
}
