import type { Finding, Health, Policy } from "../../../contract/quality";
import type { Source, TreeNode } from "../../../contract/protocol";
import { callable, graph, graphComplete } from "./graph";
import { record } from "./measure";

type Occurrence = { id: string; source: Source };
const pairLimit = 250_000;
const bucketLimit = 24;
const shingleLimit = 512;
const windowLimit = 50_000;

const candidate = (
  node: TreeNode,
  rule: string,
  title: string,
  evidence: string,
  extra: Partial<Finding> = {},
): Finding => ({
  rule,
  id: node.id,
  title,
  evidence,
  source: node.source,
  priority: "candidate",
  ...extra,
});

function windowOccurrences(health: Health, buckets: Map<string, Occurrence[]>, omitted: { count: number }) {
  let windows = 0;
  for (const node of health.point.snapshot.nodes) {
    if (!node.source) continue;
    const blocks = health.point.facts[node.id]?.blocks ?? [];
    let tokenCount = 0;
    for (let i = 0; i < blocks.length; i++) {
      tokenCount += blocks[i].tokens ?? 0;
      if (i >= 6) tokenCount -= blocks[i - 6].tokens ?? 0;
      if (i < 5 || tokenCount < 40) continue;
      if (++windows > windowLimit) {
        omitted.count++;
        continue;
      }
      const window = blocks.slice(i - 5, i + 1);
      const key = `block:${window.map((block) => block.hash).join(":")}`;
      addOccurrence(
        buckets,
        key,
        { id: node.id, source: { path: node.source.path, startLine: window[0].start, endLine: window[5].end } },
        omitted,
      );
    }
  }
}

function addOccurrence(
  buckets: Map<string, Occurrence[]>,
  hash: string,
  occurrence: Occurrence,
  omitted: { count: number },
) {
  const matches = buckets.get(hash) ?? [];
  if (matches.length >= bucketLimit) {
    omitted.count++;
    return;
  }
  if (
    matches.some(
      (entry) =>
        entry.source.path === occurrence.source.path &&
        entry.source.startLine === occurrence.source.startLine &&
        entry.source.endLine === occurrence.source.endLine,
    )
  )
    return;
  matches.push(occurrence);
  buckets.set(hash, matches);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  const small = a.size < b.size ? a : b;
  const large = small === a ? b : a;
  let shared = 0;
  for (const item of small) if (large.has(item)) shared++;
  return shared / (small.size + large.size - shared);
}

function lineCoverage(spans: readonly Source[]) {
  const ranges: { start: number; end: number; before: number }[] = [];
  for (const range of [...spans].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)) {
    const previous = ranges.at(-1);
    if (previous && range.startLine <= previous.end + 1) previous.end = Math.max(previous.end, range.endLine);
    else
      ranges.push({
        start: range.startLine,
        end: range.endLine,
        before: previous ? previous.before + previous.end - previous.start + 1 : 0,
      });
  }
  return (line: number) => {
    let lower = 0;
    let upper = ranges.length;
    while (lower < upper) {
      const mid = Math.floor((lower + upper) / 2);
      if (ranges[mid].start > line) upper = mid;
      else lower = mid + 1;
    }
    const range = ranges[lower - 1];
    return range ? range.before + Math.min(range.end, line) - range.start + 1 : 0;
  };
}

function duplication(health: Health, findings: Finding[]) {
  const { point } = health;
  const index = graph(point);
  const buckets = new Map<string, Occurrence[]>();
  const similarIndex = new Map<string, string[]>();
  const similarBodies = new Map<string, { shingles: Set<string>; hash?: string; source: Source }>();
  const byFile = new Map<string, Source[]>();
  const omitted = { count: 0 };
  const measured = new Set<string>();
  let totalChecks = 0;

  function describe(group: Occurrence[], kind: string, key: string, similarity?: number) {
    if (group.length < 2) return;
    const [first, ...others] = group.sort(
      (a, b) =>
        a.source.path.localeCompare(b.source.path) ||
        a.source.startLine - b.source.startLine ||
        a.id.localeCompare(b.id),
    );
    for (const { source } of group) {
      const spans = byFile.get(source.path) ?? [];
      spans.push(source);
      byFile.set(source.path, spans);
    }
    const label =
      kind === "similar"
        ? "Similar statement sequences"
        : kind === "block"
          ? "Matching statement windows"
          : kind === "exact"
            ? "Exact body matches"
            : "Structurally matching bodies";
    const evidence =
      similarity === undefined
        ? `${group.length} occurrences. Inspect whether they should change together.`
        : `${Math.round(similarity * 100)}% shared statement shingles. Inspect meaningful differences.`;
    findings.push(
      candidate(index.nodes.get(first.id)!, "duplication", label, evidence, {
        key,
        source: first.source,
        related: [...new Set(others.map((item) => item.id))],
        locations: group.map((item) => item.source),
        evidenceValues: {
          occurrences: group.length,
          ...(similarity === undefined ? {} : { similarity: similarity * 100 }),
        },
        partial: !graphComplete(point),
      }),
    );
  }

  for (const node of index.nodes.values()) {
    const fact = point.facts[node.id];
    if (!callable(node) || !node.source || !fact) continue;
    measured.add(node.id);
    if ((fact.blocks?.length ?? fact.statements) < 3) continue;
    const hash = fact.cloneHash;
    if (hash) addOccurrence(buckets, `body:${hash}`, { id: node.id, source: node.source }, omitted);
    if (!fact.shingles?.length) continue;
    if (fact.shingles.length > shingleLimit) {
      omitted.count++;
      continue;
    }
    const shingles = new Set(fact.shingles);
    if (shingles.size < 3) continue;
    const near = new Set<string>();
    for (const shingle of shingles) {
      const indexed = similarIndex.get(shingle) ?? [];
      for (const id of indexed) {
        if (near.size === bucketLimit) break;
        near.add(id);
      }
      if (indexed.length < bucketLimit) {
        indexed.push(node.id);
        similarIndex.set(shingle, indexed);
      } else omitted.count++;
    }
    for (const otherId of near) {
      if (++totalChecks > pairLimit) {
        omitted.count++;
        break;
      }
      const other = similarBodies.get(otherId)!;
      if (hash && hash === other.hash) continue;
      const similarity = jaccard(shingles, other.shingles);
      if (similarity >= 0.8)
        describe(
          [
            { id: node.id, source: node.source },
            { id: otherId, source: other.source },
          ],
          "similar",
          "similar",
          similarity,
        );
    }
    similarBodies.set(node.id, { shingles, source: node.source, hash });
  }
  windowOccurrences(health, buckets, omitted);
  const bodyGroups = new Map<string, number>();
  let groupId = 0;
  for (const [key, group] of buckets) {
    if (group.length < 2) continue;
    if (key.startsWith("body:")) {
      groupId++;
      for (const entry of group) bodyGroups.set(entry.id, groupId);
      const exactHashes = group.map((entry) => point.facts[entry.id].exactCloneHash);
      describe(
        group,
        exactHashes[0] && exactHashes.every((hash) => hash === exactHashes[0]) ? "exact" : "normalized",
        "body",
      );
    }
  }
  for (const [key, group] of buckets) {
    if (!key.startsWith("block:") || group.length < 2) continue;
    const enclosingGroup = bodyGroups.get(group[0].id);
    if (enclosingGroup !== undefined && group.every((entry) => bodyGroups.get(entry.id) === enclosingGroup))
      continue;
    describe(group, "block", key);
  }
  if (omitted.count)
    health.gaps.push(
      `Duplication search omitted ${omitted.count} repeated index entries or comparisons at its limits.`,
    );

  const rollup = new Map<string, number>();
  const filePaths = new Set<string>();
  const counts = new Map([...byFile].map(([path, spans]) => [path, lineCoverage(spans)]));
  for (const node of [...index.nodes.values()].reverse()) {
    const path = node.source?.path;
    const covered = path ? counts.get(path) : undefined;
    const lineCount = isSourceFile(node) && path && !filePaths.has(path) ? (covered?.(Infinity) ?? 0) : 0;
    if (isSourceFile(node) && path) filePaths.add(path);
    let count = lineCount;
    for (const child of index.children.get(node.id) ?? []) count += rollup.get(child.id) ?? 0;
    rollup.set(node.id, count);
    const source = node.source;
    const value =
      source && (callable(node) || node.kind === "class")
        ? covered
          ? covered(source.endLine) - covered(source.startLine - 1)
          : 0
        : count;
    const relevant = !callable(node) || measured.has(node.id);
    const observation = !relevant
      ? { status: "unknown" as const }
      : {
          status: omitted.count || !graphComplete(point) ? ("partial" as const) : ("complete" as const),
          provenance: "Indexed matching bodies and statement windows",
        };
    record(health, node.id, "duplication", relevant ? value : undefined, observation);
  }
}

const isSourceFile = (node: TreeNode) => node.kind === "module" || node.kind === "package";

function cohesion(health: Health, node: TreeNode, findings: Finding[]) {
  const index = graph(health.point);
  const methods = (index.children.get(node.id) ?? []).filter(
    (child) => child.kind === "method" && child.name !== "__init__" && child.name !== "__new__",
  );
  const receiverFields = new Map<string, number[]>();
  let analyzed = 0;
  let unknown = 0;
  for (const method of methods) {
    const facts = health.point.facts[method.id];
    if (facts?.instance === false) continue;
    if (!facts?.fields || (facts.decorated && facts.instance !== true)) {
      unknown++;
      continue;
    }
    const methodIndex = analyzed++;
    for (const field of new Set(facts.fields)) {
      const owners = receiverFields.get(field) ?? [];
      owners.push(methodIndex);
      receiverFields.set(field, owners);
    }
  }
  if (analyzed < 2) {
    record(health, node.id, "cohesion", undefined, {
      status: unknown ? "unknown" : "notApplicable",
      reason: "At least two analyzable instance methods required",
    });
    return;
  }
  const denominator = (analyzed * (analyzed - 1)) / 2;
  const pairs = new Set<number>();
  let evaluations = 0;
  let limited = false;
  outer: for (const owners of receiverFields.values()) {
    for (let i = 0; i < owners.length; i++) {
      for (let j = i + 1; j < owners.length; j++) {
        if (++evaluations > pairLimit) {
          limited = true;
          break outer;
        }
        pairs.add(owners[i] * analyzed + owners[j]);
      }
    }
  }
  const value = (100 * pairs.size) / denominator;
  record(health, node.id, "cohesion", unknown || limited ? undefined : value, {
    status: unknown || limited ? "unknown" : "complete",
    numerator: pairs.size,
    denominator,
    reason: unknown
      ? "Instance receiver could not be established for every method"
      : limited
        ? "Field pair comparison limit reached"
        : undefined,
    provenance: "Observed instance field overlap",
  });
  if (!unknown && !limited && value < 25 && analyzed >= 3) {
    const coupling = (health.values[node.id]?.fanIn ?? 0) + (health.values[node.id]?.fanOut ?? 0);
    findings.push(
      candidate(
        node,
        "cohesion",
        "Methods share few instance fields",
        `${pairs.size} of ${denominator} method pairs share a field. Consider whether unrelated responsibilities belong together.`,
        {
          key: "instance-field-overlap",
          evidenceValues: {
            methods: analyzed,
            fields: receiverFields.size,
            overlappingPairs: pairs.size,
            totalPairs: denominator,
            coupling,
          },
        },
      ),
    );
  }
}

export function candidateFindings(health: Health, policy: Policy): Finding[] {
  const { point } = health;
  const index = graph(point);
  const findings: Finding[] = [];
  const tests = new Set(health.testIds);
  const forwarders = new Map<string, string>();
  for (const node of index.nodes.values()) {
    if (!point.facts[node.id]?.forwards || !callable(node)) continue;
    const calls = index.outgoing.get(node.id)?.filter((edge) => edge.kind === "call") ?? [];
    const targets = new Set(calls.map((edge) => edge.target));
    if (targets.size === 1) forwarders.set(node.id, calls[0].target);
  }
  for (const node of index.nodes.values()) {
    const facts = point.facts[node.id];
    if (node.kind === "class") cohesion(health, node, findings);
    if ((node.kind === "module" || node.kind === "class") && node.source && facts) {
      const measures = health.values[node.id];
      const coupling = (measures.fanIn ?? 0) + (measures.fanOut ?? 0);
      const members = health.summaries?.[node.id]?.eligible ?? 0;
      if (members >= 10 && coupling >= 8 && (facts.lines >= 300 || (measures.cohesion ?? 100) < 25)) {
        findings.push(
          candidate(
            node,
            "concentration",
            "Concentrated responsibilities",
            `${members} callables, ${facts.lines} code lines and ${coupling} incoming plus outgoing dependencies. Check for responsibilities that change independently.`,
            { evidenceValues: { methods: members, coupling, lines: facts.lines }, partial: !graphComplete(point) },
          ),
        );
      }
    }
    if (!callable(node) || !facts || !node.source) continue;
    if (facts.forwards) {
      const chain = [node.id];
      const seen = new Set(chain);
      for (
        let target = forwarders.get(node.id);
        target && !seen.has(target) && chain.length < 12;
        target = forwarders.get(target)
      ) {
        chain.push(target);
        seen.add(target);
      }
      findings.push(
        candidate(
          node,
          "indirection",
          chain.length >= 4 ? "Forwarding chain" : "Single returned call",
          `Inspect what each wrapper contributes, including decorators and call arguments.`,
          {
            related: chain.slice(1),
            evidenceValues: { linkedCalls: chain.length - 1, decorated: Number(!!facts.decorated) },
          },
        ),
      );
    }
    const incoming = index.incoming.get(node.id) ?? [];
    if (
      !node.public &&
      !facts.decorated &&
      !node.name.startsWith("__") &&
      !tests.has(node.id) &&
      graphComplete(point)
    ) {
      const production = incoming.filter((edge) => !tests.has(edge.source));
      if (!production.length)
        findings.push(
          candidate(
            node,
            "unused",
            incoming.length ? "Only test references detected" : "No internal references detected",
            "Check overrides, registration, dynamic dispatch and external consumers.",
            { evidenceValues: { observedReferences: incoming.length } },
          ),
        );
    }
    const guards = facts.guards ?? 0;
    const handlers = facts.broadHandlers ?? 0;
    const compatibility = facts.compatibility ?? 0;
    if ((guards >= 3 && facts.nesting >= 3) || handlers >= 2 || compatibility > 0) {
      findings.push(
        candidate(
          node,
          "defensive",
          "Defensive control flow",
          `${guards} guards, ${handlers} broad handlers, ${compatibility} compatibility branches. Inspect the error and validation paths.`,
          { evidenceValues: { guards, handlers, compatibility, nesting: facts.nesting } },
        ),
      );
    }
    const flags = facts.flags ?? 0;
    if (flags >= 2 || ((facts.optional ?? 0) > 0 && (facts.unused ?? 0) > 0)) {
      findings.push(
        candidate(
          node,
          "configuration",
          "Configuration-heavy signature",
          "Inspect which parameters affect behavior and which values callers supply.",
          {
            evidenceValues: {
              flags,
              unused: facts.unused ?? 0,
              optional: facts.optional ?? 0,
              observedCalls: incoming.filter((edge) => edge.kind === "call").length,
            },
          },
        ),
      );
    }
    const coverage = health.values[node.id]?.coverage;
    const fanIn = health.values[node.id]?.fanIn;
    if (
      point.coverage[node.id]?.status === "unverified" &&
      coverage !== undefined &&
      coverage < 50 &&
      fanIn !== undefined &&
      fanIn >= 3
    ) {
      findings.push(
        candidate(
          node,
          "reported-coverage",
          "Low reported coverage with observed dependents",
          `${fanIn} observed dependents and ${coverage.toFixed(1)}% unverified coverage. Verify the report corresponds to the saved sources.`,
          { partial: true, evidenceValues: { coverage, fanIn } },
        ),
      );
    }
  }
  if (policy.enabledRules.duplication !== false) duplication(health, findings);
  return findings;
}
