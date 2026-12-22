import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force";
import type { Relationship, TreeNode } from "../../../../contract/protocol";
import type { relationships } from "./relationships";

type Graph = ReturnType<typeof relationships>;
type Filter = Relationship["kind"] | "all";
type Point = { id: string; x: number; y: number; radius: number };
type Arc = { source: Point; target: Point; kinds: Set<string>; count: number };
export interface NetworkState {
  modules: boolean;
  depth: number;
  positions?: Map<string, { x: number; y: number }>;
  camera?: { key: string; x: number; y: number; width: number; height: number };
}

// Bound SVG and simulation work even when the scanner returns thousands of references.
const MAX_NODES = 100;
const MAX_LINKS = 400;

export function networkData(graph: Graph, selected: TreeNode, filter: Filter, state: NetworkState) {
  const project = (id: string) => (state.modules ? graph.module(id)?.id : id);
  const center = selected.kind === "folder" ? undefined : project(selected.id);
  const adjacent = new Map<string, Set<string>>();
  function connect(a: string, b: string) {
    let others = adjacent.get(a);
    if (!others) adjacent.set(a, (others = new Set()));
    others.add(b);
  }
  const pairs = new Map<string, Map<string, Relationship[]>>();
  for (const edge of graph.resolved) {
    if (filter !== "all" && edge.kind !== filter) continue;
    const a = project(edge.source);
    const b = project(edge.target);
    if (!a || !b || (state.modules && a === b && (edge.source !== a || edge.target !== a))) continue;
    connect(a, b);
    connect(b, a);
    let targets = pairs.get(a);
    if (!targets) pairs.set(a, (targets = new Map()));
    const records = targets.get(b);
    if (records) records.push(edge);
    else targets.set(b, [edge]);
  }

  const distance = new Map<string, number>();
  if (center && adjacent.has(center)) {
    distance.set(center, 0);
    for (const [id, depth] of distance) {
      if (depth >= (state.depth || 1)) continue;
      for (const other of adjacent.get(id)!) if (!distance.has(other)) distance.set(other, depth + 1);
    }
  }
  const ids = [...(state.depth ? distance : adjacent).keys()];
  const rank = (id: string) => distance.get(id) ?? 3;
  ids.sort(
    (a, b) =>
      (ids.length > MAX_NODES ? rank(a) - rank(b) : 0) ||
      adjacent.get(b)!.size - adjacent.get(a)!.size ||
      a.localeCompare(b),
  );
  const points = new Map<string, Point>();
  // Keep at least one counterpart for each sampled hub, even for disconnected pairs.
  const sample = new Set<string>();
  for (const id of ids) {
    if (sample.size >= MAX_NODES) break;
    if (sample.has(id)) continue;
    const neighbors = adjacent.get(id)!;
    if (ids.length > MAX_NODES && ![...neighbors].some((other) => sample.has(other))) {
      const other = neighbors.values().next().value!;
      if (sample.size === MAX_NODES - 1 && other !== id) continue;
      sample.add(other);
    }
    sample.add(id);
  }
  for (const id of sample) {
    points.set(id, { id, x: NaN, y: NaN, radius: 6 + Math.min(12, Math.sqrt(adjacent.get(id)!.size) * 2) });
  }
  const arcs: Arc[] = [];
  for (const [id, source] of points) {
    for (const [other, records] of pairs.get(id) ?? []) {
      const target = points.get(other);
      if (target)
        arcs.push({ source, target, kinds: new Set(records.map((e) => e.kind)), count: records.length });
    }
  }
  if (arcs.length > MAX_LINKS) {
    const near = (arc: Arc) => Math.min(rank(arc.source.id), rank(arc.target.id));
    arcs.sort((a, b) => near(a) - near(b) || b.count - a.count);
  }
  return {
    center,
    points: [...points.values()],
    arcs: arcs.slice(0, MAX_LINKS),
    total: ids.length,
    clipped: arcs.length > MAX_LINKS,
  };
}

export function drawNetwork(
  body: HTMLElement,
  graph: Graph,
  selected: TreeNode,
  filter: Filter,
  state: NetworkState,
  select: (node: TreeNode) => void,
  redraw: () => void,
) {
  const doc = body.ownerDocument;
  if (selected.kind === "folder") state.depth = 0;
  const { center, points, arcs, total, clipped } = networkData(graph, selected, filter, state);
  const controls = doc.createElement("div");
  controls.className = "network-controls";
  body.append(controls);
  function button(label: string, action: () => void, pressed?: boolean, title = label) {
    const el = doc.createElement("button");
    el.type = "button";
    el.className = "relationship-filter";
    el.textContent = label;
    el.title = title;
    el.setAttribute("aria-label", title);
    if (pressed !== undefined) el.setAttribute("aria-pressed", String(pressed));
    el.onclick = action;
    controls.append(el);
    return el;
  }
  for (const modules of [true, false]) {
    button(
      modules ? "Modules" : "Definitions",
      () => {
        state.modules = modules;
        state.depth = 0;
        redraw();
        body.querySelector<HTMLButtonElement>('.network-controls [aria-pressed="true"]')?.focus();
      },
      state.modules === modules,
    );
  }
  for (const [depth, label] of ["Project", "1 hop", "2 hops"].entries()) {
    button(
      label,
      () => {
        state.depth = depth;
        redraw();
        body.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)?.focus();
      },
      state.depth === depth,
    ).disabled = depth > 0 && !center;
  }
  const summary = doc.createElement("div");
  summary.className = "network-summary";
  summary.dataset.relationshipFocus = "";
  summary.tabIndex = -1;
  body.append(summary);
  if (!points.length) {
    summary.textContent = state.depth
      ? "No matching links here. Choose Project to see all connections."
      : state.modules
        ? "No matching module links. Try Definitions for links within modules."
        : "No matching definition links.";
    return;
  }

  summary.classList.add("has-network");
  forceSimulation(points)
    .stop()
    .force("links", forceLink<Point, Arc>(arcs).distance(136))
    .force("charge", forceManyBody().strength(-640))
    .force("x", forceX().strength(0.06))
    .force("y", forceY().strength(0.14))
    .force("spacing", forceCollide(57).iterations(2))
    .tick(100);

  function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}) {
    const el = doc.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
    return el;
  }
  const canvas = svg("svg", { class: "network", "aria-label": "Dependency diagram", tabindex: 0 });
  body.append(canvas);
  const legend = doc.createElement("div");
  legend.className = "network-legend";
  for (const [name, label] of [
    ["incoming", "Referenced by"],
    ["outgoing", "Depends on"],
  ]) {
    const item = doc.createElement("span");
    item.className = "relationship-" + name;
    item.textContent = label;
    legend.append(item);
  }
  legend.append(
    "Larger nodes have more neighbors. Drag nodes to rearrange · Drag background to pan · Scroll to zoom",
  );
  body.append(legend);
  const marker = svg("marker", {
    id: "dependency-arrow",
    viewBox: "0 0 8 8",
    refX: 8,
    refY: 4,
    markerWidth: 7,
    markerHeight: 7,
    orient: "auto-start-reverse",
    markerUnits: "userSpaceOnUse",
  });
  marker.append(svg("path", { d: "M0 0 L8 4 L0 8Z", fill: "var(--muted)" }));
  canvas.append(marker);
  const key = JSON.stringify([filter, state.modules, state.depth, points.map((p) => p.id)]);
  if (state.camera?.key !== key) state.positions = undefined;
  const positions = (state.positions ??= new Map());
  for (const point of points) Object.assign(point, positions.get(point.id));
  function bounds() {
    const left = Math.min(...points.map((p) => p.x)) - 80;
    const top = Math.min(...points.map((p) => p.y)) - 60;
    const width = Math.max(...points.map((p) => p.x)) + 80 - left;
    const height = Math.max(...points.map((p) => p.y)) + 60 - top;

    return {
      key,
      x: left + width / 2,
      y: top + height / 2,
      width: Math.max(430, width),
      height: Math.max(280, height),
    };
  }
  let fit = bounds();
  const camera = (state.camera = state.camera?.key === key ? state.camera : { ...fit });
  function update() {
    canvas.setAttribute(
      "viewBox",
      [camera.x - camera.width / 2, camera.y - camera.height / 2, camera.width, camera.height].join(" "),
    );
  }
  function reveal(point: Point) {
    if (Math.abs(point.x - camera.x) > camera.width / 2 || Math.abs(point.y - camera.y) > camera.height / 2) {
      camera.x = point.x;
      camera.y = point.y;
      update();
    }
  }
  const current = points.find((p) => p.id === center);
  if (current) reveal(current);
  canvas.onkeydown = (event) => {
    const step = camera.width / 10;
    switch (event.key) {
      case "ArrowLeft":
        camera.x -= step;
        break;
      case "ArrowRight":
        camera.x += step;
        break;
      case "ArrowUp":
        camera.y -= step;
        break;
      case "ArrowDown":
        camera.y += step;
        break;
      default:
        return;
    }
    event.preventDefault();
    update();
  };
  function zoom(factor: number, x = camera.x, y = camera.y) {
    factor = Math.max(100 / camera.width, Math.min((fit.width * 2) / camera.width, factor));
    camera.x += (x - camera.x) * (1 - factor);
    camera.y += (y - camera.y) * (1 - factor);
    camera.width *= factor;
    camera.height *= factor;
    update();
  }
  button("−", () => zoom(1.25), undefined, "Zoom out");
  button("+", () => zoom(0.8), undefined, "Zoom in");
  button("Fit", () => {
    Object.assign(camera, fit);
    update();
  });
  const reset = button("Reset layout", () => {
    state.positions = undefined;
    state.camera = undefined;
    redraw();
  });
  reset.disabled = !positions.size;
  update();
  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const cursor = new DOMPoint(event.clientX, event.clientY).matrixTransform(
        canvas.getScreenCTM()!.inverse(),
      );
      zoom(event.deltaY > 0 ? 1.15 : 1 / 1.15, cursor.x, cursor.y);
    },
    { passive: false },
  );
  canvas.onpointerdown = (event) => {
    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest(".network-node")) return;
    canvas.setPointerCapture(event.pointerId);
    const scale = canvas.getScreenCTM()!.a;
    const { x, y } = camera;
    canvas.onpointermove = (move) => {
      camera.x = x - (move.clientX - event.clientX) / scale;
      camera.y = y - (move.clientY - event.clientY) / scale;
      update();
    };
    canvas.onlostpointercapture = () => {
      canvas.onpointermove = null;
    };
  };

  function edgePath({ source: a, target: b }: Arc) {
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const end = (p: Point, theta: number) =>
      [p.x + Math.cos(theta) * (p.radius + 2), p.y + Math.sin(theta) * (p.radius + 2)].join(" ");
    return a === b
      ? `M${end(a, -2.4)} c-36 -44 54 -44 ${(a.radius + 2) * 1.48} 0`
      : `M${end(a, angle - 0.16)} Q${(a.x + b.x) / 2 + (b.y - a.y) * 0.08} ${(a.y + b.y) / 2 - (b.x - a.x) * 0.08} ${end(b, angle + Math.PI + 0.16)}`;
  }
  const edges = arcs.map((arc) => {
    const { source: a, target: b, kinds, count } = arc;
    const path = svg("path", {
      d: edgePath(arc),
      class: "network-edge",
      "marker-end": "url(#dependency-arrow)",
      "stroke-width": Math.min(4, 1 + Math.log2(count)),
    });
    const title = svg("title");
    title.textContent = `${graph.nodes.get(a.id)!.qualifiedName} → ${graph.nodes.get(b.id)!.qualifiedName} · ${[...kinds].join(", ")} (${count})`;
    path.append(title);
    canvas.append(path);
    return path;
  });
  const nodes = points.map((p) => {
    const node = graph.nodes.get(p.id)!;
    const group = svg("g", {
      class: "network-node",
      role: "button",
      tabindex: 0,
      "aria-label": node.qualifiedName,
      "aria-pressed": String(p.id === center),
      transform: `translate(${p.x},${p.y})`,
    });
    const title = svg("title");
    title.textContent = node.qualifiedName;
    const label = svg("text", { y: p.radius + 16, "text-anchor": "middle" });
    label.textContent = node.name.length > 15 ? node.name.slice(0, 14) + "…" : node.name;
    group.append(title, svg("circle", { r: p.radius }), label);
    let dragged = false;
    group.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      dragged = false;
      group.setPointerCapture(event.pointerId);
      const { x, y } = p;
      const scale = canvas.getScreenCTM()!.a;
      group.onpointermove = (move) => {
        if (move.pointerId !== event.pointerId) return;
        const dx = move.clientX - event.clientX;
        const dy = move.clientY - event.clientY;
        if (!dragged && Math.hypot(dx, dy) < 4) return;
        dragged = true;
        p.x = x + dx / scale;
        p.y = y + dy / scale;
        group.setAttribute("transform", `translate(${p.x},${p.y})`);
        arcs.forEach((arc, i) => {
          if (arc.source === p || arc.target === p) edges[i].setAttribute("d", edgePath(arc));
        });
        positions.set(p.id, { x: p.x, y: p.y });
        reset.disabled = false;
      };
      group.onlostpointercapture = () => {
        group.onpointermove = null;
        if (dragged) fit = bounds();
      };
    };
    group.onclick = (event) => {
      if (!dragged || event.detail === 0) select(node);
    };
    group.onkeydown = (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        select(node);
      }
    };
    group.onmouseenter = () => highlight(p.id);
    group.onfocus = () => {
      reveal(p);
      highlight(p.id);
    };
    group.onmouseleave = group.onblur = () => highlight(center);
    canvas.append(group);
    return group;
  });
  function highlight(id?: string) {
    const visible = new Set<string>();
    let incoming = 0,
      outgoing = 0;
    arcs.forEach(({ source, target }, i) => {
      const from = id === source.id,
        to = id === target.id;
      if (from) outgoing++;
      if (to) incoming++;
      if (from || to) {
        visible.add(source.id);
        visible.add(target.id);
      }
      edges[i].classList.toggle("from", from);
      edges[i].classList.toggle("to", to);
    });
    canvas.classList.toggle("highlight", visible.size > 0);
    nodes.forEach((node, i) => node.classList.toggle("near", visible.has(points[i].id)));
    summary.textContent =
      `${points.length}${total > points.length ? " of " + total : ""} nodes · ${arcs.length} links${clipped ? " (limited)" : ""}` +
      (id && visible.size
        ? ` · ${graph.nodes.get(id)!.qualifiedName} · ${incoming} in · ${outgoing} out`
        : id && selected.kind !== "folder" && selected.id !== graph.root.id
          ? " · Selection has no matching links"
          : "");
  }
  highlight(center);
}
