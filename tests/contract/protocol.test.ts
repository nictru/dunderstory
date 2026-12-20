import { test } from "node:test";
import assert from "node:assert/strict";
import { isFatal, isHostMessage, isMapMessage, isSnapshot, type Snapshot } from "../../contract/protocol";
import snapshot from "../../fixtures/snapshot.json";
import partial from "../../fixtures/partial.json";
import fatal from "../../fixtures/fatal.json";
import invalid from "../../fixtures/invalid.json";
import sequence from "../../fixtures/sequence.json";

test("classify versioned requests, responses and events", () => {
  assert.ok(isSnapshot(snapshot) && isSnapshot(partial));
  assert.ok(isFatal(fatal));
  for (const message of sequence) assert.notEqual(isHostMessage(message), isMapMessage(message));
  for (const message of invalid) assert.ok(!isHostMessage(message) && !isMapMessage(message));
});

test("reject malformed trees and unsafe ranges at both receiver interfaces", () => {
  const mutations: ((s: Snapshot) => void)[] = [
    (s) => s.nodes.push(s.nodes[0]),
    (s) => (s.nodes[1].parentId = null),
    (s) => (s.nodes[1].parentId = "unknown"),
    (s) => (s.nodes[1].parentId = s.nodes[2].id),
    (s) => (s.nodes[2].source!.endLine = 2),
    (s) => (s.nodes[2].attributes[0].source!.endLine = 1),
    (s) => s.filesParsed++,
    (s) => (s.relationships = [{ source: s.rootId, target: "missing", kind: "call", line: 5 }]),
    (s) => (s.relationships = [{ source: s.rootId, target: s.rootId, kind: "call", line: 0 }]),
    (s) => (s.nodes[3].complexity = { score: -1, lines: [] }),
    ...["/file.py", "../file.py", "x/../file.py", "C:/file.py", "x\\file.py", "x//file.py", "x\0file.py"].map(
      (path) => (s: Snapshot) => {
        s.nodes[0].source!.path = path;
      },
    ),
  ];
  assert.ok(isSnapshot(snapshot));
  for (const mutate of mutations) {
    const data: Snapshot = structuredClone(snapshot);
    mutate(data);
    assert.equal(isSnapshot(data), false, String(mutate));
    assert.equal(isHostMessage({ v: 1, type: "snapshot", scope: "one", revision: 1, data }), false);
  }
});
