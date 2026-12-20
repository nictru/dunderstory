export function stronglyConnected(graph: ReadonlyMap<string, ReadonlySet<string>>): string[][] {
  const reverse = new Map<string, string[]>();
  for (const [source, targets] of graph) {
    for (const target of targets) {
      const incoming = reverse.get(target) ?? [];
      incoming.push(source);
      reverse.set(target, incoming);
    }
  }

  const ordered: string[] = [];
  const visited = new Set<string>();
  for (const start of graph.keys()) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack = [{ id: start, targets: graph.get(start)?.values() }];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const next = frame.targets?.next();
      if (!next || next.done) {
        ordered.push(frame.id);
        stack.pop();
      } else if (!visited.has(next.value)) {
        visited.add(next.value);
        stack.push({ id: next.value, targets: graph.get(next.value)?.values() });
      }
    }
  }

  visited.clear();
  const groups: string[][] = [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const start = ordered[i];
    if (visited.has(start)) continue;
    visited.add(start);
    const group: string[] = [];
    const stack = [start];
    while (stack.length) {
      const id = stack.pop()!;
      group.push(id);
      for (const source of reverse.get(id) ?? []) {
        if (visited.has(source)) continue;
        visited.add(source);
        stack.push(source);
      }
    }
    groups.push(group.sort());
  }
  return groups;
}
