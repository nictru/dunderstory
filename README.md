# Dunderstory — Python Code Explorer

*Discover the code beneath the canopy.*

Explore a local Python folder as an interactive treemap. Larger boxes contain more definitions. Select a class or function to read its signature and docstring, then open the source beside the map.

## Install

Use desktop VS Code 1.96 or newer and Python 3.11 or newer. In the Extensions view, choose **… → Install from VSIX…** and select `dunderstory-0.1.0.vsix`. Open a trusted local workspace.

The VSIX includes the Griffe library. There is no pip install or project setup. On Windows the extension first tries `py -3`. It then tries `python3` and `python` on PATH. To choose a specific interpreter, set **Dunderstory › Python Path** (`dunderstory.pythonPath`) to an absolute executable path in User Settings. If you set an override, Dunderstory uses only that interpreter.

## Explore

1. Right-click a folder in Explorer and choose **Dunderstory: Explore Folder**. You can also run the command from the Command Palette to pick a directory.
2. Click a box to inspect it. Double-click to zoom into a container. Scroll or pinch to zoom around the pointer, then drag to pan. Use **Fit** to reset the viewport or the breadcrumbs to move up.
3. Search by name or qualified name. Private definitions are included until you switch on **Public only**. The inspector lists members even when their boxes are too small to label.
4. Choose **Open Source** in the inspector. From a saved Python editor, run **Dunderstory: Reveal Current Symbol** to return to the definition on the map. Revealing a private definition turns off Public only when necessary.

Use **Tab** to move between controls, **Ctrl+F** or **⌘F** to search, and the arrow keys to navigate results and members. **Enter** selects a member, **Space** zooms into it, and **Escape** closes an open list or steps up one level.

### What the map represents

The map shows folders, packages, modules, classes, functions and methods. Package initializers belong to their package. Each visible class, method and function adds one unit of area. Empty modules and packages have a minimum weight of one. Attributes, properties, bases and module imports appear in the inspector.

Griffe parses saved `.py` files locally without importing your project or installing its dependencies. Runtime-generated definitions, inherited members, imported aliases, notebooks and standalone stubs do not get their own boxes. The scanner skips symlinks, virtual environments, VCS and cache directories, `node_modules`, `build` and `dist`. The map follows one selected folder per window. Closing the tab drops its state.

### Troubleshooting

- **Missing definitions** — Save your file. Check **View issues** for syntax errors, unsupported encodings or files larger than 2 MiB. For newer Python syntax, select an interpreter that supports it.
- **Stale map** — If a full scan fails, the last successful map stays visible with navigation to source disabled. Fix the problem and select **Retry**. Use **Dunderstory: Refresh** for a manual scan.
- **Large folders** — Select a smaller subfolder if the scan exceeds 30 seconds or the snapshot exceeds 32 MiB.
- **Unavailable commands** — Check Workspace Trust and open a local folder in desktop VS Code. Remote and browser environments are outside the supported scope.

## Develop

Use Node.js 24, npm, uv and Python 3.11+. From a fresh checkout run

```sh
npm ci
uv sync --frozen
npm run build
npm run verify
```

Press **F5** to open the sample project in an Extension Development Host. Explore `src/shop`. The build generates TypeScript types and CSP-compatible validators from the JSON schema, bundles both entry points and stages the locked Python library. Rebuild after changing code.

`npm test` runs the contract, scanner, host and map suites. **`npm run verify` opens no desktop windows.** It also checks types, drives the bundled webview in headless Chrome, runs a scale test, packages the VSIX and tests the extracted archive. Install Google Chrome or set `CHROMIUM_PATH` to your Chromium executable. Set `DUNDERSTORY_TEST_PYTHON` to exercise a particular Python version.

Only run `npm run verify:desktop` if you want visible VS Code tests. It adds an Extension Development Host run and an installed VSIX walkthrough in disposable profiles. Set `VSCODE_EXECUTABLE_PATH` to a local VS Code executable to avoid a test runtime download outside the standard macOS install.
