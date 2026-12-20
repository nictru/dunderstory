import type { Cycle, Finding, Health, Impact, Point, Policy } from "../../../contract/quality";
import type { Relationship, TreeNode } from "../../../contract/protocol";
import { matches } from "../repository";
import { stronglyConnected } from "./directed";

const edgeKinds = ["import", "inherit", "call", "type", "use"] as const;
export const callable = (node: TreeNode) => node.kind === "function" || node.kind === "method";
export const isModule = (node: TreeNode) => node.kind === "module" || node.kind === "package";
const isPackage = (node: TreeNode) => node.kind === "package" || node.kind === "folder";

function append<T>(index: Map<string, T[]>, id: string, item: T) {
  const list = index.get(id) ?? [];
  list.push(item);
  index.set(id, list);
}

function union(index: Map<string, Set<string>>, from: string, to: string) {
  const row = index.get(from) ?? new Set<string>();
  row.add(to);
  index.set(from, row);
}

export function inputsComplete(point: Point): boolean {
  return (
    point.snapshot.filesSeen === point.snapshot.filesParsed &&
    !point.snapshot.issues.some((issue) => issue.code === "input")
  );
}

export function graphComplete(point: Point): boolean {
  return (
    point.snapshot.relationships !== undefined &&
    inputsComplete(point) &&
    !point.snapshot.issues.some((issue) => issue.code === "relationships")
  );
}

function anchor(node: TreeNode, line: number) {
  if (!node.source || line < node.source.startLine || line > node.source.endLine) return node.source;
  return { path: node.source.path, startLine: line, endLine: line };
}

const graphs = new WeakMap<Point, ReturnType<typeof buildGraph>>();

export function graph(point: Point): ReturnType<typeof buildGraph> {
  const existing = graphs.get(point);
  if (existing) return existing;
  const built = buildGraph(point);
  graphs.set(point, built);
  return built;
}

function buildGraph(point: Point) {
  const nodes = new Map(point.snapshot.nodes.map((node) => [node.id, node]));
  const children = new Map<string, TreeNode[]>();
  const modules = new Map<string, string>();
  const packages = new Map<string, string>();
  const classes = new Map<string, string>();
  const incoming = new Map<string, Relationship[]>();
  const outgoing = new Map<string, Relationship[]>();
  const imports = new Map<string, Set<string>>();
  const importEvidence = new Map<string, Map<string, Relationship>>();
  const edges: Relationship[] = [];
  const seen = new Set<string>();
  for (const node of nodes.values()) {
    if (node.parentId !== null) append(children, node.parentId, node);
    const module = isModule(node) ? node.id : modules.get(node.parentId ?? "");
    const owner = node.kind === "class" ? node.id : classes.get(node.parentId ?? "");
    const pkg = isPackage(node) ? node.id : packages.get(node.parentId ?? "");
    if (module) modules.set(node.id, module);
    if (owner) classes.set(node.id, owner);
    if (pkg) packages.set(node.id, pkg);
  }
  for (const edge of [...(point.snapshot.relationships ?? [])].sort(edgeOrder)) {
    const { source, target, kind, line } = edge;
    if (!nodes.has(source) || !nodes.has(target)) continue;
    const key = JSON.stringify([source, target, kind, line]);
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push(edge);
    append(incoming, target, edge);
    append(outgoing, source, edge);
    const sourceModule = modules.get(source);
    const targetModule = modules.get(target);
    if (kind === "import" && sourceModule && targetModule) {
      union(imports, sourceModule, targetModule);
      const row = importEvidence.get(sourceModule) ?? new Map<string, Relationship>();
      if (!row.has(targetModule)) row.set(targetModule, { ...edge, source: sourceModule, target: targetModule });
      importEvidence.set(sourceModule, row);
    }
  }
  return { nodes, children, modules, packages, classes, edges, incoming, outgoing, imports, importEvidence };
}

export function edgeOrder(a: Relationship, b: Relationship): number {
  return (
    a.source.localeCompare(b.source) ||
    a.target.localeCompare(b.target) ||
    a.kind.localeCompare(b.kind) ||
    a.line - b.line
  );
}

function projectedUnits(index: ReturnType<typeof graph>, node: TreeNode): [string, string, string, string] {
  return [
    node.id,
    index.classes.get(node.id) ?? node.id,
    index.modules.get(node.id) ?? node.id,
    index.packages.get(node.id) ?? node.id,
  ];
}

export function coupling(point: Point) {
  type Counts = { incoming: Map<string, Set<string>>; outgoing: Map<string, Set<string>> };
  const totals = new Map<string, Counts>();
  function add(id: string, direction: keyof Counts, kind: string, neighbor: string) {
    const row = totals.get(id) ?? { incoming: new Map(), outgoing: new Map() };
    union(row[direction], kind, neighbor);
    union(row[direction], "all", neighbor);
    totals.set(id, row);
  }
  const index = graph(point);
  function atLevel(id: string, level: number) {
    const node = index.nodes.get(id)!;
    return [
      callable,
      (node: TreeNode) => node.kind === "class",
      (node: TreeNode) => node.kind === "module",
      isPackage,
    ][level](node);
  }
  for (const edge of index.edges) {
    const sources = projectedUnits(index, index.nodes.get(edge.source)!);
    const targets = projectedUnits(index, index.nodes.get(edge.target)!);
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      const target = targets[i];
      if (source === target) continue;
      if (atLevel(source, i)) add(source, "outgoing", edge.kind, target);
      if (atLevel(target, i)) add(target, "incoming", edge.kind, source);
    }
  }
  return totals;
}

function shortestImportPath(index: ReturnType<typeof graph>, allowed: Set<string>, start: string, end: string) {
  const queue = [start];
  const parents = new Map<string, string | undefined>([[start, undefined]]);
  for (let i = 0; i < queue.length && !parents.has(end); i++) {
    for (const target of [...(index.imports.get(queue[i]) ?? [])].sort()) {
      if (!allowed.has(target) || parents.has(target)) continue;
      queue.push(target);
      parents.set(target, queue[i]);
    }
  }
  const path: string[] = [];
  for (let id: string | undefined = end; id !== undefined; id = parents.get(id)) path.push(id);
  return path.reverse();
}

export function importCycles(point: Point): Cycle[] {
  const index = graph(point);
  const cycles: Cycle[] = [];
  for (const members of stronglyConnected(index.imports)) {
    if (members.length === 1 && !index.imports.get(members[0])?.has(members[0])) continue;
    const allowed = new Set(members);
    const edges = members
      .flatMap((id) =>
        [...(index.importEvidence.get(id)?.values() ?? [])].filter((edge) => allowed.has(edge.target)),
      )
      .sort(edgeOrder);
    const first = edges[0];
    cycles.push({
      members,
      edges: edges.map(({ source, target, line }) => ({ source, target, line })),
      witness: [first.source, ...shortestImportPath(index, allowed, first.target, first.source)],
    });
  }
  return cycles.sort((a, b) => a.members[0].localeCompare(b.members[0]));
}

export function inheritances(point: Point): Map<string, { depth: number; partial: boolean }> {
  const index = graph(point);
  const bases = new Map<string, Set<string>>();
  const derived = new Map<string, Set<string>>();
  const classes = [...index.nodes.values()].filter((node) => node.kind === "class");
  for (const edge of index.edges) {
    if (
      edge.kind !== "inherit" ||
      index.nodes.get(edge.source)?.kind !== "class" ||
      index.nodes.get(edge.target)?.kind !== "class"
    )
      continue;
    union(bases, edge.source, edge.target);
    union(derived, edge.target, edge.source);
  }
  const remaining = new Map(classes.map((node) => [node.id, bases.get(node.id)?.size ?? 0]));
  const results = new Map(
    classes.map((node) => [
      node.id,
      { depth: 0, partial: (point.baseCounts?.[node.id] ?? node.bases.length) > (bases.get(node.id)?.size ?? 0) },
    ]),
  );
  const queue = classes.filter((node) => remaining.get(node.id) === 0).map(({ id }) => id);
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    const parent = results.get(id)!;
    for (const childId of derived.get(id) ?? []) {
      const child = results.get(childId)!;
      child.depth = Math.max(child.depth, parent.depth + 1);
      child.partial ||= parent.partial;
      const pending = remaining.get(childId)! - 1;
      if (pending === 0) queue.push(childId);
      remaining.set(childId, pending);
    }
  }
  for (const [id, count] of remaining) if (count > 0) results.get(id)!.partial = true;
  return results;
}

export function policyLayers(point: Point, policy: Policy, gaps: string[]): Record<string, string> {
  const layers: Record<string, string> = Object.create(null);
  const paths = new Map<string, string>();
  const entries = Object.entries(policy.layers).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return layers;
  for (const node of point.snapshot.nodes) {
    const path = node.source?.path;
    if (!path) continue;
    let layer = paths.get(path);
    if (layer === undefined) {
      const matched = entries.filter(([, patterns]) => matches(path, patterns));
      layer = matched[0]?.[0] ?? "(unassigned)";
      if (matched.length > 1) {
        layer = "(ambiguous)";
        gaps.push(`Layer assignment overlaps for ${path}.`);
      }
      paths.set(path, layer);
    }
    layers[node.id] = layer;
  }
  return layers;
}

export function architectureFindings(
  point: Point,
  policy: Policy,
  layers: Record<string, string>,
  gaps: string[],
): Finding[] {
  const configured = new Map<string, typeof policy.dependencyRules>();
  for (const rule of policy.dependencyRules) {
    if (
      !Object.hasOwn(policy.layers, rule.from) ||
      !Object.hasOwn(policy.layers, rule.to) ||
      rule.kinds.some((kind) => !edgeKinds.some((value) => value === kind))
    ) {
      gaps.push("A dependency rule refers to an unknown layer or edge kind.");
      continue;
    }
    append(configured, rule.from, rule);
  }
  for (const rules of configured.values()) {
    for (const kind of edgeKinds) {
      const applicable = rules.filter((entry) => !entry.kinds.length || entry.kinds.includes(kind));
      const denied = new Set(applicable.filter((entry) => !entry.allow).map((entry) => entry.to));
      for (const rule of applicable) {
        if (rule.allow && denied.has(rule.to))
          gaps.push(`Contradictory dependency rules for ${rule.from} → ${rule.to} (${kind}).`);
      }
    }
  }

  const index = graph(point);
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const edge of index.edges) {
    const from = layers[edge.source];
    const to = layers[edge.target];
    if (!from || !to || from === "(ambiguous)" || to === "(ambiguous)") continue;
    const rules =
      configured.get(from)?.filter((rule) => rule.kinds.length === 0 || rule.kinds.includes(edge.kind)) ?? [];
    const allowed = rules.filter((entry) => entry.allow);
    const denied = rules.some((rule) => !rule.allow && rule.to === to);
    if (allowed.some((rule) => rule.to === to) || (!denied && !allowed.length)) continue;
    const key = JSON.stringify([edge.source, edge.target, edge.kind]);
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({
      rule: "dependency",
      id: edge.source,
      key: edge.kind,
      title: "Dependency rule violation",
      priority: "high",
      source: anchor(index.nodes.get(edge.source)!, edge.line),
      related: [edge.target],
      evidence: `${from} → ${to} (${edge.kind})`,
      reasons: ["Resolved dependency crosses a configured boundary"],
    });
  }
  return findings;
}

function layerOf(health: Health, index: ReturnType<typeof graph>, node: TreeNode): string {
  const configured = health.layers[node.id];
  if (configured) return configured;
  const file = node.source?.path ?? "";
  const separator = file.lastIndexOf("/");
  return separator !== -1
    ? file.slice(0, separator)
    : (index.nodes.get(index.packages.get(node.id) ?? "")?.source?.path ?? "(root)");
}

export function architecture(health: Health): { from: string; to: string; count: number; ids: string[] }[] {
  const index = graph(health.point);
  const matrix = new Map<string, { from: string; to: string; count: number; ids: Set<string> }>();
  for (const edge of index.edges) {
    const from = layerOf(health, index, index.nodes.get(edge.source)!);
    const to = layerOf(health, index, index.nodes.get(edge.target)!);
    const key = JSON.stringify([from, to]);
    const row = matrix.get(key) ?? { from, to, count: 0, ids: new Set<string>() };
    row.count++;
    row.ids.add(edge.source);
    matrix.set(key, row);
  }
  return [...matrix.values()]
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .map((row) => ({ ...row, ids: [...row.ids].sort() }));
}

export function impact(
  health: Health,
  id: string,
  kinds: string[] = [],
  depth = 2,
  includeTests = true,
  offset = 0,
  limit = Infinity,
): Impact[] {
  const index = graph(health.point);
  const selected = index.nodes.get(id);
  if (!selected || !(depth > 0) || !(limit > 0)) return [];
  const targets = new Set([id]);
  if (!callable(selected)) {
    const queue = [id];
    for (let i = 0; i < queue.length; i++) {
      for (const child of index.children.get(queue[i]) ?? []) {
        targets.add(child.id);
        queue.push(child.id);
      }
    }
  }
  const filter = new Set(kinds);
  const pending = [{ id, distance: 0 }];
  const parents = new Map<string, { id: string; edge: Relationship }>();
  const tests = new Set(includeTests ? [] : health.testIds);
  const results: Impact[] = [];
  let seen = 0;
  for (let i = 0; i < pending.length; i++) {
    const endpoint = pending[i];
    if (endpoint.distance >= depth) break;
    const entries =
      i === 0
        ? [...targets].flatMap((target) => index.incoming.get(target) ?? []).sort(edgeOrder)
        : (index.incoming.get(endpoint.id) ?? []);
    for (const edge of entries) {
      if (
        targets.has(edge.source) ||
        parents.has(edge.source) ||
        (filter.size && !filter.has("all") && !filter.has(edge.kind))
      )
        continue;
      if (tests.has(edge.source)) continue;
      parents.set(edge.source, { id: endpoint.id, edge });
      const distance = endpoint.distance + 1;
      pending.push({ id: edge.source, distance });
      if (seen++ < offset) continue;
      const path: string[] = [];
      const via: Relationship[] = [];
      for (let at = edge.source; at !== id;) {
        path.push(at);
        const parent = parents.get(at)!;
        via.push(parent.edge);
        at = parent.id;
      }
      path.push(id);
      results.push({ id: edge.source, path, distance, via });
      if (results.length >= limit) return results;
    }
  }
  return results;
}
