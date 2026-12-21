import type { Relationship, TreeNode } from "../../../../contract/protocol";
import type { VisibleTree } from "./layout";
import type { relationships } from "./relationships";

export const modes = ["Structure", "Relationships", "Complexity"] as const;
export type Mode = (typeof modes)[number] | "Architecture";
export const defaultLimit = 15;

export interface Summary {
  total: number;
  peak?: number;
  measured: number;
  unknown: number;
  suppressed: number;
  over: number;
}

export function band(score: number | undefined, limit: number) {
  return score === undefined ? "unknown" : score <= limit ? "within" : score <= limit * 2 ? "over" : "high";
}

export function summarize(tree: VisibleTree, limit: number) {
  const summaries = new Map<string, Summary>();
  // The visible tree is breadth-first. Accumulate children before their parent.
  for (const { data: node, children, value } of [...tree.subtrees.values()].reverse()) {
    const score = node.complexity?.score;
    const callable = node.kind === "function" || node.kind === "method";
    const summary: Summary = {
      total: value!,
      peak: score,
      measured: Number(score !== undefined),
      unknown: Number(callable && score === undefined && !node.complexitySuppression),
      suppressed: Number(!!node.complexitySuppression),
      over: Number(score !== undefined && score > limit),
    };
    for (const child of children ?? []) {
      const other = summaries.get(child.data.id)!;
      summary.measured += other.measured;
      summary.unknown += other.unknown;
      summary.suppressed += other.suppressed;
      summary.over += other.over;
      if (other.peak !== undefined) summary.peak = Math.max(summary.peak ?? 0, other.peak);
    }
    summaries.set(node.id, summary);
  }
  return summaries;
}

export function scoreLabel(summary: Summary, limit: number) {
  const { measured, over, unknown, suppressed } = summary;
  const counts = [];
  if (measured) counts.push(`${over} of ${measured} above ${limit}`);
  if (unknown) counts.push(`${unknown} unscored`);
  if (suppressed) counts.push(`${suppressed} suppressed`);
  return counts.join(" · ") || "No functions or methods";
}

const verbs: Record<Relationship["kind"], string> = {
  import: "imports",
  call: "calls",
  inherit: "inherits from",
  type: "references type",
  use: "uses",
};

export function renderInsights(
  body: HTMLElement,
  selected: TreeNode,
  tree: VisibleTree,
  filter: "all" | Relationship["kind"],
  graph: ReturnType<typeof relationships>,
  summary: Summary,
  mode: Mode,
  limit: number,
  switchMode: (mode: Mode) => void,
  select: (node: TreeNode) => void,
  open: ((node: TreeNode, line: number) => void) | undefined,
) {
  const doc = body.ownerDocument;
  function item(tag: "section" | "span" | "p" | "h3", css: string, text: string) {
    const el = doc.createElement(tag);
    el.className = css;
    el.textContent = text;
    return el;
  }
  function button(label: string, action: () => void) {
    const el = doc.createElement("button");
    el.type = "button";
    el.className = "insight-row";
    el.textContent = label;
    el.addEventListener("click", action);
    return el;
  }
  function section(title: string) {
    const el = item("section", "detail-section insights", "");
    el.append(item("h3", "", title));
    body.append(el);
    return el;
  }
  function pages<T>(group: HTMLElement, values: T[], render: (value: T) => HTMLElement) {
    let offset = 0;
    const more = button("Show more", () => append(true));
    function append(focus: boolean) {
      more.remove();
      const next = values.slice(offset, offset + 10).map(render);
      group.append(...next);
      offset += next.length;
      if (offset < values.length) group.append(more);
      if (focus) next[0]?.focus();
    }
    append(false);
  }

  const { incoming, outgoing } = graph.neighbors(selected.id);
  const { peak } = summary;
  const callable = selected.kind === "function" || selected.kind === "method";
  const rating = band(peak, limit);
  const score = selected.complexitySuppression
    ? "Suppressed"
    : peak === undefined
      ? "Unscored"
      : `${callable ? "" : "Peak "}${peak}`;
  if (mode === "Structure") {
    const shortcuts = item("section", "insights shortcuts", "");
    const topology = button("Relationships", () => switchMode("Relationships"));
    const counts = selected.kind === "folder" ? "Overview" : `${incoming.length} in · ${outgoing.length} out`;
    topology.append(item("span", "", counts));
    const complexity = button("Complexity", () => switchMode("Complexity"));
    const badge = item("span", "score-badge", score);
    badge.dataset.band = rating;
    complexity.append(badge);
    complexity.title = scoreLabel(summary, limit);
    shortcuts.append(topology, complexity);
    body.append(shortcuts);
    return;
  }

  if (mode === "Relationships") {
    const evidence = graph.references(selected.id, filter);
    if (!evidence.length) return;
    const group = section("Source references");
    const label = (node: TreeNode) =>
      node.kind === "method" ? graph.nodes.get(node.parentId!)!.name + "." + node.name : node.name;
    pages(group, evidence, (edge) => {
      const from = graph.nodes.get(edge.source)!;
      const to = graph.nodes.get(edge.target)!;
      const context = edge.importContext ? ` (${edge.importContext})` : "";
      const text = `${label(from)} ${verbs[edge.kind]} ${label(to)}${context}`;
      const row = button(text, () => open?.(from, edge.line));
      row.disabled = !open || !from.source;
      row.title = `${from.qualifiedName} ${verbs[edge.kind]} ${to.qualifiedName}${context} · ${from.source?.path}:${edge.line}`;
      row.append(item("span", "", `L${edge.line}`));
      return row;
    });
    return;
  }

  const group = section("Cognitive complexity");
  const status = item("p", "score-summary", "");
  const badge = item("span", "score-badge", score);
  badge.dataset.band = rating;
  status.append(
    badge,
    selected.complexitySuppression
      ? "Explicit Complexipy ignore directive"
      : callable
        ? peak === undefined
          ? "No matching score"
          : peak > limit
            ? `Above limit by ${peak - limit}`
            : `Within limit of ${limit}`
        : scoreLabel(summary, limit),
  );
  group.append(
    status,
    item(
      "p",
      "score-help",
      callable
        ? "Complexipy scores control flow and nesting. Higher scores suggest harder-to-follow code."
        : summary.measured
          ? `Total score ${summary.total}. Box area reflects the sum of visible scores. Color shows the highest score.`
          : "No visible functions or methods have a score. Gray boxes mark unscored code.",
    ),
  );
  if (callable) {
    const lines = selected.complexity?.lines ?? [];
    if (!lines.length) return;
    const details = section("Points by line");
    pages(
      details,
      [...lines].sort((a, b) => b.points - a.points || a.line - b.line),
      ({ line, points }) => {
        const row = button(`Line ${line}`, () => open?.(selected, line));
        row.disabled = !open;
        row.append(item("span", "", `+${points}`));
        return row;
      },
    );
    return;
  }
  if (!summary.measured) return;
  const ranking = tree.subtrees
    .get(selected.id)!
    .descendants()
    .map((node) => node.data)
    .filter((node) => node.complexity)
    .sort(
      (a, b) => b.complexity!.score - a.complexity!.score || a.qualifiedName.localeCompare(b.qualifiedName),
    );
  const list = section("Highest scores");
  pages(list, ranking, (node) => {
    const row = button("", () => select(node));
    const label = item("span", "ranked-label", node.name);
    const owner = node.qualifiedName.slice(0, -(node.name.length + 1));
    label.append(
      item(
        "span",
        "ranked-owner",
        owner.startsWith(selected.qualifiedName + ".")
          ? owner.slice(selected.qualifiedName.length + 1)
          : owner,
      ),
    );
    row.append(label);
    row.classList.add("ranked-symbol");
    row.title = node.qualifiedName;
    const badge = item("span", "score-badge", String(node.complexity!.score));
    badge.dataset.band = band(node.complexity!.score, limit);
    row.append(badge);
    return row;
  });
}
