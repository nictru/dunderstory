import type { Coverage, Finding, Health, Metric, Observation, Policy } from "../../../contract/quality";
import type { TreeNode } from "../../../contract/protocol";
import { callable, coupling, graph, graphComplete, inheritances, inputsComplete, isModule } from "./graph";

const factMetrics = ["cyclomatic", "nesting", "parameters", "lines"] as const;
export const lowerIsWorse = (metric: string) =>
  metric === "maintainability" || metric === "coverage" || metric === "cohesion";

export function cutoff(value: number, metric: string, policy: Policy): "high" | "elevated" | undefined {
  const limits = policy.thresholds[metric];
  if (!limits) return;
  if (lowerIsWorse(metric)) return value < limits[1] ? "high" : value < limits[0] ? "elevated" : undefined;
  return value > limits[1] ? "high" : value > limits[0] ? "elevated" : undefined;
}

export function record(
  health: Health,
  id: string,
  metric: Metric,
  value: number | undefined,
  observation: Observation = { status: "complete" },
) {
  const values = (health.values[id] ??= {});
  if (value !== undefined) values[metric] = value;
  if (health.observations) (health.observations[id] ??= {})[metric] = observation;
}

function codeStatus(available: boolean, applicable = true): Observation {
  return available
    ? { status: "complete", provenance: "Python syntax tree" }
    : applicable
      ? { status: "unknown", reason: "No matching syntax tree facts" }
      : { status: "notApplicable" };
}

function maintainability(lines: number, decisions: number, tokens: number, vocabulary: number) {
  const volume = tokens * Math.log2(vocabulary);
  if (!(lines > 0 && decisions > 0 && volume > 0)) return undefined;
  return Math.max(
    0,
    Math.min(100, (100 * (171 - 5.2 * Math.log(volume) - 0.23 * decisions - 16.2 * Math.log(lines))) / 171),
  );
}

type Rollup = {
  measured: number;
  eligible: number;
  total: number;
  peak?: number;
  over: number;
  fileLines: number;
  lineFiles: number;
  files: number;
  publicDefinitions: number;
  coverage?: Coverage;
  coverageFiles: number;
};

function sumCoverage(a: Coverage | undefined, b: Coverage | undefined): Coverage | undefined {
  if (!a || !b) return a ?? b;
  const statuses = [a.status, b.status];
  const status = statuses.includes("stale")
    ? "stale"
    : statuses.includes("unverified")
      ? "unverified"
      : "verified";
  return { covered: a.covered + b.covered, total: a.total + b.total, status };
}

function merge(sum: Rollup, child: Rollup) {
  sum.measured += child.measured;
  sum.eligible += child.eligible;
  sum.total += child.total;
  sum.over += child.over;
  if (child.peak !== undefined) sum.peak = Math.max(sum.peak ?? 0, child.peak);
  sum.fileLines += child.fileLines;
  sum.lineFiles += child.lineFiles;
  sum.files += child.files;
  sum.publicDefinitions += child.publicDefinitions;
  sum.coverage = sumCoverage(sum.coverage, child.coverage);
  sum.coverageFiles += child.coverageFiles;
}

function callablePoint(node: TreeNode, policy: Policy): Rollup {
  const score = callable(node) ? node.complexity?.score : undefined;
  return {
    measured: Number(score !== undefined),
    eligible: Number(callable(node)),
    total: score ?? 0,
    peak: score,
    over: Number(score !== undefined && cutoff(score, "cognitive", policy) !== undefined),
    fileLines: 0,
    lineFiles: 0,
    files: 0,
    publicDefinitions: Number(node.public && node.kind !== "folder"),
    coverageFiles: 0,
  };
}

function coverageMeasure(
  health: Health,
  node: TreeNode,
  coverage: Coverage | undefined,
  files: number,
  mapped: number,
) {
  const facts = coverage
    ? { provenance: coverage.status, numerator: coverage.covered, denominator: coverage.total }
    : {};
  if (!coverage)
    return record(health, node.id, "coverage", undefined, {
      status: "unknown",
      reason: "No mapped line coverage",
    });
  if (coverage.total === 0)
    return record(health, node.id, "coverage", undefined, {
      ...facts,
      status: "notApplicable",
      reason: "No executable lines",
    });
  const status =
    coverage.status === "stale"
      ? "stale"
      : coverage.status === "unverified" || mapped < files
        ? "partial"
        : "complete";
  const reason = mapped < files ? `${mapped} of ${files} files mapped` : undefined;
  record(health, node.id, "coverage", (100 * coverage.covered) / coverage.total, { ...facts, status, reason });
}

export function measure(health: Health, policy: Policy) {
  const point = health.point;
  const index = graph(point);
  const rollups = new Map<string, Rollup>();
  const graphStatus = graphComplete(point) ? "complete" : "partial";
  const completeInputs = inputsComplete(point);
  const dependencies = coupling(point);
  const inherits = inheritances(point);
  const cycleCounts = new Map<string, number>();
  for (const cycle of health.cycles ?? []) {
    const counted = new Set<string>();
    for (const member of cycle.members) {
      for (
        let node = index.nodes.get(member);
        node && !counted.has(node.id);
        node = index.nodes.get(node.parentId ?? "")
      )
        counted.add(node.id);
    }
    for (const id of counted) cycleCounts.set(id, (cycleCounts.get(id) ?? 0) + 1);
  }

  for (const node of [...point.snapshot.nodes].reverse()) {
    const id = node.id;
    const fact = point.facts[id];
    const rollup = callablePoint(node, policy);
    for (const child of index.children.get(id) ?? []) merge(rollup, rollups.get(child.id)!);
    const ownCoverage = point.coverage[id];
    if (node.source && isModule(node)) {
      rollup.files++;
      if (fact) {
        rollup.lineFiles++;
        rollup.fileLines += fact.lines;
      }
      if (ownCoverage) {
        rollup.coverage = sumCoverage(rollup.coverage, ownCoverage);
        rollup.coverageFiles++;
      }
      const estimate = fact && maintainability(fact.lines, fact.decisions, fact.tokens, fact.vocabulary);
      record(
        health,
        id,
        "maintainability",
        estimate,
        estimate === undefined
          ? { status: "unknown", reason: "Code lines, decisions or token volume unavailable" }
          : { status: "complete", provenance: "Code lines, decision count and token volume" },
      );
    }
    rollups.set(id, rollup);

    const own = callable(node);
    const incompleteScope =
      !completeInputs &&
      (node.kind === "folder" || node.kind === "package" || (node.id === point.snapshot.rootId && !own));
    const measured = own ? Number(node.complexity !== undefined) : rollup.measured;
    const eligible = own ? 1 : rollup.eligible;
    const score = own ? node.complexity?.score : rollup.peak;
    const status = (available: number, expected: number): Observation => ({
      status:
        expected === 0 && !incompleteScope
          ? "notApplicable"
          : available === 0
            ? "unknown"
            : available < expected || incompleteScope
              ? "partial"
              : "complete",
      provenance: "Complexipy",
      numerator: available,
      denominator: expected,
    });
    record(health, id, "cognitive", score, status(measured, eligible));
    record(
      health,
      id,
      "total",
      rollup.measured ? rollup.total : undefined,
      status(rollup.measured, rollup.eligible),
    );
    if (health.summaries)
      health.summaries[id] = {
        eligible: rollup.eligible,
        measured: rollup.measured,
        over: rollup.over,
        files: rollup.files,
        lineFiles: rollup.lineFiles,
      };
    if (own) {
      record(health, id, "cyclomatic", fact?.decisions, codeStatus(!!fact));
      record(health, id, "nesting", fact?.nesting, codeStatus(!!fact));
      record(health, id, "parameters", fact?.parameters, codeStatus(fact?.parameters !== undefined));
    }
    if (node.kind === "folder" || node.kind === "package") {
      const expected =
        id === point.snapshot.rootId ? Math.max(point.snapshot.filesSeen, rollup.files) : rollup.files;
      record(health, id, "lines", rollup.lineFiles ? rollup.fileLines : undefined, {
        status: rollup.lineFiles
          ? rollup.lineFiles < expected || incompleteScope
            ? "partial"
            : "complete"
          : expected || incompleteScope
            ? "unknown"
            : "notApplicable",
        numerator: rollup.lineFiles,
        denominator: expected,
        provenance: "Unique code lines across files",
      });
    } else record(health, id, "lines", fact?.lines, codeStatus(!!fact));

    if (point.snapshot.relationships !== undefined) {
      const counts = dependencies.get(id);
      for (const [metric, kind] of [
        ["fanIn", "incoming"],
        ["fanOut", "outgoing"],
      ] as const) {
        const byKind = Object.fromEntries(
          [...(counts?.[kind] ?? [])]
            .filter(([kind]) => kind !== "all")
            .map(([kind, neighbors]) => [kind, neighbors.size]),
        );
        record(health, id, metric, counts?.[kind].get("all")?.size ?? 0, {
          status: graphStatus,
          byKind,
          provenance: "Resolved internal relationships",
        });
      }
      if (node.kind === "folder" || isModule(node))
        record(health, id, "cycles", cycleCounts.get(id) ?? 0, {
          status: graphStatus,
          provenance: "Resolved internal import components",
        });
    } else {
      for (const metric of ["fanIn", "fanOut", "cycles"] as const)
        record(health, id, metric, undefined, { status: "unknown", reason: "Relationship analysis unavailable" });
    }
    const inheritance = inherits.get(id);
    if (inheritance)
      record(health, id, "inheritance", inheritance.depth, {
        status: inheritance.partial || graphStatus === "partial" ? "partial" : "complete",
        reason: inheritance.partial ? "External or cyclic inheritance may extend the observed depth" : undefined,
        provenance: "Resolved internal bases",
      });
    const publicStatus = incompleteScope ? "partial" : "complete";
    record(health, id, "public", rollup.publicDefinitions, {
      status: publicStatus,
      provenance: "Static definition visibility",
    });
    const touchPath = node.source?.path;
    const churn = touchPath ? point.churn?.counts[touchPath] : undefined;
    if (touchPath)
      record(
        health,
        id,
        "churn",
        point.churn?.commits ? (churn ?? 0) : undefined,
        point.churn?.commits
          ? {
              status: "complete",
              provenance: "File history",
              numerator: churn ?? 0,
              denominator: point.churn.commits,
            }
          : { status: "unknown", reason: "File history not loaded" },
      );
    const fileCount =
      id === point.snapshot.rootId ? Math.max(point.snapshot.filesSeen, rollup.files) : rollup.files;
    coverageMeasure(
      health,
      node,
      node.kind === "package" || node.kind === "folder" ? rollup.coverage : ownCoverage,
      fileCount,
      node.kind === "package" || node.kind === "folder" ? rollup.coverageFiles : Number(!!ownCoverage),
    );
  }
}

export function thresholdFindings(health: Health, policy: Policy): Finding[] {
  const findings = [];
  for (const node of health.point.snapshot.nodes) {
    const localMetrics: Metric[] = callable(node) ? ["cognitive", ...factMetrics] : [];
    if (node.kind === "module") localMetrics.push("maintainability");
    if (node.kind === "class") localMetrics.push("cohesion", "inheritance");
    if (node.source) localMetrics.push("coverage", "fanIn", "fanOut");
    for (const metric of localMetrics) {
      const value = health.values[node.id]?.[metric];
      if (value === undefined) continue;
      const priority = cutoff(value, metric, policy);
      if (!priority) continue;
      const observation = health.observations?.[node.id]?.[metric];
      if (observation && observation.status !== "complete") continue;
      const [warning, high] = policy.thresholds[metric];
      const limit = priority === "high" ? high : warning;
      const reason = `${value} ${lowerIsWorse(metric) ? "below" : "above"} ${limit}`;
      findings.push({
        rule: metric,
        id: node.id,
        title: metricNames[metric],
        evidence: reason,
        priority,
        source: node.source,
        metric,
        value,
        reasons: [reason],
        evidenceValues: { warning, high },
      });
    }
  }
  return findings;
}

export const metricNames: Record<Metric, string> = {
  cognitive: "Cognitive complexity",
  total: "Total cognitive complexity",
  cyclomatic: "Cyclomatic complexity",
  lines: "Code lines",
  nesting: "Nesting depth",
  parameters: "Parameters",
  maintainability: "Maintainability estimate",
  fanIn: "Incoming dependence",
  fanOut: "Outgoing dependence",
  cycles: "Import cycles",
  inheritance: "Inheritance depth",
  cohesion: "Instance field cohesion",
  duplication: "Duplicated lines",
  public: "Public definitions",
  churn: "File touches",
  coverage: "Line coverage",
  findings: "Measured findings",
};
