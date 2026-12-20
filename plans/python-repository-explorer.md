# vsc-griffe — Explore a Python folder in VS Code

## 1. Current state and goal

**Today.** The initial commit `8d70291` contains [the README](../README.md) and [the project icon](../assets/icon.svg). There is no extension manifest, activation function, Python code, build, test suite or existing call tree. All flows below are new. This document plans the implementation. The commands in section 4 become available as those packages land.

**Goal.** Right-click a Python package or folder, choose **Griffe: Explore Folder**, and see how its code is organized in one reusable editor tab. Larger boxes contain more definitions. Zoom from packages to modules to classes and methods, inspect a signature or docstring, then open the definition beside the map. From the editor, explicitly reveal the symbol under the cursor. Saving a file updates the map without losing your place.

**Acceptance walkthrough.** Select `src/shop` in a fixture that also contains an unrelated `src/admin`. Only `shop` appears. Zoom into `orders.py`, select `Order.total`, read its signature, open it beside the map, and reveal it again from the editor. Search for a tiny private helper, then verify Public only hides it. Break a neighboring file and save. The working method stays selected while the map names the broken file. Fix it and see the warning clear. Close the tab and verify scanning stops.

**Non-goals.** No whole-workspace aggregation, simultaneous maps, dependency arrows, call graph, runtime imports, installed-package traversal, live cursor tracking, unsaved-buffer parsing, persistent index, code editing or Marketplace publishing. The first deliverable is a locally installable desktop VSIX. Remote and browser extension hosts are outside the first tested scope.

## 2. Approach

The **map** answers “where is the code?” The **inspector** answers “what does this define?” Keep the two in the same [VS Code webview panel](https://code.visualstudio.com/api/extension-guides/webview) so examining a definition leaves the map in context. A top row holds breadcrumbs, search, Public only and Refresh. The inspector sits to the right or stacks below the map when narrow. A status strip reports progress, exclusions due to errors and stale results. Opening source is always explicit.

Use three modules. The TypeScript extension owns the selected folder, child process, snapshot lifetime and editor actions. A short-lived Python process owns filesystem discovery and Python semantics. A browser bundle owns layout and interactions. Agree on a small versioned snapshot and example messages first. Each implementation can then run against the same fixture without waiting for either of the others.

### Decisions from the interview

- **One scope at a time.** Explorer supplies the directory. The Command Palette offers a folder picker. Reopening the same folder reveals its tab. Choosing another folder replaces its contents and resets navigation. Canceling the picker changes nothing.
- **Static and local.** Ship a pinned Griffe library with the extension. Use a compatible local Python 3.11+ without changing project environments or downloading dependencies on first use. Analyze only saved files under the selected root.
- **Progressive detail.** Use a nested treemap sized by definition count. Include private definitions by default. Keep attributes, imports and bases in the inspector. Search and a keyboard-accessible member list reach even the smallest box.
- **Deliberate navigation.** Click to inspect, double-click to zoom, use breadcrumbs to back out, and choose Open Source to jump. **Griffe: Reveal Current Symbol** is the reverse path. Moving the cursor alone does nothing.
- **Continuity.** Debounce saved changes. Accept useful partial results with warnings. Keep the last usable map visibly stale on a failed refresh. Retry scans the same folder. Preserve view state only for the open panel's lifetime.
- **Delivery.** Build the scanner, host and map concurrently after the shared contract passes. Integrate against real Python and VS Code and verify the packaged extension offline.

The following engineering choices are starting defaults. Keep them internal unless a setting is explicitly named. Use npm, strict TypeScript and esbuild for separate Node and browser bundles, Python's standard library plus Griffe for scanning, and [D3 hierarchy](https://d3js.org/d3-hierarchy/treemap) for treemap geometry. No server is needed.

## 3. Technical design

### Modules

| Module | Interface used by callers and tests | Hides | Status |
| --- | --- | --- | --- |
| Explorer session · `src/host/` | `activate(context) → void` registers `exploreFolder(uri?)`, `revealCurrentSymbol()` and `refresh()`, each returning `Promise<void>`. Disposing the session releases all resources. | Folder admission, interpreter selection, process limits, stale result rejection, active panel, file events and trusted source navigation | New |
| Static scanner · `python/` | `scan(root: Path) → SnapshotV1` through `runner.py`, one request on stdin and one result on stdout per process | Bounded traversal, package context, Griffe visits, identities, visibility, source ranges, partial failures and import text | New |
| Map · `src/map/` | `mount(element, port) → Disposable` receives session messages and emits user intents through the same port | Treemap layout, focus and selection, search, inspection, accessible navigation and state reconciliation | New |

**Deletion test.** Removing the session would distribute process and editor lifecycle rules across commands and event handlers. Removing the scanner would push Python semantics into UI and host code. Removing the map would force either caller to know about geometry and interaction state. Keep protocol declarations as data. No forwarding layer around Griffe, message passing or D3. Use a real child process and a scripted test process at the session's scan seam, and a VS Code port and recording test port at the map seam.

### Shared interface and fixtures

Define the wire shapes in `contract/v1.schema.json`. Message notation below abbreviates objects with a required `v:1`, a `type` discriminator and the named fields. Generate TypeScript types and runtime validators from the schema at build time. Keep the browser validator compatible with a strict content security policy by precompiling it. Python tests validate emitted JSON against the same schema. No runtime schema dependency in the Python bundle.

| Record | Required meaning |
| --- | --- |
| Scan request | `{v:1, root:absoluteDirectory}` is private to host → scanner. Only the host selects the root. |
| Snapshot | `{v:1, rootId, nodes, issues, filesSeen, filesParsed}`. Flat node list in deterministic parent-first order. Exactly one root, unique IDs, no dangling parents or cycles. |
| Node | `{id, parentId, kind, name, qualifiedName, public, source?, signature?, doc?, attributes[], imports[], bases[]}`. Kinds are folder, package, module, class, function and method. Only the root has a null parent. |
| Source | `{path, startLine, endLine}` with a normalized root-relative slash path and inclusive one-based lines. Omit when there is no target. Convert to VS Code zero-based coordinates once in the host. |
| Inspector data | Attributes carry name, visibility, optional annotation, docs and source. Bases and imports are display strings. Never send executable markup or the full source file. |
| Issue | `{path?, code, message}` with concise text and a stable category such as syntax, encoding, unreadable or limit. Fatal runner errors use `{v:1, error:{code,message}}` and a nonzero exit. |
| Host → map | Versioned `reset(scope, label)`, `scanning(scope)`, `snapshot(scope, revision, data)`, `failure(scope, message, stale)`, `reveal(scope, revision, id, attributeIndex?)` and `notice(scope, message)`. A scope is an opaque token for one folder selection. |
| Map → host | Versioned `ready()`, `openSource(scope, revision, id, attributeIndex?)` and `refresh(scope)`. The webview cannot supply a path, executable or command name. |

Reject malformed messages, unknown versions, invalid spans, duplicate IDs and unsafe paths before use. Each successful replacement gets a fresh revision. Match both scope and revision before resolving an ID. Use an unambiguous encoding of relative path, kind and lexical name chain as an ID. Never use a line number, layout position or absolute directory. A package node is keyed by directory even when it gets its source from `__init__.py`. Names that shadow earlier bindings follow Griffe's final member model.

Wave 0 supplies `fixtures/shop-project/` with `src/shop/__init__.py`, `orders.py`, a tiny private helper, a nested package, a plain script, a sibling `src/admin/` and an import-time side effect that would leave a sentinel if executed. Keep broken-source variants separate. Include a hand-reviewed valid snapshot, partial and fatal examples, an invalid message corpus and a scripted sequence of open, refresh and reveal messages. Compare normalized semantic fields against expectations. Never regenerate expected values from the implementation under test.

### Scanner behavior

1. Run the packaged bootstrap with an absolute script path and Python `-I -S`. Add only the extension's scanner and vendored library directories to the isolated standard-library search path. Use the extension directory as the working directory. No shell, repository imports, plugins from the project or package installation. Try an explicit user or machine setting `griffe.pythonPath` first, then compatible platform launchers on PATH if unset. Probe the version under isolation. Explain how to fix an invalid override or missing interpreter.
2. Visit regular `.py` files in stable order. Skip symlinks, VCS metadata, virtual environments (including directories with `pyvenv.cfg`), caches, `node_modules`, `build` and `dist`. Include tests and scripts within the chosen folder. A directory containing `__init__.py` becomes a package with its initializer's definitions directly inside. Other directories group files without pretending they are importable packages. Omit empty grouping directories. Use the root itself as the outermost box. Standalone stubs, compiled modules and notebook cells are deferred.
3. Read with `tokenize.open`. Use [`griffe.visit`](https://mkdocstrings.github.io/griffe/reference/api/agents/) per file with explicit module name, path, code and available parent package context. Process initializers before children. Continue visiting descendants if an initializer fails, with unresolved names left as written. Never fall back to inspection or resolve external aliases. Traverse declared members once, skip imported aliases as boxes and avoid inherited duplicates. Preserve Griffe's `is_public`, signature, raw docstring, source span and class bases. Treat Griffe attributes, including properties it represents as attributes, as inspector rows. Use file line 1 through EOF for modules and initializers.
4. Show imports belonging to the selected module or the enclosing module, labeled as such. In a local Griffe 2.4.1 probe, `import y.z` yielded the binding `y`. Use a small standard-library AST pass for exact module-scope import statements, including relative imports and aliases, skipping function and class bodies. Keep this confined to inspector text. Griffe supplies the entire definition hierarchy. No inferred edges or promise of runtime resolution.
5. Report per-file problems and keep siblings. A successful empty scan is distinct from all candidates failing. Partial success replaces the map with only current usable data. Never silently mix old nodes into a new snapshot. Bound input and output, report truncation, and reject an oversized response as a whole. Start with a 2 MiB per-file limit, 32 MiB response limit and 30-second process timeout. Measure these on the scale fixture before release.

Use [`griffelib`](https://pypi.org/project/griffelib/) 2.4.1 as the initial pinned distribution exposing `import griffe`. A local isolated probe confirmed it works without the CLI distribution and requires Python 3.11+. Lock the wheel hash, ship its license, and test the oldest supported interpreter. Newer Python syntax may need a newer local interpreter.

### Session and map behavior

**Session.** Declare untrusted and virtual workspaces unsupported. Check [Workspace Trust](https://code.visualstudio.com/api/extension-guides/workspace-trust) and local folder eligibility in command handlers too. Resolve the selected root once. Constrain webview resources to bundled assets, use a nonce-based script policy and disable network access. Render names, code fragments, diagnostics and docstrings as text. Resolve source IDs through the current snapshot, check canonical containment again immediately before opening, and handle missing or changed files visibly.

**Refresh.** Maintain one session per VS Code window. The host owns any data needed to recover a hidden panel. Cache only the latest valid snapshot, request state and any pending reveal. Watch only the selected folder's Python files for saved changes, creation and deletion, including renames. Coalesce overlapping save and filesystem events over 350 ms. Invalidate the current request as soon as a new change arrives, cancel superseded work and allow at most one active child. Accept completion only for the live scope and newest request generation. Manual Refresh and Retry bypass the delay. On total failure mark it stale, disable location-dependent actions and show Retry. With no usable snapshot show an actionable error. Empty folders get an empty state. Switching roots discards the old snapshot immediately.

**Layout.** Weight each visible class, method and function once. Use a minimum of one for an otherwise empty module or package. Count descendants once, with no extra area for attributes or imports. Compute totals bottom-up and allocate sibling rectangles proportionally with stable name tie-breaking. Reserve a header for each visible container. Initially emphasize packages and modules. Reveal classes, functions and methods as their rectangles become legible. Double-click or keyboard zoom re-roots the layout at a container. A leaf focuses its parent and highlights the leaf. Wheel or pinch zoom adjusts the viewport around the pointer. Provide zoom controls, pan when magnified, Fit and clickable ancestor breadcrumbs. Keep text inside its box. Below a readable threshold collapse detail to a count and expose every child in the member list and search. Never rely on color or pointer precision alone.

**Navigation.** Click selects and updates the inspector without changing editors. Show the qualified name, kind, source location, signature, plain-text docs, attributes, bases and module imports where applicable. Search names and qualified names case-insensitively across the selected scope. Choosing a result brings it into view. Public only filters map, search, members and attribute rows consistently using Griffe visibility along the definition chain. Keep structural ancestors needed to navigate. Explicitly revealing a hidden private symbol clears that filter with a notice. Support Tab between regions, arrows through members, Enter to inspect, Space to zoom, Escape to step out, Ctrl/Cmd+F for map search and keyboard activation of Open Source. Use VS Code theme tokens, visible focus, reduced motion and accessible labels.

**View state.** Store only scope, focused and selected IDs, ancestor trail, viewport, query and filter using [webview state](https://code.visualstudio.com/api/extension-guides/webview#getstate-and-setstate). On a new snapshot retain surviving IDs, fall back to the nearest surviving ancestor if needed and clamp the viewport. On `ready`, resend current data, status and any pending reveal in order. No disk index or panel serializer. Closing the tab disposes the watcher, timers, process and in-memory data.

### Call trees

All calls are new. Indentation shows ownership of a call. Event handlers are separate entry points. The diagrams show ordering across asynchronous calls.

#### A. Activate, select a folder and acquire a snapshot

```text
[new] VS Code → activate(context) → void
  [new] registerCommands(context, session) → Disposable
[new] Explorer or Palette → exploreFolder(uri?) → Promise<void>
  [new] chooseTrustedLocalDirectory(uri?) → Promise<Root | Cancelled | Problem>
  [new] session.open(root) → void
    [new] reuseOrCreatePanel(root) → Panel
    [new] replaceScopeIfDifferent(root) → Scope
      [new] stopPreviousScope() → void
      [new] watch(root, onChange) → Disposable
      [new] requestScan(scope, immediate) → void                  see B
[new] Webview script → mount(element, port) → Disposable
  [new] port.send(ready()) → void
[new] Host onReady() → void
  [new] sendCurrentScopeSnapshotStatusAndPendingReveal(panel) → void
    [new] map.receive(message) → void                            see C
```

```mermaid
sequenceDiagram
    actor User
    participant VS as VS Code
    participant Host as Session
    participant Map as Webview
    participant Py as Scanner
    User->>VS: Explore Folder
    VS->>Host: Activate and pass URI or request picker
    alt Canceled or unsupported
        Host-->>VS: Keep existing scope and explain any problem
    else Accepted folder
        Host->>Map: Create or reveal one panel
        par Initial scan for new scope
            Host->>Py: Scan selected root
            Py-->>Host: Snapshot or failure
        and Webview startup if needed
            Map->>Host: Ready
        end
        Host-->>Map: Replay current state when ready
    end
```

#### B. Scan, refresh, recover and dispose

```text
[new] Initial open / watcher event / save / refresh command / Retry → requestScan(scope, timing) → void
  [new] invalidateAndCoalesce(scope, timing) → Generation
[new] Latest timer or immediate request → run(scope, generation) → Promise<void>
  [new] selectInterpreter(setting, platform) → Promise<Executable | Problem>
  [new] scanProcess(executable, request, signal) → Promise<SnapshotV1 | Problem>
    [new] runner.main(stdin) → exit code + JSON on stdout
      [new] scan(root) → SnapshotV1
        [new] discover(root) → ordered file candidates + issues
        [new] visitFile(path, parent?) → Griffe module | Issue
          [new] griffe.visit(name, path, code, parent=parent) → Module
          [new] moduleImports(code) → string[]
        [new] project(modules, issues) → SnapshotV1
    [new] validate(response, limits) → SnapshotV1 | Problem
  [new] acceptIfCurrent(scope, generation, result) → stale discard | snapshot | failure
    [new] publish(status, revision?, snapshot?) → void           see C
[new] Panel close / deactivate / folder switch → stopPreviousScope() → void
  [new] invalidateGenerationAndCancelTimer() → void
  [new] disposeWatcherAndAbortProcess() → void
  [new] releaseSnapshotAndPendingReveal() → void
```

```mermaid
sequenceDiagram
    participant VS as VS Code
    participant Host as Session
    participant Py as Scanner
    participant Map as Webview
    VS->>Host: Saved file, create or delete
    Host->>Host: Invalidate old request and debounce
    Host-->>Map: Scanning
    Host->>Py: One versioned request
    Py-->>Host: JSON and exit status
    alt Superseded or closed
        Host->>Host: Discard late completion
    else Valid full, partial or empty result
        Host-->>Map: Replace snapshot with new revision and issues
        Map->>Map: Reconcile focus and selection
    else No usable result
        Host-->>Map: Show stale or initial error
        Map->>Host: Retry on user action
        Host->>Py: Start fresh request immediately
    end
    VS->>Host: Dispose panel
    Host->>Py: Stop any running process
```

#### C. Explore, filter and inspect locally

```text
[new] Map port → receive(reset | snapshot | scanning | failure | notice) → void
  [new] reconcile(previousState, message) → ViewState
  [new] render(viewState, snapshot?, viewport) → void
    [new] visibleHierarchy(nodes, focus, publicOnly) → weighted tree
    [new] layout(tree, viewport) → rectangles + collapsed members
    [new] inspect(selectedId, nodes) → details + accessible member list
[new] Pointer / keyboard / breadcrumb / search / resize → handle(action) → void
  [new] resolveAction(action, state, nameIndex) → ViewState
  [new] render(viewState, snapshot, viewport) → void
  [new] port.setState(serializableViewState) → void
```

Map-only actions run locally. No Python process starts for filtering, search, inspection or zoom. A new snapshot rebuilds the indexes once. Reuse them during pointer movement.

#### D. Open source and reveal the current symbol

```text
[new] Inspector → port.send(openSource(scope, revision, id, attributeIndex?)) → void
[new] Host onOpenSource(intent) → Promise<void>
  [new] resolveCurrentSpan(intent, snapshot) → Source | Problem
  [new] checkRealPathAndDocument(root, source) → Promise<Document | Problem>
  [new] showTextDocument(document, beside, selection) → Promise<TextEditor>
[new] Editor command → revealCurrentSymbol() → Promise<void>
  [new] currentSavedLocation(activeEditor, root) → Location | Problem
  [new] innermostSpan(location, snapshot) → NodeId + optional attribute index | Problem
  [new] showPanelAndSendOrQueue(scope, revision, target) → void
    [new] map.receive(reveal) → void
      [new] focusAncestorsAndInspect(target, state) → ViewState
      [new] render(viewState, snapshot, viewport) → void
```

Prefer the narrowest containing saved span, then the deepest definition. Fall back to the file's module or package on whitespace. A matched attribute selects its owner and highlights the row. When no scope is open, offer Explore Folder. For out-of-scope, excluded, dirty, stale or missing targets, explain the reason and offer the applicable save, folder choice or refresh action. Never silently expand scope or save a document. Recheck a queued reveal when the panel is ready.

```mermaid
sequenceDiagram
    actor User
    participant Map as Webview
    participant Host as Session
    participant VS as VS Code editor
    User->>Map: Open Source
    Map->>Host: Scope, revision and symbol ID
    Host->>Host: Resolve saved span and validate containment
    alt Valid destination
        Host->>VS: Open beside map at definition
    else Stale or invalid destination
        Host-->>Map: Explain recovery
    end
    User->>VS: Reveal Current Symbol
    VS->>Host: Active document and cursor
    Host->>Host: Find deepest saved symbol in scope
    alt Match
        Host-->>Map: Reveal immediately or after ready
        Map->>Map: Show ancestors, select and inspect
    else No usable match
        Host-->>VS: Explain why and offer next action
    end
```

### Tests

| Seam | Evidence required |
| --- | --- |
| Wire format | Both runtimes accept the same valid examples. Reject unknown versions, duplicate IDs, cycles, invalid source spans, traversal and incompatible messages. Exercise non-ASCII names and paths containing spaces. |
| Scanner request → response | Execute the isolated runner on the fixture. Assert no import sentinel, no sibling leakage, stable IDs after line insertion, correct initializer grouping, private and exported names, methods, properties, signatures, dotted and relative imports, syntax failures, failed initializer, empty folder, encoding errors and skipped symlinks. |
| Session commands and events | Use a scripted child and controllable timers. Cover canceling the picker, reusing a tab, switching roots mid-scan, repeated events, late exits, timeout, too much output, missing Python, invalid JSON, stale retry, hidden panel replay, closing during a scan, URI containment and exact line conversion. |
| Map port → rendered interactions | Feed the example snapshots to the browser bundle with a recording port. Check proportional sibling areas within rounding and padding tolerance, readable collapse, keyboard access to tiny leaves, selection versus zoom, search, Public only, accessible focus, stale banner, lost selection fallback, resize and reduced motion. Assert action messages contain IDs only. |
| Real extension and packaged artifact | Run the acceptance walkthrough in an [Extension Development Host](https://code.visualstudio.com/api/working-with-extensions/testing-extension). Exercise actual Python and editor navigation. Install the [packaged VSIX](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#packaging-extensions) in a clean profile without project Griffe or network access. Confirm bundled resources load, then repeat the walkthrough. |

### Risks and open questions

- **Large folders.** Full rescans are simplest for the first version. Measure scan time, response size and layout time on a deterministic 10,000-definition fixture, record machine and Python version, and check that search reaches the smallest leaf. If the process limits are exceeded, give a clear smaller-folder action. Decide on incremental scanning only from measurements.
- **Static fidelity.** Generated members, dynamic exports and ambiguous namespace layouts can be incomplete. Label the view as saved, static structure. Do not fabricate definitions or resolve packages outside the folder. Include the scanner's Python version in diagnostic output.
- **Visual stability.** Changing weights may move boxes. Keep ordering deterministic, restore selection by ID and preserve the focused ancestor before trying to preserve exact pixels.
- **Packaging drift.** A development checkout may hide a missing wheel, license or browser asset. Test the installed artifact from an isolated directory and inspect its contents. No product decisions remain open for v1.

## 4. Parallelization

Wave 0 freezes fixtures, interfaces and command names. Later packages may read earlier files but write only their listed paths. If a contract issue appears, land the correction in its owning package before resuming dependents. Run package checks from the repository root. Reserve `dist/`, `.build/`, generated vendor files and test profiles for ignored build output. Give concurrent test runs independent temporary directories. Build once before Wave 2, then treat the staged bundles as read-only. P4 and P5 use separate temporary copies for their checks. Packaging must not clean or rebuild shared output while integration tests run.

### Wave 0 — Shared interfaces

#### P0 · Build and contract foundation

- **Files owned** — `package.json`, `package-lock.json`, `tsconfig*.json`, `.gitignore`, `.vscodeignore`, `.vscode/`, `scripts/build.*`, `scripts/contract.*`, `contract/`, `fixtures/`, `tests/contract/`, `pyproject.toml`, `uv.lock`, `src/host/extension.ts`, `src/map/index.ts` and `python/runner.py`. Hand the last three stubs to P2, P3 and P1 respectively when this wave ends.
- **Interface** — Declare `griffe.exploreFolder`, `griffe.revealCurrentSymbol`, `griffe.refresh`, Explorer folder and Python editor menus, workspace restrictions and `griffe.pythonPath`. Supply compiling entry stubs, schema, generated declarations, fixture corpus and validators. Lock dependencies and define every npm command below up front, including the Wave 2 script paths. Make the build stage the pinned wheel and notices into the bundle. Keep the existing SVG for the README. Configure development and installed runs to resolve the same staged paths. Define a single build step before the Wave 2 checks.
- **Depends on** — No previous package. Use Node 24, npm, uv and Python 3.11+ for development. End users need only desktop VS Code and compatible Python.
- **Done when** — `npm ci && uv sync --frozen && npm run build && npm run typecheck && npm run test:contract` passes. Include Python stub checking and both runtimes' fixture checks. A missing test suite must fail its own command.
- **Context** — Sections 1–3, especially Shared interface and fixtures, and the existing README and icon. Keep features out of the stubs.

### Wave 1 — Three independent implementations

#### P1 · Static scanner

- **Files owned** — `python/**` including the runner stub, and `tests/scanner/**`.
- **Interface** — Implement the stdin/stdout contract, `scan(root)` and file issues in flow B. Use Griffe for definitions, with the narrowly scoped import text pass. Keep logs on stderr. Exercise isolation against the staged library.
- **Depends on** — P0 only.
- **Done when** — `uv run --frozen pytest -q tests/scanner && uv run --frozen mypy python` passes, including the no-execution sentinel, partial scan and shared snapshot assertions.
- **Context** — Section 3 Shared interface and fixtures, Scanner behavior, flow B and scanner tests. Read `contract/`, `fixtures/`, `pyproject.toml` and the runner stub.

#### P2 · VS Code session and navigation

- **Files owned** — `src/host/**` including the activation stub, and `tests/host/**`.
- **Interface** — Implement commands, restricted panel setup, Python selection, process lifecycle, file events, replay, source validation and reverse lookup in flows A, B and D. Use a scripted scan adapter and recording panel in tests. Keep the internal session constructor usable with an injected panel port so integration tests can drive intents against real VS Code documents without shipping test-only commands.
- **Depends on** — P0 only.
- **Done when** — `npm run typecheck:host && npm run test:host` passes, including race, cancellation, unsafe source request, dirty editor and hidden-tab cases against the shared fixtures.
- **Context** — Section 3 Shared interface and fixtures, Session and map behavior, flows A, B and D and session tests. Read `package.json`, `contract/` and `fixtures/`.

#### P3 · Interactive treemap and inspector

- **Files owned** — `src/map/**` including its mount stub, and `tests/map/**`.
- **Interface** — Implement `mount(element, port)`, state replay, keyboard and pointer behavior, inspector and layout from flows C and D. Exercise the built browser bundle with a recording port and example snapshots.
- **Depends on** — P0 only.
- **Done when** — `npm run typecheck:map && npm run test:map` passes, including geometry, tiny-item access, public filtering, navigation, theme and partial or stale state tests.
- **Context** — Sections 1–2, section 3 Shared interface and fixtures, Session and map behavior, flows C and D and map tests. Read `contract/`, `fixtures/` and the map stub.

### Wave 2 — Integration and distribution

#### P4 · Real VS Code integration and scale checks

- **Files owned** — `tests/integration/**`, `tests/scale/**`, `.vscode-test.*` and `scripts/integration.*`.
- **Interface** — Drive actual contributed commands with the fixture in a disposable workspace and run the real bundled scanner. Verify a source jump and reverse reveal through the same session interface as the commands, substituting only a recording panel port for those assertions. Check real webview rendering during the installed walkthrough. Use a generated large folder to measure scan and layout costs. Keep browser-only assertions in P3.
- **Depends on** — P0, P1, P2 and P3.
- **Done when** — `npm run test:integration && npm run test:scale` passes in a desktop test environment. Report scale timings, fixture size and tool versions. Assert save, break, repair, root switch and shutdown behavior.
- **Context** — Section 1 walkthrough, all section 3 flows, Tests and Risks. Read the three entry files, `package.json` and `fixtures/`.

#### P5 · VSIX and user documentation

- **Files owned** — `scripts/package.*`, `scripts/verify-vsix.*`, `tests/packaging/**`, `README.md`, `THIRD_PARTY_NOTICES.md` and `docs/smoke-test.md`.
- **Interface** — Produce a local VSIX with the Node and browser bundles, Python runner, pinned Griffe files and licenses. Inspect the archive and exercise the unpacked runner outside the checkout. Document interpreter discovery, commands, controls, static limitations, exclusions, troubleshooting and a clean-profile offline installation walkthrough. Do not publish.
- **Depends on** — P0, P1, P2 and P3.
- **Done when** — `npm run package:vsix && npm run test:vsix` passes. The archive includes all runtime files, omits tests and development environments, and scans successfully without site packages.
- **Context** — Sections 1–2, section 3 Scanner behavior, Session and map behavior, Tests and Risks. Read `package.json`, `.vscodeignore`, the staged distribution and the original README.

### Final acceptance by the integrator

Run `npm ci && uv sync --frozen && npm run verify` from a clean checkout. P0 defines `verify` to build, type-check both languages, run the contract, scanner, host, map, integration and scale checks, then package and verify the VSIX in sequence. Finally install that exact artifact in a clean VS Code profile and run the section 1 walkthrough offline. Record the artifact path, platform, versions, test results and observed limitations. A passing development-host run alone cannot confirm the packaged resources work.
