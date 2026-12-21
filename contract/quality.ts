import type { Relationship, Snapshot, Source } from "./protocol";

// Extracted facts contain counts, locations and hashes only.
import type { Facts } from "../.build/intent";
import { Facts as validFacts } from "../.build/intent.cjs";
export type { Facts };
export function isFacts(value: unknown): value is Facts {
  return validFacts(value) && !value.blocks?.some((b) => b.end < b.start);
}
export interface Coverage {
  covered: number;
  total: number;
  status: "verified" | "unverified" | "stale";
}
export interface Point {
  id: string;
  date: string;
  grammar: string;
  population: string;
  snapshot: Snapshot;
  facts: Record<string, Facts>;
  digests: Record<string, string>;
  coverage: Record<string, Coverage>; // keyed by node ID
  baseCounts?: Record<string, number>;
  churn?: { counts: Record<string, number>; commits: number };
  analyzer?: string;
  metricVersion?: string;
  resolution?: string;
}
export interface Policy {
  thresholds: Record<string, [number, number]>;
  testPatterns: string[];
  enabledRules: Record<string, boolean>;
  layers: Record<string, string[]>;
  dependencyRules: { from: string; to: string; allow: boolean; kinds: string[] }[];
  exceptions: { rule: string; subject: string; reason: string; expiry?: string }[];
}
export const metrics = [
  "cognitive",
  "total",
  "cyclomatic",
  "lines",
  "nesting",
  "parameters",
  "maintainability",
  "fanIn",
  "fanOut",
  "cycles",
  "inheritance",
  "cohesion",
  "duplication",
  "public",
  "churn",
  "coverage",
  "findings",
] as const;
export type Metric = (typeof metrics)[number];
export type Measures = Partial<Record<Metric, number>>;
export interface Observation {
  status: "complete" | "partial" | "unknown" | "stale" | "notApplicable" | "suppressed";
  numerator?: number;
  denominator?: number;
  reason?: string;
  provenance?: string;
  byKind?: Record<string, number>;
}
export interface Cycle {
  members: string[];
  edges: { source: string; target: string; line: number }[];
  witness: string[];
}
export interface Finding {
  rule: string;
  id: string; // subject node
  title: string;
  evidence: string;
  priority: "high" | "elevated" | "candidate";
  source?: Source;
  accepted?: boolean;
  related?: string[];
  metric?: Metric;
  value?: number;
  key?: string; // rule discriminator within a subject
  partial?: boolean;
  transition?: "new" | "worsened" | "unchanged" | "improved" | "resolved" | "unknown";
  reasons?: string[];
  evidenceValues?: Record<string, number>;
  locations?: Source[];
  acceptanceReason?: string;
  contextCount?: number;
  directProductionDependents?: number;
}
export interface Health {
  point: Point;
  values: Record<string, Measures>;
  findings: Finding[];
  gaps: string[];
  layers: Record<string, string>; // node id -> layer
  policyKey?: string;
  thresholds?: Policy["thresholds"];
  observations?: Record<string, Partial<Record<Metric, Observation>>>;
  summaries?: Record<
    string,
    {
      eligible: number;
      measured: number;
      suppressed?: number;
      over: number;
      files: number;
      lineFiles: number;
    }
  >;
  cycles?: Cycle[];
  testIds?: string[];
}
export interface Match {
  before?: string;
  after?: string;
  method: "identity" | "move" | "added" | "removed" | "uncertain";
  reason?: string;
  edited?: boolean;
  previous?: { name: string; source?: Source };
}
export interface Changes {
  matches: Match[];
  deltas: Record<string, Measures>;
  regressions: Finding[];
  improvements: Finding[];
  candidates: Finding[];
  existing: Finding[];
  gaps: string[];
  baseId?: string;
  headId?: string;
  baseSummary?: { date: string; filesSeen: number; filesParsed: number };
  ambiguities?: { before: string[]; after: string[]; reason: string }[];
  before?: Record<string, Measures>;
  unknown?: Finding[];
  edgeChanges?: { added: Relationship[]; removed: Relationship[] };
  accepted?: Finding[];
  addedFindings?: Finding[];
}
export interface Impact {
  id: string;
  path: string[];
  distance: number;
  via?: Relationship[];
}
