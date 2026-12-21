import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { documentation } from "../../packages/vscode/src/map/documentation";

const doc = new JSDOM().window.document;

test("docstrings render Markdown and Sphinx without interpreting operators inside literals", () => {
  const formula = "(front - back) / (1 + 10 ** (slope * (x + pec50))) + back";
  const body = documentation(doc, [
    "## Curve",
    "",
    "Model **viability** at ``x`` as ``" + formula + "``. See :func:`drevalpy.data.concat`.",
    "",
    "- *First*",
    "- Second",
    "",
    "| Name | Type |",
    "| --- | --- |",
    "| x | `float` |",
    "",
    "```python",
    "def fit(x):",
    "    return ':func:`literal`'",
    "```",
    "",
    ":param float x: A **concentration**.",
    ":returns: The response.",
  ].join("\n"));
  assert.equal(body.querySelector("h5")?.textContent, "Curve");
  assert.deepEqual(Array.from(body.querySelectorAll("p code"), (el) => el.textContent), ["x", formula, "drevalpy.data.concat"]);
  assert.equal(body.querySelector("p strong")?.textContent, "viability");
  assert.equal(body.querySelector("li em")?.textContent, "First");
  assert.equal(body.querySelector("td code")?.textContent, "float");
  assert.equal(body.querySelector("pre code")?.textContent, "def fit(x):\n    return ':func:`literal`'");
  assert.equal(body.querySelector("dt code")?.textContent, "float x");
  assert.equal(body.querySelector("dd strong")?.textContent, "concentration");
  assert.equal(body.querySelector("dd:last-child")?.textContent, "The response.");
});

test("repository markup cannot insert HTML, load images or invoke VS Code commands", () => {
  const body = documentation(doc, [
    "<img src=x onerror=alert(1)>",
    "",
    "<script>alert(1)</script>",
    "",
    "![chart](https://example.org/image.png) [command](command:dunderstory.refresh)",
    "[script](javascript:alert) [local](file:///tmp/source) [guide](https://example.org/guide)",
  ].join("\n"));
  assert.equal(body.querySelector("img,script,iframe,style,[onerror]"), null);
  assert.match(body.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.match(body.textContent, /chart/);
  assert.deepEqual(Array.from(body.querySelectorAll("a"), (a) => a.href), ["https://example.org/guide"]);
});
