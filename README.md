# Dunderstory

[![CI](https://github.com/nictru/dunderstory/actions/workflows/ci.yml/badge.svg)](https://github.com/nictru/dunderstory/actions/workflows/ci.yml)

**Explore Python code visually in VS Code.** Zoom from a package to a method, see who calls it, then jump to the lines that make it hard to follow. Review saved changes against Git or a named checkpoint while keeping your selection across views.

[Install](#install) · [Review changes](#review-changes) · [Remote workspaces](#remote-workspaces) · [Follow a call](#follow-a-call) · [Find complex code](#find-complex-code) · [Build locally](#build-locally)

![Dunderstory maps 739 definitions in Griffe. The selected google module shows 23 members, three incoming links and five outgoing links in the inspector.](docs/screenshots/structure.png)

*The Structure view shows the source of Griffe 2.4.1. Larger boxes contain more definitions. Select a box to see its members, relationships and highest complexity score.*

## Install

You need desktop VS Code 1.96 or newer, a trusted workspace and Python 3.11 or newer on the machine hosting the workspace. Dunderstory bundles [Griffe](https://github.com/mkdocstrings/griffe) and [Complexipy](https://github.com/rohaquinlop/complexipy). It scans saved files without importing your project or installing its dependencies.

1. Open the Extensions view, search for `@id:NicoTrummer.dunderstory` and choose **Install**.
2. Right-click a Python package or folder in Explorer and choose **Dunderstory: Explore Folder**. The map opens in an editor tab and refreshes when you save.

For a development build, download the VSIX under **Artifacts** in a [successful CI run on main](https://github.com/nictru/dunderstory/actions/workflows/ci.yml?query=branch%3Amain+is%3Asuccess) while signed in to GitHub, or [build it locally](#build-locally). Choose **Extensions → … → Install from VSIX…** and select the file.

## Review changes

Choose **Save checkpoint** before a task to capture existing edits. Save your changes and switch from **Health** to **Changes** to see regressions, improvements and review candidates. The baseline defaults to HEAD when available. Choose your checkpoint, another commit or a branch’s common ancestor to change it.

- Use **Findings** to inspect a result and its evidence. Open **Impact** to follow direct and indirect dependents. **Architecture** groups dependencies by directory or configured layers.
- Choose a metric to explore the map, from complexity and coupling to duplicated lines, Git churn and imported coverage. Open **Timeline** to inspect historical maps without changing the checkout.
- Choose **Report** for a repository summary or **Copy evidence** for a source-free Markdown brief about the current selection. Dunderstory runs static analysis locally. There are no model calls or automated code changes.

The [quality review guide](docs/quality-review.md) explains the calculations, uncertainty, settings, storage controls and opt-in Problems integration.

### Remote workspaces

Connect with **Remote - SSH**, **WSL** or **Dev Containers** and open your project. In that window, find Dunderstory in Extensions and install it on the remote host if prompted. For SSH, choose **Install in SSH: your-host**. Reload the window if VS Code asks.

The scanner and complexity analysis run on the workspace host. The map opens in your desktop editor. Python 3.11+ must be available on the host. If VS Code inherits a Python path that only exists on your desktop, run **Preferences: Open Remote Settings (JSON)** and set `"dunderstory.pythonPath": ""` to search the remote PATH, or specify an absolute path on the host.

## Explore a package

In Structure and Complexity, boxes preview the first paragraph of a docstring when there’s room. Click a box to read the full docstring in the inspector. Double-click a package, module or class to zoom in. Scroll or pinch to zoom around the pointer, drag to pan and use the breadcrumbs to move up. **Fit** resets the viewport.

The inspector formats Markdown, double-backtick literals, common Sphinx fields and Google-style sections. Click a Python reference such as `:func:` followed by a fully qualified name to select its definition when it resolves uniquely in the map. **Raw** shows the original docstring. HTML stays literal and images display as alt text.

The screenshots follow one example in Griffe. The `google` module under `_internal/docstrings` has 23 members. To find one without zooming, search for `google._read_parameters`. Private definitions are visible by default. **Public only** hides them and updates the graph and complexity counts.

### Follow a call

With `_read_parameters` selected, choose **Relationships → Calls**. Two functions call it on the left. It calls four targets on the right, including `_read_block_items`. Click a neighbor to follow it, or choose **L225** under **Source references** to open that call in the editor.

![The Calls graph centers on _read_parameters, with two callers on the left, four targets on the right and clickable source lines in the inspector.](docs/screenshots/relationships.png)

For a wider view, select a class to group links across its methods, or a module to see dependencies between files. **Overview** ranks connected modules and shows groups with circular imports. Filter by imports, inheritance, calls, type references or other class uses.

### Find complex code

Switch to **Complexity** with the same function selected. Four of the module’s 22 scored functions exceed the default limit of 15. The selected function scores 33. Under **Points by line**, line 272 contributes five points. Select it to see the control flow in context.

![The complexity heatmap highlights _read_parameters in red. Its inspector shows a score of 33 and the contribution from each source line.](docs/screenshots/complexity.png)

In Complexity, **area shows total cognitive complexity**. A function or method gets space according to its score. Classes, modules and packages add up their visible scores. Zero and unscored items get a small minimum area. **Color shows the highest score** in each box, so one difficult method stands out even in a small module. Select a region to see its total and rank its functions and methods.

| Color | Default score | How to read it |
| --- | ---: | --- |
| Green | 0–15 | Within the limit |
| Amber | 16–30 | Above the limit |
| Red | 31+ | More than twice the limit |
| Gray | — | No matching score |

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
- **Relationships** follow statically resolved references within the analysis root, including explicit imports, aliases, re-exports and some simple receiver assignments. Each source, target and relationship kind links to its first matching line. Runtime dispatch and ambiguous bindings can leave gaps. Cycles can include local, conditional and type-checking imports, so a cycle alone does not imply a runtime failure.
- **Complexity** uses Complexipy 9.0.0 in a WebAssembly worker on the workspace host. It scores functions and methods matched to the map. Module-level scripts, properties represented as attributes and ignored or unmatched definitions have no individual scores.

The scanner skips symlinks, virtual environments, VCS and cache directories, `node_modules`, `build` and `dist`. The explorer reuses one tab per window. Closing it clears the view state. The selected folder sets the initial focus. Dunderstory analyzes its enclosing Git repository within the trusted workspace folder, or the workspace folder itself without Git. Named checkpoints and a bounded Git cache retain source-free measurements on the workspace host. Clear them with **More… → Manage local data**.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Python cannot be found | Set `dunderstory.pythonPath` in User Settings or [Remote Settings](#remote-workspaces) to an absolute Python 3.11+ executable path. Otherwise Dunderstory tries `py -3` on Windows, then `python3` and `python` on PATH. |
| Definitions are missing | Save the file, check **Public only** and open **View issues**. Files with syntax errors, unsupported encodings or sizes above 2 MiB can be skipped. |
| The map is stale | A failed refresh keeps the last successful view and disables source navigation. Fix the issue and choose **Retry**. |
| A scan exceeds 30 seconds or the snapshot exceeds 32 MiB | Set `dunderstory.quality.exclude` or open a smaller workspace. |
| Commands are unavailable | Open a trusted folder in desktop VS Code and check that Dunderstory is installed on the workspace host. Virtual filesystems and browser editions are unsupported. |

## Build locally

Use Node.js 24, npm, uv, Python 3.11+ and Google Chrome. To use a different Chromium executable, set `CHROMIUM_PATH`.

```sh
npm ci
uv sync --locked
npm run verify
```

This builds the extension, runs the headless checks and writes `dunderstory-<version>.vsix` at the repository root. Set `DUNDERSTORY_TEST_PYTHON` to test a particular interpreter. For a development build, run `npm run build`, press **F5** and explore `src/shop` in the sample project.

### Continuous integration

Pull requests and pushes to `main` run type checks, unit tests, a headless Chrome walkthrough, a 10,000-definition scale test and extracted VSIX checks. Linux covers Python 3.11 and 3.15. macOS and Windows use Python 3.14.

Linux on Python 3.15 also runs VS Code under Xvfb, tests the extension host and installs the VSIX in a disposable profile. The job uploads the tested VSIX for 14 days. Running `npm run verify:desktop` locally opens VS Code windows.

### Publish a release

The [Marketplace release workflow](https://github.com/nictru/dunderstory/actions/workflows/release.yml) publishes only when a stable version tag is pushed. Use `npm version patch --no-git-tag-version` (or `minor` or `major`) to update the extension and npm lockfile. Commit those changes and get them onto `main`. From that commit on an up-to-date local `main`, run

```sh
tag="v$(node -p 'require("./package.json").version')"
git tag -a "$tag" -m "Dunderstory $tag"
git push origin "refs/tags/$tag"
```

The tag must match `package.json` exactly, for example `v0.3.0` for `0.3.0`. The workflow checks that the commit is on `main`, runs the complete CI matrix and publishes the same VSIX that passed the installed-extension tests. Re-running a successful release skips the existing Marketplace version.

Use **Run workflow** on `main` to test the full build, artifact download and Marketplace authentication without publishing. [Trusted Publishing](https://developer.microsoft.com/blog/trusted-publishing-visual-studio-marketplace/) authorizes `nictru/dunderstory`, workflow `release.yml`, environment `marketplace` under the `NicoTrummer` publisher. Only the final job can request an OIDC token.

### Implementation notes

The build generates TypeScript types and validators from the JSON schema. The isolated Python scanner passes decoded source to the scoring worker on the same machine. The webview receives a validated snapshot with definitions, links, scores and line contributions.

To regenerate the bundled Complexipy bindings, run `scripts/rebuild-complexipy.sh` with Rust’s `wasm32-unknown-unknown` target and wasm-bindgen-cli 0.2.117 installed. The script checks the upstream commit and builds with its locked dependencies. Update the bundled notices when changing dependency versions.
