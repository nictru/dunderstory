# Dunderstory on the command line

Dunderstory reads saved Python files and local Git objects. The Typer CLI uses the same Griffe parser, native Complexipy scorer, dependency graph, comparison logic and review rules as the VS Code extension. It runs independently of VS Code, Node.js, project dependencies and language models.

## Installation

The VS Code extension provisions a private interpreter for its own use. To run the CLI separately, use a standard CPython interpreter with a compatible Complexipy 9.0.0 wheel. CPython 3.14 is a good default.

| Workspace host | Supported CPython versions for common platforms |
| --- | --- |
| macOS on Apple silicon or Intel | 3.11–3.15 |
| Linux x86-64 with glibc | 3.11–3.15 |
| Linux ARM64 with glibc or Linux x86-64 and ARM64 with musl | 3.11–3.14 |
| Windows with an x64 interpreter | 3.11–3.15 |

From this repository, try the included example before installing anything globally.

```sh
uv run --locked dunderstory health fixtures/shop-project
uv run --locked dunderstory impact discount fixtures/shop-project --kind call
uv run --locked dunderstory report fixtures/shop-project --file src/shop/orders.py
```

The first command flags `_tiny` on line 17 as a review candidate. The second shows that `Order.total` calls `discount`. The third prints a Markdown review of the orders module.

To use a local build in another checkout, run `uv build --wheel` here. Then run the following from the project you want to review, replacing the wheel path with its absolute path.

```sh
uvx --from /path/to/dunderstory-0.6.0-py3-none-any.whl dunderstory health
```

Use `uvx dunderstory health` to try it, `uv tool install dunderstory` or `pipx install dunderstory` for a standalone command, or `python -m pip install dunderstory` inside a dedicated virtual environment. The installed command is also accessible as `python -m dunderstory` in that environment. Use `dunderstory --version` to check the version and `dunderstory COMMAND --help` to list options.

## Choose a review

```sh
dunderstory health
dunderstory health . --file src/shop/orders.py --churn
dunderstory diff
dunderstory diff --base main
dunderstory diff --merge-base origin/main --format json
dunderstory impact Order.total --depth 3 --kind call --no-tests
dunderstory report --base HEAD > review.md
```

| Command | What it shows | Default output |
| --- | --- | --- |
| `health [DIRECTORY]` | Current measurements, ranked findings and separate review candidates | Text |
| `diff [DIRECTORY]` | What improved, regressed, stayed the same or cannot be compared against a local Git baseline | Text |
| `impact SYMBOL [DIRECTORY]` | Shortest observed paths from dependent code to a definition, module or package | Text |
| `report [DIRECTORY]` | A review of saved work, with a comparison when you specify a baseline | Markdown |

All commands accept `--format text|json|markdown` (short form `-f`). The directory defaults to the current working directory. **Run from the repository root to match a repository-wide VS Code scan.** Passing a subdirectory bounds both analysis and Git reads to that directory. It also changes where Dunderstory looks for `pyproject.toml`. To retain incoming references from other packages while reviewing one file, use `--file` from the root.

### Symbol names

Use `shop.orders.Order.total` for the method in `src/shop/orders.py`. The name omits the checkout folder and a conventional `src/` directory. A selected package root and a real package with `src/__init__.py` keep their names. A fully qualified name works across checkouts. Older checkout-prefixed queries and exceptions still work where they do not conflict with an importable name. Use the exact ID from JSON to distinguish collisions.

### Saved work and Git

- `health`, `diff` and `report` accept `--file PATH` for a single analyzed, root-relative Python file. It filters findings and the failure decision after analysis. Cycles and duplicates use a location in the requested file. The file counts, evidence gaps and dependency analysis still cover the entire scan. Package initializers share their package's aggregate measurements.
- `--churn` loads file touches across up to 30 relevant first-parent commits. It also reads the baseline's history during a comparison. Renames touch both paths.
- `diff` defaults to `--base HEAD`. Use `--base` with a local branch, remote-tracking ref, tag or commit ID of at least seven hexadecimal characters. Disambiguate names with full refs such as `refs/heads/main`. Revision expressions such as `HEAD~1` are unsupported.
- `--merge-base REF` compares against the unique common ancestor of HEAD and that ref. Choose either `--base` or `--merge-base`. Both options also work with `report`.
- Git reads the saved bytes for tracked and non-ignored untracked Python files, including staged and unstaged work. The saved file wins if it differs from the index. The baseline comes from local Git objects. Dunderstory leaves the working tree and index untouched and never fetches missing commits.
- Without Git, `health`, `impact` and a baseline-free `report` still work. Named checkpoints and the timeline are editor features.

### Dependency impact

Use a qualified name, an unambiguous suffix such as `Order.total`, or a subject ID from `health --format json`. Ambiguous queries list possible names. Paths run from the dependent to the selected target. Use `--kind use` to find callbacks and `--kind call` for direct calls. Function-local and type-only imports appear in `--kind import` paths with `importContext` set to `deferred` or `type-only`. They do not count towards import-time cycles. An eager import between the same modules takes precedence. Selecting a container also includes references to its members.

| Option | Meaning |
| --- | --- |
| `--kind` | `all` (default), `import`, `call`, `inherit`, `type` or `use` |
| `--depth` | Maximum number of edges in a path, from 1 to 10. Defaults to 2. |
| `--no-tests` | Exclude dependents whose source paths match `testPatterns`. |

## CI and exit codes

Checks are advisory until you pass `--fail-on high` or `--fail-on elevated` to `health`, `diff` or `report`. Elevated includes high findings. In a comparison, only **new or worsened findings and findings on added code** can fail the check. Existing debt, improvements, accepted exceptions, partial findings and review candidates do not count as confirmed failures.

| Exit | Meaning |
| --- | --- |
| 0 | Advisory review completed, or the requested check passed |
| 1 | A complete check found a qualifying violation |
| 2 | Invalid arguments, unavailable input or baseline, failed analysis, or incomplete evidence for a requested check |

A recognized `# complexipy: ignore` directive marks the callable’s cognitive complexity as `suppressed` in JSON. Text and Markdown list the callable and its location. The gate still checks other measurements. Missing scores without a directive remain evidence gaps, with up to five example names and source locations in each notice.

An incomplete check takes precedence over a violation. Look at the evidence gaps before treating a run as a pass. An advisory review can return partial results with exit 0. If no eligible file can be parsed, the command reports an error. An empty folder is a valid empty scan.

A CI job with uv, CPython and a local `origin/main` can check new debt and preserve a machine-readable report.

```sh
uvx dunderstory@0.6.0 diff --merge-base origin/main --fail-on high --format json > dunderstory.json
```

Ensure the checkout contains enough history to calculate the common ancestor. In GitHub Actions, `fetch-depth: 0` on the checkout step is a simple choice. To check the entire codebase, use `health --fail-on high` instead.

### JSON and privacy

Standard output contains the requested report. Errors and the incomplete-check notice go to standard error. JSON is a single object identified by `schemaVersion: 1` and `command`.

- `health`, `diff` and `report` include `filesSeen`, `filesParsed`, `metrics`, `subjects`, `findings` and `gaps`. Each subject exposes identity, available measurements and their observation status. Findings include the rule, category, priority, evidence and available one-based source ranges. Accepted exceptions are omitted from the JSON findings.
- Comparisons add `base`, `matches` and comparable `delta` values. Missing deltas indicate unavailable measurements. An explicit failure threshold adds `gate.level` and `gate.status` (`passed`, `failed` or `incomplete`).
- `impact` includes `target`, `name`, `paths` and `gaps`. Paths include the dependent ID and name, distance, symbol IDs and the underlying edges in `via`.
- Reports omit source bodies, docstrings, default values and exception reasons. Paths, symbol names, layer names and Git identifiers may still be sensitive. Review them before sharing.

## Shared settings

Dunderstory reads an optional `[tool.dunderstory]` table in the analysis root's `pyproject.toml`. Both clients use the same defaults. VS Code additionally applies explicitly set `dunderstory.quality.*` values. Maps merge by key and lists replace the entire list. The editor calls `dependencies` by the name `dependencyRules`. Problems and local history limits remain editor settings.

```toml
[tool.dunderstory]
exclude = ["generated/**", "**/migrations/**"]
testPatterns = ["**/tests/**", "**/test/**", "**/test_*.py", "**/*_test.py"]

[tool.dunderstory.thresholds]
cognitive = [15, 30]
cyclomatic = [10, 20]
lines = [50, 100]
nesting = [3, 5]
parameters = [5, 8]
fanOut = [10, 20]

[tool.dunderstory.enabledRules]
indirection = false

[tool.dunderstory.layers]
data = ["src/data/**"]
ui = ["src/ui/**"]

[[tool.dunderstory.dependencies]]
from = "data"
to = "ui"
allow = false
kinds = ["import", "call"]

[[tool.dunderstory.exceptions]]
rule = "cognitive"
subject = "src/data/legacy.py"
reason = "Keep the decoder intact until the old format is retired"
expiry = "2027-06-01"
```

The first five threshold pairs above are the defaults. Each pair is ordered as elevated then high. Scores must cross a threshold to enter that band. Use descending pairs for `coverage`, `maintainability` and `cohesion`. Other optional thresholds include `fanIn`, `fanOut` and `inheritance`. See the [metric guide](quality-review.md#reading-the-evidence) for definitions.

Paths use `/`. A single `*` matches within one component, `?` matches a single character and `**` spans directories. A trailing slash selects a directory tree. Layer rules apply to the specified direction. Omitted or empty `kinds` selects all relationship kinds. An allow list limits a given source layer and relationship kind to the listed destinations. Overlaps and contradictory rules produce evidence gaps.

Set `stale-ignore = true` under `[tool.dunderstory.enabledRules]` for an advisory list of suppressed functions that would score at or below the cognitive warning limit. This rule is disabled by default.

Use rule IDs from the JSON output in `enabledRules` and exceptions. An exception's subject can be a path pattern, qualified name or symbol ID. A reason is required. The optional ISO expiry is evaluated in UTC when it has no time zone. Both sides of a comparison are evaluated under the current policy.

### Importing coverage

Set `coveragePath = "coverage.json"` under `[tool.dunderstory]` to import a coverage.py JSON report relative to the analysis root. Use `coveragePathMappings = { "/build/project" = "." }` to translate a report path prefix. An editor override for `coveragePath` resolves relative to the workspace folder.

Ordinary reports are unverified. A per-file `source_sha256` digest matching the saved bytes verifies the file. A mismatched digest or older undigested report is stale. The analyzer never runs tests or assigns today's coverage to historical Git objects. An explicit coverage threshold requires verified coverage. A gate comparing against a Git baseline will therefore be incomplete with that threshold enabled.

### Analysis limits

Dunderstory skips symlinks, virtual environments and standard build, dependency and cache directories. Individual source files are limited to 2 MiB, captured Python input to 32 MiB and inventories to 50,000 entries. Narrow the directory or exclude generated code when a limit is reached. Parsing uses the selected interpreter's Python grammar. Dynamic dispatch, external callers and generated definitions can leave gaps in static results.
