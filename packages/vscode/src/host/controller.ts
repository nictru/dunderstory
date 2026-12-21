import { reviewFindings } from "../../../../contract/review";
import type { Health, Point } from "../../../../contract/quality";
import type { EventData, ReviewIntent, ReviewView, Sample } from "../../../../contract/review";
import { Dunderstory, type Baseline, type History, type Result } from "./project";
import { digest } from "./history/store";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { sourceFile } from "./source";

export interface ReviewUI {
  pick(
    title: string,
    items: { label: string; id: string; description?: string }[],
  ): Promise<string | undefined>;
  input(title: string, value?: string): Promise<string | undefined>;
  confirm(message: string): Promise<boolean>;
  copy(text: string): PromiseLike<void>;
  configure(limit?: number): Promise<void>;
  problems(health?: Health): void;
}

const head: Baseline = { kind: "head", id: "HEAD" };
const reason = (e: unknown) => (e instanceof Error ? e.message : "Review unavailable.");

export class ReviewController {
  private live?: Result;
  private current?: Result;
  private base?: Point;
  private choice?: Baseline;
  private changes = false;
  private rendered?: { pair: number; id?: string; text: string };
  private detail?: AbortController;
  private foreground?: AbortController;
  private background?: AbortController;
  private samples: Sample[] = [];
  private rows?: History;
  private emit?: (e: EventData) => void;
  private focus?: string;
  private progress = "";
  private withChurn = false;
  private baseLabel = "";
  private pair = 0;
  constructor(
    readonly points: Dunderstory,
    readonly ui: ReviewUI,
  ) {
    this.focus = points.repo.focus;
    if (points.repo.git) this.choice = head;
  }
  get liveHealth() {
    return this.live?.health;
  }
  get historical() {
    return !!this.current && this.current.health.point.id !== this.live?.health.point.id;
  }
  invalidate() {
    this.detail?.abort();
    this.foreground?.abort();
    this.cancelHistory();
    this.progress = "";
    this.ui.problems();
    this.emit = undefined;
  }
  detach() {
    this.detail?.abort();
    this.foreground?.abort();
    this.cancelHistory();
    this.emit = undefined;
    this.returnLive();
    this.changes = false;
    this.samples = [];
    this.rows = undefined;
    this.progress = "";
    this.ui.problems(this.liveHealth);
  }
  async validateSource(path: string) {
    const { canonical } = await sourceFile(this.points.repo.root, path);
    if (this.historical || digest(await readFile(canonical)) !== this.live?.health.point.digests[path])
      throw Error("Source changed. Refresh the saved map first.");
  }
  async scan(signal: AbortSignal) {
    const result = await this.points.analyze({ signal, churn: this.withChurn });
    signal.throwIfAborted();
    this.current = this.live = result;
    this.base = undefined;
    this.baseLabel = "";
    this.samples = [];
    this.rows = undefined;
    this.progress = "";
    return result.health.point.snapshot;
  }
  connect(emit: (e: EventData) => void) {
    this.emit = emit;
    this.show();
    this.status("");
    this.trends(!!this.background);
    if (this.changes && !this.current?.changes)
      void this.run("Comparing saved work…", (signal) => this.compare(signal));
  }
  refocus(path: string) {
    this.focus = path;
    this.show();
  }
  private show() {
    this.detail?.abort();
    if (!this.emit || !this.current) return;
    const { health, changes, architecture } = this.current;
    const { point, findings, values, observations, cycles } = health;
    const { repo, options, warnings } = this.points;
    const view: ReviewView = {
      point: point.id,
      pair: ++this.pair,
      mode: this.changes ? "Changes" : "Health",
      focus: this.focus,
      git: repo.git,
      findings,
      values,
      observations,
      cycles,
      architecture,
      coverage: point.coverage,
      thresholds: options.policy.thresholds,
      gaps: [
        ...new Set([
          ...(repo.git ? [] : ["No Git worktree available. Compare saved checkpoints instead."]),
          ...(!this.points.store ? ["Workspace storage unavailable. Named checkpoints are disabled."] : []),
          ...warnings,
          ...health.gaps,
          ...(this.changes ? (changes?.gaps ?? []) : []),
        ]),
      ],
      historical: this.historical ? point.snapshot : undefined,
      changes: this.changes ? changes : undefined,
      baseline: this.changes && this.base ? this.baseLabel : undefined,
      previous:
        this.changes && this.base
          ? Object.fromEntries(this.base.snapshot.nodes.map((n) => [n.id, n.qualifiedName]))
          : undefined,
    };
    this.focus = undefined;
    this.emit({ type: "view", view });
    this.ui.problems(this.historical ? undefined : this.live?.health);
  }
  private lastStatus = "";
  private status(text: string) {
    this.lastStatus = text;
    this.emit?.({ type: "progress", text });
  }
  private async run(text: string, work: (signal: AbortSignal) => Promise<void>) {
    this.foreground?.abort();
    const controller = (this.foreground = new AbortController());
    this.status(text);
    try {
      await work(controller.signal);
      if (!controller.signal.aborted && this.lastStatus === text) this.status("");
    } catch (error) {
      if (!controller.signal.aborted) this.status(reason(error));
    } finally {
      if (this.foreground === controller) this.foreground = undefined;
    }
  }
  private async compare(signal: AbortSignal, choice?: Baseline) {
    const result = this.current!;
    const target = result.health.point;
    const earlier = this.historical
      ? this.rows?.[this.rows.findIndex((r) => r.id === target.id) + 1]
      : undefined;
    const selected =
      choice ??
      (this.historical ? (earlier ? { kind: "commit" as const, id: earlier.id } : undefined) : this.choice);
    if (!selected) throw Error("Choose a checkpoint or an earlier commit to compare.");
    const { base, label, ...next } = await this.points.compare(selected, {
      signal,
      target,
      churn: this.withChurn || this.historical,
    });
    signal.throwIfAborted();
    if (!this.historical) this.choice = selected;
    this.current = next;
    this.base = base;
    this.changes = true;
    this.baseLabel = label;
    this.show();
  }
  private async choose(signal: AbortSignal): Promise<Baseline | undefined> {
    const { repo, store } = this.points;
    const saved = (await store?.list().catch(() => [])) ?? [];
    const options = saved.map((s) => ({ id: s.id, label: s.label, description: s.date }));
    if (repo.git)
      options.unshift(
        { id: "HEAD", label: "HEAD", description: "Current commit" },
        { id: "commit", label: "Choose a commit…", description: "Pinned commit ID" },
        { id: "branch", label: "Common ancestor with branch…", description: "Merge base with HEAD" },
      );
    if (!options.length) throw Error("Save your first checkpoint to compare this workspace.");
    const id = await this.ui.pick("Compare with", options);
    if (!id) return;
    if (id === "HEAD") return head;
    if (id === "commit") {
      const ref = (await this.ui.input("Local commit ID"))?.trim();
      if (!ref) return;
      if (!/^[a-f0-9]{7,64}$/i.test(ref)) throw Error("Enter a hexadecimal commit ID.");
      return { kind: "commit", id: await this.points.resolve(ref, false, signal) };
    }
    if (id === "branch") {
      const ref = await this.ui.pick(
        "Choose a branch",
        (await this.points.refs(signal)).map((id) => ({ label: id, id })),
      );
      return ref ? { kind: "branch", id: ref } : undefined;
    }
    return { kind: "checkpoint", id };
  }
  private async manage(signal: AbortSignal) {
    const store = this.points.store;
    if (!store) throw Error("Workspace storage unavailable.");
    const list = await store.list();
    const id = await this.ui.pick("Manage local data", [
      { id: "history", label: "Clear cached Git history" },
      { id: "all", label: "Delete all named checkpoints" },
      ...list.map((s) => ({
        label: s.label,
        id: s.id,
        description: s.date + " · " + Math.ceil(s.bytes / 1024) + " KiB",
      })),
    ]);
    signal.throwIfAborted();
    if (!id) return;
    if (id === "history") {
      if (await this.ui.confirm("Clear cached history for this repository?")) {
        signal.throwIfAborted();
        this.cancelHistory();
        await store.trim(true);
        this.samples = [];
        this.rows = undefined;
        this.trends(false);
      }
      return;
    }
    if (id !== "all") {
      const action = await this.ui.pick("Checkpoint", [
        { id: "rename", label: "Rename" },
        { id: "delete", label: "Delete" },
      ]);
      if (!action) return;
      if (action === "rename") {
        const saved = await store.load(id);
        const label = (await this.ui.input("Rename checkpoint", saved.label))?.trim();
        if (label) await store.save(saved.point, label, id, signal);
        return;
      }
    }
    if (await this.ui.confirm(id === "all" ? "Delete all named checkpoints?" : "Delete this checkpoint?")) {
      signal.throwIfAborted();
      for (const item of list) if (id === "all" || id === item.id) await store.remove(item.id);
      if (this.choice?.kind === "checkpoint" && (id === "all" || this.choice.id === id)) {
        this.choice = undefined;
        this.returnLive();
        this.changes = false;
        this.show();
      }
    }
  }
  private returnLive() {
    this.current = this.live;
    this.base = undefined;
    this.baseLabel = "";
  }
  revealLive() {
    if (!this.historical) return;
    this.foreground?.abort();
    this.returnLive();
    this.changes = false;
    this.show();
    this.status("Returned to saved work.");
  }
  private cancelHistory() {
    this.background?.abort();
    this.background = undefined;
  }
  private trends(running: boolean) {
    this.emit?.({ type: "trends", samples: [...this.samples], progress: this.progress, running });
  }
  private async timeline(range: boolean) {
    this.cancelHistory();
    const task = (this.background = new AbortController()),
      signal = task.signal;
    try {
      const dates = range ? await this.ui.input("Date range · YYYY-MM-DD to YYYY-MM-DD") : undefined;
      signal.throwIfAborted();
      if (range && !dates) return;
      const [since, until] = dates?.split(" to ") ?? [];
      if (
        dates &&
        (!since ||
          !until ||
          ![since, until].every((x) => /^\d{4}-\d\d-\d\d$/.test(x) && Number.isFinite(Date.parse(x))) ||
          since > until)
      )
        throw Error("Use YYYY-MM-DD to YYYY-MM-DD.");
      this.progress = "Loading local commits…";
      this.trends(true);
      const rows = await this.points.history(
        range ? 300 : 30,
        since,
        until ? until + "T23:59:59.999Z" : undefined,
        signal,
      );
      signal.throwIfAborted();
      this.rows = rows;
      this.samples = rows.map(({ id, date }) => ({ id, date }));
      this.progress = rows.length ? "0 / " + rows.length : "No relevant commits";
      this.trends(true);
      for (const [i, row] of rows.entries()) {
        signal.throwIfAborted();
        try {
          const point = await this.points.get(signal, row.id, row.date);
          const result = await this.points.score(point, signal, undefined, rows.slice(i));
          signal.throwIfAborted();
          this.samples[i].values = result.health.values[point.snapshot.rootId];
          if (point.snapshot.issues.length) this.samples[i].error = "Incomplete scan";
        } catch (error) {
          signal.throwIfAborted();
          this.samples[i].error = reason(error);
        }
        this.progress =
          i +
          1 +
          " / " +
          rows.length +
          (rows.shallow ? " · shallow history" : "") +
          (range && rows.length === 300 ? " · first 300" : "");
        this.trends(true);
      }
    } catch (error) {
      if (!signal.aborted) this.progress = reason(error);
    } finally {
      if (this.background === task) {
        this.background = undefined;
        this.trends(false);
      }
    }
  }
  async receive(input: ReviewIntent) {
    const { action, id } = input;
    if (input.pair !== undefined && this.pair !== input.pair) return;
    const current = this.current;
    if (!current || !this.emit) return;
    const { health } = current;
    const point = health.point;
    if (action === "impact" && id) {
      const offset = input.offset ?? 0;
      this.detail?.abort();
      const { signal } = (this.detail = new AbortController());
      try {
        const paths = await this.points.impact(
          health,
          id,
          [input.kind ?? "all"],
          input.depth ?? 2,
          input.includeTests ?? true,
          offset,
          signal,
        );
        if (!signal.aborted && current === this.current)
          this.emit?.({ type: "detail", id, paths: paths.slice(0, 100), offset, more: paths.length > 100 });
      } catch (error) {
        if (!signal.aborted) this.status(reason(error));
      }
      return;
    }
    if (action === "timeline" || action === "range") {
      await this.timeline(action === "range");
      return;
    }
    if (action === "cancel") {
      this.cancelHistory();
      this.progress = "Cancelled";
      this.trends(false);
      return;
    }
    if (action === "report" || action === "copy") {
      if (
        id &&
        !point.snapshot.nodes.some((n) => n.id === id) &&
        !current.changes?.matches.some((m) => m.before === id)
      )
        return;
      if (this.changes && !current.changes) throw Error("Choose an available baseline first.");
      const changes = this.changes ? current.changes : undefined;
      const finding =
        input.finding === undefined ? undefined : reviewFindings(health.findings, changes)[input.finding];
      if (input.finding !== undefined && (!finding || finding.id !== id)) return;
      const pair = this.pair;
      await this.run("Preparing Markdown…", async (signal) => {
        const cached =
          !finding && this.rendered?.pair === pair && this.rendered.id === id
            ? this.rendered.text
            : undefined;
        const text = cached ?? (await this.points.report(health, changes, id, finding, signal));
        if (signal.aborted || current !== this.current || pair !== this.pair) return;
        if (action === "report") {
          if (!finding) this.rendered = { pair, id, text };
          this.emit?.({ type: "report", text });
        } else {
          await this.ui.copy(text);
          this.status("Markdown evidence copied.");
        }
      });
      return;
    }
    await this.run("Updating review…", async (signal) => {
      switch (action) {
        case "limit":
          if (input.value) await this.ui.configure(input.value);
          break;
        case "settings":
          await this.ui.configure();
          break;
        case "manage":
          await this.manage(signal);
          break;
        case "health":
          this.changes = false;
          this.show();
          break;
        case "changes":
          this.changes = true;
          this.show();
          await this.compare(signal);
          break;
        case "baseline": {
          const choice = await this.choose(signal);
          signal.throwIfAborted();
          if (choice) await this.compare(signal, choice);
          break;
        }
        case "save": {
          const store = this.points.store;
          if (!store || this.historical)
            throw Error("Checkpoint capture requires saved work and workspace storage.");
          const label = (
            await this.ui.input(
              "Save checkpoint · saved files only · " +
                point.snapshot.filesParsed +
                " files" +
                (point.snapshot.issues.length ? " · incomplete" : ""),
            )
          )?.trim();
          if (!label) return;
          if (point.snapshot.issues.length && !(await this.ui.confirm("Save this incomplete analysis?")))
            return;
          signal.throwIfAborted();
          const saved = await store.save({ ...point, id: randomUUID() }, label, undefined, signal);
          signal.throwIfAborted();
          if (!this.choice) this.choice = { kind: "checkpoint", id: saved };
          this.status("Saved checkpoint · " + label);
          break;
        }
        case "point": {
          const i = this.rows?.findIndex((r) => r.id === id) ?? -1;
          if (i < 0 || !this.rows) return;
          const row = this.rows[i];
          const target = await this.points.get(signal, row.id, row.date);
          const next = await this.points.score(target, signal, undefined, this.rows.slice(i));
          signal.throwIfAborted();
          this.current = next;
          this.base = undefined;
          this.show();
          if (this.changes) await this.compare(signal);
          break;
        }
        case "live":
          this.returnLive();
          this.show();
          if (this.changes) await this.compare(signal);
          break;
        case "churn": {
          if (this.historical || point.churn) return;
          this.withChurn = true;
          const updated = { ...point };
          await this.points.addChurn(updated, signal);
          const next = await this.points.score(updated, signal, this.base);
          signal.throwIfAborted();
          this.live = this.current = next;
          if (this.changes) await this.compare(signal);
          else this.show();
          break;
        }
      }
    });
  }
}
