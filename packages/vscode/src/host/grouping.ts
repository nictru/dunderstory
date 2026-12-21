import type { Finding, Health } from "../../../../contract/quality";
import type { Source } from "../../../../contract/protocol";

export interface FileFinding {
  finding: Finding;
  source: Source;
  subject: string;
}

// A clone group or import cycle can span files. Index each file once, using
// its own first source anchor rather than navigating to the primary file.
export function byFile(health: Health, findings = health.findings) {
  const files = new Map<string, FileFinding[]>();
  const nodes = new Map(health.point.snapshot.nodes.map((node) => [node.id, node]));
  for (const finding of findings) {
    if (finding.accepted) continue;
    const seen = new Set<string>();
    const names = new Map<string, string>();
    for (const id of [finding.id, ...(finding.related ?? [])]) {
      const node = nodes.get(id);
      if (node?.source && !names.has(node.source.path)) names.set(node.source.path, node.qualifiedName);
    }
    function add(source?: Source) {
      if (!source || seen.has(source.path) || !Object.hasOwn(health.point.digests, source.path)) return;
      seen.add(source.path);
      const rows = files.get(source.path) ?? [];
      const subject = names.get(source.path) ?? "";
      rows.push({ finding, source, subject });
      files.set(source.path, rows);
    }
    add(finding.source);
    for (const source of finding.locations ?? []) add(source);
  }
  return files;
}

export function measured(finding: Finding) {
  return !finding.accepted && !finding.partial && finding.priority !== "candidate";
}
