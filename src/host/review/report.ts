import type { Source } from "../../../contract/protocol";
import { metrics, type Changes, type Finding, type Health, type Metric } from "../../../contract/quality";
import { graphComplete } from "../quality/graph";
import { metricNames } from "../quality/measure";

const sectionLimit = 60;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const punctuation = /[\\`*_{}\[\]()#+!|~$]/g;

function markdown(value: string): string {
  return value
    .replace(controls, " ")
    .replace(/[&<>]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]!)
    .replace(punctuation, "\\$&");
}

function safePath(path: string): string | undefined {
  if (
    !path ||
    path.length > 2048 ||
    /[\\:]/u.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    return;
  return markdown(path);
}

function anchor(source?: Source): string | undefined {
  const path = source && safePath(source.path);
  if (
    !path ||
    !source ||
    !Number.isSafeInteger(source.startLine) ||
    !Number.isSafeInteger(source.endLine) ||
    source.startLine < 1 ||
    source.endLine < source.startLine
  )
    return;
  return `${path} ${source.startLine === source.endLine ? `line ${source.startLine}` : `lines ${source.startLine}–${source.endLine}`}`;
}

function name(label?: string): string | undefined {
  return label && label.length <= 512 && !/[/:\\]/u.test(label) ? markdown(label) : undefined;
}

function pointId(id?: string) {
  return id && /^[\w-]{1,128}$/u.test(id) ? markdown(id) : "unavailable";
}

function date(value?: string) {
  if (
    !value ||
    !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))?$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    return "date unavailable";
  return new Date(value).toISOString();
}

function number(value: number): string {
  return Number.isFinite(value) ? `${Math.round(value * 100) / 100}` : "unavailable";
}

const ruleLabels: Record<string, [string, string]> = {
  concentration: [
    "Concentrated responsibilities",
    "Review how callers and responsibilities are distributed across this region.",
  ],
  surface: ["Growing public surface", "Check whether new public members are intended for external use."],
  cycle: ["Import cycle", "Inspect the imports along the witness path."],
  dependency: ["Dependency rule violation", "Inspect the resolved dependency at the marked import or reference."],
  duplication: ["Duplication candidate", "Check whether the matching regions need to change together."],
  cohesion: ["Instance field cohesion", "Inspect responsibilities across methods that share few instance fields."],
  unused: [
    "Few internal references",
    "Check registrations, overrides, external entry points and dynamic callers.",
  ],
  indirection: ["Forwarded call", "Inspect the wrapper's arguments, decorators and callers."],
  defensive: ["Defensive control flow", "Inspect the indicated validation and recovery paths."],
  configuration: ["Configuration-heavy signature", "Inspect which optional parameters and flags change behavior."],
  "reported-coverage": [
    "Unverified coverage with observed dependents",
    "Verify the report corresponds to these saved source files.",
  ],
  signature: ["Public parameter shape changed", "Inspect known call sites and the public signature."],
  fragmentation: ["Lower peak with higher total complexity", "Inspect the new helpers and forwarding paths."],
};

const evidenceLabels: Record<string, string> = {
  lines: "code lines",
  publicGrowth: "new public definitions",
  occurrences: "occurrences",
  similarity: "similarity percent",
  methods: "methods",
  fields: "instance fields",
  overlappingPairs: "overlapping pairs",
  totalPairs: "method pairs",
  coupling: "observed coupling",
  linkedCalls: "linked calls",
  decorated: "decorated",
  observedReferences: "observed references",
  guards: "guards",
  handlers: "broad handlers",
  compatibility: "compatibility paths",
  nesting: "nesting depth",
  flags: "flags",
  unused: "unused parameters",
  optional: "optional parameters",
  observedCalls: "observed calls",
  coverage: "reported coverage percent",
  fanIn: "incoming dependents",
  modules: "modules",
  edges: "edges",
  knownCallers: "known callers",
  oldPeak: "previous peak",
  newPeak: "target peak",
  oldTotal: "previous total",
  newTotal: "target total",
  oldCount: "previous measured count",
  newCount: "target measured count",
  warning: "warning threshold",
  high: "high threshold",
};

const transitionLabels: Record<NonNullable<Finding["transition"]>, string> = {
  new: "new",
  worsened: "worsened",
  unchanged: "unchanged",
  improved: "improved and still over the threshold",
  resolved: "resolved",
  unknown: "comparison unavailable",
};
const statusLabels = {
  complete: "complete",
  partial: "partial",
  unknown: "unknown",
  stale: "stale",
  notApplicable: "not applicable",
};

export function report(
  health: Health,
  changes: Changes | undefined,
  selection?: string,
  finding?: Finding,
): string {
  const point = health.point;
  const nodes = new Map(point.snapshot.nodes.map((node) => [node.id, node]));
  const matches = new Map(
    changes?.matches.flatMap((match) => (match.after ? [[match.after, match] as const] : [])),
  );
  const selected = selection ? nodes.get(selection) : undefined;
  const selectedMatch = selection
    ? changes?.matches.find((item) => item.before === selection && !item.after)
    : undefined;
  if (selection && !selected && !selectedMatch)
    return "# Static quality review\n\nThe selected subject is unavailable.\n";
  const inScope = new Set<string>();
  if (selected) {
    for (const node of nodes.values())
      if (node.id === selection || (node.parentId && inScope.has(node.parentId))) inScope.add(node.id);
  }
  const lines = [
    "# Static quality review",
    "",
    `- Scope · ${selected ? (name(selected.qualifiedName) ?? "Selected definition") : selectedMatch ? (name(selectedMatch.previous?.name) ?? "Removed definition") : "Repository"}`,
  ];
  const span = anchor(selected?.source ?? selectedMatch?.previous?.source);
  if (span) lines.push(`- Location · ${span}`);
  lines.push(
    `- Target · ${pointId(point.id)} · ${date(point.date)} · ${number(point.snapshot.filesParsed)} of ${number(point.snapshot.filesSeen)} eligible files parsed`,
  );
  if (changes)
    lines.push(
      `- Baseline · ${pointId(changes.baseId)} · ${date(changes.baseSummary?.date)}${changes.baseSummary ? ` · ${number(changes.baseSummary.filesParsed)} of ${number(changes.baseSummary.filesSeen)} eligible files parsed` : ""}`,
    );
  const thresholds = metrics.flatMap((metric) => {
    const value = health.thresholds?.[metric];
    return value ? [`${metricNames[metric]} ${number(value[0])} / ${number(value[1])}`] : [];
  });
  if (thresholds.length) lines.push(`- Warning / high thresholds · ${thresholds.join(" · ")}`);

  function section<T>(label: string, entries: T[], toLine: (value: T) => string) {
    if (entries.length === 0) return;
    lines.push("", `## ${label}`, "");
    for (const entry of entries.slice(0, sectionLimit)) lines.push(`- ${toLine(entry)}`);
    if (entries.length > sectionLimit)
      lines.push(`- ${entries.length - sectionLimit} additional entries in this section.`);
  }

  function included(id: string, related?: string[]): boolean {
    return !selection || id === selection || inScope.has(id) || !!related?.some((id) => inScope.has(id));
  }

  function renderFinding(finding: Finding): string {
    const metric: Metric | undefined = metrics.includes(finding.metric as Metric) ? finding.metric : undefined;
    const label = ruleLabels[finding.rule]?.[0] ?? (metric ? metricNames[metric] : "Recorded finding");
    const location = anchor(finding.source);
    const subject = name(nodes.get(finding.id)?.qualifiedName);
    const old = metric ? changes?.before?.[finding.id]?.[metric] : undefined;
    const current = metric ? health.values[finding.id]?.[metric] : undefined;
    const delta = metric ? changes?.deltas[finding.id]?.[metric] : undefined;
    const output = [label, subject, location].filter(Boolean);
    if (finding.transition && finding.transition in transitionLabels)
      output.push(transitionLabels[finding.transition]);
    if (old !== undefined && current !== undefined && delta !== undefined)
      output.push(`${number(old)} → ${number(current)} (${delta > 0 ? "+" : ""}${number(delta)})`);
    else if (finding.value !== undefined) output.push(number(finding.value));
    const observation = metric && health.observations?.[finding.id]?.[metric];
    if (observation?.denominator !== undefined && observation.numerator !== undefined)
      output.push(`${number(observation.numerator)} / ${number(observation.denominator)}`);
    if (finding.partial || (observation && observation.status !== "complete"))
      output.push(observation ? statusLabels[observation.status] : "partial evidence");
    if (
      observation?.provenance === "verified" ||
      observation?.provenance === "unverified" ||
      observation?.provenance === "stale"
    )
      output.push(`${observation.provenance} coverage`);
    const knownEvidence = Object.entries(finding.evidenceValues ?? {})
      .filter(([field]) => Object.hasOwn(evidenceLabels, field))
      .map(([field, value]) => `${number(value)} ${evidenceLabels[field]}`);
    output.push(...knownEvidence);
    if (finding.directProductionDependents !== undefined)
      output.push(`${number(finding.directProductionDependents)} direct production dependents`);
    const locations = (finding.locations ?? []).slice(0, 8).map(anchor).filter(Boolean);
    if (locations.length > 1) output.push(locations.join(", "));
    const cycle = finding.rule === "cycle" && health.cycles?.find((cycle) => cycle.edges[0].source === finding.id);
    if (cycle)
      output.push(
        cycle.witness
          .slice(0, 16)
          .map((id) => name(nodes.get(id)?.qualifiedName) ?? "unknown module")
          .join(" → ") + (cycle.witness.length > 16 ? " → …" : ""),
      );
    const match = matches.get(finding.id);
    if (match?.method === "move" || match?.method === "identity")
      output.push(match.method === "move" ? "confirmed move" : "exact identity");
    output.push(ruleLabels[finding.rule]?.[1] ?? "Inspect the evidence at the marked definition.");
    return output.join(" · ");
  }

  if (finding) {
    lines.push("", "## Finding", "", renderFinding(finding));
    if (changes?.gaps.length || health.gaps.length)
      lines.push("", "Some evidence is incomplete. Check the review before drawing conclusions.");
    return lines.join("\n") + "\n";
  }
  const scoped = (entries: Finding[] = []) => entries.filter((item) => included(item.id, item.related));
  if (changes) {
    section("New and worsened findings", scoped(changes.regressions), renderFinding);
    section("Improvements", scoped(changes.improvements), renderFinding);
    section("Existing findings", scoped(changes.existing), renderFinding);
    section("Findings on added subjects", scoped(changes.addedFindings), renderFinding);
    section("Uncertain findings", scoped(changes.unknown), renderFinding);
    for (const method of ["added", "removed", "move"] as const) {
      const label = { added: "Added definitions", removed: "Removed definitions", move: "Moved definitions" }[
        method
      ];
      section(
        label,
        changes.matches.filter((item) => item.method === method && included(item.after ?? item.before ?? "")),
        (item) => {
          const next = item.after ? nodes.get(item.after) : undefined;
          const before = [name(item.previous?.name), anchor(item.previous?.source)].filter(Boolean).join(" · ");
          const after = [name(next?.qualifiedName), anchor(next?.source)].filter(Boolean).join(" · ");
          return [before, after].filter(Boolean).join(" → ") || "Definition location unavailable";
        },
      );
    }
    section(
      "Uncertain matches",
      (changes.ambiguities ?? []).filter(
        (group) => !selection || [...group.before, ...group.after].some((id) => included(id)),
      ),
      (group) =>
        `${group.before.length} baseline and ${group.after.length} target definitions · ${
          group.after
            .map((id) => name(nodes.get(id)?.qualifiedName))
            .filter(Boolean)
            .slice(0, 8)
            .join(", ") || "identity unavailable"
        }`,
    );
  } else
    section(
      "Measured findings",
      scoped(health.findings.filter((item) => item.priority !== "candidate" && !item.accepted)),
      renderFinding,
    );
  section(
    "Review candidates",
    scoped(
      changes?.candidates ?? health.findings.filter((item) => item.priority === "candidate" && !item.accepted),
    ),
    renderFinding,
  );
  section(
    "Accepted findings",
    scoped(changes?.accepted ?? health.findings.filter((item) => item.accepted)),
    renderFinding,
  );

  const subject = selected?.id ?? point.snapshot.rootId;
  const measures = metrics.flatMap((metric) => {
    const value = health.values[subject]?.[metric];
    const observation = health.observations?.[subject]?.[metric];
    if (value === undefined || metric === "findings") return [];
    const old = changes?.before?.[subject]?.[metric];
    const delta = changes?.deltas[subject]?.[metric];
    return [
      `${metricNames[metric]} · ${old !== undefined && delta !== undefined ? `${number(old)} → ` : ""}${number(value)}${delta !== undefined ? ` (${delta > 0 ? "+" : ""}${number(delta)})` : ""}${observation?.status && observation.status !== "complete" ? ` · ${statusLabels[observation.status]}` : ""}`,
    ];
  });
  if (!selectedMatch) section("Measurements", measures, (entry) => entry);
  const unavailable: string[] = [];
  if (!graphComplete(point)) unavailable.push("The import and reference graph is incomplete.");
  const outcomes = point.snapshot.issues
    .map((issue) => safePath(issue.path ?? ""))
    .filter((path): path is string => !!path);
  unavailable.push(
    ...[...new Set(outcomes)].sort().map((path) => `Input or analysis evidence unavailable at ${path}.`),
  );
  if (point.snapshot.issues.length && !outcomes.length)
    unavailable.push(`${point.snapshot.issues.length} input or analysis issues affect this point.`);
  if (health.observations?.[subject]?.coverage?.status === "unknown")
    unavailable.push("No mapped line coverage for this scope.");
  if (health.gaps.length) unavailable.push(`${health.gaps.length} recorded quality evidence gaps.`);
  if (changes?.gaps.length)
    unavailable.push(`${changes.gaps.length} recorded comparison notices or evidence gaps.`);
  section("Evidence gaps", [...new Set(unavailable)], (entry) => entry);
  if (selection)
    lines.push("", "Finding and measurement sections are scoped to the selected definition and its descendants.");
  return `${lines.join("\n")}\n`;
}
