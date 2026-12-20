import { readFile, writeFile, mkdir } from "node:fs/promises";
import { compile } from "json-schema-to-typescript";
import Ajv from "ajv";
import standalone from "ajv/dist/standalone/index.js";

const { definitions } = JSON.parse(await readFile("contract/v1.schema.json", "utf8"));
const properties = Object.fromEntries(
  Object.keys(definitions).map((name) => [name, { $ref: "#/definitions/" + name }]),
);
const types = await compile({ type: "object", properties, definitions, additionalProperties: false }, "Protocol", {
  ignoreMinAndMaxItems: true,
});
const ajv = new Ajv({ code: { source: true }, strict: true });
const names = ["Snapshot", "Fatal", "HostMessage", "MapMessage"];
for (const name of names) ajv.addSchema({ definitions, ...properties[name] }, name);
await mkdir(".build", { recursive: true });
await writeFile(".build/types.d.ts", types);
await writeFile(".build/check.cjs", standalone(ajv));
await writeFile(
  ".build/check.d.cts",
  names.map((name) => `export function ${name}(input: unknown): input is import('./types').${name};`).join("\n"),
);

const review = JSON.parse(await readFile("contract/v2.schema.json", "utf8"));
const intent = review.definitions.ReviewIntent;
const facts = review.definitions.Facts;
await writeFile(
  ".build/intent.d.ts",
  (await compile(intent, "ReviewIntent")) + (await compile(facts, "Facts", { bannerComment: "" })),
);
const validator = new Ajv({ code: { source: true }, strict: true });
validator.addSchema(intent, "ReviewIntent");
validator.addSchema(facts, "Facts");
await writeFile(".build/intent.cjs", standalone(validator));
await writeFile(
  ".build/intent.d.cts",
  "export function ReviewIntent(input: unknown): input is import('./intent').ReviewIntent;\nexport function Facts(input:unknown):input is import('./intent').Facts;\n",
);
