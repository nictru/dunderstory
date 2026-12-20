import * as check from "../.build/check.cjs";
import type { HostMessage, Snapshot, Source } from "../.build/types";
export type {
  Attribute,
  Complexity,
  Fatal,
  HostMessage,
  Issue,
  MapMessage,
  Request,
  Relationship,
  Snapshot,
  Source,
  TreeNode,
} from "../.build/types";

export const isMapMessage = check.MapMessage;
export const isFatal = check.Fatal;

function validRange(span?: Source) {
  return !span || (span.startLine <= span.endLine && Number.isSafeInteger(span.endLine));
}

// Requiring a known parent before each child rules out cycles in one pass.
function coherent(snapshot: Snapshot): boolean {
  if (snapshot.filesParsed > snapshot.filesSeen) return false;
  const seen = new Set<string>();
  for (const node of snapshot.nodes) {
    if (seen.has(node.id)) return false;
    if (node.parentId === null ? node.id !== snapshot.rootId : !seen.has(node.parentId)) return false;
    if (!validRange(node.source) || node.attributes.some((a) => !validRange(a.source))) return false;
    seen.add(node.id);
  }
  return !snapshot.relationships?.some((edge) => !seen.has(edge.source) || !seen.has(edge.target));
}

export function isSnapshot(value: unknown): value is Snapshot {
  return check.Snapshot(value) && coherent(value);
}

export function isHostMessage(value: unknown): value is HostMessage {
  return check.HostMessage(value) && (value.type !== "snapshot" || coherent(value.data));
}
