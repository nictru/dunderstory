import type { Relationship, TreeNode } from "../../../../contract/protocol";
import type { relationships } from "./relationships";

type Graph = ReturnType<typeof relationships>;
export type CallDirection = "Calls" | "Called by";

// Work from leaves back to callers. A node left waiting for a callee
// reaches a cycle, so its static call graph has no finite maximum depth.
export function callDepths(edges: Relationship[]) {
  const callers = new Map<string, string[]>();
  const remaining = new Map<string, number>();
  for (const { source, target, kind } of edges) {
    if (kind !== "call") continue;
    const parents = callers.get(target);
    if (parents) parents.push(source);
    else callers.set(target, [source]);
    remaining.set(source, (remaining.get(source) ?? 0) + 1);
  }
  const ready = [...callers.keys()].filter((id) => !remaining.has(id));
  const depths = new Map<string, number>();
  while (ready.length) {
    const id = ready.pop()!;
    const depth = depths.get(id) ?? 1;
    for (const parent of callers.get(id) ?? []) {
      depths.set(parent, Math.max(depths.get(parent) ?? 1, depth + 1));
      const left = remaining.get(parent)! - 1;
      remaining.set(parent, left);
      if (!left) ready.push(parent);
    }
  }
  return (id: string) => (remaining.get(id) ? Infinity : (depths.get(id) ?? 1));
}

export function drawCallTree(
  body: HTMLElement,
  graph: Graph,
  selected: TreeNode,
  direction: CallDirection,
  changeDirection: (direction: CallDirection) => void,
  select: (node: TreeNode) => void,
  open?: (node: TreeNode, line: number) => void,
) {
  const doc = body.ownerDocument;
  const reverse = direction === "Called by";
  const depth = callDepths(graph.resolved);
  const calls = new Map<string, Relationship[]>();
  for (const edge of graph.resolved) {
    if (edge.kind !== "call") continue;
    const id = reverse ? edge.target : edge.source;
    const list = calls.get(id);
    if (list) list.push(edge);
    else calls.set(id, [edge]);
  }

  function button(label: string, style: string, action: () => void) {
    const el = doc.createElement("button");
    el.type = "button";
    el.className = style;
    el.textContent = label;
    el.onclick = action;
    return el;
  }
  function depthBadge(node: TreeNode) {
    const badge = doc.createElement("span");
    const frames = depth(node.id);
    badge.className = "call-depth";
    if (frames === Infinity) {
      badge.classList.add("call-depth-cycle");
      badge.textContent = "↻ Recursion";
      badge.title = "A call path reaches recursion. The static graph has no finite depth bound.";
    } else {
      badge.textContent = frames === 1 ? "1 frame" : frames + " frames";
      badge.title = "Longest resolved internal call path starting here, including this definition.";
    }
    return badge;
  }
  const controls = doc.createElement("div");
  controls.className = "call-controls";
  for (const name of ["Calls", "Called by"] as const) {
    const control = button(name, "relationship-filter", () => {
      if (name !== direction) changeDirection(name);
    });
    control.setAttribute("aria-pressed", String(name === direction));
    controls.append(control);
  }
  const heading = doc.createElement("h2");
  heading.className = "relationship-overview-title";
  heading.tabIndex = -1;
  heading.dataset.relationshipFocus = "";
  heading.textContent = selected.qualifiedName;
  const hint = doc.createElement("p");
  hint.className = "relationship-empty-copy";
  hint.textContent = "Expand a branch, select a name to start there, or open a call site by line number.";
  const tree = doc.createElement("ul");
  tree.className = "call-tree";
  tree.setAttribute("aria-label", direction + " · " + selected.qualifiedName);
  const title = doc.createElement("div");
  title.className = "call-title";
  title.append(heading);
  const definition = selected.kind === "function" || selected.kind === "method";
  if (!reverse && definition) title.append(depthBadge(selected));
  body.append(controls, title, hint, tree);

  // Only materialize the branches the user opens. Shared callees can occur on many paths.
  function page<T>(list: HTMLElement, rows: T[], render: (row: T) => HTMLElement) {
    let index = 0;
    const more = button("", "relationship-more", () => {
      const first = index;
      append();
      list.children[first].querySelector("button")?.focus();
    });
    const footer = doc.createElement("li");
    footer.append(more);
    function append() {
      footer.remove();
      const end = Math.min(rows.length, index + 25);
      while (index < end) list.append(render(rows[index++]));
      if (index < rows.length) {
        more.textContent = `Show more (${rows.length - index} remaining)`;
        list.append(footer);
      }
    }
    append();
  }

  function nameButton(node: TreeNode) {
    const name = button(node.qualifiedName, "call-name", () => select(node));
    const prefix = doc.createElement("span");
    prefix.textContent = node.qualifiedName.slice(0, -node.name.length);
    name.replaceChildren(prefix, node.name);
    name.title = "Start call tree at " + node.qualifiedName;
    return name;
  }

  function branch(list: HTMLElement, id: string, path: string[]) {
    const rows = calls.get(id)!;
    rows.sort((a, b) => (reverse ? a.source.localeCompare(b.source) : 0) || a.line - b.line);
    page(list, rows, (edge) => {
      const caller = graph.nodes.get(edge.source)!;
      const node = reverse ? caller : graph.nodes.get(edge.target)!;
      const item = doc.createElement("li");
      const row = doc.createElement("div");
      row.className = "call-row";
      item.append(row);
      const recursive = path.includes(node.id);
      const count = calls.get(node.id)?.length;
      if (count && !recursive) {
        const toggle = button("▸", "call-expand", () => {
          if (!children.childElementCount) branch(children, node.id, [...path, node.id]);
          children.hidden = !children.hidden;
          toggle.setAttribute("aria-expanded", String(!children.hidden));
          toggle.textContent = children.hidden ? "▸" : "▾";
        });
        const children = doc.createElement("ul");
        children.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
        toggle.setAttribute("aria-label", `${direction} · ${node.qualifiedName} (${count})`);
        row.append(toggle);
        item.append(children);
      }
      row.append(nameButton(node));
      if (!reverse && !recursive && (node.kind === "function" || node.kind === "method"))
        row.append(depthBadge(node));
      if (recursive) {
        const marker = doc.createElement("span");
        marker.className = "call-recursion";
        marker.textContent = "↻ Recursive";
        row.append(marker);
      }
      const line = button("L" + edge.line, "call-line", () => open?.(caller, edge.line));
      line.title = `${caller.source?.path ?? caller.qualifiedName}:${edge.line}`;
      line.setAttribute("aria-label", "Open call at " + line.title);
      line.disabled = !open || !caller.source;
      row.append(line);
      return item;
    });
  }

  if (calls.has(selected.id)) {
    const collapse = button("Collapse all", "relationship-filter", () => {
      for (const toggle of tree.querySelectorAll<HTMLButtonElement>('.call-expand[aria-expanded="true"]')) {
        toggle.click();
      }
    });
    collapse.disabled = true;
    tree.addEventListener("click", () => {
      collapse.disabled = !tree.querySelector('.call-expand[aria-expanded="true"]');
    });
    controls.append(collapse);
    branch(tree, selected.id, [selected.id]);
    if (definition || reverse) return;
  }

  // Containers can have no calls of their own. Offer real entry points without
  // implying that a module calls all the definitions it contains.
  const entries: TreeNode[] = [];
  const pending = [selected];
  while (pending.length) {
    const parent = pending.pop()!;
    for (const child of graph.children.get(parent.id) ?? []) {
      if (!graph.visible(child.id)) continue;
      if (calls.has(child.id) || (!reverse && child.kind === "function")) entries.push(child);
      pending.push(child);
    }
  }
  if (entries.length) {
    const description = doc.createElement("p");
    description.className = "relationship-empty-copy";
    description.textContent = reverse
      ? "Choose a definition below to trace its callers."
      : "Longest resolved call path from each definition, including its own frame. Select a name to explore.";
    const list = doc.createElement("ul");
    list.className = "call-tree";
    list.setAttribute("aria-label", "Definitions in " + selected.qualifiedName);
    if (!calls.has(selected.id)) {
      hint.remove();
      tree.remove();
    }
    body.append(description, list);
    entries.sort(
      (a, b) => (!reverse && depth(b.id) - depth(a.id)) || a.qualifiedName.localeCompare(b.qualifiedName),
    );
    page(list, entries, (entry) => {
      const item = doc.createElement("li");
      item.className = "call-entry";
      item.append(nameButton(entry));
      if (!reverse) item.append(depthBadge(entry));
      return item;
    });
  } else if (!calls.has(selected.id)) {
    hint.textContent = reverse
      ? "No internal callers were resolved here."
      : "No internal calls were resolved here.";
  }
}
