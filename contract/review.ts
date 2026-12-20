import type { Changes, Coverage, Health, Impact, Measures, Policy } from "./quality";
import type { Snapshot } from "./protocol";
export type { ReviewIntent } from "../.build/intent";
export { ReviewIntent as isReviewIntent } from "../.build/intent.cjs";

export type Sample = { id: string; date: string; values?: Measures; error?: string };
export type ReviewView = Pick<Health, "findings" | "values" | "gaps" | "observations" | "cycles"> & {
  point: string;
  pair: number;
  focus?: string;
  git: boolean;
  historical?: Snapshot;
  mode: "Health" | "Changes";
  baseline?: string;
  changes?: Changes;
  previous?: Record<string, string>;
  coverage: Record<string, Coverage>;
  thresholds: Policy["thresholds"];
  architecture: { from: string; to: string; count: number; ids: string[] }[];
};
export type EventData =
  | { type: "view"; view: ReviewView }
  | { type: "trends"; samples: Sample[]; progress: string; running: boolean }
  | { type: "detail"; id: string; paths: Impact[]; offset: number; more: boolean }
  | { type: "report"; text: string }
  | { type: "progress"; text: string };
export type ReviewEvent = { v: 2; scope: string; revision: number } & EventData;

export function isReviewEvent(value: unknown): value is ReviewEvent {
  if (!value || typeof value !== "object") return false;
  const m = value as ReviewEvent;
  if (m.v !== 2 || typeof m.scope !== "string" || !Number.isSafeInteger(m.revision)) return false;
  switch (m.type) {
    case "view":
      return (
        !!m.view &&
        ["Health", "Changes"].includes(m.view.mode) &&
        !!m.view.values &&
        Array.isArray(m.view.findings) &&
        Array.isArray(m.view.architecture) &&
        Array.isArray(m.view.gaps)
      );
    case "trends":
      return Array.isArray(m.samples) && typeof m.progress === "string";
    case "detail":
      return typeof m.id === "string" && Array.isArray(m.paths);
    case "report":
    case "progress":
      return typeof m.text === "string";
    default:
      return false;
  }
}

// Stable for a single view generation. Only the host may turn this ordinal into Markdown.
export function reviewFindings(findings: Health["findings"], changes?: Changes) {
  return changes
    ? [
        ...changes.regressions,
        ...(changes.addedFindings ?? []),
        ...changes.improvements,
        ...changes.candidates,
        ...changes.existing,
        ...(changes.unknown ?? []),
        ...(changes.accepted ?? []),
      ]
    : findings;
}
