import { reviewFindings } from "../../../../contract/review";
import { documentation } from "./documentation";
import type { ReviewIntent, ReviewEvent, ReviewView } from "../../../../contract/review";
import { metrics, type Metric, type Finding } from "../../../../contract/quality";
import type { TreeNode } from "../../../../contract/protocol";

const labels: Record<Metric, string> = {
  cognitive: "Peak complexity",
  total: "Total complexity",
  cyclomatic: "Cyclomatic complexity",
  lines: "Code lines",
  nesting: "Nesting",
  parameters: "Parameters",
  maintainability: "Maintainability",
  fanIn: "Dependents",
  fanOut: "Dependencies",
  cycles: "Import cycles",
  inheritance: "Inheritance depth",
  cohesion: "Cohesion",
  duplication: "Duplicated lines",
  public: "Public surface",
  churn: "Recent changes",
  coverage: "Coverage",
  findings: "Findings",
};
const lower = new Set(["coverage", "cohesion", "maintainability"]);
const number = (n?: number, delta = false) =>
  n === undefined ? "—" : (delta && n > 0 ? "+" : "") + Number(n.toFixed(2));
type Intent = Omit<ReviewIntent, "type" | "v" | "revision" | "scope">;

export function createReview(
  doc: Document,
  send: (intent: Intent) => void,
  target: (id: string) => void,
  heat: (metric: Metric) => void,
) {
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
    const n = doc.createElement(tag);
    n.className = cls;
    n.textContent = text;
    return n;
  }
  function button(text: string, fn: () => void, cls = "control") {
    const b = el("button", cls, text);
    b.type = "button";
    b.onclick = fn;
    return b;
  }
  function select(label: string, choices: [string, string][], fn: (key: string) => void) {
    const s = el("select");
    s.setAttribute("aria-label", label);
    for (const [key, text] of choices) {
      const option = el("option", "", text);
      option.value = key;
      s.append(option);
    }
    s.onchange = () => fn(s.value);
    return s;
  }
  function group(title: string, open = false) {
    const details = el("details");
    details.open = open;
    details.append(el("summary", "", title));
    return details;
  }
  let view: ReviewView | undefined;
  let metric: Metric = "cognitive",
    selection = "",
    focus = "";
  let nodes = new Map<string, TreeNode>();
  let limit = 50,
    impactId = "",
    kind: ReviewIntent["kind"] = "all",
    depth = 2;
  let architectureOpen = false;
  const bar = el("div", "review-header"),
    actions = el("div", "review-actions");
  const modes = el("div", "review-modes");
  const health = button("Health", () => send({ action: "health" }), "view-button");
  const changes = button("Changes", () => send({ action: "changes" }), "view-button");
  modes.append(health, changes);
  const base = button("Baseline", () => send({ action: "baseline" }));
  const save = button("Save checkpoint", () => send({ action: "save" }));
  const layer = select(
    "Metric layer",
    metrics.map((k) => [k, labels[k]]),
    (key) => {
      metric = key as Metric;
      if (metric === "churn") send({ action: "churn" });
      heat(metric);
    },
  );
  const rail = el("aside", "finding-rail");
  rail.setAttribute("aria-label", "Quality findings");
  const toggle = button("Findings", () => {
    const visible = doc.defaultView!.getComputedStyle(rail).display !== "none";
    rail.dataset.show = String(!visible);
    toggle.setAttribute("aria-expanded", String(!visible));
  });
  const arch = el("section", "architecture");
  arch.setAttribute("aria-label", "Architecture");
  const timeline = el("div", "timeline");
  let lastTrends: Extract<ReviewEvent, { type: "trends" }> | undefined;
  const time = button("Timeline", () => {
    if (!timeline.hidden) {
      timeline.hidden = true;
      return;
    }
    timeline.hidden = false;
    if (!timeline.childElementCount) send({ action: "timeline" });
  });
  const live = button("Saved work", () => send({ action: "live" }));
  const point = el("span", "point");
  const progress = el("span", "review-progress");
  progress.setAttribute("role", "status");
  const more = select(
    "Review actions",
    [
      ["", "More…"],
      ["manage", "Manage local data"],
      ["settings", "Quality settings"],
      ["range", "History date range"],
      ["copy", "Copy selected evidence"],
    ],
    (key) => {
      more.value = "";
      if (key === "range") timeline.hidden = false;
      if (key) send({ action: key as Intent["action"], ...(key === "copy" ? { id: selection } : {}) });
    },
  );
  actions.append(
    modes,
    base,
    layer,
    toggle,
    save,
    time,
    button("Report", () => openReport()),
    more,
    point,
    live,
    progress,
  );
  bar.append(actions, timeline);
  bar.hidden = rail.hidden = arch.hidden = timeline.hidden = true;
  const list = el("div", "findings-list"),
    caption = el("strong"),
    gaps = group("Evidence gaps");
  const filter = select(
    "Findings scope",
    [
      ["focus", "Within focus"],
      ["all", "Repository"],
    ],
    () => renderFindings(),
  );
  const order = select(
    "Sort findings",
    [
      ["rank", "Priority"],
      ["metric", "Metric"],
    ],
    () => renderFindings(),
  );
  const top = el("div", "rail-top");
  top.append(
    caption,
    button("×", () => toggle.click(), "review-close"),
  );
  top.lastElementChild!.setAttribute("aria-label", "Hide findings");
  const filters = el("div", "rail-filters");
  filters.append(filter, order);
  rail.append(top, filters, gaps, list);
  const detail = el("section", "review-detail"),
    stats = el("div", "review-stats"),
    paths = el("div", "impact-paths");
  const impact = group("Impact");
  const impactControls = el("div", "impact-controls");
  const includeTests = el("input");
  includeTests.type = "checkbox";
  includeTests.checked = true;
  const testLabel = el("label");
  testLabel.append(includeTests, " Tests");
  const requestImpact = (offset = 0) => {
    impactId = selection;
    send({ action: "impact", id: selection, kind, depth, offset, includeTests: includeTests.checked });
  };
  includeTests.onchange = () => requestImpact();
  impactControls.append(
    select(
      "Impact relationship",
      ["all", "call", "import", "inherit", "use", "type"].map((k) => [k, k === "all" ? "All edges" : k]),
      (k) => {
        kind = k as Intent["kind"];
        requestImpact();
      },
    ),
    select(
      "Impact depth",
      [
        ["2", "2 hops"],
        ["1", "Direct"],
        ["10000", "All hops"],
      ],
      (v) => {
        depth = Number(v);
        requestImpact();
      },
    ),
  );
  impactControls.append(testLabel);
  impact.ontoggle = () => {
    if (impact.open && impactId !== selection) requestImpact();
  };
  impact.append(impactControls, paths);
  detail.append(stats, impact);
  const dialog = el("dialog", "review-report");
  const content = el("article");
  dialog.append(
    button("Close", () => dialog.close()),
    button("Copy Markdown", () => send({ action: "copy", id: dialog.dataset.id || undefined })),
    content,
  );
  bar.append(dialog);

  function display(id: string) {
    return nodes.get(id)?.qualifiedName ?? view?.previous?.[id] ?? "Prior definition";
  }
  function openReport(id?: string) {
    dialog.dataset.id = id ?? "";
    send({ action: "report", id });
  }
  function row(f: Finding) {
    const b = button(
      "",
      () => {
        if (nodes.has(f.id)) {
          target(f.id);
          if (doc.defaultView!.innerWidth < 1180) rail.dataset.show = "false";
        } else openReport(f.id);
      },
      "finding",
    );
    b.dataset.priority = f.priority;
    b.dataset.subject = f.id;
    b.setAttribute("aria-pressed", String(f.id === selection));
    const place = f.source
      ? display(f.id).split(".").at(-1) + " · " + f.source.path + ":" + f.source.startLine
      : display(f.id);
    b.append(el("strong", "", f.title), el("span", "finding-location", place), el("span", "", f.evidence));
    b.title = [f.rule, ...(f.reasons ?? [])].join(" · ");
    if (f.partial) b.append(el("span", "", "Partial evidence"));
    if (f.acceptanceReason) b.append(el("span", "", "Accepted · " + f.acceptanceReason));
    return b;
  }
  function renderFindings() {
    if (!view) return;
    const { changes: c } = view;
    const current = view;
    const inFocus = (id: string) => {
      if (filter.value === "all" || !focus || !nodes.has(id)) return true;
      let node = nodes.get(id);
      while (node) {
        if (node.id === focus) return true;
        node = node.parentId ? nodes.get(node.parentId) : undefined;
      }
      return false;
    };
    const groups: [string, Finding[]][] =
      view.mode === "Health"
        ? [
            ["Measured", view.findings.filter((f) => !f.accepted && f.priority !== "candidate")],
            ["Review candidates", view.findings.filter((f) => !f.accepted && f.priority === "candidate")],
            ["Accepted", view.findings.filter((f) => f.accepted)],
          ]
        : c
          ? [
              ["Regressions", c.regressions],
              ["On new code", c.addedFindings ?? []],
              ["Improvements", c.improvements],
              ["Review candidates", c.candidates],
              ["Existing", c.existing],
              ["Uncertain", c.unknown ?? []],
              ["Accepted", c.accepted ?? []],
            ]
          : [];
    list.replaceChildren();
    let count = 0;
    for (const [title, items] of groups) {
      const relevant = items.filter((f) => inFocus(f.id) || f.related?.some(inFocus));
      if (!relevant.length) continue;
      if (order.value === "metric")
        relevant.sort(
          (a, b) => (current.values[b.id]?.[metric] ?? -Infinity) - (current.values[a.id]?.[metric] ?? -Infinity),
        );
      count += relevant.length;
      const section = group(title + " · " + relevant.length, title !== "Existing" && title !== "Accepted");
      for (const f of relevant.slice(0, limit)) section.append(row(f));
      if (relevant.length > limit)
        section.append(
          button("Show more", () => {
            limit += 50;
            renderFindings();
          }),
        );
      list.append(section);
    }
    caption.textContent = "Findings · " + count;
    toggle.textContent = "Findings " + count;
    if (!count)
      list.append(
        el(
          "p",
          "",
          view.mode === "Changes" && !c
            ? "Choose a baseline to review changes."
            : view.gaps.length
              ? "No findings in available evidence."
              : "No findings in this scope.",
        ),
      );
    if (c) {
      for (const method of ["added", "removed", "move", "uncertain"] as const) {
        const matched = c.matches.filter((m) => m.method === method && inFocus(m.after ?? m.before!));
        if (!matched.length) continue;
        const section = group(
          { added: "Added", removed: "Removed", move: "Moved", uncertain: "Uncertain matches" }[method] +
            " · " +
            matched.length,
        );
        for (const m of matched.slice(0, limit)) {
          const text = [m.before && view.previous?.[m.before], m.after && display(m.after)]
            .filter(Boolean)
            .join(" → ");
          const item = button(text, () => (m.after ? target(m.after) : openReport(m.before)), "finding");
          if (m.reason) item.append(el("span", "", m.reason));
          section.append(item);
        }
        if (matched.length > limit)
          section.append(
            button("Show more", () => {
              limit += 50;
              renderFindings();
            }),
          );
        list.append(section);
      }
    }
  }
  function renderArchitecture() {
    if (!view) return;
    arch.replaceChildren(
      el("h2", "", "Architecture"),
      el("p", "", "Consumers → dependencies · select an origin to inspect its evidence"),
    );
    const table = el("table");
    const tr = el("tr");
    for (const title of ["From", "To", "Links", "Origins"]) tr.append(el("th", "", title));
    table.append(tr);
    for (const edge of view.architecture.slice(0, limit)) {
      const tr = el("tr"),
        cell = el("td");
      const origins = group(edge.ids.length + " sources");
      for (const id of edge.ids.slice(0, 50)) origins.append(button(display(id), () => target(id), "finding"));
      cell.append(origins);
      tr.append(el("td", "", edge.from), el("td", "", edge.to), el("td", "", String(edge.count)), cell);
      table.append(tr);
    }
    if (view.architecture.length) arch.append(table);
    else arch.append(el("p", "", "No resolved internal dependencies."));
    if (view.architecture.length > limit)
      arch.append(
        button("Show more", () => {
          limit += 50;
          renderArchitecture();
        }),
      );
    if (view.changes?.edgeChanges) {
      const { added, removed } = view.changes.edgeChanges;
      for (const [title, edges] of [
        ["New links", added],
        ["Removed links", removed],
      ] as const) {
        const g = group(title + " · " + edges.length);
        for (const e of edges.slice(0, limit))
          g.append(
            button(
              display(e.source) + " → " + display(e.target) + " · " + e.kind,
              () => (nodes.has(e.source) ? target(e.source) : openReport()),
              "finding",
            ),
          );
        arch.append(g);
      }
    }
    for (const cycle of view.cycles ?? [])
      arch.append(
        button("Cycle · " + cycle.witness.map(display).join(" → "), () => target(cycle.members[0]), "finding"),
      );
  }
  function value(id: string) {
    if (!view) return;
    return view.mode === "Changes" ? view.changes?.deltas[id]?.[metric] : view.values[id]?.[metric];
  }
  function tile(id: string) {
    const v = value(id),
      t = view?.thresholds[metric],
      delta = view?.mode === "Changes",
      inverse = lower.has(metric);
    const partial = view?.observations?.[id]?.[metric]?.status;
    const missing = v === undefined || partial === "stale";
    const level = missing
      ? "unknown"
      : delta
        ? v === 0 || ["lines", "public", "churn"].includes(metric)
          ? "neutral"
          : (inverse ? v < 0 : v > 0)
            ? "high"
            : "within"
        : t
          ? (inverse ? v < t[1] : v > t[1])
            ? "high"
            : (inverse ? v < t[0] : v > t[0])
              ? "over"
              : "within"
          : "neutral";
    return { band: level, text: number(v, delta) + (partial === "partial" ? "*" : ""), label: labels[metric] };
  }
  function update(id: string, focusId: string, index: Map<string, TreeNode>, architecture: boolean) {
    if (!view) return;
    nodes = index;
    selection = id;
    if (focus !== focusId) {
      focus = focusId;
      renderFindings();
    }
    if (architecture && !architectureOpen) renderArchitecture();
    architectureOpen = architecture;
    arch.hidden = !architecture;
    for (const b of list.querySelectorAll<HTMLButtonElement>("[data-subject]"))
      b.setAttribute("aria-pressed", String(b.dataset.subject === id));
    const before = view.changes?.before?.[id],
      values = view.values[id];
    const match = view.changes?.matches.find((m) => m.after === id);
    const keepOpen = stats.querySelector("details")?.open;
    stats.replaceChildren();
    const heading = el("strong", "", view.mode === "Changes" ? "Change evidence" : "Measurements");
    const info = group(labels[metric] + " · " + tile(id).text, !!view.changes || !!keepOpen);
    if (match)
      stats.append(
        el(
          "p",
          "",
          match.method + " · " + (match.reason ?? "") + (match.previous?.name ? " · " + match.previous.name : ""),
        ),
      );
    if (values) {
      const table = el("dl");
      for (const k of metrics) {
        const val = values[k],
          prev = before?.[k],
          d = view.changes?.deltas[id]?.[k];
        const o = view.observations?.[id]?.[k];
        if (val === undefined && prev === undefined && k !== metric && o?.status !== "suppressed") continue;
        const row = el("div");
        const explanation = [
          o?.provenance,
          o?.reason,
          o?.numerator !== undefined ? o.numerator + " / " + o.denominator : "",
        ]
          .filter(Boolean)
          .join(" · ");
        row.title = explanation;
        row.append(
          el("dt", "", labels[k]),
          el(
            "dd",
            "",
            (prev !== undefined ? number(prev) + " → " : "") +
              number(val) +
              (d !== undefined ? " (" + number(d, true) + ")" : ""),
          ),
        );
        if (o && o.status !== "complete") row.append(el("small", "", o.status + " · " + explanation));
        table.append(row);
      }
      info.append(table);
    }
    const actions = el("div", "evidence-actions");
    actions.append(
      button("Review region", () => openReport(id)),
      button("Copy evidence", () => send({ action: "copy", id })),
    );
    stats.prepend(heading);
    stats.append(info, actions);
    const selectedFindings = reviewFindings(view.findings, view.changes);
    for (const f of selectedFindings.filter((x) => x.id === id).slice(0, 10)) {
      const note = el("p", "", f.title + " · " + f.evidence);
      note.append(el("small", "", [f.rule, ...(f.reasons ?? [])].join(" · ")));
      const finding = selectedFindings.indexOf(f);
      note.append(button("Copy finding", () => send({ action: "copy", id, finding }), "copy-finding"));
      stats.append(note);
      for (const other of f.related?.slice(0, 5) ?? [])
        if (nodes.has(other) && other !== id) stats.append(button(display(other), () => target(other), "finding"));
    }
    if (impactId !== id) {
      paths.replaceChildren();
      if (impact.open) requestImpact();
    }
  }
  function accept(event: ReviewEvent, index: Map<string, TreeNode>) {
    nodes = index;
    if (event.type === "view") {
      if (dialog.open) dialog.close();
      view = event.view;
      bar.hidden = rail.hidden = detail.hidden = false;
      const delta = view.mode === "Changes";
      changes.setAttribute("aria-pressed", String(delta));
      health.setAttribute("aria-pressed", String(!delta));
      base.hidden = !delta;
      base.textContent = view.baseline ? "vs " + view.baseline + " ▾" : "Choose baseline";
      time.hidden = !view.git;
      live.hidden = !view.historical;
      save.disabled = !!view.historical;
      point.textContent = view.historical ? "Read only · " + view.point.slice(0, 9) : "";
      gaps.replaceChildren(el("summary", "", "Evidence notes · " + view.gaps.length));
      for (const gap of view.gaps) gaps.append(el("p", "", gap));
      gaps.hidden = !view.gaps.length;
      architectureOpen = false;
      impactId = "";
      renderFindings();
      if (lastTrends?.samples.length) accept(lastTrends, index);
    } else if (event.type === "progress") progress.textContent = event.text;
    else if (event.type === "detail" && selection === event.id) {
      if (!event.offset) paths.replaceChildren();
      paths.querySelector(".more-paths")?.remove();
      if (!event.paths.length) paths.append(el("p", "", "No resolved dependents for this filter."));
      for (const path of event.paths) {
        const b = button(
          (path.distance === 1 ? "Direct" : path.distance + " hops") + " · " + display(path.id),
          () => target(path.id),
          "finding",
        );
        const trail = path.path.map((key, i) => {
          const context = path.via?.[i - 1]?.importContext;
          return (context ? `(${context}) ` : "") + display(key);
        });
        b.append(el("span", "", trail.join(" → ")));
        paths.append(b);
      }
      if (event.more)
        paths.append(
          button("More dependents", () => requestImpact(event.offset + event.paths.length), "control more-paths"),
        );
    } else if (event.type === "report") {
      content.replaceChildren(documentation(doc, event.text));
      if (!dialog.open) dialog.showModal();
    } else if (event.type === "trends") {
      const { samples, running } = event;
      lastTrends = event;
      if (!samples.length && !running && !event.progress) {
        timeline.replaceChildren();
        timeline.hidden = true;
        return;
      }
      timeline.replaceChildren(el("span", "", event.progress));
      const strip = el("div", "trend-strip");
      strip.setAttribute("aria-label", "History · oldest to newest");
      const timeMetric = samples.some((s) => s.values?.[metric] !== undefined) ? metric : "total";
      timeline.prepend(el("strong", "", labels[timeMetric]));
      const maximum = samples.reduce((max, s) => Math.max(max, s.values?.[timeMetric] ?? 0), 1);
      for (const s of [...samples].reverse()) {
        const v = s.error ? undefined : s.values?.[timeMetric];
        const b = button("", () => send({ action: "point", id: s.id }), "sample");
        b.title =
          s.date.slice(0, 10) +
          " · " +
          s.id.slice(0, 8) +
          " · " +
          (s.error ?? labels[timeMetric] + " " + number(v));
        b.setAttribute("aria-label", b.title);
        b.setAttribute("aria-pressed", String(s.id === view?.point));
        b.dataset.loaded = String(v !== undefined);
        b.style.height = v === undefined ? "4px" : Math.max(4, Math.round((v / maximum) * 32)) + "px";
        strip.append(b);
      }
      const scrub = el("input");
      scrub.type = "range";
      scrub.min = "0";
      scrub.max = String(Math.max(0, samples.length - 1));
      scrub.setAttribute("aria-label", "Historical commit");
      scrub.value = String(Math.max(0, samples.length - 1 - samples.findIndex((s) => s.id === view?.point)));
      scrub.onchange = () => send({ action: "point", id: samples[samples.length - 1 - Number(scrub.value)].id });
      if (samples.length) timeline.append(strip, scrub);
      timeline.append(
        button(running ? "Cancel" : "Reload", () => send({ action: running ? "cancel" : "timeline" })),
        button("Dates…", () => send({ action: "range" })),
      );
    }
  }
  return {
    bar,
    rail,
    arch,
    detail,
    accept,
    update,
    tile,
    legend: () =>
      view?.mode === "Changes"
        ? labels[metric] + " · Signed change · — unavailable · * partial"
        : labels[metric] +
          " · Area by complexity" +
          (view?.thresholds[metric] ? " · Warning / high " + view.thresholds[metric].join(" / ") : "") +
          " · — unavailable · * partial",
    get view() {
      return view;
    },
    get metric() {
      return metric;
    },
    reset() {
      view = lastTrends = undefined;
      focus = selection = impactId = "";
      bar.hidden = rail.hidden = arch.hidden = timeline.hidden = true;
      timeline.replaceChildren();
      progress.textContent = "";
      dialog.removeAttribute("open");
    },
    setMetric(key: Metric) {
      layer.value = metric = key;
      renderFindings();
      if (lastTrends) accept(lastTrends, nodes);
    },
  };
}
