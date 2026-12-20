# Dunderstory — Python Code Explorer

[![CI](https://github.com/nictru/dunderstory/actions/workflows/ci.yml/badge.svg)](https://github.com/nictru/dunderstory/actions/workflows/ci.yml)

*Discover the code beneath the canopy.*

Explore the structure of a Python project, follow dependencies in both directions and find functions that are hard to follow. Switch between **Structure**, **Relationships** and **Complexity** without losing your selection.

## Install

Download the VSIX from the artifacts of a [successful CI run on main](https://github.com/nictru/dunderstory/actions/workflows/ci.yml?query=branch%3Amain+is%3Asuccess), or build it locally with the steps below.

Use desktop VS Code 1.96 or newer and Python 3.11 or newer. In the Extensions view, choose **… → Install from VSIX…** and select `dunderstory-0.2.0.vsix`. Open a trusted local workspace.

The VSIX includes Griffe and the WebAssembly build of Complexipy. There is no pip install or project setup. On Windows the extension first tries `py -3`. It then tries `python3` and `python` on PATH. To choose a specific interpreter, set **Dunderstory › Python Path** (`dunderstory.pythonPath`) to an absolute executable path in User Settings. If you set an override, Dunderstory uses only that interpreter.

## Explore

1. Right-click a folder in Explorer and choose **Dunderstory: Explore Folder**. You can also run the command from the Command Palette to pick a directory.
2. Click a box to inspect it. Double-click to zoom into a container. Scroll or pinch to zoom around the pointer, then drag to pan. Use **Fit** to reset the viewport or the breadcrumbs to move up.
3. Search by name or qualified name. Private definitions are included until you switch on **Public only**. The inspector lists members even when their boxes are too small to label.
4. Choose **Open Source** in the inspector. From a saved Python editor, run **Dunderstory: Reveal Current Symbol** to return to the definition on the map. Revealing a private definition turns off Public only when necessary.

Use **Tab** to move between controls, **Ctrl+F** or **⌘F** to search, and the arrow keys to navigate results and members. **Enter** selects a member, **Space** zooms into it, and **Escape** closes an open list or steps up one level.

### Relationships

Open **Relationships** at the root to see the most connected modules and groups of modules that import one another, directly or indirectly. Select a module or a member of a cycle to explore it. The arrows run from the caller or importer toward its dependency. **Referenced by** is on the left and **Depends on** is on the right. Follow any neighbor to make it the center of the graph. Use **Overview** to return.

Filter by imports, inheritance, calls, type references or other class uses. A function shows individual callers and callees. A class groups its methods’ links by related class when possible. A module groups cross-module links, including those inside its classes and functions. Choose an entry in **Source references** to open the first matching line for that source, target and relationship kind.

Links cover statically resolved definitions inside the selected folder. The scanner follows explicit imports, aliases, re-exports and some simple receiver assignments. Calls through runtime dispatch, ambiguous bindings, inherited methods and dynamically created attributes can be missing. Import cycles include conditional, type-checking and local imports, so a cycle alone does not imply a runtime failure.

### Complexity

Switch to **Complexity** for a heatmap. Box area still represents definition count. The number and color show the highest cognitive complexity score among the visible functions and methods inside. The inspector counts how many exceed **Limit** and ranks them. Select a function, then choose a line in **Points by line** to inspect the control flow contributing to its score.

The initial limit is 15. Green means at or below the limit, amber means above it and red means more than twice the limit. Gray means unscored, including regions with no mapped functions. Adjust the limit in the toolbar to fit your team. **Public only** recalculates the scores shown for each region and removes hidden definitions from the graph.

Complexipy 9.0.0 runs locally in a worker with its default scoring rules. It only scores saved functions and methods that can be matched to the map. Module-level scripts, properties represented as attributes, and ignored or unmatched definitions have no individual scores. Use the score as a prompt to review readability. It cannot determine correctness, performance or business importance.

### What the map represents

The map shows folders, packages, modules, classes, functions and methods. Package initializers belong to their package. Each visible class, method and function adds one unit of area. Empty modules and packages have a minimum weight of one. Attributes, properties, bases and module imports appear in the inspector.

Griffe parses saved `.py` files locally without importing your project or installing its dependencies. Runtime-generated definitions, inherited members, imported aliases, notebooks and standalone stubs do not get their own boxes. The scanner skips symlinks, virtual environments, VCS and cache directories, `node_modules`, `build` and `dist`. The map follows one selected folder per window. Closing the tab drops its state.

### Troubleshooting

- **Missing definitions** — Save your file. Check **View issues** for syntax errors, unsupported encodings or files larger than 2 MiB. For newer Python syntax, select an interpreter that supports it.
- **Stale map** — If a full scan fails, the last successful map stays visible with navigation to source disabled. Fix the problem and select **Retry**. Use **Dunderstory: Refresh** for a manual scan.
- **Large folders** — Select a smaller subfolder if the scan exceeds 30 seconds or the snapshot exceeds 32 MiB.
- **Unavailable commands** — Check Workspace Trust and open a local folder in desktop VS Code. Remote and browser environments are outside the supported scope.

## Continuous integration

Pull requests and pushes to `main` run the locked build, TypeScript and Python checks, unit tests, headless Chrome walkthrough, scale test and VSIX archive checks on Linux, macOS and Windows. Linux covers Python 3.11 and 3.15. macOS and Windows run Python 3.14.

The Linux job on Python 3.15 also runs VS Code under Xvfb, exercises the extension host and installs the VSIX in a disposable profile. After these checks pass, it uploads the VSIX for 14 days.

## Develop

Use Node.js 24, npm, uv and Python 3.11+. From a fresh checkout run

```sh
npm ci
uv sync --frozen
npm run build
npm run verify
```

Press **F5** to open the sample project in an Extension Development Host. Explore `src/shop`. The build generates TypeScript types and CSP-compatible validators from the JSON schema, bundles the host, worker and webview, and stages the Python library and Complexipy. The scanner sends decoded source only to the local host for scoring. The webview receives a validated snapshot with links, scores and line contributions. Rebuild after changing code.

`npm test` runs the contract, scanner, host and map suites. **`npm run verify` opens no desktop windows.** It also checks types, drives the bundled webview in headless Chrome, runs a scale test, packages the VSIX and tests the extracted archive. Install Google Chrome or set `CHROMIUM_PATH` to your Chromium executable. Set `DUNDERSTORY_TEST_PYTHON` to exercise a particular Python version.

The checked-in Complexipy bindings can be regenerated with `scripts/rebuild-complexipy.sh` using Rust with the `wasm32-unknown-unknown` target and wasm-bindgen-cli 0.2.117. The script checks the upstream commit and builds with its locked dependencies. Update the bundled notices when changing dependency versions.

Only run `npm run verify:desktop` if you want visible VS Code tests. It adds an Extension Development Host run and an installed VSIX walkthrough in disposable profiles. Set `VSCODE_EXECUTABLE_PATH` to a local VS Code executable to avoid a test runtime download outside the standard macOS install.
