import { createReview } from "./review";
import { isReviewEvent, type ReviewIntent } from "../../../../contract/review";
import { isSnapshot } from "../../../../contract/protocol";
import { band, defaultLimit, modes, renderInsights, scoreLabel, summarize, type Mode } from "./insights";
import { documentation, docPreview } from "./documentation";
import { graphFilter, relationships, renderGraph } from "./relationships";
import { isHostMessage } from "../../../../contract/protocol";
import type { HostMessage, MapMessage, Snapshot, Source, TreeNode } from "../../../../contract/protocol";
import { canFocus, indexSnapshot, isStructural, layout, lineage, visibleTree } from "./layout";
import type { AreaMetric, NodeIndex, Tile, VisibleTree } from "./layout";

export interface MapPort {
  send(message: MapMessage): void;
  review?(message: ReviewIntent): void;
  receive(handler: (message: unknown) => void): { dispose(): void };
  getState(): unknown;
  setState(state: ViewState): void;
}

interface Viewport {
  scale: number;
  x: number;
  y: number;
}

export interface ViewState {
  scope: string;
  focusedId?: string;
  selectedId?: string;
  ancestors: { focused: string[]; selected: string[] };
  viewport: Viewport;
  query: string;
  publicOnly: boolean;
  mode?: Mode;
  limit?: number;
}

const FIT: Viewport = { scale: 1, x: 0, y: 0 };
const MAX_SCALE = 8;
const PAGE_SIZE = 100;
const SEARCH_LIMIT = 50;
const KINDS: Record<TreeNode["kind"], string> = {
  folder: "Folder",
  package: "Package",
  module: "Module",
  class: "Class",
  function: "Function",
  method: "Method",
};

function freshState(scope: string): ViewState {
  return {
    scope,
    ancestors: { focused: [], selected: [] },
    viewport: { ...FIT },
    query: "",
    publicOnly: false,
  };
}

function readState(value: unknown): ViewState | undefined {
  if (typeof value !== "object" || value === null) return;
  const saved = value as Partial<ViewState>;
  if (typeof saved.scope !== "string") return;
  const ids = (list: unknown) =>
    Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : [];
  const finite = (number: unknown, fallback: number) =>
    typeof number === "number" && Number.isFinite(number) ? number : fallback;
  return {
    scope: saved.scope,
    focusedId: typeof saved.focusedId === "string" ? saved.focusedId : undefined,
    selectedId: typeof saved.selectedId === "string" ? saved.selectedId : undefined,
    ancestors: { focused: ids(saved.ancestors?.focused), selected: ids(saved.ancestors?.selected) },
    viewport: {
      scale: finite(saved.viewport?.scale, 1),
      x: finite(saved.viewport?.x, 0),
      y: finite(saved.viewport?.y, 0),
    },
    query: typeof saved.query === "string" ? saved.query : "",
    publicOnly: saved.publicOnly === true,
    mode: saved.mode === "Architecture" ? "Architecture" : modes.find((mode) => saved.mode === mode),
    limit: clamp(Math.round(finite(saved.limit, defaultLimit)), 1, 999),
  };
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function amount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

function location(source: Source): string {
  return source.startLine === source.endLine
    ? `${source.path}:${source.startLine}`
    : `${source.path}:${source.startLine}–${source.endLine}`;
}

export function mount(element: HTMLElement, port: MapPort): { dispose(): void } {
  const doc = element.ownerDocument;
  const window = doc.defaultView!;
  const lifecycle = new window.AbortController();

  function make<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function listen<T extends Event>(
    target: EventTarget,
    name: string,
    handler: (event: T) => void,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(name, handler as EventListener, { ...options, signal: lifecycle.signal });
  }

  function button(text: string, className?: string, label?: string): HTMLButtonElement {
    const control = make("button", className, text);
    control.type = "button";
    if (label) control.setAttribute("aria-label", label);
    return control;
  }

  function icon(kind: string): HTMLElement {
    const mark = make("span", `icon icon-${kind}`);
    mark.setAttribute("aria-hidden", "true");
    return mark;
  }

  function kindMark(node: TreeNode): HTMLElement {
    return icon(node.kind);
  }

  const shell = make("div", "explorer");
  const header = make("header", "toolbar");
  const brand = make("div", "product");
  brand.append(icon("brand"), make("span", "product-name", "Dunderstory"));
  const scopeLabel = make("span", "scope-label");
  brand.append(scopeLabel);

  const controls = make("div", "toolbar-controls");
  const searchWrap = make("div", "search");
  const searchField = make("div", "search-field");
  const search = make("input");
  search.type = "search";
  search.id = "map-search";
  search.placeholder = "Find a symbol";
  search.setAttribute("aria-label", "Find a symbol");
  search.setAttribute("aria-controls", "search-results");
  search.spellcheck = false;
  search.autocomplete = "off";
  const shortcut = make("kbd", "search-shortcut", /Mac/.test(window.navigator.platform) ? "⌘ F" : "Ctrl F");
  shortcut.setAttribute("aria-hidden", "true");
  searchField.append(icon("search"), search, shortcut);
  const searchResults = make("section", "search-results");
  searchResults.id = "search-results";
  searchResults.setAttribute("aria-label", "Search results");
  searchResults.hidden = true;
  searchWrap.append(searchField, searchResults);

  const publicLabel = make("label", "filter");
  const publicControl = make("input");
  publicControl.type = "checkbox";
  publicControl.id = "public-only";
  const toggle = make("span", "filter-track");
  toggle.setAttribute("aria-hidden", "true");
  publicLabel.append(publicControl, toggle, make("span", undefined, "Public only"));

  const refresh = button("", "control refresh", "Refresh");
  refresh.id = "refresh";
  refresh.title = "Refresh from saved files";
  refresh.append(icon("refresh"), make("span", "refresh-label", "Refresh"));
  controls.append(searchWrap, publicLabel, refresh);
  header.append(brand, controls);

  const navigation = make("div", "navigation");
  const views = make("div", "views");
  views.setAttribute("aria-label", "View");
  views.setAttribute("role", "group");
  const modeButtons = modes.map((mode) => {
    const control = button(mode, "view-button");
    listen(control, "click", () => switchMode(mode));
    views.append(control);
    return control;
  });
  const limitLabel = make("label", "limit-label", "Limit");
  const limitInput = make("input");
  limitInput.type = "number";
  limitInput.min = "1";
  limitInput.max = "999";
  limitInput.setAttribute("aria-label", "Complexity limit");
  limitLabel.title = "Maximum acceptable cognitive complexity per function or method";
  limitLabel.append(limitInput);
  listen(limitInput, "change", () => {
    const limit = Math.round(limitInput.valueAsNumber);
    state.limit = Number.isFinite(limit) ? clamp(limit, 1, 999) : defaultLimit;
    if (review.view) postReview({ action: "limit", value: state.limit });
    render();
    persist();
  });
  listen<KeyboardEvent>(limitInput, "keydown", (event) => {
    if (event.key === "Enter") limitInput.blur();
  });
  const breadcrumbs = make("nav", "breadcrumbs");
  breadcrumbs.setAttribute("aria-label", "Map breadcrumbs");
  const zoomControls = make("div", "zoom-controls");
  zoomControls.setAttribute("role", "group");
  zoomControls.setAttribute("aria-label", "Map zoom");
  const zoomOut = button("−", "control zoom-step", "Zoom out");
  const zoomIn = button("+", "control zoom-step", "Zoom in");
  const zoomPercent = make("output", "zoom-percent", "100%");
  const fit = button("", "control fit", "Fit map");
  fit.append(icon("fit"), make("span", undefined, "Fit"));
  zoomControls.append(zoomOut, zoomPercent, zoomIn, fit);
  navigation.append(views, breadcrumbs, limitLabel, zoomControls);

  const workspace = make("div", "workspace");
  const map = make("section", "map");
  map.id = "treemap";
  map.setAttribute("aria-label", "Repository treemap");
  const frame = make("div", "map-frame");
  const mapHeading = make("div", "map-heading");
  const stage = make("div", "map-stage");
  stage.setAttribute("role", "group");
  stage.setAttribute("aria-label", "Map viewport");
  stage.setAttribute(
    "aria-description",
    "Space zooms to the selected definition. Arrow keys pan a magnified view.",
  );
  const empty = make("div", "empty-map");
  empty.hidden = true;
  stage.append(empty);
  const key = make("div", "map-key");
  key.setAttribute("aria-label", "Definition types");
  for (const kind of ["package", "module", "class", "function"] as const) {
    const keyItem = make("span", `key-item kind-${kind}`);
    keyItem.append(icon(kind), make("span", undefined, KINDS[kind]));
    key.append(keyItem);
  }
  frame.append(mapHeading, stage);
  const scoreKey = make("div", "map-key score-key");
  map.append(frame, key, scoreKey);
  const diagram = make("section", "relationships");
  diagram.setAttribute("aria-label", "Internal relationships");

  const inspector = make("aside", "inspector");
  inspector.setAttribute("aria-label", "Inspector");
  const inspectorHeader = make("div", "inspector-heading");
  inspectorHeader.append(icon("inspect"), make("h2", undefined, "Inspector"));
  const inspectorBody = make("div", "inspector-body");
  inspector.append(inspectorHeader, inspectorBody);

  const status = make("footer", "status");
  const statusMessage = make("div", "status-message");
  statusMessage.id = "map-status";
  statusMessage.setAttribute("role", "status");
  const retry = button("Retry", "control retry");
  retry.hidden = true;
  const diagnostics = make("details", "diagnostics");
  diagnostics.hidden = true;
  const diagnosticsSummary = make("summary", "control");
  const diagnosticList = make("ul", "diagnostic-list");
  diagnostics.append(diagnosticsSummary, diagnosticList);
  const staticLabel = make("span", "static-label", "Static · Saved files");
  status.append(statusMessage, retry, diagnostics, staticLabel);

  function postReview(input: Omit<ReviewIntent, "type" | "scope" | "revision" | "v">) {
    port.review?.({ v: 2, type: "review", scope: state.scope, revision, pair: review.view?.pair, ...input });
  }
  const review = createReview(
    doc,
    postReview,
    (id) => {
      const n = index?.nodes.get(id);
      if (n) target(n);
    },
    (metric) => {
      review.setMetric(metric);
      switchMode("Complexity");
    },
  );
  const architectureButton = button("Architecture", "view-button");
  architectureButton.hidden = true;
  listen(architectureButton, "click", () => switchMode("Architecture"));
  views.append(architectureButton);
  workspace.append(review.rail, map, diagram, review.arch, inspector);
  shell.append(header, review.bar, navigation, workspace, status);
  element.replaceChildren(shell);

  let saved = readState(port.getState());
  let state = freshState("");
  let label = "";
  let snapshot: Snapshot | undefined;
  let liveSnapshot: Snapshot | undefined;
  let liveState: ViewState | undefined;
  let comparisonWeights: Map<string, number> | undefined;
  let pendingSelection: { selected?: string; focus?: string } | undefined;
  let revision = -1;
  let index: NodeIndex | undefined;
  let tree: VisibleTree | undefined;
  let insights:
    | {
        tree: VisibleTree;
        graph: ReturnType<typeof relationships>;
        scores: ReturnType<typeof summarize>;
        limit: number;
      }
    | undefined;
  let attributeIndex: number | undefined;
  let scanning = false;
  let failure: string | undefined;
  let stale = false;
  let notice: string | undefined;
  let searchOpen = false;
  let memberLimit = PAGE_SIZE;
  let memberOwnerId: string | undefined;
  let dimensions = { width: 720, height: 460 };
  let geometry:
    | { tree: VisibleTree; focus: string; metric: AreaMetric; width: number; height: number; tiles: Tile[] }
    | undefined;
  let frameRequest = 0;
  const tiles = new Map<string, HTMLButtonElement>();
  const previews = new Map<string, string>();
  const pointers = new Map<number, { x: number; y: number }>();
  let lastGesture: { x: number; y: number; distance: number } | undefined;
  let dragged = false;

  function persist(): void {
    if (!state.scope) return;
    port.setState(state);
  }

  function findSurvivor(id: string | undefined, ancestors: string[]): string {
    return (
      [id, ...ancestors].find(
        (candidate): candidate is string => candidate !== undefined && tree!.subtrees.has(candidate),
      ) ?? index!.root.id
    );
  }

  function reconcile(): void {
    if (!index || !tree) return;
    const focus = findSurvivor(state.focusedId, state.ancestors.focused);
    const selected = findSurvivor(state.selectedId, state.ancestors.selected);
    updateIds(focus, selected);
  }

  function updateIds(focus: string, selected: string): void {
    state = {
      ...state,
      focusedId: focus,
      selectedId: selected,
      ancestors: {
        focused: lineage(index!.nodes.get(focus)!, index!),
        selected: lineage(index!.nodes.get(selected)!, index!),
      },
    };
  }

  function changeSelection(
    node: TreeNode,
    focus = state.focusedId!,
    attribute?: number,
    bringIntoView = false,
  ): void {
    const searchHadFocus = doc.activeElement === search || searchResults.contains(doc.activeElement);
    if (focus !== state.focusedId) state = { ...state, viewport: { ...FIT } };
    pendingSelection = undefined;
    updateIds(focus, node.id);
    if (bringIntoView) centerOn(node.id);
    attributeIndex = attribute;
    if (searchHadFocus) search.focus();
    searchOpen = false;
    render();
    persist();
  }

  function zoomTo(node: TreeNode): void {
    const container = canFocus(node, index!);
    changeSelection(node, container ? node.id : node.parentId!, undefined, !container);
  }

  function stepOut(): void {
    const current = index?.nodes.get(state.focusedId ?? "");
    if (!current?.parentId) return;
    const parent = index!.nodes.get(current.parentId)!;
    changeSelection(parent, parent.id);
  }

  function target(node: TreeNode, attribute?: number): void {
    const hidden =
      state.publicOnly &&
      (!index!.publicIds.has(node.id) ||
        (attribute !== undefined && node.attributes[attribute]?.public === false));
    if (hidden) {
      state = { ...state, publicOnly: false };
      tree = visibleTree(index!, false);
      notice = "Public only turned off to reveal a private definition.";
    }
    changeSelection(node, node.parentId ?? node.id, attribute, true);
    if (attribute !== undefined) {
      inspectorBody.querySelector("[data-attribute-revealed]")?.scrollIntoView?.({ block: "nearest" });
    }
  }

  function canOpenSource(): boolean {
    return Boolean(snapshot && !stale && !review.view?.historical);
  }

  function openSource(node: TreeNode, attribute?: number, line?: number): void {
    if (!canOpenSource()) return;
    const request: MapMessage = { v: 1, type: "openSource", scope: state.scope, revision, id: node.id };
    if (attribute !== undefined) request.attributeIndex = attribute;
    if (line !== undefined) request.line = line;
    port.send(request);
  }

  function requestRefresh(): void {
    if (state.scope) port.send({ v: 1, type: "refresh", scope: state.scope });
  }

  function receive(message: unknown): void {
    if (isReviewEvent(message)) {
      if (message.scope !== state.scope || message.revision !== revision || !index || !liveSnapshot || stale)
        return;
      if (message.type === "view") {
        const { historical, focus, thresholds, changes, values } = message.view;
        comparisonWeights = changes
          ? new Map(
              Object.entries(values).map(([id, v]) => [
                id,
                Math.max(v.total ?? 0, changes.before?.[id]?.total ?? 0),
              ]),
            )
          : undefined;
        if (historical && !isSnapshot(historical)) return;
        if (historical && !liveState) liveState = state;
        if (!historical && liveState) {
          state = liveState;
          liveState = undefined;
        }
        const active = historical ?? liveSnapshot;
        if (active !== snapshot) {
          snapshot = active;
          previews.clear();
          index = indexSnapshot(active);
          tree = visibleTree(index, state.publicOnly);
          reconcile();
        }
        if (focus !== undefined) {
          let n = index.root;
          for (const part of focus.split("/").filter(Boolean)) {
            const child = index.children.get(n.id)?.find((c) => c.name === part && isStructural(c));
            if (!child) {
              notice = "The chosen folder has no included Python definitions.";
              break;
            }
            n = child;
          }
          if (!state.publicOnly || index.publicIds.has(n.id)) updateIds(n.id, n.id);
          state.viewport = { ...FIT };
        }
        if (changes && pendingSelection) {
          const moved = (id?: string) =>
            changes.matches.find((m) => m.method === "move" && m.before === id)?.after;
          const next = moved(pendingSelection.selected);
          const nextFocus = moved(pendingSelection.focus);
          if (next && tree?.subtrees.has(next))
            updateIds(nextFocus ?? index.nodes.get(next)?.parentId ?? index.root.id, next);
          pendingSelection = undefined;
        }
        state.limit = thresholds.cognitive?.[0] ?? defaultLimit;
        shell.classList.add("has-review");
        architectureButton.hidden = false;
      }
      review.accept(message, index.nodes);
      if (message.type === "view") {
        render();
        persist();
      }
      return;
    }
    if (!isHostMessage(message)) return;
    if (message.type === "reset") {
      if (message.scope !== state.scope) {
        state = saved?.scope === message.scope ? saved : freshState(message.scope);
        saved = undefined;
        index = undefined;
        tree = undefined;
        snapshot = undefined;
        liveSnapshot = liveState = pendingSelection = comparisonWeights = undefined;
        review.reset();
        architectureButton.hidden = true;
        shell.classList.remove("has-review");
        previews.clear();
        revision = -1;
        attributeIndex = undefined;
        scanning = false;
        failure = undefined;
        stale = false;
        notice = undefined;
        searchOpen = false;
        memberLimit = PAGE_SIZE;
        memberOwnerId = undefined;
        diagnostics.open = false;
      }
      label = message.label;
    } else {
      if (message.scope !== state.scope) return;
      if (message.type === "reveal") {
        if (message.revision !== revision || stale) return;
        const node = index?.nodes.get(message.id);
        if (!node || (message.attributeIndex !== undefined && !node.attributes[message.attributeIndex])) return;
        target(node, message.attributeIndex);
        return;
      }
      applyUpdate(message);
    }
    render();
    persist();
  }

  function applyUpdate(message: Exclude<HostMessage, { type: "reset" | "reveal" }>): void {
    switch (message.type) {
      case "scanning":
        scanning = true;
        notice = undefined;
        break;
      case "failure":
        scanning = false;
        failure = message.message;
        stale = message.stale;
        break;
      case "notice":
        notice = message.message;
        break;
      case "snapshot": {
        if (message.revision < revision || (message.revision === revision && snapshot)) return;
        const selected = index?.nodes.get(state.selectedId ?? "");
        const attributeName =
          attributeIndex === undefined ? undefined : selected?.attributes[attributeIndex]?.name;
        const oldFocus = state.focusedId;
        if (liveState) {
          state = liveState;
          liveState = undefined;
        }
        if (state.selectedId && !message.data.nodes.some((n) => n.id === state.selectedId))
          pendingSelection = { selected: state.selectedId, focus: state.focusedId };
        liveSnapshot = snapshot = message.data;
        previews.clear();
        revision = message.revision;
        scanning = false;
        stale = false;
        failure = undefined;
        notice = undefined;
        index = indexSnapshot(snapshot);
        tree = visibleTree(index, state.publicOnly);
        reconcile();
        if (state.focusedId !== oldFocus) state = { ...state, viewport: { ...FIT } };
        const attributes = index.nodes.get(state.selectedId!)!.attributes;
        const replacement =
          selected?.id === state.selectedId && attributeName !== undefined
            ? attributes.findIndex(
                (attribute) => attribute.name === attributeName && (!state.publicOnly || attribute.public),
              )
            : -1;
        attributeIndex = replacement >= 0 ? replacement : undefined;
        if (snapshot.issues.length === 0) diagnostics.open = false;
        break;
      }
    }
  }

  function areaMetric(): AreaMetric {
    return state.mode === "Complexity" ? (!state.publicOnly && comparisonWeights) || "complexity" : "definitions";
  }

  function switchMode(mode: Mode): void {
    state = { ...state, mode };
    const resized = mode !== "Relationships" && geometry?.metric !== areaMetric();
    if (resized && state.viewport.scale > 1 && state.selectedId && state.selectedId !== state.focusedId) {
      centerOn(state.selectedId, state.viewport.scale);
    }
    inspectorBody.scrollTop = 0;
    render();
    persist();
    if (mode === "Architecture") architectureButton.focus();
    else modeButtons[modes.indexOf(mode)].focus();
  }

  function renderView(): void {
    const mode = state.mode ?? "Structure";
    const limit = state.limit ?? defaultLimit;
    const heat = mode === "Complexity";
    const graph = mode === "Relationships" && !!tree;
    shell.dataset.mode = mode;
    modeButtons.forEach((control, i) => {
      control.setAttribute("aria-pressed", String(mode === modes[i]));
      control.disabled = !tree;
    });
    const architecture = mode === "Architecture" && !!review.view;
    architectureButton.setAttribute("aria-pressed", String(architecture));
    map.hidden = zoomControls.hidden = graph || architecture;
    diagram.hidden = !graph;
    key.hidden = heat;
    scoreKey.hidden = limitLabel.hidden = !heat;
    limitInput.value = String(limit);
    if (!tree || !index || !snapshot) {
      insights = undefined;
    } else if (insights?.tree !== tree || insights.limit !== limit) {
      insights = {
        tree,
        limit,
        graph:
          insights?.tree === tree
            ? insights.graph
            : relationships(index, snapshot.relationships ?? [], state.publicOnly),
        scores: summarize(tree, limit),
      };
      scoreKey.replaceChildren(make("span", undefined, "Area by total score · Color by peak"));
      for (const [band, text] of [
        ["within", `Within ≤ ${limit}`],
        ["over", limit === 1 ? "Over · 2" : `Over · ${limit + 1}–${2 * limit}`],
        ["high", `High > ${2 * limit}`],
        ["unknown", "Unscored"],
      ]) {
        const entry = make("span", "score-key-item", text);
        entry.dataset.band = band;
        scoreKey.append(entry);
      }
    }
    if (review.view && heat) {
      scoreKey.replaceChildren(make("span", undefined, review.legend()));
      limitLabel.hidden = review.metric !== "cognitive";
    }
    if (architecture) {
      diagram.replaceChildren();
      return;
    }
    if (graph && insights) {
      renderGraph(
        diagram,
        insights.graph,
        index!.nodes.get(state.selectedId!)!,
        (node) => target(node),
        renderInspector,
        canOpenSource() ? (node, line) => openSource(node, undefined, line) : undefined,
      );
    } else {
      diagram.replaceChildren();
      renderMap();
    }
  }

  function render(): void {
    search.value = state.query;
    search.disabled = !snapshot;
    publicControl.checked = state.publicOnly;
    publicControl.disabled = !snapshot;
    refresh.disabled = !state.scope;
    header.classList.toggle("is-scanning", scanning);
    scopeLabel.textContent = label;
    scopeLabel.title = label;
    renderNavigation();
    renderSearch();
    renderView();
    renderInspector();
    if (index && review.view)
      review.update(state.selectedId!, state.focusedId!, index.nodes, state.mode === "Architecture");
    renderStatus();
  }

  function renderNavigation(): void {
    const active = doc.activeElement as HTMLElement | null;
    const focusedCrumb = active?.dataset.crumbId;
    breadcrumbs.replaceChildren();
    if (!index) return;
    const trail = state.ancestors.focused.slice().reverse();
    for (const id of trail) {
      const node = index.nodes.get(id)!;
      if (breadcrumbs.childNodes.length) breadcrumbs.append(icon("chevron"));
      const crumb = button(node.name, "crumb");
      crumb.dataset.crumbId = id;
      crumb.title = node.qualifiedName;
      if (id === state.focusedId) crumb.setAttribute("aria-current", "location");
      listen(crumb, "click", () => changeSelection(node, node.id));
      breadcrumbs.append(crumb);
      if (id === focusedCrumb) crumb.focus();
    }
    if (focusedCrumb && !trail.includes(focusedCrumb)) {
      breadcrumbs.querySelector<HTMLElement>("[aria-current]")?.focus();
    }
  }

  function renderSearch(): void {
    const query = state.query.trim().toLowerCase();
    searchResults.hidden = !query || !searchOpen || !index;
    if (searchResults.hidden || !index || !tree) return;
    const ranked = [[], [], [], []] as TreeNode[][];
    let count = 0;
    for (const entry of index.search) {
      if (!tree.subtrees.has(entry.node.id)) continue;
      const rank =
        entry.name === query || entry.qualifiedName === query
          ? 0
          : entry.name.startsWith(query)
            ? 1
            : entry.name.includes(query)
              ? 2
              : entry.qualifiedName.includes(query)
                ? 3
                : -1;
      if (rank < 0) continue;
      count += 1;
      if (ranked[rank].length < SEARCH_LIMIT) ranked[rank].push(entry.node);
    }

    searchResults.replaceChildren(
      make("p", "search-count", count === 0 ? "No matching symbols" : amount(count, "result")),
    );
    const matches = ranked.flat().slice(0, SEARCH_LIMIT);
    for (const node of matches) {
      const result = button("", `search-result kind-${node.kind}`);
      result.dataset.searchId = node.id;
      const text = make("span", "result-text");
      text.append(make("strong", undefined, node.name), make("span", undefined, node.qualifiedName));
      result.append(kindMark(node), text, make("span", "result-kind", KINDS[node.kind]));
      listen(result, "click", () => target(node));
      searchResults.append(result);
    }
    if (count > SEARCH_LIMIT) {
      searchResults.append(make("p", "search-count", "Showing the first 50. Enter a qualified name to refine."));
    }
  }

  function clampViewport(viewport: Viewport): Viewport {
    const scale = clamp(viewport.scale, 1, MAX_SCALE);
    return {
      scale,
      x: clamp(viewport.x, -dimensions.width * (scale - 1), 0),
      y: clamp(viewport.y, -dimensions.height * (scale - 1), 0),
    };
  }

  function centerOn(id: string, minimumScale = 1): void {
    if (!tree || !state.focusedId) return;
    if (id === state.focusedId) {
      state = { ...state, viewport: { ...FIT } };
      return;
    }
    const { width, height } = dimensions;
    for (const scale of [minimumScale, ...[2, 4, MAX_SCALE].filter((step) => step > minimumScale)]) {
      const tile = layout(tree, state.focusedId, width * scale, height * scale, areaMetric()).find(
        (item) => item.node.id === id,
      );
      if (!tile || (scale < MAX_SCALE && (tile.width < 75 || tile.height < 27))) continue;
      state = {
        ...state,
        viewport: clampViewport({
          scale,
          x: (width - tile.width) / 2 - tile.x,
          y: (height - tile.height) / 2 - tile.y,
        }),
      };
      return;
    }
  }

  function syncZoomControls(): void {
    zoomPercent.textContent = `${Math.round(state.viewport.scale * 100)}%`;
    zoomOut.disabled = !tree || state.viewport.scale <= 1;
    zoomIn.disabled = !tree || state.viewport.scale >= MAX_SCALE;
    fit.disabled = !tree || state.viewport.scale <= 1;
    stage.tabIndex = tree ? 0 : -1;
    stage.classList.toggle("is-magnified", state.viewport.scale > 1);
  }

  function renderMapHeading(): void {
    if (!index || !tree) {
      mapHeading.replaceChildren(make("span", "map-context", "Repository map"));
      return;
    }
    const focus = index.nodes.get(state.focusedId!)!;
    const context = make("span", `map-context kind-${focus.kind}`);
    context.append(kindMark(focus), make("span", undefined, KINDS[focus.kind]));
    const trailSeparator = make("span", "map-divider");
    trailSeparator.setAttribute("aria-hidden", "true");
    const summary = make("span", "map-summary", amount(tree.definitions.get(focus.id)!, "definition"));
    if (state.mode === "Complexity" && review.view) {
      const value = review.tile(focus.id);
      summary.textContent = value.label + " " + value.text;
    } else if (state.mode === "Complexity" && insights) {
      summary.textContent = scoreLabel(insights.scores.get(focus.id)!, insights.limit);
    }
    mapHeading.replaceChildren(context, trailSeparator, summary);
  }

  function createTile(node: TreeNode): HTMLButtonElement {
    const tile = button("", `tile kind-${node.kind}`, `${KINDS[node.kind]} ${node.qualifiedName}`);
    tile.tabIndex = -1;
    tile.dataset.nodeId = node.id;
    tile.title = node.qualifiedName;
    const caption = make("span", "tile-label");
    caption.append(kindMark(node), make("span", "tile-name", node.name), make("span", "tile-count"));
    tile.append(caption);
    listen(tile, "click", () => {
      if (!dragged) changeSelection(index!.nodes.get(node.id)!);
    });
    listen(tile, "dblclick", () => {
      if (!dragged) zoomTo(index!.nodes.get(node.id)!);
    });
    return tile;
  }

  function renderMap(): void {
    renderMapHeading();
    renderTiles();
  }

  function renderDocPreview(cell: HTMLButtonElement, tile: Tile, width: number, height: number): void {
    const inline = tile.children > 0 && !tile.collapsed;
    // Expanded boxes have only their header. Other boxes can use up to three full lines below it.
    const lines = inline ? 1 : Math.min(3, Math.floor((height - 32) / 16));
    const room = inline ? width >= 260 && height >= 27 : width >= 140 && lines > 0;
    let summary = "";
    if (room && tile.node.doc) {
      summary = previews.get(tile.node.id) ?? docPreview(doc, tile.node.doc);
      previews.set(tile.node.id, summary);
    }
    let preview = cell.querySelector<HTMLElement>(".tile-doc");
    if (!summary) {
      if (preview) {
        cell.removeAttribute("aria-description");
        preview.remove();
      }
      return;
    }
    if (!preview) {
      preview = make("span", "tile-doc");
      cell.querySelector(".tile-count")!.before(preview);
    }
    if (preview.textContent !== summary) {
      preview.textContent = summary;
      cell.setAttribute("aria-description", summary);
    }
    preview.classList.toggle("is-inline", inline);
    preview.style.webkitLineClamp = String(lines);
  }

  function renderTiles(): void {
    const viewport = clampViewport(state.viewport);
    state = { ...state, viewport };
    syncZoomControls();
    const width = dimensions.width * viewport.scale;
    const height = dimensions.height * viewport.scale;
    const focus = state.focusedId;
    const metric = areaMetric();
    if (tree && focus) {
      if (
        geometry?.tree !== tree ||
        geometry.focus !== focus ||
        geometry.metric !== metric ||
        geometry.width !== width ||
        geometry.height !== height
      ) {
        geometry = { tree, focus, metric, width, height, tiles: layout(tree, focus, width, height, metric) };
      }
    } else {
      geometry = undefined;
    }
    const rendered = geometry?.tiles ?? [];
    const visible = new Set<string>();
    for (const tile of rendered) {
      const x = tile.x + viewport.x;
      const y = tile.y + viewport.y;
      const visibleWidth = Math.min(dimensions.width, x + tile.width) - Math.max(0, x);
      const visibleHeight = Math.min(dimensions.height, y + tile.height) - Math.max(0, y);
      if (visibleWidth <= 0 || visibleHeight <= 0) continue;
      visible.add(tile.node.id);
      let cell = tiles.get(tile.node.id);
      if (!cell) {
        cell = createTile(tile.node);
        tiles.set(tile.node.id, cell);
        stage.append(cell);
      }
      cell.title = tile.node.qualifiedName;
      cell.setAttribute("aria-label", `${KINDS[tile.node.kind]} ${tile.node.qualifiedName}`);
      cell.querySelector(".tile-name")!.textContent = tile.node.name;
      cell.style.left = `${x}px`;
      cell.style.top = `${y}px`;
      cell.style.width = `${tile.width}px`;
      cell.style.height = `${tile.height}px`;
      cell.style.zIndex = String(tile.depth);
      const caption = cell.firstElementChild as HTMLElement;
      caption.style.marginLeft = `${Math.max(0, -x)}px`;
      caption.style.width = `${visibleWidth}px`;
      caption.style.marginTop = `${tile.children > 0 && !tile.collapsed ? 0 : Math.max(0, -y)}px`;
      renderDocPreview(cell, tile, visibleWidth, visibleHeight);
      cell.classList.toggle("is-compact", visibleWidth < 85 || visibleHeight < 27);
      cell.classList.toggle("is-tiny", visibleWidth < 38 || visibleHeight < 17);
      cell.classList.toggle("is-narrow", visibleWidth < 130);
      cell.classList.toggle("is-container", tile.children > 0);
      cell.classList.toggle("is-collapsed", tile.collapsed);
      cell.setAttribute("aria-pressed", String(state.selectedId === tile.node.id));
      cell.dataset.collapsed = String(tile.collapsed);
      const count = cell.querySelector(".tile-count")!;
      if (state.mode === "Complexity" && review.view) {
        const value = review.tile(tile.node.id);
        count.textContent = value.text;
        cell.dataset.band = value.band;
        cell.title = tile.node.qualifiedName + " · " + value.label + " " + value.text;
        cell.setAttribute("aria-label", cell.title);
      } else if (state.mode === "Complexity" && insights) {
        const summary = insights.scores.get(tile.node.id)!;
        cell.dataset.band = band(summary.peak, insights.limit);
        count.textContent = summary.peak === undefined ? "–" : String(summary.peak);
        const score =
          summary.peak === undefined
            ? "Unscored"
            : tile.node.complexity
              ? `Score ${summary.peak}`
              : `Total ${summary.total} · Peak ${summary.peak} · ${scoreLabel(summary, insights.limit)}`;
        cell.title = `${tile.node.qualifiedName} · ${score}`;
        cell.setAttribute("aria-label", cell.title);
      } else {
        delete cell.dataset.band;
        count.textContent = tile.collapsed ? `+${tile.children}` : tile.children ? String(tile.children) : "";
      }
    }
    for (const [id, tile] of tiles) {
      if (visible.has(id)) continue;
      tile.remove();
      tiles.delete(id);
    }

    empty.hidden = rendered.length !== 0;
    if (empty.hidden) return;
    const heading = make("h2");
    const message = make("p");
    if (failure && !snapshot) {
      heading.textContent = "Couldn’t scan this folder";
      message.textContent = failure;
    } else if (!snapshot) {
      heading.textContent = scanning ? "Scanning Python files" : "Preparing repository map";
      message.textContent = scanning
        ? "Reading saved definitions in this folder."
        : "Waiting for the Explorer session.";
    } else if (snapshot.filesSeen === 0) {
      heading.textContent = "No Python files found";
      message.textContent = "Choose a folder with saved Python files to explore its structure.";
    } else {
      heading.textContent = "No members to map";
      message.textContent = state.publicOnly
        ? "Turn off Public only to see private definitions."
        : "Select another container to keep exploring.";
    }
    empty.replaceChildren(icon(scanning ? "refresh" : "brand"), heading, message);
  }

  function scopeModule(node: TreeNode): TreeNode | undefined {
    let ancestor: TreeNode | undefined = node;
    while (ancestor) {
      if (ancestor.kind === "module" || ancestor.kind === "package") return ancestor;
      ancestor = ancestor.parentId === null ? undefined : index!.nodes.get(ancestor.parentId);
    }
  }

  function section(title: string): HTMLElement {
    const group = make("section", "detail-section");
    group.append(make("h3", undefined, title));
    return group;
  }

  function resolveReference(name: string) {
    const node = index?.byQualifiedName.get(name);
    return node ? () => target(node) : undefined;
  }

  function renderInspector(): void {
    const active = doc.activeElement as HTMLElement | null;
    const memberId = active?.dataset.memberId;
    const attributeControl = active?.dataset.attributeOpen;
    const focusSource = active?.id === "open-source";
    const selected = index?.nodes.get(state.selectedId ?? "");
    const previousTop = inspectorBody.scrollTop;
    const previousId = inspectorBody.dataset.selectedId;
    inspectorBody.replaceChildren();
    if (!selected || !tree) {
      inspectorBody.dataset.selectedId = "";
      const placeholder = make("div", "inspector-empty");
      placeholder.append(icon("inspect"), make("p", undefined, "Select a box to inspect its definition."));
      inspectorBody.append(placeholder);
      return;
    }

    inspectorBody.dataset.selectedId = selected.id;
    const summary = make("section", "symbol-summary");
    const kind = make("span", `symbol-kind kind-${selected.kind}`);
    kind.append(kindMark(selected), make("span", undefined, KINDS[selected.kind]));
    const title = make("h3", "symbol-name", selected.name);
    title.title = selected.qualifiedName;
    summary.append(kind, title);
    if (selected.qualifiedName !== selected.name) {
      summary.append(make("p", "qualified-name", selected.qualifiedName));
    }
    if (selected.source) {
      const source = make("div", "symbol-source");
      source.append(icon("file"), make("span", undefined, location(selected.source)));
      summary.append(source);
      const open = button("", "control source-button", "Open Source");
      open.id = "open-source";
      open.disabled = !canOpenSource();
      open.append(icon("open"), make("span", undefined, "Open Source"));
      listen(open, "click", () => openSource(selected));
      summary.append(open);
    }
    inspectorBody.append(summary);
    if (review.view) inspectorBody.append(review.detail);
    if (insights && snapshot) {
      renderInsights(
        inspectorBody,
        selected,
        tree,
        graphFilter(diagram),
        insights.graph,
        insights.scores.get(selected.id)!,
        state.mode ?? "Structure",
        insights.limit,
        switchMode,
        (node) => target(node),
        canOpenSource() ? (node, line) => openSource(node, undefined, line) : undefined,
      );
    }

    if (selected.signature) {
      const signature = section("Signature");
      signature.append(make("pre", "code-block", selected.signature));
      inspectorBody.append(signature);
    }
    if (selected.doc) {
      const docs = section("Documentation");
      const toggle = button("Raw", "doc-toggle", "Raw docstring");
      toggle.setAttribute("aria-pressed", "false");
      const formatted = documentation(doc, selected.doc, resolveReference);
      const raw = make("div", "doc-text is-raw", selected.doc);
      toggle.addEventListener("click", () => {
        if (raw.parentElement) raw.replaceWith(formatted);
        else formatted.replaceWith(raw);
        toggle.setAttribute("aria-pressed", String(!!raw.parentElement));
      });
      docs.firstElementChild!.append(toggle);
      docs.append(formatted);
      inspectorBody.append(docs);
    }
    if (selected.bases.length) {
      const bases = section("Bases");
      const list = make("ul", "code-list");
      for (const base of selected.bases) list.append(make("li", undefined, base));
      bases.append(list);
      inspectorBody.append(bases);
    }
    renderMembers(selected);
    renderAttributes(selected);
    const enclosing = scopeModule(selected);
    if (enclosing?.imports.length) {
      const imports = section("Module imports");
      imports.append(make("p", "section-context", enclosing.qualifiedName));
      const list = make("ul", "code-list");
      for (const statement of enclosing.imports) list.append(make("li", undefined, statement));
      imports.append(list);
      inspectorBody.append(imports);
    }
    inspectorBody.scrollTop = previousId === selected.id ? previousTop : 0;

    if (memberId) {
      const members = inspectorBody.querySelectorAll<HTMLButtonElement>("[data-member-id]");
      const replacement = [...members].find((member) => member.dataset.memberId === memberId) ?? members[0];
      if (replacement) {
        for (const member of members) member.tabIndex = member === replacement ? 0 : -1;
        replacement.focus();
      } else {
        inspectorBody.querySelector<HTMLButtonElement>("#open-source")?.focus();
      }
    } else if (focusSource) {
      inspectorBody.querySelector<HTMLButtonElement>("#open-source")?.focus();
    } else if (attributeControl) {
      [...inspectorBody.querySelectorAll<HTMLButtonElement>("[data-attribute-open]")]
        .find((control) => control.dataset.attributeOpen === attributeControl)
        ?.focus();
    }
  }

  function renderMembers(selected: TreeNode): void {
    if (!index || !tree) return;
    const owner = canFocus(selected, index) ? selected : (index.nodes.get(selected.parentId ?? "") ?? selected);
    if (memberOwnerId !== owner.id) {
      memberOwnerId = owner.id;
      memberLimit = PAGE_SIZE;
    }
    const members = tree.children.get(owner.id) ?? [];
    if (members.length === 0) return;
    const group = section("Members");
    group.classList.add("members");
    group.append(make("p", "section-context", `${owner.name} · ${members.length.toLocaleString()}`));
    const list = make("ul", "member-list");
    list.setAttribute("aria-label", `Members of ${owner.qualifiedName}`);
    for (const node of members.slice(0, memberLimit)) {
      const row = make("li");
      const control = button("", `member kind-${node.kind}`);
      control.dataset.memberId = node.id;
      control.tabIndex = node.id === selected.id || (node === members[0] && !members.includes(selected)) ? 0 : -1;
      control.setAttribute("aria-pressed", String(node.id === selected.id));
      control.title = `${KINDS[node.kind]} ${node.qualifiedName}`;
      control.append(
        kindMark(node),
        make("span", "member-name", node.name),
        make("span", "member-kind", KINDS[node.kind]),
      );
      listen(control, "click", () => changeSelection(node));
      row.append(control);
      list.append(row);
    }
    listen<KeyboardEvent>(list, "keydown", (event) => {
      const controls = [...list.querySelectorAll<HTMLButtonElement>("button")];
      const current = controls.indexOf(doc.activeElement as HTMLButtonElement);
      if (current === -1) return;
      if (event.key === " " || event.key === "Spacebar") {
        event.preventDefault();
        zoomTo(members[current]);
        return;
      }
      const offsets: Record<string, number> = {
        ArrowUp: current - 1,
        ArrowDown: current + 1,
        Home: 0,
        End: controls.length - 1,
      };
      if (!(event.key in offsets)) return;
      event.preventDefault();
      const next = clamp(offsets[event.key], 0, controls.length - 1);
      controls[current].tabIndex = -1;
      controls[next].tabIndex = 0;
      controls[next].focus();
    });
    group.append(list);
    if (memberLimit < members.length) {
      const more = button("Show more members", "control more-members");
      listen(more, "click", () => {
        const firstNewItem = memberLimit;
        memberLimit += PAGE_SIZE;
        renderInspector();
        const next = inspectorBody.querySelectorAll<HTMLButtonElement>("[data-member-id]")[firstNewItem];
        if (next) {
          const current = inspectorBody.querySelector<HTMLButtonElement>('[data-member-id][tabindex="0"]');
          if (current) current.tabIndex = -1;
          next.tabIndex = 0;
          next.focus();
        }
      });
      group.append(more);
    }
    inspectorBody.append(group);
  }

  function renderAttributes(selected: TreeNode): void {
    const attributes = selected.attributes
      .map((attribute, position) => ({ attribute, position }))
      .filter(({ attribute }) => !state.publicOnly || attribute.public);
    if (attributes.length === 0) return;
    const group = section("Attributes");
    const list = make("ul", "attribute-list");
    for (const { attribute, position } of attributes) {
      const row = make("li", "attribute");
      const name = make("span", "attribute-name", attribute.name);
      if (attribute.annotation) name.append(make("span", "annotation", `: ${attribute.annotation}`));
      const heading = make("div", "attribute-heading");
      heading.append(name);
      if (attribute.source) {
        const open = button("", "control attribute-source", `Open source for ${attribute.name}`);
        open.dataset.attributeOpen = String(position);
        open.disabled = !canOpenSource();
        open.title = location(attribute.source);
        open.append(icon("open"));
        listen(open, "click", () => openSource(selected, position));
        heading.append(open);
      }
      row.append(heading);
      if (attribute.doc) row.append(documentation(doc, attribute.doc, resolveReference));
      if (attributeIndex === position) row.dataset.attributeRevealed = "";
      list.append(row);
    }
    group.append(list);
    inspectorBody.append(group);
  }

  function renderStatus(): void {
    const issues = snapshot?.issues ?? [];
    const category = stale || failure || issues.length ? "warning" : scanning ? "scanning" : "ready";
    let primary = "Waiting for Explorer";
    if (stale) primary = scanning ? "Map is stale · Retrying" : "Map is stale";
    else if (failure && !scanning) primary = "Scan failed";
    else if (scanning) primary = "Scanning saved files…";
    else if (snapshot && issues.length > 0) {
      primary = `${snapshot.filesParsed.toLocaleString()} of ${amount(snapshot.filesSeen, "file")} parsed · ${amount(issues.length, "issue")}`;
    } else if (snapshot) primary = `${amount(snapshot.filesParsed, "file")} parsed`;
    const detail =
      notice ??
      (stale || !scanning ? failure : undefined) ??
      (issues[0] ? (issues[0].path ?? issues[0].message) : undefined);
    status.dataset.status = category;
    statusMessage.replaceChildren(make("span", "status-dot"), make("strong", undefined, primary));
    if (detail) statusMessage.append(make("span", "status-detail", ` · ${detail}`));
    retry.hidden = !failure;
    retry.disabled = scanning;
    diagnostics.hidden = issues.length === 0;
    diagnosticsSummary.textContent = "View issues";
    diagnosticList.replaceChildren(
      ...issues.map((issue) => {
        const row = make("li");
        row.append(make("strong", undefined, issue.path ?? issue.code), make("p", undefined, issue.message));
        return row;
      }),
    );
  }

  function zoomAt(viewport: Viewport, scale: number, x: number, y: number): Viewport {
    const boundedScale = clamp(scale, 1, MAX_SCALE);
    const ratio = boundedScale / viewport.scale;
    return { scale: boundedScale, x: x - (x - viewport.x) * ratio, y: y - (y - viewport.y) * ratio };
  }

  function setViewport(viewport: Viewport, immediate = false): void {
    state = { ...state, viewport: clampViewport(viewport) };
    if (immediate || !window.requestAnimationFrame) {
      renderTiles();
      persist();
    } else if (!frameRequest) {
      frameRequest = window.requestAnimationFrame(() => {
        frameRequest = 0;
        renderTiles();
        persist();
      });
    }
  }

  function stepZoom(ratio: number): void {
    const { width, height } = dimensions;
    setViewport(zoomAt(state.viewport, state.viewport.scale * ratio, width / 2, height / 2), true);
  }

  function position(event: MouseEvent): { x: number; y: number } {
    const bounds = stage.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  function gesture(): { x: number; y: number; distance: number } | undefined {
    const [first, second] = pointers.values();
    if (!first) return;
    if (!second) return { ...first, distance: 0 };
    return {
      x: (first.x + second.x) / 2,
      y: (first.y + second.y) / 2,
      distance: Math.hypot(first.x - second.x, first.y - second.y),
    };
  }

  listen(refresh, "click", requestRefresh);
  listen(retry, "click", requestRefresh);
  listen(zoomIn, "click", () => stepZoom(1.25));
  listen(zoomOut, "click", () => stepZoom(0.8));
  listen(fit, "click", () => setViewport(FIT, true));
  listen(publicControl, "change", () => {
    if (!index) return;
    state = { ...state, publicOnly: publicControl.checked };
    tree = visibleTree(index, state.publicOnly);
    const selection = state.selectedId;
    const focus = state.focusedId;
    reconcile();
    if (focus !== state.focusedId) state = { ...state, viewport: { ...FIT } };
    if (
      selection !== state.selectedId ||
      (state.publicOnly &&
        attributeIndex !== undefined &&
        !index.nodes.get(state.selectedId!)!.attributes[attributeIndex]?.public)
    )
      attributeIndex = undefined;
    memberLimit = PAGE_SIZE;
    notice = undefined;
    render();
    persist();
  });
  listen(search, "input", () => {
    state = { ...state, query: search.value };
    searchOpen = true;
    renderSearch();
    persist();
  });
  listen(search, "focus", () => {
    searchOpen = true;
    renderSearch();
  });
  listen(searchWrap, "focusout", (event: FocusEvent) => {
    if (event.relatedTarget && !searchWrap.contains(event.relatedTarget as Node)) {
      searchOpen = false;
      renderSearch();
    }
  });
  listen(doc, "pointerdown", (event) => {
    if (searchOpen && !searchWrap.contains(event.target as Node)) {
      searchOpen = false;
      renderSearch();
    }
  });
  listen<KeyboardEvent>(searchWrap, "keydown", (event) => {
    if (searchResults.hidden) return;
    const matches = [...searchResults.querySelectorAll<HTMLButtonElement>("button")];
    if (!matches.length) return;
    const current = matches.indexOf(doc.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      matches[clamp(current + 1, 0, matches.length - 1)].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (current <= 0) search.focus();
      else matches[current - 1].focus();
    } else if (event.key === "Enter" && current === -1) {
      event.preventDefault();
      matches[0].click();
    }
  });
  listen<KeyboardEvent>(doc, "keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && !search.disabled) {
      event.preventDefault();
      search.focus();
      search.select();
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (searchOpen) {
        if (searchResults.contains(doc.activeElement)) search.focus();
        searchOpen = false;
        renderSearch();
      } else if (diagnostics.open) {
        diagnostics.open = false;
        diagnosticsSummary.focus();
      } else {
        stepOut();
      }
    }
  });
  listen<WheelEvent>(
    stage,
    "wheel",
    (event) => {
      if (!tree) return;
      event.preventDefault();
      const { x, y } = position(event);
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? dimensions.height : 1;
      setViewport(zoomAt(state.viewport, state.viewport.scale * Math.exp(-event.deltaY * unit * 0.002), x, y));
    },
    { passive: false },
  );
  listen<KeyboardEvent>(stage, "keydown", (event) => {
    if (event.key === " " && event.target === stage) {
      const selected = index?.nodes.get(state.selectedId ?? "");
      if (!selected) return;
      event.preventDefault();
      zoomTo(selected);
      return;
    }
    if (state.viewport.scale <= 1) return;
    const offsets: Record<string, [number, number]> = {
      ArrowLeft: [45, 0],
      ArrowRight: [-45, 0],
      ArrowUp: [0, 45],
      ArrowDown: [0, -45],
    };
    const offset = offsets[event.key];
    if (!offset) return;
    event.preventDefault();
    const { scale, x, y } = state.viewport;
    setViewport({ scale, x: x + offset[0], y: y + offset[1] });
  });
  listen<PointerEvent>(stage, "pointerdown", (event) => {
    if (!tree || (event.pointerType === "mouse" && event.button !== 0)) return;
    if (!pointers.size) dragged = false;
    pointers.set(event.pointerId, position(event));
    lastGesture = gesture();
  });
  listen<PointerEvent>(stage, "pointermove", (event) => {
    if (!pointers.has(event.pointerId) || !lastGesture) return;
    pointers.set(event.pointerId, position(event));
    const next = gesture()!;
    const dx = next.x - lastGesture.x;
    const dy = next.y - lastGesture.y;
    const pinch = lastGesture.distance > 0 && next.distance > 0;
    if (!dragged && !pinch && (state.viewport.scale === 1 || Math.hypot(dx, dy) < 4)) return;
    dragged = true;
    stage.setPointerCapture?.(event.pointerId);
    stage.classList.add("is-dragging");
    const viewport = pinch
      ? zoomAt(
          state.viewport,
          (state.viewport.scale * next.distance) / lastGesture.distance,
          lastGesture.x,
          lastGesture.y,
        )
      : state.viewport;
    lastGesture = next;
    setViewport({ ...viewport, x: viewport.x + dx, y: viewport.y + dy });
  });
  function releasePointer(event: PointerEvent): void {
    if (!pointers.delete(event.pointerId)) return;
    lastGesture = gesture();
    if (!pointers.size) stage.classList.remove("is-dragging");
  }
  listen<PointerEvent>(window, "pointerup", releasePointer);
  listen<PointerEvent>(window, "pointercancel", releasePointer);

  function measure(): void {
    if (!stage.clientWidth || !stage.clientHeight) return;
    dimensions = { width: stage.clientWidth, height: stage.clientHeight };
    renderTiles();
    persist();
  }

  const observer = typeof window.ResizeObserver === "function" ? new window.ResizeObserver(measure) : undefined;
  observer?.observe(stage);
  listen(window, "resize", measure);

  render();
  measure();
  const subscription = port.receive(receive);
  port.send({ v: 1, type: "ready" });

  return {
    dispose() {
      lifecycle.abort();
      observer?.disconnect();
      if (frameRequest) window.cancelAnimationFrame(frameRequest);
      subscription.dispose();
      element.replaceChildren();
    },
  };
}
