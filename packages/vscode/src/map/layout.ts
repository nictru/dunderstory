import { hierarchy, treemap, treemapSquarify } from "d3-hierarchy";

import type { Snapshot, TreeNode } from "../../../../contract/protocol";

export const HEADER_HEIGHT = 28;
const MIN_LABEL_WIDTH = 75;
const MIN_LABEL_HEIGHT = 27;

export type NodeIndex = ReturnType<typeof indexSnapshot>;

export function indexSnapshot(snapshot: Snapshot) {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const children = new Map<string, TreeNode[]>();
  for (const node of snapshot.nodes) {
    if (node.parentId === null) continue;
    const siblings = children.get(node.parentId);
    if (siblings) siblings.push(node);
    else children.set(node.parentId, [node]);
  }
  for (const siblings of children.values()) {
    siblings.sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));
  }

  const root = nodes.get(snapshot.rootId)!;
  const tree = hierarchy(root, (node) => children.get(node.id));
  const publicIds = new Set<string>();
  tree.eachBefore(({ data: node, parent }) => {
    if (parent === null || (publicIds.has(parent.data.id) && !isPrivate(node))) {
      publicIds.add(node.id);
    }
  });

  const byQualifiedName = new Map<string, TreeNode | undefined>();
  for (const node of snapshot.nodes) {
    // A documentation reference must resolve to one definition.
    byQualifiedName.set(node.qualifiedName, byQualifiedName.has(node.qualifiedName) ? undefined : node);
  }
  const search = snapshot.nodes.map((node) => ({
    node,
    name: node.name.toLowerCase(),
    qualifiedName: node.qualifiedName.toLowerCase(),
  }));

  return { root, nodes, children, publicIds, search, byQualifiedName };
}

export function isStructural(node: TreeNode): boolean {
  return node.kind === "folder" || node.kind === "package" || node.kind === "module";
}

export function canFocus(node: TreeNode, index: NodeIndex): boolean {
  return isStructural(node) || node.kind === "class" || index.children.has(node.id);
}

function isPrivate(node: TreeNode): boolean {
  return !isStructural(node) && !node.public;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function lineage(node: TreeNode, index: NodeIndex): string[] {
  const ids = [node.id];
  let parent = node.parentId;
  while (parent !== null) {
    ids.push(parent);
    parent = index.nodes.get(parent)!.parentId;
  }
  return ids;
}

export function visibleTree(index: NodeIndex, publicOnly: boolean) {
  const children = publicOnly
    ? new Map(
        [...index.children].map(([id, members]) => [id, members.filter((node) => index.publicIds.has(node.id))]),
      )
    : index.children;
  const tree = hierarchy(index.root, (node) =>
    children.get(node.id)?.length ? children.get(node.id) : undefined,
  );
  // Keep exact totals on the filtered tree. Layout applies its minimum area only to a copy.
  tree.sum((node) => node.complexity?.score ?? 0);
  const definitions = new Map<string, number>();
  const ownWeights = new Map<string, number>();
  tree.eachAfter((node) => {
    const descendants = (node.children ?? []).reduce((sum, child) => sum + definitions.get(child.data.id)!, 0);
    const count = descendants + (isStructural(node.data) ? 0 : 1);
    definitions.set(node.data.id, count);
    ownWeights.set(node.data.id, isStructural(node.data) && node.children?.length ? 0 : 1);
  });
  const subtrees = new Map(tree.descendants().map((node) => [node.data.id, node]));
  return { children, definitions, ownWeights, subtrees };
}

export type VisibleTree = ReturnType<typeof visibleTree>;
export type AreaMetric = "definitions" | "complexity" | ReadonlyMap<string, number>;

export interface Tile {
  node: TreeNode;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
  children: number;
  collapsed: boolean;
}

export function layout(
  tree: VisibleTree,
  focus: string,
  width: number,
  height: number,
  metric: AreaMetric = "definitions",
): Tile[] {
  const source = tree.subtrees.get(focus);
  if (!source || width <= 0 || height <= 0) return [];
  const root = source.copy();
  if (metric === "definitions") {
    root.sum((node) => tree.ownWeights.get(node.id)!);
  } else {
    if (typeof metric !== "string")
      root.eachBefore((n) => {
        Object.assign(n, { value: metric.get(n.data.id) ?? n.value });
      });
    // Reserve space for zero and unscored siblings without inflating their parents.
    root.eachBefore((node) => {
      if (node.value === 0) Object.assign(node, { value: 1 });
    });
  }
  root.sort((a, b) => b.value! - a.value!);
  const bounds = treemap<TreeNode>()
    .size([width, height])
    .round(true)
    .tile((parent, x0, y0, x1, y1) => {
      // Normalize siblings to fill the area below their parent's header.
      const value = parent.children?.reduce((sum, child) => sum + child.value!, 0);
      const childrenOnly = Object.assign(Object.create(parent) as typeof parent, { value });
      treemapSquarify(childrenOnly, x0, y0, x1, y1);
    })
    .paddingInner(4)
    .paddingOuter((node) => (node.depth === 0 ? 0 : 4))
    .paddingTop((node) => (node.depth === 0 ? 0 : HEADER_HEIGHT))(root);

  const tiles: Tile[] = [];
  const pending = [...(bounds.children ?? [])].reverse();
  while (pending.length) {
    const rect = pending.pop()!;
    const tileWidth = rect.x1 - rect.x0;
    const tileHeight = rect.y1 - rect.y0;
    if (tileWidth < 2 || tileHeight < 2) continue;
    const members = rect.children ?? [];
    // One tiny helper shouldn't hide a large class. Keep the subdivision
    // if at least half of its area can carry readable labels.
    let readable = 0;
    let compact = 0;
    for (const child of members) {
      const w = child.x1 - child.x0;
      const h = child.y1 - child.y0;
      if (w >= MIN_LABEL_WIDTH && h >= MIN_LABEL_HEIGHT) readable += w * h;
      else compact += w * h;
    }
    const collapsed = members.length > 0 && (readable === 0 || compact > readable);
    tiles.push({
      node: rect.data,
      depth: rect.depth,
      x: rect.x0,
      y: rect.y0,
      width: tileWidth,
      height: tileHeight,
      children: members.length,
      collapsed,
    });
    if (!collapsed) {
      for (let index = members.length - 1; index >= 0; index -= 1) pending.push(members[index]);
    }
  }
  return tiles;
}
