import type { Finding, Health, Metric, Point, Policy } from "../../../contract/quality";
import { matches } from "../repository";
import { candidateFindings } from "./candidates";
import { architectureFindings, callable, graph, graphComplete, importCycles, policyLayers } from "./graph";
import { cutoff, measure, record, thresholdFindings } from "./measure";

export const defaults: Policy = {
  thresholds: { cognitive: [15, 30], cyclomatic: [10, 20], lines: [50, 100], nesting: [3, 5], parameters: [5, 8] },
  testPatterns: ["**/tests/**", "**/test/**", "**/test_*.py", "**/*_test.py"],
  enabledRules: {},
  layers: {},
  dependencyRules: [],
  exceptions: [],
};

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, ordered(item)]),
    );
  return value;
}

export function policyKey(policy: Policy): string {
  return JSON.stringify(ordered(policy));
}

const severity: Record<Finding["priority"], number> = { high: 0, elevated: 1, candidate: 2 };
const transitions = { new: 0, worsened: 1, unchanged: 2, improved: 3, resolved: 4, unknown: 5 };

export function findingOrder(a: Finding, b: Finding): number {
  return (
    Number(!!a.accepted) - Number(!!b.accepted) ||
    severity[a.priority] - severity[b.priority] ||
    transitions[a.transition ?? "unchanged"] - transitions[b.transition ?? "unchanged"] ||
    (b.contextCount ?? 0) - (a.contextCount ?? 0) ||
    (b.directProductionDependents ?? 0) - (a.directProductionDependents ?? 0) ||
    (a.source?.path ?? "").localeCompare(b.source?.path ?? "") ||
    (a.source?.startLine ?? 0) - (b.source?.startLine ?? 0) ||
    a.rule.localeCompare(b.rule) ||
    a.id.localeCompare(b.id) ||
    (a.key ?? "").localeCompare(b.key ?? "")
  );
}

function highCohort(health: Health, metric: Metric, subjects: string[]) {
  if (subjects.some((id) => health.observations?.[id]?.[metric]?.status !== "complete")) return undefined;
  const sorted = subjects
    .flatMap((id) => {
      const value = health.values[id]?.[metric];
      return value === undefined || value <= 0 ? [] : [value];
    })
    .sort((a, b) => a - b);
  if (sorted.length < 10 || sorted[0] === sorted.at(-1)) return undefined;
  const cut = sorted[Math.ceil(sorted.length * 0.9) - 1];
  if (cut === sorted[0]) return undefined;
  return { cut, count: sorted.length, ties: sorted.filter((value) => value === cut).length };
}

const issueReasons: Record<string, string> = {
  limit: "File limit",
  encoding: "Unsupported source encoding",
  unreadable: "Unreadable source",
  parse: "Could not parse source",
  relationships: "Relationship analysis unavailable",
  complexity: "Complexity analysis unavailable",
  changed: "Source changed during analysis",
  sparse: "Source missing from sparse checkout",
  conflict: "Unmerged source",
};

export function evaluate(point: Point, policy: Policy): Health {
  const gaps: string[] = [];
  const index = graph(point);
  const graphAvailable = graphComplete(point);
  if (point.snapshot.filesParsed < point.snapshot.filesSeen)
    gaps.push(
      `Parsed ${point.snapshot.filesParsed} of ${point.snapshot.filesSeen} eligible files. Graph and repository rollups can be incomplete.`,
    );
  for (const issue of point.snapshot.issues) {
    const reason = issueReasons[issue.code] ?? "Input evidence unavailable";
    gaps.push(issue.path ? `${reason} at ${issue.path}.` : `${reason}.`);
  }
  if (point.snapshot.relationships === undefined) gaps.push("Relationship analysis unavailable.");
  const layerLabels = policyLayers(point, policy, gaps);
  const testIds = [...index.nodes.values()]
    .filter((node) => node.source && matches(node.source.path, policy.testPatterns))
    .map((node) => node.id);
  const health: Health = {
    point,
    values: Object.create(null),
    observations: Object.create(null),
    summaries: Object.create(null),
    findings: [],
    gaps,
    layers: layerLabels,
    policyKey: policyKey(policy),
    thresholds: policy.thresholds,
    cycles: importCycles(point),
    testIds,
  };
  measure(health, policy);
  const candidates = candidateFindings(health, policy);
  const cycles: Finding[] = (health.cycles ?? []).map((cycle) => {
    const edge = cycle.edges[0];
    const node = index.nodes.get(edge.source)!;
    return {
      rule: "cycle",
      metric: "cycles",
      id: edge.source,
      title: "Import cycle",
      evidence: cycle.witness.map((id) => index.nodes.get(id)?.qualifiedName ?? "").join(" → "),
      priority: "high",
      source: node.source && { path: node.source.path, startLine: edge.line, endLine: edge.line },
      related: cycle.members.filter((id) => id !== edge.source),
      partial: !graphAvailable,
      evidenceValues: { modules: cycle.members.length, edges: cycle.edges.length },
      reasons: ["Resolved internal imports form a directed cycle"],
    };
  });
  const findings = [
    ...thresholdFindings(health, policy),
    ...cycles,
    ...architectureFindings(point, policy, layerLabels, gaps),
    ...candidates,
  ];
  const tests = new Set(testIds);
  const callables = [...index.nodes.values()]
    .filter((node) => callable(node) && !tests.has(node.id))
    .map((node) => node.id);
  const fanInCohort = highCohort(health, "fanIn", callables);
  const churnCohort = highCohort(health, "churn", callables);
  const now = Date.now();
  for (const finding of findings) {
    if (policy.enabledRules[finding.rule] === false) continue;
    const node = index.nodes.get(finding.id)!;
    const accepted = policy.exceptions.find(
      (entry) =>
        entry.rule === finding.rule &&
        (!entry.expiry || (Number.isFinite(Date.parse(entry.expiry)) && Date.parse(entry.expiry) > now)) &&
        (entry.subject === node.id ||
          entry.subject === node.qualifiedName ||
          (!!node.source && matches(node.source.path, [entry.subject]))),
    );
    if (accepted) {
      finding.accepted = true;
      finding.acceptanceReason = accepted.reason;
    }
    const values = health.values[finding.id];
    const reasons = (finding.reasons ??= []);
    const firstSignal = reasons.length;
    const chore = values.churn;
    if (
      churnCohort &&
      chore !== undefined &&
      chore >= churnCohort.cut &&
      (finding.rule === "duplication" ||
        (values.cognitive !== undefined && cutoff(values.cognitive, "cognitive", policy) === "high"))
    ) {
      reasons.push(
        `Frequent file modification (${chore}; high at ${churnCohort.cut}, ${churnCohort.count} positive observations, ${churnCohort.ties} tied at cutoff)`,
      );
    }
    if (
      fanInCohort &&
      values.fanIn !== undefined &&
      values.fanIn >= fanInCohort.cut &&
      values.coverage !== undefined &&
      values.coverage < 50 &&
      point.coverage[finding.id]?.status === "verified"
    ) {
      reasons.push(
        `High incoming dependence (${values.fanIn}; high at ${fanInCohort.cut}, ${fanInCohort.count} positive observations, ${fanInCohort.ties} tied at cutoff) and ${values.coverage.toFixed(1)}% verified coverage`,
      );
    }
    finding.contextCount = reasons.length - firstSignal;
    finding.directProductionDependents = new Set(
      (index.incoming.get(node.id) ?? [])
        .filter((edge) => edge.source !== node.id && !tests.has(edge.source))
        .map((edge) => edge.source),
    ).size;
    health.findings.push(finding);
  }
  health.findings.sort(findingOrder);
  const findingCount = new Map<string, number>();
  for (const finding of health.findings) {
    if (finding.priority !== "candidate" && !finding.accepted && !finding.partial)
      findingCount.set(finding.id, (findingCount.get(finding.id) ?? 0) + 1);
  }
  for (const node of [...index.nodes.values()].reverse()) {
    const count = findingCount.get(node.id) ?? 0;
    record(health, node.id, "findings", count, {
      status: graphAvailable ? "complete" : "partial",
      provenance: "Unsuppressed measured findings",
    });
    if (node.parentId !== null) findingCount.set(node.parentId, (findingCount.get(node.parentId) ?? 0) + count);
  }
  if (
    health.summaries?.[point.snapshot.rootId] &&
    health.summaries[point.snapshot.rootId].measured < health.summaries[point.snapshot.rootId].eligible
  ) {
    const { measured, eligible } = health.summaries[point.snapshot.rootId];
    gaps.push(`Cognitive complexity available for ${measured} of ${eligible} detected callables.`);
  }
  health.gaps = [...new Set(gaps)].sort();
  return health;
}
