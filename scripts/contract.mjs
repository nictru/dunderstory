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
