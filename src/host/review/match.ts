import type { TreeNode } from "../../../contract/protocol";
import type { Changes, Health, Match, Point } from "../../../contract/quality";
import { graph, isModule } from "../quality/graph";

type Ambiguity = NonNullable<Changes["ambiguities"]>[number];

function inventory(point: Point) {
  const index = graph(point);
  const identity = new Map<string, string>();
  const lexical = new Map<string, string>();
  for (const node of index.nodes.values()) {
    const parent = lexical.get(node.parentId ?? "") ?? "";
    const local =
      node.parentId === null ? "" : isModule(node) && node.source ? "" : `${parent}/${node.kind}:${node.name}`;
    lexical.set(node.id, local);
    const moduleId = index.modules.get(node.id);
    const path = node.source?.path ?? (moduleId && index.nodes.get(moduleId)?.source?.path);
    identity.set(node.id, JSON.stringify([path ?? null, node.kind, local]));
  }
  return { ...index, identity };
}

function group(nodes: Iterable<TreeNode>, key: (node: TreeNode) => string | undefined) {
  const buckets = new Map<string, TreeNode[]>();
  for (const node of nodes) {
    const value = key(node);
    if (value === undefined) continue;
    const entries = buckets.get(value) ?? [];
    entries.push(node);
    buckets.set(value, entries);
  }
  return buckets;
}

function previous(node: TreeNode) {
  return { name: node.qualifiedName, source: node.source };
}

const gapsFor = new Set(["input", "parse", "encoding", "unreadable", "limit", "changed", "conflict", "sparse"]);

function fileEvidence(point: Point) {
  const paths = new Set(
    point.snapshot.nodes.flatMap((node) => (node.source && isModule(node) ? [node.source.path] : [])),
  );
  const issuePaths = new Set(
    point.snapshot.issues.filter((issue) => gapsFor.has(issue.code)).map((issue) => issue.path),
  );
  return (path: string | undefined) => {
    if (issuePaths.has(undefined) || issuePaths.has(".")) return true;
    if (!path) return false;
    if (Object.hasOwn(point.digests, path) && !paths.has(path)) return true;
    for (let prefix = path; prefix;) {
      if (issuePaths.has(prefix)) return true;
      const separator = prefix.lastIndexOf("/");
      prefix = separator > 0 ? prefix.slice(0, separator) : "";
    }
    return false;
  };
}

export function matchPoints(
  base: Health,
  head: Health,
  grammarCompatible: boolean,
  populationCompatible: boolean,
) {
  const old = inventory(base.point);
  const current = inventory(head.point);
  const matches: Match[] = [];
  const ambiguities: Ambiguity[] = [];
  const before = new Map(old.nodes);
  const after = new Map(current.nodes);
  const mapping = new Map<string, string>();
  const oldGap = fileEvidence(base.point);
  const newGap = fileEvidence(head.point);

  const fingerprint = (health: Health, node: TreeNode) => {
    const fingerprint = health.point.facts[node.id]?.fingerprint;
    return fingerprint ? JSON.stringify([node.kind, fingerprint]) : undefined;
  };
  function join(b: TreeNode, a: TreeNode, method: "identity" | "move", reason: string) {
    if (!before.delete(b.id) || !after.delete(a.id)) throw new Error("Symbol matched twice");
    mapping.set(b.id, a.id);
    const beforeFact = base.point.facts[b.id];
    const headFact = head.point.facts[a.id];
    const contentChanged =
      grammarCompatible && beforeFact && headFact ? beforeFact.fingerprint !== headFact.fingerprint : undefined;
    const anchorChanged =
      method === "move" || b.source?.startLine !== a.source?.startLine || b.source?.endLine !== a.source?.endLine;
    matches.push({
      before: b.id,
      after: a.id,
      method,
      reason,
      edited: contentChanged,
      previous: anchorChanged ? previous(b) : undefined,
    });
  }
  function joins(
    buckets: Map<string, TreeNode[]>,
    targets: Map<string, TreeNode[]>,
    method: "identity" | "move",
    reason: string,
    admit: (b: TreeNode, a: TreeNode) => boolean = () => true,
  ) {
    for (const [key, sources] of buckets) {
      const ends = targets.get(key);
      if (sources.length !== 1 || ends?.length !== 1 || !admit(sources[0], ends[0])) continue;
      join(sources[0], ends[0], method, reason);
    }
  }

  const bIdentities = group(before.values(), (node) => old.identity.get(node.id));
  const aIdentities = group(after.values(), (node) => current.identity.get(node.id));
  joins(bIdentities, aIdentities, "identity", "Unique relative path, lexical owner, kind and name");
  if (grammarCompatible) {
    for (const [identity, b] of bIdentities) {
      const a = aIdentities.get(identity);
      if (!a || (b.length === 1 && a.length === 1)) continue;
      joins(
        group(b, (node) => fingerprint(base, node)),
        group(a, (node) => fingerprint(head, node)),
        "identity",
        "Repeated identity distinguished by exact syntax facts",
      );
    }
  }

  const fileKey = (health: Health, node: TreeNode) => {
    const digest = node.source && isModule(node) ? health.point.digests[node.source.path] : undefined;
    return digest ? JSON.stringify([node.kind, digest]) : undefined;
  };
  joins(
    group(before.values(), (node) => fileKey(base, node)),
    group(after.values(), (node) => fileKey(head, node)),
    "move",
    "Unique exact file digest",
  );
  if (grammarCompatible) {
    const bStructural = group(
      [...before.values()].filter((node) => !isModule(node)),
      (node) => fingerprint(base, node),
    );
    const aStructural = group(
      [...after.values()].filter((node) => !isModule(node)),
      (node) => fingerprint(head, node),
    );
    const knownBefore = group(old.nodes.values(), (node) => fingerprint(base, node));
    const knownAfter = group(current.nodes.values(), (node) => fingerprint(head, node));
    joins(bStructural, aStructural, "move", "Unique substantial exact syntax fingerprint", (b, a) => {
      const key = fingerprint(base, b)!;
      return (
        knownBefore.get(key)?.length === 1 &&
        knownAfter.get(key)?.length === 1 &&
        Math.min(base.point.facts[b.id]?.statements ?? 0, head.point.facts[a.id]?.statements ?? 0) >= 3
      );
    });
  }

  // A unique lexical child of an independently confirmed move can follow its enclosing identity.
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    if (match.method !== "move") continue;
    const childrenBefore = (old.children.get(match.before!) ?? []).filter((node) => before.has(node.id));
    const childrenAfter = (current.children.get(match.after!) ?? []).filter((node) => after.has(node.id));
    const ownerChild = (node: TreeNode) => JSON.stringify([node.kind, node.name]);
    joins(
      group(childrenBefore, ownerChild),
      group(childrenAfter, ownerChild),
      "move",
      "Unique child within a confirmed enclosing move",
    );
  }

  function mark(b: TreeNode[], a: TreeNode[], reason: string) {
    if (!b.length && !a.length) return;
    ambiguities.push({ before: b.map((node) => node.id).sort(), after: a.map((node) => node.id).sort(), reason });
    for (const node of b) {
      before.delete(node.id);
      matches.push({ before: node.id, method: "uncertain", reason, previous: previous(node) });
    }
    for (const node of a) {
      after.delete(node.id);
      matches.push({ after: node.id, method: "uncertain", reason });
    }
  }
  function quarantine(
    keyBefore: (node: TreeNode) => string | undefined,
    keyAfter: (node: TreeNode) => string | undefined,
    reason: string,
  ) {
    const sources = group(before.values(), keyBefore);
    const targets = group(after.values(), keyAfter);
    for (const [key, b] of sources) {
      const a = targets.get(key);
      if (a) mark(b, a, reason);
    }
  }
  quarantine(
    (node) => old.identity.get(node.id),
    (node) => current.identity.get(node.id),
    "Repeated lexical identity has no unique supporting evidence",
  );
  quarantine(
    (node) => fileKey(base, node),
    (node) => fileKey(head, node),
    "File digest has multiple possible counterparts",
  );
  if (grammarCompatible)
    quarantine(
      (node) => fingerprint(base, node),
      (node) => fingerprint(head, node),
      "Exact syntax matches a small body or has multiple possible counterparts",
    );

  function editedKey(node: TreeNode) {
    return !isModule(node) && node.kind !== "folder" ? JSON.stringify([node.kind, node.name]) : undefined;
  }
  quarantine(editedKey, editedKey, "Same kind and name in a changed location; there is no exact move evidence");

  for (const node of before.values()) {
    if (!populationCompatible || newGap(node.source?.path))
      mark(
        [node],
        [],
        !populationCompatible ? "Eligible population changed" : "Target source evidence unavailable",
      );
    else
      matches.push({
        before: node.id,
        method: "removed",
        previous: previous(node),
        reason: "No matching subject in the target population",
      });
  }
  for (const node of after.values()) {
    if (!populationCompatible || oldGap(node.source?.path))
      mark(
        [],
        [node],
        !populationCompatible ? "Eligible population changed" : "Baseline source evidence unavailable",
      );
    else
      matches.push({ after: node.id, method: "added", reason: "No matching subject in the baseline population" });
  }
  return { matches, ambiguities, mapping };
}
