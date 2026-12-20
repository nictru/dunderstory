import type { Relationship } from "../../../contract/protocol";
import {
  metrics,
  type Changes,
  type Cycle,
  type Finding,
  type Health,
  type Metric,
  type Policy,
} from "../../../contract/quality";
import { evaluate, findingOrder, policyKey } from "../quality/evaluate";
import { callable, graph, graphComplete } from "../quality/graph";
import { lowerIsWorse } from "../quality/measure";
import { matchPoints } from "./match";

const graphMetrics = new Set<Metric>([
  "fanIn",
  "fanOut",
  "cycles",
  "inheritance",
  "duplication",
  "public",
  "findings",
]);
const aggregateMetrics = new Set<Metric>(["cognitive", "total", "lines", "public", "findings", "coverage"]);

function edgeKey(source: string, target: string, kind: string) {
  return JSON.stringify([source, target, kind]);
}

function findingKey(finding: Finding, id: string, related: string[]) {
  return JSON.stringify([finding.rule, id, finding.key ?? "", related.sort()]);
}

interface Compatibility {
  grammar: boolean;
  metrics: boolean;
  population: boolean;
  graph: boolean;
}

function comparable(
  base: Health,
  head: Health,
  before: string,
  after: string,
  metric: Metric,
  compatible: Compatibility,
): boolean {
  if (!compatible.grammar || !compatible.metrics || (graphMetrics.has(metric) && !compatible.graph)) return false;
  const old = base.observations?.[before]?.[metric];
  const current = head.observations?.[after]?.[metric];
  if ((old && old.status !== "complete") || (current && current.status !== "complete")) return false;
  const node = graph(head.point).nodes.get(after);
  if (node && !callable(node) && aggregateMetrics.has(metric) && !compatible.population) return false;
  if (metric === "coverage" && (old?.provenance !== "verified" || current?.provenance !== "verified"))
    return false;
  if (metric === "churn" && old?.denominator !== current?.denominator) return false;
  return base.values[before]?.[metric] !== undefined && head.values[after]?.[metric] !== undefined;
}

function comparisonFinding(
  finding: Finding,
  transition: NonNullable<Finding["transition"]>,
  explanation?: string,
): Finding {
  return {
    ...finding,
    transition,
    evidence: explanation ? `${explanation}. ${finding.evidence}` : finding.evidence,
  };
}

function diffEdges(
  base: Health,
  head: Health,
  mapping: Map<string, string>,
  compatible: boolean,
): Changes["edgeChanges"] {
  if (!compatible) return;
  const old = new Map<string, Relationship>();
  const current = new Map<string, Relationship>();
  for (const edge of graph(base.point).edges) {
    const source = mapping.get(edge.source) ?? `before:${edge.source}`;
    const target = mapping.get(edge.target) ?? `before:${edge.target}`;
    old.set(edgeKey(source, target, edge.kind), edge);
  }
  for (const edge of graph(head.point).edges) current.set(edgeKey(edge.source, edge.target, edge.kind), edge);
  return {
    added: [...current].filter(([key]) => !old.has(key)).map(([, edge]) => edge),
    removed: [...old].filter(([key]) => !current.has(key)).map(([, edge]) => edge),
  };
}

function cycleSource(health: Health, cycle: Cycle): Finding | undefined {
  return health.findings.find((finding) => finding.rule === "cycle" && finding.id === cycle.edges[0].source);
}

function compareCycles(
  base: Health,
  head: Health,
  mapping: Map<string, string>,
  changed: Changes,
  graphComparable: boolean,
) {
  const oldCycles = base.cycles ?? [];
  const current = head.cycles ?? [];
  const priorEdges = new Map<string, number>();
  const observedOld = new Set<number>();
  for (let i = 0; i < oldCycles.length; i++) {
    for (const edge of oldCycles[i].edges) {
      const source = mapping.get(edge.source);
      const target = mapping.get(edge.target);
      if (source && target) priorEdges.set(edgeKey(source, target, "import"), i);
    }
  }
  for (const cycle of current) {
    const finding = cycleSource(head, cycle);
    if (!finding || finding.accepted) continue;
    const continuing = new Set<number>();
    let newEdges = 0;
    for (const edge of cycle.edges) {
      const previous = priorEdges.get(edgeKey(edge.source, edge.target, "import"));
      if (previous === undefined) newEdges++;
      else continuing.add(previous);
    }
    for (const old of continuing) observedOld.add(old);
    if (!graphComparable)
      changed.unknown?.push(comparisonFinding(finding, "unknown", "Full import graph comparison unavailable"));
    else if (!continuing.size)
      changed.regressions.push(comparisonFinding(finding, "new", "New cyclic import component"));
    else if (newEdges)
      changed.regressions.push(
        comparisonFinding(
          finding,
          "worsened",
          `${newEdges} new internal ${newEdges === 1 ? "edge" : "edges"} in a cyclic component`,
        ),
      );
    else changed.existing.push(comparisonFinding(finding, "unchanged"));
  }
  for (let i = 0; i < oldCycles.length; i++) {
    const cycle = oldCycles[i];
    const finding = cycleSource(base, cycle);
    if (!finding || finding.accepted || observedOld.has(i)) continue;
    if (!graphComparable)
      changed.unknown?.push(
        comparisonFinding(finding, "unknown", "Cannot establish whether the previous cycle disappeared"),
      );
    else if (cycle.members.every((id) => mapping.has(id))) {
      const mapped = mapping.get(finding.id)!;
      changed.improvements.push(
        comparisonFinding(
          { ...finding, id: mapped, source: graph(head.point).nodes.get(mapped)?.source },
          "resolved",
          "Previous internal import cycle is absent",
        ),
      );
    }
  }
}

function parameterShape(point: Health["point"], id: string): string | undefined {
  const fact = point.facts[id];
  return fact?.parametersShape ? JSON.stringify(fact.parametersShape) : fact?.signatureHash;
}

function comparisonCandidates(
  base: Health,
  head: Health,
  changes: Changes,
  policy: Policy,
  compatible: Compatibility,
) {
  if (!compatible.grammar || !compatible.metrics) return;
  const index = graph(head.point);
  for (const match of changes.matches) {
    if (!match.before || !match.after) continue;
    const node = index.nodes.get(match.after)!;
    const before = base.values[match.before];
    const after = head.values[match.after];
    if (policy.enabledRules.signature !== false && node.public && callable(node)) {
      const oldSignature = parameterShape(base.point, match.before);
      const newSignature = parameterShape(head.point, match.after);
      if (oldSignature && newSignature && oldSignature !== newSignature) {
        const calls = new Set(
          (index.incoming.get(node.id) ?? []).filter((edge) => edge.kind === "call").map((edge) => edge.source),
        );
        changes.candidates.push({
          rule: "signature",
          id: node.id,
          transition: "new",
          title: "Public parameter shape changed",
          evidence: `${calls.size} known caller definitions. Inspect defaults, arguments and external callers.`,
          priority: "candidate",
          source: node.source,
          evidenceValues: { knownCallers: calls.size },
          related: [...calls],
        });
      }
    }
    const delta = changes.deltas[node.id];
    if (
      compatible.graph &&
      policy.enabledRules.surface !== false &&
      node.kind === "module" &&
      (delta?.public ?? 0) > 0
    ) {
      const added = (index.children.get(node.id) ?? []).filter(
        (child) => child.public && !changes.before?.[child.id] && !index.incoming.get(child.id)?.length,
      );
      if (added.length)
        changes.candidates.push({
          rule: "surface",
          id: node.id,
          title: "Growing public surface",
          priority: "candidate",
          source: node.source,
          transition: "new",
          evidence: `Public definitions grew by ${delta.public}. ${added.length} new public members have no resolved internal references. Check intended external use.`,
          related: added.map((n) => n.id),
          evidenceValues: { publicGrowth: delta.public!, unused: added.length },
        });
    }
    const oldCount = base.summaries?.[match.before]?.measured ?? 0;
    const newCount = head.summaries?.[match.after]?.measured ?? 0;
    if (
      policy.enabledRules.fragmentation !== false &&
      !callable(node) &&
      delta &&
      (delta.cognitive ?? 0) < 0 &&
      (delta.total ?? 0) > 0 &&
      newCount > oldCount &&
      before?.total !== undefined &&
      after?.total !== undefined
    ) {
      changes.candidates.push({
        rule: "fragmentation",
        id: node.id,
        transition: "new",
        title: "Lower peak with higher total complexity",
        evidence: `Peak ${before.cognitive} → ${after.cognitive}, summed scores ${before.total} → ${after.total}, measured callables ${oldCount} → ${newCount}. Inspect the new helpers and forwarding paths.`,
        priority: "candidate",
        source: node.source,
        metric: "total",
        evidenceValues: {
          oldPeak: before.cognitive!,
          newPeak: after.cognitive!,
          oldTotal: before.total,
          newTotal: after.total,
          oldCount,
          newCount,
        },
      });
    }
  }
}

export function compare(base: Health, head: Health, policy: Policy): Changes {
  const activeKey = policyKey(policy);
  const basePolicyChanged = base.policyKey !== undefined && base.policyKey !== activeKey;
  const headPolicyChanged = head.policyKey !== undefined && head.policyKey !== activeKey;
  if (basePolicyChanged) base = evaluate(base.point, policy);
  if (headPolicyChanged) head = evaluate(head.point, policy);
  const grammar = base.point.grammar === head.point.grammar && base.point.analyzer === head.point.analyzer;
  const metricCompatibility = base.point.metricVersion === head.point.metricVersion;
  const population = base.point.population === head.point.population;
  const resolution = base.point.resolution === head.point.resolution;
  const fullGraph = grammar && resolution && population && graphComplete(base.point) && graphComplete(head.point);
  const compatible = { grammar, metrics: metricCompatibility, population, graph: fullGraph };
  const { matches, ambiguities, mapping } = matchPoints(base, head, grammar, population);
  const reverse = new Map([...mapping].map(([before, after]) => [after, before]));
  const uncertainBefore = new Set(
    matches.flatMap((match) => (match.before && match.method === "uncertain" ? [match.before] : [])),
  );
  const uncertainAfter = new Set(
    matches.flatMap((match) => (match.after && match.method === "uncertain" ? [match.after] : [])),
  );
  const changes: Changes = {
    matches,
    ambiguities,
    deltas: Object.create(null),
    before: Object.create(null),
    regressions: [],
    improvements: [],
    candidates: [],
    existing: [],
    unknown: [],
    accepted: [],
    addedFindings: [],
    gaps: [],
    baseId: base.point.id,
    headId: head.point.id,
    baseSummary: {
      date: base.point.date,
      filesSeen: base.point.snapshot.filesSeen,
      filesParsed: base.point.snapshot.filesParsed,
    },
  };
  if (basePolicyChanged || headPolicyChanged)
    changes.gaps.push("Both points were evaluated using the current policy.");
  if (!grammar)
    changes.gaps.push(
      "Analyzer or Python grammar changed. Syntax-based matching and measure deltas are unavailable.",
    );
  if (!metricCompatibility) changes.gaps.push("Metric definitions changed. Measure deltas are unavailable.");
  if (!population)
    changes.gaps.push("Eligible population changed. Unmatched subjects and graph changes are uncertain.");
  if (!resolution) changes.gaps.push("Relationship resolution version changed.");
  if (!fullGraph) changes.gaps.push("Complete graph evidence is required to establish graph changes.");
  if (ambiguities.length) changes.gaps.push(`${ambiguities.length} unresolved matching groups.`);
  changes.gaps.push(...base.gaps.map((gap) => `Baseline · ${gap}`), ...head.gaps.map((gap) => `Target · ${gap}`));
  if (fullGraph && uncertainBefore.size === 0 && uncertainAfter.size === 0)
    changes.edgeChanges = diffEdges(base, head, mapping, true);
  for (const match of matches) {
    if (!match.before || !match.after) continue;
    const before = match.before;
    const after = match.after;
    changes.before![after] = base.values[before] ?? {};
    for (const metric of metrics) {
      if (!comparable(base, head, before, after, metric, compatible)) continue;
      const delta = head.values[after][metric]! - base.values[before][metric]!;
      (changes.deltas[after] ??= {})[metric] = delta;
    }
  }

  const prior = new Map<string, Finding>();
  for (const finding of base.findings) {
    if (finding.rule === "cycle" || finding.priority === "candidate") continue;
    const id = mapping.get(finding.id);
    const related = (finding.related ?? []).map((before) => mapping.get(before) ?? `before:${before}`);
    if (id) prior.set(findingKey(finding, id, related), finding);
    else if (uncertainBefore.has(finding.id) && !finding.accepted)
      changes.unknown?.push(
        comparisonFinding(finding, "unknown", "Baseline subject has no unambiguous current match"),
      );
  }

  for (const finding of head.findings) {
    if (finding.accepted) {
      changes.accepted?.push(finding);
      continue;
    }
    if (finding.rule === "cycle") continue;
    if (finding.priority === "candidate") {
      changes.candidates.push(finding);
      continue;
    }
    const before = reverse.get(finding.id);
    const key = findingKey(finding, finding.id, [...(finding.related ?? [])]);
    const previous = prior.get(key);
    prior.delete(key);
    if (!before) {
      if (uncertainAfter.has(finding.id) || finding.partial)
        changes.unknown?.push(
          comparisonFinding(finding, "unknown", "Target subject has no unambiguous baseline match"),
        );
      else changes.addedFindings?.push(comparisonFinding(finding, "new", "Finding on an added subject"));
      continue;
    }
    const subjectCompatible = finding.metric
      ? comparable(base, head, before, finding.id, finding.metric, compatible)
      : fullGraph && !(finding.related ?? []).some((id) => uncertainAfter.has(id));
    if (!subjectCompatible || finding.partial || previous?.accepted) {
      changes.unknown?.push(
        comparisonFinding(
          finding,
          "unknown",
          previous?.accepted ? "Previous finding was accepted" : "Comparable evidence unavailable",
        ),
      );
      continue;
    }
    const metric = finding.metric;
    const delta = metric ? (changes.deltas[finding.id]?.[metric] ?? 0) : 0;
    const worse = metric && lowerIsWorse(metric) ? delta < 0 : delta > 0;
    const explanation =
      metric && delta
        ? `${base.values[before][metric]} → ${head.values[finding.id][metric]} (${delta > 0 ? "+" : ""}${delta})`
        : undefined;
    if (!previous) changes.regressions.push(comparisonFinding(finding, "new", explanation));
    else if (worse) changes.regressions.push(comparisonFinding(finding, "worsened", explanation));
    else if (delta !== 0) changes.improvements.push(comparisonFinding(finding, "improved", explanation));
    else changes.existing.push(comparisonFinding(finding, "unchanged"));
  }

  for (const finding of prior.values()) {
    if (finding.accepted) continue;
    const id = mapping.get(finding.id)!;
    if ((finding.related ?? []).some((subject) => !mapping.has(subject) && !uncertainBefore.has(subject)))
      continue;
    const mapped = { ...finding, id, source: graph(head.point).nodes.get(id)?.source };
    const metric = finding.metric;
    const subjectCompatible = metric
      ? comparable(base, head, finding.id, id, metric, compatible)
      : fullGraph && (finding.related ?? []).every((subject) => mapping.has(subject));
    const suppressed = head.findings.some((item) => item.id === id && item.rule === finding.rule && item.accepted);
    if (!subjectCompatible || suppressed || finding.partial)
      changes.unknown?.push(
        comparisonFinding(mapped, "unknown", "Cannot establish that the old violation was resolved"),
      );
    else {
      const old = metric && base.values[finding.id]?.[metric];
      const value = metric && head.values[id]?.[metric];
      const explanation = metric
        ? `${old} → ${value}`
        : "Previous relationship no longer violates the current rule";
      changes.improvements.push(comparisonFinding(mapped, "resolved", explanation));
    }
  }
  compareCycles(
    base,
    head,
    mapping,
    changes,
    fullGraph && uncertainBefore.size === 0 && uncertainAfter.size === 0,
  );
  comparisonCandidates(base, head, changes, policy, compatible);
  for (const list of [
    changes.regressions,
    changes.improvements,
    changes.candidates,
    changes.existing,
    changes.unknown!,
    changes.accepted!,
    changes.addedFindings!,
  ])
    list.sort(findingOrder);
  changes.gaps = [...new Set(changes.gaps)].sort();
  return changes;
}
