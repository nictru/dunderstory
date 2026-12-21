import { isReviewIntent, type ReviewEvent } from "../../../../contract/review";
import type { ReviewController } from "./controller";
import {
  isMapMessage,
  isSnapshot,
  type HostMessage,
  type Snapshot,
  type Source,
} from "../../../../contract/protocol";

export interface Disposable {
  dispose(): void;
}

export interface PanelPort extends Disposable {
  reveal(): void;
  sendReview?(message: ReviewEvent): void;
  setLabel?(label: string): void;
  send(message: HostMessage): boolean | PromiseLike<boolean>;
  onMessage(listener: (message: unknown) => void): Disposable;
  onDispose(listener: () => void): Disposable;
}

export interface Root {
  path: string;
  watchPath?: string;
  review?: ReviewController;
  onDirty?(doc: import("vscode").TextDocument): void;
  label: string;
}

interface Location {
  path: string;
  line: number;
  isSaved(): boolean;
}

type Recovery = "explore" | "refresh";

export class NavigationProblem extends Error {
  constructor(
    message: string,
    readonly recovery?: Recovery,
  ) {
    super(message);
  }
}

export interface SessionPort<Folder> {
  chooseFolder(folder: Folder | undefined, signal: AbortSignal): Promise<Root | undefined>;
  createPanel(label: string): PanelPort;
  watch(root: Root, onChange: () => void): Disposable;
  schedule(onElapsed: () => void, delay: number): Disposable;
  scan(root: Root, signal: AbortSignal): Promise<unknown>;
  activeLocation(root: Root): Promise<Location>;
  openSource(root: Root, source: Source, isCurrent: () => boolean, beside?: boolean): Promise<void>;
  state?(root?: Root, status?: Status): void;
  retain?(root: Root): boolean;
  explain(message: string, recovery?: Recovery): void;
}

type Revision = { revision: number; data: Snapshot };
export type Status = { type: "scanning" } | { type: "failure"; message: string; stale: boolean };
type Reveal = Extract<HostMessage, { type: "reveal" }>;

interface Scope {
  root: Root;
  token: string;
  generation: number;
  watcher?: Disposable;
  timer?: Disposable;
  requested: boolean;
  snapshot?: Revision;
  status?: Status;
  pendingReveal?: { message: Reveal; isSaved: Location["isSaved"] };
}

export class ExplorerSession<Folder> implements Disposable {
  private panel?: PanelPort;
  private panelListeners: Disposable[] = [];
  private panelReady = false;
  private disposed = false;
  private choosing?: { controller: AbortController; map: boolean };
  private retrySelection?: { folder: Folder; map: boolean };
  private sequence = 0;
  private revision = 0;
  private scope?: Scope;
  private active?: AbortController;

  constructor(private readonly port: SessionPort<Folder>) {}

  get root() {
    return this.scope?.root;
  }

  // The sidebar and Problems can own a scan even when no editor tab exists.
  async analyzeFolder(folder: Folder): Promise<void> {
    await this.select(folder, false);
  }

  releaseIfIdle() {
    if (!this.panel && !this.scope && !this.choosing?.map) this.choosing?.controller.abort();
    if (!this.panel && this.scope && !this.port.retain?.(this.scope.root)) this.stopScope();
  }

  async exploreFolder(folder?: Folder): Promise<void> {
    await this.select(folder, true);
  }

  private async select(folder: Folder | undefined, map: boolean): Promise<void> {
    if (this.disposed) return;

    if (this.choosing?.map && !map) return;
    this.choosing?.controller.abort();
    const controller = new AbortController();
    this.choosing = { controller, map };
    if (!map && !this.scope) this.port.state?.(undefined, { type: "scanning" });
    try {
      const root = await this.port.chooseFolder(folder, controller.signal);
      if (controller.signal.aborted) return;
      if (!root) {
        if (!this.scope && !map) this.port.state?.();
        return;
      }
      this.retrySelection = undefined;
      if (map) this.showMap(root);
      if (map || this.panel || this.port.retain?.(root)) this.open(root);
      else this.port.state?.();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!this.scope && folder !== undefined) {
        this.retrySelection = { folder, map };
        this.port.state?.(undefined, { type: "failure", message: errorMessage(error), stale: false });
      }
      if (error instanceof NavigationProblem) this.explain(error);
      else
        this.port.explain(errorMessage(error), !this.scope && folder !== undefined ? "refresh" : "explore");
    } finally {
      if (this.choosing?.controller === controller) this.choosing = undefined;
    }
  }

  async refresh(): Promise<void> {
    if (this.scope) {
      this.request(this.scope, true);
    } else if (this.retrySelection) {
      await this.select(this.retrySelection.folder, this.retrySelection.map);
    } else if (!this.disposed) {
      this.port.explain("Choose a folder to refresh Dunderstory.", "explore");
    }
  }

  async revealCurrentSymbol(): Promise<void> {
    const scope = this.scope;
    if (this.disposed) return;
    if (!scope) {
      this.port.explain("Choose a folder before revealing a symbol.", "explore");
      return;
    }

    try {
      const snapshot = this.currentSnapshot(scope);
      const location = await this.port.activeLocation(scope.root);
      if (!this.isCurrent(scope, snapshot)) return;
      const target = innermostSpan(location, snapshot.data);
      if (!target) {
        throw new NavigationProblem(
          "This file has no saved definitions in the map. Refresh the map or choose another file.",
          "refresh",
        );
      }
      scope.root.review?.revealLive();
      scope.pendingReveal = {
        message: { v: 1, type: "reveal", scope: scope.token, revision: snapshot.revision, ...target },
        isSaved: location.isSaved,
      };
      this.showMap(scope.root);
      this.deliverReveal(scope);
    } catch (error) {
      if (this.scope === scope) this.explain(error);
    }
  }

  openMap() {
    if (this.scope) this.showMap(this.scope.root);
  }

  async navigate(root: Root, source: Source, map: boolean) {
    const scope = this.scope;
    if (!scope || scope.root !== root) return;
    try {
      const snapshot = this.currentSnapshot(scope);
      root.review?.revealLive();
      await root.review?.validateSource(source.path);
      const current = () => this.isCurrent(scope, snapshot) && !root.review?.historical;
      if (!current()) return;
      if (!map) return await this.port.openSource(root, source, current, !!this.panel);
      const target = innermostSpan(
        { path: source.path, line: source.startLine, isSaved: current },
        snapshot.data,
      );
      if (!target) throw new NavigationProblem("This finding has no definition in the map.", "refresh");
      scope.pendingReveal = {
        message: { v: 1, type: "reveal", scope: scope.token, revision: snapshot.revision, ...target },
        isSaved: current,
      };
      this.showMap(root);
      this.deliverReveal(scope);
    } catch (error) {
      if (this.scope === scope) this.explain(error);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }

  reset() {
    this.choosing?.controller.abort();
    this.choosing = undefined;
    this.retrySelection = undefined;
    const panel = this.panel;
    this.closePanel();
    if (this.scope) this.stopScope();
    panel?.dispose();
  }

  private showMap(root: Root): void {
    if (this.panel) {
      this.panel.reveal();
    } else {
      const panel = this.port.createPanel(root.label);
      this.panel = panel;
      this.panelListeners = [
        panel.onMessage((message) => {
          if (this.panel === panel) void this.receive(message);
        }),
        panel.onDispose(() => {
          if (this.panel === panel) this.closePanel();
        }),
      ];
    }
  }

  private open(root: Root): void {
    if (this.scope?.root.path === root.path) {
      if (root.review) {
        this.scope.root.review?.refocus(root.review.points.repo.focus);
        this.scope.root.label = root.label;
        this.panel?.setLabel?.(root.label);
      }
      return;
    }
    this.stopScope();
    this.panel?.setLabel?.(root.label);
    const scope: Scope = { root, token: String(++this.sequence), generation: 0, requested: false };
    this.scope = scope;
    scope.watcher = this.port.watch(root, () => {
      if (this.scope === scope) this.request(scope, false);
    });
    this.send({ v: 1, type: "reset", scope: scope.token, label: root.label });
    this.request(scope, true);
  }

  private request(scope: Scope, immediate: boolean): void {
    scope.root.review?.invalidate();
    const generation = ++scope.generation;
    scope.requested = immediate;
    scope.timer?.dispose();
    scope.timer = undefined;
    scope.pendingReveal = undefined;
    this.active?.abort();
    scope.status = { type: "scanning" };
    this.port.state?.(scope.root, scope.status);
    this.send({ v: 1, scope: scope.token, ...scope.status });

    if (immediate) {
      this.start();
    } else {
      scope.timer = this.port.schedule(() => {
        if (!this.isLatest(scope, generation)) return;
        scope.timer = undefined;
        scope.requested = true;
        this.start();
      }, 350);
    }
  }

  private start(): void {
    const scope = this.scope;
    if (!scope?.requested || this.active) return;
    scope.requested = false;
    const controller = new AbortController();
    this.active = controller;
    void this.run(scope, scope.generation, controller);
  }

  private async run(scope: Scope, generation: number, controller: AbortController): Promise<void> {
    try {
      const data = await this.port.scan(scope.root, controller.signal);
      if (!this.isLatest(scope, generation)) return;
      if (!isSnapshot(data))
        throw new Error("Python returned an invalid Dunderstory snapshot. Retry the scan.");
      if (data.filesSeen > 0 && data.filesParsed === 0) {
        const issue = data.issues[0];
        const detail = issue ? ` ${issue.path ? `${issue.path}: ` : ""}${issue.message}` : "";
        throw new Error(`Dunderstory could not parse any Python files in this folder.${detail}`);
      }
      scope.snapshot = { revision: ++this.revision, data };
      scope.status = undefined;
      this.port.state?.(scope.root);
      if (!this.panelReady) scope.root.review?.ui.problems(scope.root.review.liveHealth);
      this.send({ v: 1, type: "snapshot", scope: scope.token, ...scope.snapshot });
      this.connect(scope);
    } catch (error) {
      if (this.isLatest(scope, generation)) {
        scope.status = { type: "failure", message: errorMessage(error), stale: Boolean(scope.snapshot) };
        this.port.state?.(scope.root, scope.status);
        this.send({ v: 1, scope: scope.token, ...scope.status });
      }
    } finally {
      this.active = undefined;
      this.start();
    }
  }

  private isLatest(scope: Scope, generation: number): boolean {
    return this.scope === scope && generation === scope.generation;
  }

  private currentSnapshot(scope: Scope): Revision {
    if (scope.status?.type === "scanning") {
      throw new NavigationProblem("Dunderstory is scanning this folder. Try again when the scan finishes.");
    }
    if (!scope.snapshot || scope.status?.type === "failure") {
      throw new NavigationProblem(
        "Dunderstory needs a successful scan before opening or revealing source.",
        "refresh",
      );
    }
    return scope.snapshot;
  }

  private isCurrent(scope: Scope, snapshot: Revision): boolean {
    return this.scope === scope && scope.snapshot === snapshot && !scope.status;
  }

  private connect(scope: Scope) {
    const snapshot = scope.snapshot;
    if (!this.panelReady || !snapshot || scope.status) return;
    scope.root.review?.connect((event) => {
      if (this.isCurrent(scope, snapshot))
        this.panel?.sendReview?.({ v: 2, scope: scope.token, revision: snapshot.revision, ...event });
    });
  }

  private async receive(input: unknown): Promise<void> {
    if (isReviewIntent(input)) {
      const scope = this.scope;
      if (
        scope &&
        input.scope === scope.token &&
        !scope.status &&
        input.revision === scope.snapshot?.revision
      ) {
        try {
          await scope.root.review?.receive(input);
        } catch (error) {
          if (scope === this.scope)
            this.send({ v: 1, scope: scope.token, type: "notice", message: errorMessage(error) });
        }
      }
      return;
    }
    if (!isMapMessage(input)) return;
    const scope = this.scope;
    if (input.type === "ready") {
      this.panelReady = true;
      if (!scope) return;
      this.send({ v: 1, type: "reset", scope: scope.token, label: scope.root.label });
      if (scope.snapshot) this.send({ v: 1, type: "snapshot", scope: scope.token, ...scope.snapshot });
      if (scope.status) this.send({ v: 1, scope: scope.token, ...scope.status });
      this.connect(scope);
      this.deliverReveal(scope);
      return;
    }

    if (!scope || input.scope !== scope.token) return;
    if (input.type === "refresh") {
      this.request(scope, true);
      return;
    }

    try {
      const snapshot = this.currentSnapshot(scope);
      if (input.revision !== snapshot.revision) {
        throw new NavigationProblem(
          "The map has changed. Select the symbol in the updated map and try again.",
        );
      }
      const node = snapshot.data.nodes.find(({ id }) => id === input.id);
      const source =
        input.attributeIndex === undefined ? node?.source : node?.attributes[input.attributeIndex]?.source;
      if (!source) throw new NavigationProblem("This definition has no saved source location.");

      const { line } = input;
      if (
        line !== undefined &&
        (input.attributeIndex !== undefined || line < source.startLine || line > source.endLine)
      ) {
        throw new NavigationProblem("This line is outside the selected definition.");
      }
      const location = line === undefined ? source : { ...source, startLine: line };
      if (scope.root.review) await scope.root.review.validateSource(location.path);
      await this.port.openSource(
        scope.root,
        location,
        () => this.isCurrent(scope, snapshot) && !scope.root.review?.historical,
      );
    } catch (error) {
      if (this.scope === scope) {
        this.send({ v: 1, type: "notice", scope: scope.token, message: errorMessage(error) });
        if (error instanceof NavigationProblem && error.recovery) this.explain(error);
      }
    }
  }

  private deliverReveal(scope: Scope): void {
    const pending = scope.pendingReveal;
    if (
      !this.panelReady ||
      !pending ||
      !scope.snapshot ||
      !this.isCurrent(scope, scope.snapshot) ||
      pending.message.revision !== scope.snapshot.revision
    )
      return;
    if (!pending.isSaved()) {
      scope.pendingReveal = undefined;
      this.send({
        v: 1,
        type: "notice",
        scope: scope.token,
        message:
          "The editor changed before Dunderstory could reveal the symbol. Open its saved source and try again.",
      });
      return;
    }

    void this.send(pending.message).then((delivered) => {
      if (delivered && scope.pendingReveal === pending) scope.pendingReveal = undefined;
    });
  }

  private async send(message: HostMessage): Promise<boolean> {
    if (!this.panelReady || !this.panel) return false;
    try {
      return await this.panel.send(message);
    } catch {
      return false;
    }
  }

  private explain(error: unknown): void {
    this.port.explain(errorMessage(error), error instanceof NavigationProblem ? error.recovery : undefined);
  }

  private stopScope(): void {
    const scope = this.scope;
    this.scope = undefined;
    scope?.root.review?.invalidate();
    if (scope) this.port.state?.();
    scope?.timer?.dispose();
    scope?.watcher?.dispose();
    if (scope) {
      scope.snapshot = undefined;
      scope.pendingReveal = undefined;
    }
    this.active?.abort();
  }

  private closePanel(): void {
    this.panel = undefined;
    this.panelReady = false;
    for (const listener of this.panelListeners) listener.dispose();
    this.panelListeners = [];
    if (!this.disposed && this.scope && this.port.retain?.(this.scope.root)) {
      this.scope.pendingReveal = undefined;
      if (!this.scope.status) this.scope.root.review?.detach();
    } else this.stopScope();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Target = Pick<Reveal, "id" | "attributeIndex">;

interface Definition extends Target {
  depth: number;
  size: number;
}

function innermostSpan(location: Location, snapshot: Snapshot): Target | undefined {
  const depths = new Map<string, number>();
  let best: Definition | undefined;

  function consider(id: string, depth: number, source?: Source, attributeIndex?: number): void {
    if (source?.path !== location.path || location.line < source.startLine || location.line > source.endLine)
      return;
    const size = source.endLine - source.startLine;
    if (!best || size < best.size || (size === best.size && depth > best.depth)) {
      best = { id, depth, size, ...(attributeIndex === undefined ? {} : { attributeIndex }) };
    }
  }

  for (const node of snapshot.nodes) {
    const depth = node.parentId === null ? 0 : (depths.get(node.parentId) ?? 0) + 1;
    depths.set(node.id, depth);
    consider(node.id, depth, node.source);
    node.attributes.forEach((attribute, index) => consider(node.id, depth + 1, attribute.source, index));
  }
  if (!best) return undefined;
  const { id, attributeIndex } = best;
  return attributeIndex === undefined ? { id } : { id, attributeIndex };
}
