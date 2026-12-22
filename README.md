# Dunderstory

[![CI](https://github.com/nictru/dunderstory/actions/workflows/ci.yml/badge.svg)](https://github.com/nictru/dunderstory/actions/workflows/ci.yml)

**Review Python code in VS Code or from the terminal.** Find a hard-to-follow function, see who depends on it and check what changed since the last commit. The map, file findings and command line share one static Python analyzer. Dunderstory runs locally without importing your project, running tests or calling a language model.

[Install](#install) · [Findings by file](#findings-by-file) · [Command line](#command-line) · [Review changes](#review-changes) · [Remote workspaces](#remote-workspaces) · [Build locally](#build-locally)

![Dunderstory maps 739 definitions in Griffe. The selected google module shows 23 members, three incoming links and five outgoing links in the inspector.](https://raw.githubusercontent.com/nictru/dunderstory/main/docs/screenshots/structure.png)

*The Structure view shows the source of Griffe 2.4.1. Larger boxes contain more definitions. Select a box to see its members, relationships and highest complexity score.*

## Install

### VS Code

1. Open a trusted folder in desktop VS Code 1.96 or newer. Install [Dunderstory](https://marketplace.visualstudio.com/items?itemName=NicoTrummer.dunderstory) or search for `@id:NicoTrummer.dunderstory`.
2. Select the **Dunderstory** icon in the Activity Bar to see results by file. To explore the map, right-click a Python package or folder in Explorer and choose **Dunderstory: Explore Folder**.
3. Save your edits to update both views.

**You can start without installing Python, uv or pip.** The VSIX includes the Dunderstory wheel. On the first scan, the extension downloads [uv](https://docs.astral.sh/uv/) from PyPI, checks its size and SHA-256 digest, and uses it to install a private CPython 3.14.11 and hash-locked wheels for [Griffe](https://github.com/mkdocstrings/griffe) and [Complexipy](https://github.com/rohaquinlop/complexipy). Setup needs access to PyPI and GitHub from the workspace host. You can cancel it and retry with **Dunderstory: Refresh**.

VS Code keeps these tools in Dunderstory’s extension storage on that host. Scans work offline once setup completes, until a required tool or dependency changes. Dunderstory leaves your PATH, project environment and VS Code interpreter selection alone.

For a development build, download the VSIX from **Artifacts** in a [successful CI run on main](https://github.com/nictru/dunderstory/actions/workflows/ci.yml?query=branch%3Amain+is%3Asuccess) or [build it locally](#build-locally). Choose **Extensions → … → Install from VSIX…** and select the file.

## Findings by file

Run **Dunderstory: Show Findings by File** to open the sidebar without opening the map. Expand a file to see its findings and line numbers. Select a finding to jump to the code, or use **Reveal in Map** to see the surrounding definitions. **Show Active File Only** follows the editor.

![The Dunderstory sidebar lists complexity, nesting and defensive control flow findings in shipping.py. Selecting a row opens the function, and the Problems panel shows confirmed findings.](https://raw.githubusercontent.com/nictru/dunderstory/main/docs/screenshots/findings.png)

*In this example, `quote_shipping` scores 31. The sidebar includes review candidates. Problems shows only confirmed findings.*

To populate the bottom panel, choose **… → Show Confirmed Findings in Problems** in the sidebar or enable `dunderstory.quality.problems.enabled`. High findings appear as warnings and elevated findings as information. Diagnostics stay active with the map closed. Dunderstory hides results for files with unsaved edits until you save or revert them.

## Command line

The [Typer CLI](https://github.com/nictru/dunderstory/blob/main/docs/cli.md) runs independently of VS Code and Node.js. From this checkout, try the sample project with [uv](https://docs.astral.sh/uv/).

```sh
uv run --locked dunderstory health fixtures/shop-project
uv run --locked dunderstory impact discount fixtures/shop-project --kind call
uv run --locked dunderstory diff --base HEAD
```

Run [Dunderstory from PyPI](https://pypi.org/project/dunderstory/) in a Python project with `uvx`, or install it once with `uv tool install dunderstory`.

```sh
uvx dunderstory health
uvx dunderstory diff --base main
uvx dunderstory diff --merge-base origin/main --fail-on high --format json
uvx dunderstory report --base HEAD > review.md
```

Checks are advisory by default. In a comparison, `--fail-on high` fails for confirmed high findings that are new, are getting worse or occur on added code. Existing debt and review candidates stay visible. Both clients read optional [shared rules in pyproject.toml](https://github.com/nictru/dunderstory/blob/main/docs/cli.md#shared-settings).

## Review changes

Choose **Save checkpoint** before a task to capture existing edits. Save your changes and switch from **Health** to **Changes** to see regressions, improvements and review candidates. The baseline defaults to HEAD when available. Choose your checkpoint, another commit or a branch’s common ancestor to change it.

- Use **Findings** to inspect a result and its evidence. Open **Impact** to follow direct and indirect dependents. **Architecture** groups dependencies by directory or configured layers.
- Choose a metric to explore the map, from complexity and coupling to duplicated lines, Git churn and imported coverage. Open **Timeline** to inspect historical maps without changing the checkout.
- Choose **Report** for a repository summary or **Copy evidence** for a source-free Markdown brief about the current selection. Dunderstory runs static analysis locally. There are no model calls or automated code changes.

The [quality review guide](https://github.com/nictru/dunderstory/blob/main/docs/quality-review.md) explains the calculations, uncertainty, settings, storage controls and opt-in Problems integration.

### Remote workspaces

Connect with **Remote - SSH**, **WSL** or **Dev Containers** and open your project. In that window, find Dunderstory in Extensions and install it on the remote host if prompted. For SSH, choose **Install in SSH: your-host**. Reload the window if VS Code asks.

The scanner and complexity analysis run on the workspace host. The map opens in your desktop editor. Dunderstory installs its own Python on each remote host, which needs access to PyPI and GitHub for the first scan.

## Explore a package

In Structure and Complexity, boxes preview the first paragraph of a docstring when there’s room. Click a box to read the full docstring in the inspector. Double-click a package, module or class to zoom in. Scroll or pinch to zoom around the pointer, drag to pan and use the breadcrumbs to move up. **Fit** resets the viewport.

The inspector formats Markdown, double-backtick literals, common Sphinx fields and Google-style sections. Click a Python reference such as `:func:` followed by a fully qualified name to select its definition when it resolves uniquely in the map. **Raw** shows the original docstring. HTML stays literal and images display as alt text.

The screenshots follow one example in Griffe. The `google` module under `_internal/docstrings` has 23 members. To find one without zooming, search for `google._read_parameters`. Private definitions are visible by default. **Public only** hides them and updates the graph and complexity counts.

### Explore connections

Choose **Relationships → Diagram** for a project-wide network. **Modules** groups references between files and packages. **Definitions** shows individual connections, including calls within a file. Arrows point from a definition to its dependency. Larger nodes have more neighbors, and thicker arrows represent more references. Hover or focus a node to highlight its links. Select it to update the inspector, then choose **1 hop** or **2 hops** to follow nearby connections in either direction. Drag a node or its label to rearrange the current diagram. Drag the background to pan and scroll to zoom. **Fit** frames your arrangement. **Reset layout** restores the automatic layout. Changing the filter, scope or visible node set starts a new layout. Toggle **Diagram** again to return to the detailed lists.

The diagram shows up to 100 connected nodes and 400 directed links, prioritizing the selection, its neighbors and highly connected nodes. Use search or the relationship filters to explore other areas.

### Follow a call

Choose **Relationships → Call tree** and select a function or method using search or the list of definitions. Expand **▸** to follow calls, or switch to **Called by** to trace callers. Select a name to start a new tree there. Each line number opens the call site in the caller’s file. A **↻ Recursive** marker ends a branch that returns to an earlier definition on that path.

In **Calls**, select a module to compare functions by depth. The badge counts the longest resolved internal call path starting at that definition, including its own frame. For example, `a → b → c` gives `a` three frames and `c` one. **↻ Recursion** means a reachable cycle prevents a finite static bound. **Public only** excludes private calls from the calculation.

The tree uses static analysis without running your project. It shows possible calls in source order, including alternative branches. Dynamic calls and calls through unresolved return types may be missing.

With `_read_parameters` selected, choose **Relationships → Calls**. Two functions call it on the left. It calls four targets on the right, including `_read_block_items`. Click a neighbor to follow it, or choose **L225** under **Source references** to open that call in the editor.

![The Calls graph centers on _read_parameters, with two callers on the left, four targets on the right and clickable source lines in the inspector.](https://raw.githubusercontent.com/nictru/dunderstory/main/docs/screenshots/relationships.png)

For a wider view, select a class to group links across its methods, or a module to see dependencies between files. **Overview** ranks connected modules and shows groups with circular imports. Filter by imports, inheritance, calls, type references or other class uses.

### Find complex code

Switch to **Complexity** with the same function selected. Four of the module’s 22 scored functions exceed the default limit of 15. The selected function scores 33. Under **Points by line**, line 272 contributes five points. Select it to see the control flow in context.

![The complexity heatmap highlights _read_parameters in red. Its inspector shows a score of 33 and the contribution from each source line.](https://raw.githubusercontent.com/nictru/dunderstory/main/docs/screenshots/complexity.png)

In Complexity, **area shows total cognitive complexity**. A function or method gets space according to its score. Classes, modules and packages add up their visible scores. Zero and unscored items get a small minimum area. **Color shows the highest score** in each box, so one difficult method stands out even in a small module. Select a region to see its total and rank its functions and methods.

| Color | Default score | How to read it |
| --- | ---: | --- |
| Green | 0–15 | Within the limit |
| Amber | 16–30 | Above the limit |
| Red | 31+ | More than twice the limit |
| Gray | — | Suppressed or unscored |

Adjust **Limit** to suit your team. Complexipy measures how difficult control flow may be to follow. Use high scores to prioritize readability reviews. The score does not measure correctness or performance.

## Navigation

| Action | Control |
| --- | --- |
| Find a symbol by name or qualified name | **Ctrl+F** or **⌘F**, then arrow keys and **Enter** |
| Browse a container’s members, including tiny boxes | **Tab** to Members, then arrow keys, **Enter** to select or **Space** to zoom |
| Open the selected definition beside the map | **Open Source** |
| Find the current editor symbol on the map | **Dunderstory: Reveal Current Symbol** in a saved Python editor |
| Close an open list or go up one level | **Escape** |
| Rescan saved files | **Dunderstory: Refresh** |

## What the map covers

- **Structure** includes folders, packages, modules, classes, functions and methods in saved `.py` files. Package initializers belong to their package. Properties and attributes appear in the inspector. Imported aliases, inherited members and runtime-generated definitions have no separate boxes.
- **Names** follow the Python package layout. For example, `src/shop/orders.py` is `shop.orders` in searches, reports and exceptions. The map keeps the physical folders for navigation.
- **Relationships** include resolved imports, aliases, re-exports, method calls and callbacks. Calls from nested functions and comprehensions are attributed to their enclosing definition. Type-only and function-local imports stay visible as dependencies. Only imports that can run at module load count toward import cycles. Dynamic dispatch and ambiguous bindings can leave gaps.
- **Complexity** uses native Complexipy 9.0.0 on the workspace host. A recognized `# complexipy: ignore` directive marks a function as suppressed and excludes its score from totals and checks. Missing scores for other callables are listed with their locations. Module-level scripts and properties represented as attributes have no individual scores.

The scanner skips symlinks, virtual environments, VCS and cache directories, `node_modules`, `build` and `dist`. The explorer reuses one tab per window. Closing it clears the view state. The selected folder sets the initial focus. Dunderstory analyzes its enclosing Git repository within the trusted workspace folder, or the workspace folder itself without Git. Named checkpoints and a bounded Git cache retain source-free measurements on the workspace host. Clear them with **More… → Manage local data**.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| No managed runtime or compatible Complexipy wheel | Check the workspace host’s operating system and architecture. On Windows ARM64, Dunderstory needs x64 emulation. |
| First scan cannot finish setup | Check that the workspace host can reach PyPI, `files.pythonhosted.org` and GitHub release downloads. Ensure VS Code’s extension storage is writable and allows executables, then refresh. |
| Definitions are missing | Save the file, check **Public only** and open **View issues**. Files with syntax errors, unsupported encodings or sizes above 2 MiB can be skipped. |
| The map is stale | A failed refresh keeps the last successful view and disables source navigation. Fix the issue and choose **Retry**. |
| A scan exceeds 30 seconds or the snapshot exceeds 32 MiB | Set `dunderstory.quality.exclude` or open a smaller workspace. |
| Commands are unavailable | Open a trusted folder in desktop VS Code and check that Dunderstory is installed on the workspace host. Virtual filesystems and browser editions are unsupported. |

## Build locally

To build both packages, use Node.js 24, npm, uv, a supported CPython and Google Chrome. To use a different Chromium executable, set `CHROMIUM_PATH`.

```sh
npm ci
uv sync --locked
npm run verify
```

This produces `dunderstory-<version>.vsix` and `dist/dunderstory-<version>-py3-none-any.whl`. For Python development alone, run `uv run --locked pytest` and `uv build --wheel`. To launch the extension in the sample workspace, run `npm run build` and press **F5**.

### Continuous integration

Pull requests and pushes to `main` run linting, type checks, unit tests, a headless Chrome walkthrough, 10,000-definition scale tests, a CLI installation from the wheel and an extracted VSIX scan. Linux covers Python 3.11 and 3.15. macOS and Windows use Python 3.14. The `npm run test:managed` check exercises the first download, cancellation, offline reuse and dependency repair with an empty PATH on all three operating systems.

The Linux job also runs the real VS Code extension host and installs the VSIX under Xvfb in a disposable profile. Both checks use Dunderstory’s managed Python. The job uploads both tested packages for 14 days. See the [installed extension walkthrough](https://github.com/nictru/dunderstory/blob/main/docs/smoke-test.md) for headless commands.

### Publish a release

The [release workflow](https://github.com/nictru/dunderstory/actions/workflows/release.yml) publishes the verified VSIX to the Marketplace and the matching Python wheel to PyPI. Both jobs compare the downloaded wheel with the copy inside the VSIX before uploading. Each job uses its own GitHub environment and short-lived identity.

Configure [Marketplace Trusted Publishing](https://developer.microsoft.com/blog/trusted-publishing-visual-studio-marketplace/) for publisher `NicoTrummer` and environment `marketplace`. Before the first Python release, register a [pending PyPI publisher](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/) for project `dunderstory` with environment `pypi`. Both policies use owner `nictru`, repository `dunderstory` and workflow `release.yml`. A manual run on `main` tests the artifact handoff, Marketplace authentication and Python packaging without uploading. PyPI authentication is exercised on a release tag.

Update both manifests and lockfiles together, then commit the changes on `main`.

```sh
uv version --bump patch --no-sync
npm version "$(uv version --short)" --workspaces --include-workspace-root --no-git-tag-version
npm run verify
```

Push a stable tag from the matching commit on `main` when ready to publish. The workflow checks that the commit belongs to `main` and the tag matches the Python project, npm workspace and extension versions.

```sh
tag="v$(uv version --short)"
git tag -a "$tag" -m "Dunderstory $tag"
git push origin "refs/tags/$tag"
```

### Implementation notes

`src/dunderstory` owns file discovery, Git reads, parsing, metrics, dependency analysis, comparisons and reports. The Typer commands and the editor bridge share this Python API. The TypeScript client in `packages/vscode` manages VS Code integration, workspace-local history storage and the webview. The build generates snapshot validators from the versioned contract and packages the same wheel the CLI installation tests exercise.
