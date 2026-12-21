import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isSnapshot } from "../../../../../contract/protocol";
import { isFacts, type Point } from "../../../../../contract/quality";

export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const version = 2;
const maxSize = 64 * 1024 * 1024;
export interface Saved {
  id: string;
  label: string;
  date: string;
  bytes: number;
}
const hash = (x: unknown) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const count = (x: unknown) => Number.isSafeInteger(x) && Number(x) >= 0;

// Only this projection may cross the persistence seam.
export function project(p: Point): Point {
  const s = p.snapshot;
  if (!Object.values(p.facts).every(isFacts)) throw Error("Invalid stored measurement.");
  for (const v of [p.analyzer, p.metricVersion, p.resolution])
    if (v !== undefined && (typeof v !== "string" || !/^[-.a-zA-Z0-9_]{1,48}$/.test(v)))
      throw Error("Invalid analysis version.");
  if (
    !isSnapshot(s) ||
    !Object.values(p.digests).every(hash) ||
    typeof p.id !== "string" ||
    !Number.isFinite(Date.parse(p.date)) ||
    typeof p.grammar !== "string" ||
    typeof p.population !== "string"
  )
    throw Error("Invalid saved analysis.");
  const coverage = Object.fromEntries(
    Object.entries(p.coverage).map(([id, { covered, total, status }]) => {
      if (
        !count(covered) ||
        !count(total) ||
        covered > total ||
        !["verified", "unverified", "stale"].includes(status)
      )
        throw Error("Invalid coverage.");
      return [id, { covered, total, status }];
    }),
  );
  return {
    id: p.id,
    date: p.date,
    grammar: p.grammar,
    population: p.population,
    analyzer: p.analyzer,
    metricVersion: p.metricVersion,
    resolution: p.resolution,
    digests: p.digests,
    coverage,
    baseCounts: Object.fromEntries(
      s.nodes
        .filter((n) => n.kind === "class")
        .map((n) => [n.id, count(p.baseCounts?.[n.id]) ? p.baseCounts![n.id] : n.bases.length]),
    ),
    ...(p.churn && count(p.churn.commits)
      ? {
          churn: {
            commits: p.churn.commits,
            counts: Object.fromEntries(
              Object.keys(p.digests)
                .filter((k) => count(p.churn!.counts[k]))
                .map((k) => [k, p.churn!.counts[k]]),
            ),
          },
        }
      : {}),
    facts: p.facts,
    snapshot: {
      v: 1,
      rootId: s.rootId,
      filesSeen: s.filesSeen,
      filesParsed: s.filesParsed,
      relationships: s.relationships,
      nodes: s.nodes.map((node) => ({
        id: node.id,
        parentId: node.parentId,
        kind: node.kind,
        name: node.name,
        qualifiedName: node.qualifiedName,
        public: node.public,
        source: node.source,
        complexity: node.complexity,
        complexitySuppression: node.complexitySuppression,
        imports: [],
        bases: [],
        attributes: [],
      })),
      issues: s.issues.map(({ code, path }) => ({ code, path, message: "Incomplete saved evidence." })),
    },
  };
}

export class Store {
  readonly directory: string;
  constructor(
    storage: string,
    key: string,
    readonly maxPoints = 100,
    readonly maxMiB = 128,
  ) {
    this.directory = join(storage, "quality-v2", digest(key));
  }
  private file(id: string) {
    if (!/^(?:git-[0-9a-f]{64}|saved-[0-9a-f-]{36})$/.test(id)) throw Error("Invalid saved point ID.");
    return join(this.directory, id + ".json");
  }
  async save(point: Point, label: string, id = "saved-" + randomUUID(), signal?: AbortSignal) {
    const file = this.file(id);
    const data = JSON.stringify({ version, label, point: project(point) });
    const size = Buffer.byteLength(data);
    if (size > maxSize) throw Error("This point exceeds the storage limit.");
    if (id.startsWith("git-") && size > this.maxMiB * 1024 * 1024) return id;
    await mkdir(this.directory, { recursive: true });
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      await writeFile(tmp, data, { flag: "wx", mode: 0o600 });
      signal?.throwIfAborted();
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
    if (id.startsWith("git-")) await this.trim();
    return id;
  }
  async load(id: string) {
    const file = this.file(id);
    if ((await stat(file)).size > maxSize) throw Error("Oversized saved analysis.");
    const data = JSON.parse(await readFile(file, "utf8"));
    if (data.version !== version || typeof data.label !== "string") throw Error("Incompatible saved analysis.");
    const point = project(data.point);
    if (id.startsWith("git-")) await utimes(file, new Date(), new Date());
    return { point, label: data.label as string };
  }
  private async entries(prefix: string) {
    const names = await readdir(this.directory).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    return names.filter((n) => n.startsWith(prefix) && n.endsWith(".json")).map((n) => n.slice(0, -5));
  }
  async list() {
    const result: Saved[] = [];
    for (const id of await this.entries("saved-")) {
      try {
        const { point, label } = await this.load(id);
        result.push({ id, label, date: point.date, bytes: (await stat(this.file(id))).size });
      } catch {
        result.push({ id, label: "Unreadable checkpoint", date: "", bytes: 0 });
      }
    }
    return result.sort((a, b) => b.date.localeCompare(a.date));
  }
  async remove(id: string) {
    await rm(this.file(id), { force: true });
  }
  async trim(clear = false) {
    const entries = await Promise.all(
      (await this.entries("git-")).map(async (id) => ({
        id,
        info: await stat(this.file(id)).catch(() => undefined),
      })),
    );
    entries.sort((a, b) => (b.info?.mtimeMs ?? 0) - (a.info?.mtimeMs ?? 0));
    let bytes = 0;
    for (const [i, { id, info }] of entries.entries()) {
      bytes += info?.size ?? 0;
      if (clear || i >= this.maxPoints || bytes > this.maxMiB * 1024 * 1024) await this.remove(id);
    }
  }
}
