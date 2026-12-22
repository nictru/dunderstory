import type { Relationship, TreeNode } from "../../../../contract/protocol";
import { drawCallTree, type CallDirection } from "./callTree";
import { drawNetwork, type NetworkState } from "./network";
import type { NodeIndex } from "./layout";

type Kind = Relationship["kind"];
type Filter = Kind | "all";
type Direction = "incoming" | "outgoing";

export interface Link {
  id: string;
  kinds: Kind[];
  count: number;
}

interface Neighbors {
  incoming: Link[];
  outgoing: Link[];
}

const KIND_LABELS: Record<Kind, string> = {
  import: "Import",
  inherit: "Inheritance",
  call: "Call",
  type: "Type",
  use: "Use",
};
const FILTER_LABELS: Record<Filter, string> = {
  all: "All",
  import: "Imports",
  inherit: "Inheritance",
  call: "Calls",
  type: "Types",
  use: "Uses",
};
const RELATION_KINDS = Object.keys(KIND_LABELS) as Kind[];
const FILTERS: Filter[] = ["all", ...RELATION_KINDS];
const NO_NEIGHBORS: Neighbors = { incoming: [], outgoing: [] };
const PAGE_SIZE = 5;
const CYCLE_MEMBER_PAGE_SIZE = 12;

function isModule(node: TreeNode): boolean {
  return node.kind === "module" || node.kind === "package";
}

function importCycles(imports: Map<string, Set<string>>): string[][] {
  const reverse = new Map<string, string[]>();
  for (const [source, targets] of imports) {
    for (const target of targets) {
      const sources = reverse.get(target);
      if (sources) sources.push(source);
      else reverse.set(target, [source]);
    }
  }

  const ordered: string[] = [];
  const visited = new Set<string>();
  for (const start of imports.keys()) {
    if (visited.has(start)) continue;
    visited.add(start);
    const path = [{ id: start, targets: imports.get(start)!.values() }];
    while (path.length) {
      const top = path[path.length - 1];
      const next = top.targets.next();
      if (next.done) {
        ordered.push(top.id);
        path.pop();
      } else if (!visited.has(next.value)) {
        visited.add(next.value);
        const targets = imports.get(next.value);
        if (targets) path.push({ id: next.value, targets: targets.values() });
        else ordered.push(next.value);
      }
    }
  }

  visited.clear();
  const cycles: string[][] = [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const start = ordered[i];
    if (visited.has(start)) continue;
    visited.add(start);
    const group: string[] = [];
    const pending = [start];
    while (pending.length) {
      const id = pending.pop()!;
      group.push(id);
      for (const source of reverse.get(id) ?? []) {
        if (visited.has(source)) continue;
        pending.push(source);
        visited.add(source);
      }
    }
    if (group.length > 1 || imports.get(start)?.has(start)) cycles.push(group.sort());
  }
  return cycles.sort((a, b) => a[0].localeCompare(b[0]));
}

export function relationships(index: NodeIndex, edges: Relationship[], publicOnly: boolean) {
  const { root, nodes, children, publicIds } = index;
  const modules = new Map<string, string>();
  const classes = new Map<string, string>();
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    const parentModule = node.parentId === null ? undefined : modules.get(node.parentId);
    const parentClass = node.parentId === null ? undefined : classes.get(node.parentId);
    if (isModule(node)) modules.set(node.id, node.id);
    else if (parentModule) modules.set(node.id, parentModule);
    if (node.kind === "class") classes.set(node.id, node.id);
    else if (parentClass) classes.set(node.id, parentClass);
    for (const child of children.get(node.id) ?? []) pending.push(child);
  }

  type LinkEvidence = { kinds: Set<Kind>; count: number };
  type LinkIndex = Map<string, Map<string, LinkEvidence>>;
  const incoming: LinkIndex = new Map();
  const outgoing: LinkIndex = new Map();
  const imports = new Map<string, Set<string>>();
  const resolved: Relationship[] = [];
  const seen = new Set<string>();
  const references = new Map<string, Set<Relationship>>();

  function add(to: LinkIndex, from: string, other: string, edge: Relationship) {
    const { kind } = edge;
    let records = references.get(from);
    if (!records) references.set(from, (records = new Set()));
    records.add(edge);
    let neighbors = to.get(from);
    if (!neighbors) to.set(from, (neighbors = new Map()));
    const evidence = neighbors.get(other);
    if (evidence) {
      evidence.kinds.add(kind);
      evidence.count++;
    } else {
      neighbors.set(other, { kinds: new Set([kind]), count: 1 });
    }
  }

  for (const edge of edges) {
    const { source, target, kind } = edge;
    const sourceNode = nodes.get(source);
    const targetNode = nodes.get(target);
    if (!sourceNode || !targetNode || (publicOnly && (!publicIds.has(source) || !publicIds.has(target))))
      continue;
    const key = JSON.stringify([source, target, kind, edge.line]);
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(edge);

    const sourceClass = classes.get(source);
    const targetClass = classes.get(target);
    const sourceModule = modules.get(source);
    const targetModule = modules.get(target);
    if (!isModule(sourceNode) && sourceNode.kind !== "class") add(outgoing, source, target, edge);
    if (!isModule(targetNode) && targetNode.kind !== "class") add(incoming, target, source, edge);

    if (sourceClass && (sourceClass !== targetClass || (source === target && source === sourceClass))) {
      add(outgoing, sourceClass, targetClass ?? target, edge);
    }
    if (targetClass && (targetClass !== sourceClass || (source === target && target === targetClass))) {
      add(incoming, targetClass, sourceClass ?? source, edge);
    }

    if (
      sourceModule &&
      targetModule &&
      (sourceModule !== targetModule || (source === target && source === sourceModule))
    ) {
      add(outgoing, sourceModule, targetModule, edge);
      add(incoming, targetModule, sourceModule, edge);
      if (kind === "import" && !edge.importContext) {
        const targets = imports.get(sourceModule);
        if (targets) targets.add(targetModule);
        else imports.set(sourceModule, new Set([targetModule]));
      }
    }
  }

  const cache = new Map<string, Neighbors>();
  function links(index: LinkIndex, id: string): Link[] {
    return [...(index.get(id) ?? [])]
      .map(([id, evidence]) => ({
        id,
        kinds: RELATION_KINDS.filter((kind) => evidence.kinds.has(kind)),
        count: evidence.count,
      }))
      .sort(
        (a, b) =>
          b.count - a.count || nodes.get(a.id)!.qualifiedName.localeCompare(nodes.get(b.id)!.qualifiedName),
      );
  }

  return {
    root,
    nodes,
    children,
    resolved,
    visible: (id: string) => !publicOnly || publicIds.has(id),
    cycles: importCycles(imports),
    references(id: string, filter: Filter = "all"): Relationship[] {
      return [...(references.get(id) ?? [])].filter((edge) => filter === "all" || edge.kind === filter);
    },
    module(id: string): TreeNode | undefined {
      const moduleId = modules.get(id);
      return moduleId === undefined ? undefined : nodes.get(moduleId);
    },
    neighbors(id: string): Neighbors {
      if (!incoming.has(id) && !outgoing.has(id)) return NO_NEIGHBORS;
      let entry = cache.get(id);
      if (!entry) {
        entry = { incoming: links(incoming, id), outgoing: links(outgoing, id) };
        cache.set(id, entry);
      }
      return entry;
    },
  };
}

type Graph = ReturnType<typeof relationships>;

type View = {
  root: string;
  kind: Filter;
  rootDetail?: boolean;
  calls?: CallDirection;
  network?: NetworkState;
};
const views = new WeakMap<HTMLElement, View>();

export function graphFilter(container: HTMLElement): Filter {
  const view = views.get(container);
  return view?.calls ? "call" : (view?.kind ?? "all");
}

export function renderGraph(
  container: HTMLElement,
  graph: Graph,
  selected: TreeNode,
  select: (node: TreeNode) => void,
  filterChanged?: () => void,
  open?: (node: TreeNode, line: number) => void,
): void {
  const doc = container.ownerDocument;
  const restoreFocus = container.contains(doc.activeElement);
  const previous = views.get(container);
  const state: View = previous?.root === graph.root.id ? previous : { root: graph.root.id, kind: "all" };
  if (selected.id !== graph.root.id) state.rootDetail = undefined;
  views.set(container, state);
  container.classList.add("relationships");

  function make<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function button(text: string, className: string): HTMLButtonElement {
    const control = make("button", className, text);
    control.type = "button";
    return control;
  }

  function activate(control: HTMLButtonElement, node: TreeNode, description?: string) {
    control.dataset.nodeId = node.id;
    control.title = description ? `${node.qualifiedName} · ${description}` : node.qualifiedName;
    control.setAttribute(
      "aria-label",
      description ? `${node.qualifiedName}, ${description}` : node.qualifiedName,
    );
    control.addEventListener("click", () => {
      if (node.id === graph.root.id && isModule(node)) state.rootDetail = true;
      if (node.id === selected.id) {
        draw();
        body.querySelector<HTMLElement>("[data-relationship-focus]")?.focus({ preventScroll: true });
      }
      select(node);
    });
  }

  function nodeIcon(node: TreeNode) {
    const icon = make("span", `icon icon-${node.kind} kind-${node.kind}`);
    icon.setAttribute("aria-hidden", "true");
    return icon;
  }

  function labels(link: Link): string {
    return state.kind === "all"
      ? link.kinds.map((kind) => KIND_LABELS[kind]).join(" · ")
      : KIND_LABELS[state.kind];
  }

  function matches(link: Link) {
    return state.kind === "all" || link.kinds.includes(state.kind);
  }

  function nodeButton(node: TreeNode, detail: string, className: string) {
    const control = button("", `${className} kind-${node.kind}`);
    const names = make("span", "relationship-names");
    const parent = node.kind === "method" && node.parentId ? graph.nodes.get(node.parentId) : undefined;
    names.append(make("span", "relationship-name", parent ? `${parent.name}.${node.name}` : node.name));
    names.append(make("span", "relationship-detail", detail));
    control.append(nodeIcon(node), names);
    activate(control, node, detail);
    return control;
  }

  const toolbar = make("div", "relationship-toolbar");
  const filterBar = make("div", "relationship-filters");
  filterBar.setAttribute("role", "group");
  filterBar.setAttribute("aria-label", "Relationship kind");
  const body = make("div", "relationship-body");
  const mode = button("", "relationship-mode");
  const filterControls = new Map<Filter, HTMLButtonElement>();
  const limit = { incoming: PAGE_SIZE, outgoing: PAGE_SIZE, modules: PAGE_SIZE, cycles: PAGE_SIZE };
  const memberLimits = new Map<string, number>();
  for (const kind of FILTERS) {
    const control = button(FILTER_LABELS[kind], "relationship-filter");
    control.dataset.relationshipKind = kind;
    control.addEventListener("click", () => {
      if (kind === state.kind) return;
      state.kind = kind;
      for (const [filter, button] of filterControls)
        button.setAttribute("aria-pressed", String(filter === kind));
      limit.incoming = limit.outgoing = limit.modules = limit.cycles = PAGE_SIZE;
      draw();
      filterChanged?.();
      container.scrollTop = 0;
    });
    filterControls.set(kind, control);
    filterBar.append(control);
  }
  const raw = graph.neighbors(selected.id);
  const onRoot = selected.id === graph.root.id;
  const hasLinks = raw.incoming.length > 0 || raw.outgoing.length > 0;
  function isOverview() {
    if (selected.kind === "folder") return true;
    if (onRoot) return !hasLinks || !(state.rootDetail ?? !graph.children.has(selected.id));
    return selected.kind === "package" && !hasLinks;
  }

  mode.addEventListener("click", () => {
    if (!onRoot) {
      state.rootDetail = false;
      select(graph.root);
    } else {
      state.rootDetail = isOverview();
      draw();
      container.scrollTop = 0;
    }
  });
  const callTree = button("Call tree", "relationship-filter relationship-call-tree");
  callTree.onclick = () => {
    state.calls = state.calls ? undefined : "Calls";
    state.network = undefined;
    draw();
    filterChanged?.();
    container.scrollTop = 0;
  };
  const diagram = button("Diagram", "relationship-filter relationship-diagram");
  diagram.addEventListener("click", () => {
    const leavingCalls = !!state.calls;
    state.calls = undefined;
    state.network = state.network
      ? undefined
      : {
          modules: isOverview()
            ? graph.resolved.some(
                (edge) =>
                  (state.kind === "all" || edge.kind === state.kind) &&
                  graph.module(edge.source) !== graph.module(edge.target),
              )
            : isModule(selected) && hasLinks,
          depth: 0,
        };
    draw();
    if (leavingCalls) filterChanged?.();
    container.scrollTop = 0;
  });
  toolbar.append(filterBar, callTree, diagram, mode);

  function showMore(key: keyof typeof limit, total: number, name: string) {
    const remaining = total - limit[key];
    if (total <= PAGE_SIZE) return;
    const control = button(
      remaining > 0 ? `Show ${Math.min(remaining, PAGE_SIZE)} more` : "Show fewer",
      "relationship-more",
    );
    control.dataset.relationshipMore = key;
    control.setAttribute("aria-label", `${control.textContent} ${name}`);
    control.addEventListener("click", () => {
      const previous = limit[key];
      limit[key] = remaining > 0 ? previous + PAGE_SIZE : PAGE_SIZE;
      draw();
      const next =
        remaining > 0
          ? body.querySelectorAll<HTMLElement>(`[data-relationship-page="${key}"]`)[previous]
          : undefined;
      const focus = next ?? body.querySelector<HTMLElement>(`[data-relationship-more="${key}"]`);
      focus?.focus();
    });
    return control;
  }

  function lane(direction: Direction, links: Link[]) {
    const lane = make("section", `relationship-lane relationship-${direction}`);
    const label = direction === "incoming" ? "Referenced by" : "Depends on";
    lane.setAttribute(
      "aria-label",
      `${label}, ${links.length.toLocaleString()} ${links.length === 1 ? "link" : "links"}`,
    );
    if (!links.length) {
      lane.append(
        make(
          "p",
          "relationship-lane-empty",
          direction === "incoming" ? "No incoming links" : "No outgoing links",
        ),
      );
      return lane;
    }
    const list = make("ul", "relationship-links");
    for (const link of links.slice(0, limit[direction])) {
      const item = make("li", "relationship-link");
      const branch = make("span", "relationship-branch");
      branch.setAttribute("aria-hidden", "true");
      const control = nodeButton(graph.nodes.get(link.id)!, labels(link), "relationship-card");
      control.dataset.relationshipPage = direction;
      item.append(control, branch);
      list.append(item);
    }
    lane.append(list);
    return lane;
  }

  function laneHeading(direction: Direction, count: number) {
    const heading = make("div", `relationship-lane-heading relationship-heading-${direction}`);
    heading.setAttribute("aria-hidden", "true");
    heading.append(
      make("span", "relationship-direction"),
      make("span", undefined, direction === "incoming" ? "Referenced by" : "Depends on"),
    );
    heading.append(make("span", "relationship-lane-count", count.toLocaleString()));
    return heading;
  }

  function cycleList(cycles: string[][]) {
    const section = make("section", "relationship-cycle-list");
    section.append(make("h3", "relationship-subtitle", "Import cycles"));
    if (!cycles.length) {
      section.append(make("p", "relationship-empty-copy", "No import cycles found."));
      return section;
    }
    const list = make("ul", "relationship-cycles");
    for (const group of cycles.slice(0, limit.cycles)) {
      const item = make("li", "relationship-cycle");
      const mark = make("span", "relationship-cycle-mark", "↻");
      mark.setAttribute("aria-hidden", "true");
      const contents = make("div", "relationship-cycle-contents");
      const count = group.length === 1 ? "Self-import" : `${group.length.toLocaleString()} modules`;
      contents.append(make("span", "relationship-cycle-size", count));
      const members = make("div", "relationship-cycle-members");
      const memberLimit = memberLimits.get(group[0]) ?? CYCLE_MEMBER_PAGE_SIZE;
      function appendMembers(ids: string[]) {
        for (const id of ids) {
          const node = graph.nodes.get(id)!;
          const control = button(node.name, "relationship-cycle-module");
          activate(control, node);
          if (id === group[0]) control.dataset.relationshipPage = "cycles";
          if (id === selected.id) control.setAttribute("aria-current", "true");
          members.append(control);
        }
      }
      appendMembers(group.slice(0, memberLimit));
      if (group.length > memberLimit) {
        const more = button("", "relationship-cycle-module");
        function updateLabel(remaining: number) {
          const count = Math.min(remaining, CYCLE_MEMBER_PAGE_SIZE);
          more.textContent = `Show ${count} more`;
          more.setAttribute(
            "aria-label",
            `Show ${count} more ${count === 1 ? "module" : "modules"} in this import cycle`,
          );
        }
        updateLabel(group.length - memberLimit);
        more.addEventListener("click", () => {
          const previous = memberLimits.get(group[0]) ?? CYCLE_MEMBER_PAGE_SIZE;
          const next = previous + CYCLE_MEMBER_PAGE_SIZE;
          more.remove();
          appendMembers(group.slice(previous, next));
          (members.children[previous] as HTMLElement | undefined)?.focus();
          memberLimits.set(group[0], next);
          if (next < group.length) {
            updateLabel(group.length - next);
            members.append(more);
          }
        });
        members.append(more);
      }
      contents.append(members);
      item.append(mark, contents);
      list.append(item);
    }
    section.append(list);
    const more = showMore("cycles", cycles.length, "import cycles");
    if (more) section.append(more);
    return section;
  }

  function drawOverview() {
    const modules: { node: TreeNode; incoming: number; outgoing: number }[] = [];
    const ids = new Set<string>();
    const stack = [selected];
    let total = 0;
    while (stack.length) {
      const node = stack.pop()!;
      if (isModule(node)) {
        ids.add(node.id);
        const links = graph.neighbors(node.id);
        const outgoing = links.outgoing.filter(matches).length;
        const incoming = links.incoming.filter(matches).length;
        if (incoming || outgoing) modules.push({ node, incoming, outgoing });
        total += outgoing;
      }
      for (const child of graph.children.get(node.id) ?? []) {
        if (child.kind === "folder" || isModule(child)) stack.push(child);
      }
    }
    const showCycles = state.kind === "all" || state.kind === "import";
    const cycles = showCycles ? graph.cycles.filter((group) => group.some((id) => ids.has(id))) : [];
    modules.sort(
      (a, b) =>
        b.incoming + b.outgoing - (a.incoming + a.outgoing) ||
        b.incoming - a.incoming ||
        a.node.qualifiedName.localeCompare(b.node.qualifiedName),
    );

    const panel = make("section", "relationship-overview");
    panel.setAttribute("aria-label", `Dependencies in ${selected.qualifiedName}`);
    const heading = make("h2", "relationship-overview-title", "Dependency overview");
    heading.dataset.relationshipFocus = "";
    heading.tabIndex = -1;
    const stats = make("dl", "relationship-stats");
    const counts: [string, number][] = [
      ["Modules and packages", ids.size],
      ["Outgoing links", total],
    ];
    if (showCycles) counts.push(["Import cycles", cycles.length]);
    for (const [label, value] of counts) {
      const stat = make("div", "relationship-stat");
      stat.append(make("dt", undefined, label), make("dd", undefined, value.toLocaleString()));
      stats.append(stat);
    }
    const columns = make("div", "relationship-overview-columns");
    const ranking = make("section", "relationship-ranking");
    ranking.append(make("h3", "relationship-subtitle", "Most connected modules"));
    if (modules.length) {
      const list = make("ul", "relationship-ranked-modules");
      for (const { node, incoming, outgoing } of modules.slice(0, limit.modules)) {
        const item = make("li");
        const detail = `${incoming.toLocaleString()} in · ${outgoing.toLocaleString()} out`;
        const control = nodeButton(node, detail, "relationship-ranked-module");
        control.dataset.relationshipPage = "modules";
        item.append(control);
        list.append(item);
      }
      ranking.append(list);
      const more = showMore("modules", modules.length, "modules");
      if (more) ranking.append(more);
    } else {
      ranking.append(
        make(
          "p",
          "relationship-empty-copy",
          state.kind === "all"
            ? "No links between modules were resolved here."
            : "No module links match this filter.",
        ),
      );
    }
    columns.append(ranking);
    if (showCycles) columns.append(cycleList(cycles));
    panel.append(heading, stats, columns);
    body.append(panel);
  }

  function drawTopology() {
    const links = { incoming: raw.incoming.filter(matches), outgoing: raw.outgoing.filter(matches) };
    const canvas = make("section", "relationship-canvas");
    canvas.setAttribute("aria-label", `Relationship graph for ${selected.qualifiedName}`);
    const center = make("div", `relationship-center kind-${selected.kind}`);
    center.tabIndex = -1;
    center.dataset.relationshipFocus = "";
    center.setAttribute("role", "group");
    center.setAttribute("aria-label", `Selected ${selected.kind}, ${selected.qualifiedName}`);
    center.title = selected.qualifiedName;
    const kind = make("div", "relationship-center-kind");
    kind.append(nodeIcon(selected), make("span", undefined, selected.kind));
    center.append(kind, make("h2", "relationship-center-name", selected.name));
    if (selected.qualifiedName !== selected.name)
      center.append(make("div", "relationship-center-path", selected.qualifiedName));
    canvas.append(
      laneHeading("incoming", links.incoming.length),
      laneHeading("outgoing", links.outgoing.length),
    );
    canvas.append(lane("incoming", links.incoming), center, lane("outgoing", links.outgoing));
    const incomingMore = showMore("incoming", links.incoming.length, "incoming links");
    const outgoingMore = showMore("outgoing", links.outgoing.length, "outgoing links");
    if (incomingMore) canvas.append(incomingMore);
    if (outgoingMore) canvas.append(outgoingMore);
    body.append(canvas);

    if (!links.incoming.length && !links.outgoing.length) {
      const empty = make("div", "relationship-empty-state");
      empty.append(
        make(
          "p",
          "relationship-empty-copy",
          state.kind === "all"
            ? "No internal relationships were resolved for this symbol."
            : "No links match this filter.",
        ),
      );
      const module = graph.module(selected.id);
      if (module && module.id !== selected.id) {
        const jump = button(`Explore ${module.name}`, "relationship-more relationship-module-jump");
        activate(jump, module, "explore containing module");
        empty.append(jump);
      }
      body.append(empty);
    }
    if (state.kind === "all" || state.kind === "import") {
      const cycle = graph.cycles.find((group) => group.includes(selected.id));
      if (cycle) body.append(cycleList([cycle]));
    }
  }

  function draw() {
    body.replaceChildren();
    const overview = isOverview();
    mode.hidden = onRoot && (selected.kind === "folder" || !hasLinks);
    mode.textContent =
      onRoot && overview ? (selected.kind === "package" ? "Package links" : "Module links") : "Overview";
    mode.title = onRoot && overview ? "Show direct links for the root" : "Show the repository overview";
    diagram.setAttribute("aria-pressed", String(!!state.network));
    callTree.setAttribute("aria-pressed", String(!!state.calls));
    filterBar.hidden = !!state.calls;
    if (state.calls) {
      mode.hidden = true;
      drawCallTree(
        body,
        graph,
        selected,
        state.calls,
        (direction) => {
          state.calls = direction;
          draw();
          body.querySelector<HTMLButtonElement>('.call-controls [aria-pressed="true"]')?.focus();
        },
        select,
        open,
      );
    } else if (state.network) {
      mode.hidden = true;
      drawNetwork(body, graph, selected, state.kind, state.network, select, draw);
    } else if (overview) drawOverview();
    else drawTopology();
    body.append(
      make(
        "p",
        "relationship-source-note",
        state.calls
          ? "Possible calls from saved Python files. Branches can be incomplete and do not show runtime execution order."
          : "Static relationships from saved Python files. Dynamic references may be missing.",
      ),
    );
  }

  for (const [kind, control] of filterControls)
    control.setAttribute("aria-pressed", String(kind === state.kind));
  draw();
  container.replaceChildren(toolbar, body);
  container.scrollTop = 0;
  if (restoreFocus)
    body.querySelector<HTMLElement>("[data-relationship-focus]")?.focus({ preventScroll: true });
}
