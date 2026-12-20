import { parentPort, workerData } from "node:worker_threads";
import { evaluate, compare, architecture } from "./quality";
import type { Point, Policy } from "../../contract/quality";

const { point, policy, base } = workerData as { point: Point; policy: Policy; base?: Point };
const health = evaluate(point, policy);
const prior = base && evaluate(base, policy);
parentPort!.postMessage({
  health,
  changes: prior && compare(prior, health, policy),
  architecture: architecture(health),
});
