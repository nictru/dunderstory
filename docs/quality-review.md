# Reviewing Python changes in Dunderstory

## A review before and after a task

1. In a trusted workspace, right-click a folder and choose **Dunderstory: Explore Folder**. If you choose `src/shop` the map starts there. The scan also includes `src/admin` in the same repository. Use **Findings** on smaller screens to open the list.
2. Save your files and choose **Save checkpoint**. Name it after the task. This captures any pre-existing uncommitted work. For a clean checkout you can use **HEAD** instead.
3. After editing, save and choose **Changes**. The baseline button offers checkpoints, HEAD, a pinned local commit ID and the common ancestor of HEAD and a selected branch. HEAD follows commits on refresh. Git reads local objects without checking them out. Files on disk include staged and unstaged changes and non-ignored untracked Python files.
4. Open **Regressions** and **On new code**. Choose an item, expand **Measurements**, then inspect **Impact**. The paths lead from consumers to the selected dependency. Filter calls or imports and compare direct with indirect dependents. Test files can be excluded from these paths. **Architecture** groups the same directed links by directory or configured layer.
5. Check **Review candidates** separately. A wrapper may provide a useful seam, and code with no detected internal callers can be a public entry point. A fall in peak complexity can hide rising total complexity after a split. Check the underlying locations before accepting a recommendation.
6. Use **Report** for a repository summary or **Review region** for the selected subtree. **Copy finding** copies one item. **Copy evidence** puts the selected region’s Markdown on the clipboard. The brief includes symbol names and file paths that may be confidential. Review them before sharing.

## Findings by file

Open **Dunderstory: Show Findings by File** or select the Activity Bar icon. Expand a file to see the line and definition for each finding. Click to open source, or use **Reveal in Map** on a row to inspect the surrounding code. **Show Active File Only** follows the editor. Use **Choose Analysis Folder…** to switch repositories in a multi-root workspace.

The sidebar always reflects saved work. Visiting an older commit in the map leaves these live results in place. A cycle or duplicate group can have a location in several files. The sidebar shows one entry in each affected file, so its count can exceed the number of distinct findings in the map. Unsaved files are hidden until saved or reverted. A failed refresh clears live findings until analysis succeeds.

Select **… → Show Confirmed Findings in Problems** in the sidebar to enable diagnostics. High findings appear as warnings and elevated findings as information. Candidates, accepted exceptions and findings with partial evidence stay out of Problems. The integration defaults to off. When enabled, it works without an open map or sidebar. The panel pauses diagnostics during historical playback. Return to saved work or close the map to resume. Disable the setting to clear the diagnostics.

## Reading the evidence

Health ranks high findings first, followed by elevated findings. Changes separates regressions, improvements, existing findings, new subjects, uncertain evidence and candidates. Priority also considers context such as frequent modification and known production dependents. The order is deterministic for the same data, active rules and exception dates. There is no overall grade.

The layer selector switches to the complexity map. Health displays absolute values. Changes displays signed differences for comparable subjects. A dash means unavailable and an asterisk marks partial evidence. Structure uses definition counts. The complexity map sizes by summed cognitive complexity and keeps small items discoverable. In an unfiltered comparison it reserves space using the larger total across both points.

| Layer | Meaning |
| --- | --- |
| Peak / total | Maximum and sum of matched Complexipy scores. The default warning limit is 15 and high limit is 30. A score equal to a limit stays in the lower band. |
| Cyclomatic complexity | One plus observed decisions including conditionals, loops, exception handlers, assertions, short-circuit junctions, comprehension generators and filters, and non-default or guarded match arms. Default limits are 10 and 20. |
| Code lines, nesting, parameters | Token-bearing lines excluding comments and docstrings, maximum control depth, and parameter slots excluding an identifiable receiver. Default callable limits are 50/100, 3/5 and 5/8. |
| Maintainability | File-level estimate using 100 × (171 − 5.2 ln V − 0.23 G − 16.2 ln L) / 171 clamped to 0–100. V is token count times log₂ of distinct tokens, G is file decision complexity and L is code lines. Degenerate inputs are unavailable. |
| Dependencies and dependents | Distinct observed outgoing and incoming neighbors. Passing a function as a callback counts as a use. Calls from nested functions and comprehensions belong to their enclosing definition. Overrides of referenced internal hooks are excluded from unused-helper candidates without adding speculative calls to the graph. |
| Cycles and inheritance | Cycles use internal imports that can run during module loading, including class bodies. Imports inside functions or under resolved `TYPE_CHECKING` guards stay visible in Relationships and Impact. Inheritance depth uses the longest resolved internal base chain. External bases can make it incomplete. |
| Cohesion | Percent of instance method pairs connected directly or transitively through shared fields or calls within the class. Two entry points calling the same helper belong to one group. Constructors, static methods, class methods and properties represented as attributes are excluded. |
| Duplicated lines | Distinct covered lines in matching bodies and statement windows. Imports, import-only guards and module logger setup break windows. Overlapping or adjacent matches at the same set of locations form one finding with the full ranges. Normalized matches account for renamed local variables. |
| Public surface | Visible definitions based on static visibility. Changes can flag altered public parameter shapes and newly exposed members. External compatibility still needs review. |
| Recent changes | File touches in up to 30 relevant first-parent commits. Selecting the layer requests Git history. Renames count as touches to the old and new paths. |
| Coverage | Covered lines divided by executable lines from an existing report. Inspect the status and denominator. |
| Findings | Unsuppressed measured findings in the region. Candidates remain separate. |

An explicit Complexipy ignore appears as **Suppressed**. Dunderstory excludes it from peak and total complexity and continues to evaluate other metrics. A changed suppression can make aggregate deltas incomparable. Enable `stale-ignore` in `dunderstory.quality.enabledRules` to review directives whose unsuppressed scores would be within the current warning limit.

Exact identities use file, owner, kind and name. A unique matching file or substantial structural fingerprint can identify a move. Ambiguous matches stay uncertain. A removal is separate from a resolved finding. Missing, unreadable or changed input can prevent a comparison even where individual file measurements remain available.

## History and local data

**Timeline** loads up to 30 relevant first-parent commits on demand. Select a bar or use the slider. The earliest point is on the left. **Dates…** accepts `YYYY-MM-DD to YYYY-MM-DD` and lists up to 300 matching points. Cancel stops pending work. Select **Saved work** to return. Historical points are read-only and cannot jump into today's source. A historical comparison initially uses the preceding loaded point if available.

Version 0.4.1 refreshes cached Git measurements on demand. Checkpoints created with earlier metric or relationship definitions remain readable, with incompatible comparisons marked unavailable.

A non-Git workspace supports Health and named checkpoints. The containing workspace folder caps analysis, including when Git has a larger checkout. On SSH, WSL and Dev Containers the workspace host runs the scanner and holds the local storage. The extension does not run project code, tests or language models.

The history cache defaults to 100 Git points or 128 MiB, whichever limit is reached first. Named checkpoints are separate and survive closing the tab and restarting the editor. Use **More… → Manage local data** to rename or delete checkpoints or clear the history cache. Saved data includes paths, definition names, locations, measurements, relationships and hashes. Source, docstrings, default values and raw exception messages are excluded. Live documentation is available in memory.

## Settings

To share rules with the command line, use the optional [pyproject.toml settings](cli.md#shared-settings) in the analysis root. Explicit VS Code settings override shared rules. Object entries merge by key, while lists replace shared lists. Use **More… → Quality settings** or VS Code's settings editor. Here is an example for a workspace with a data-access layer and a presentation layer.

```json
{
  "dunderstory.quality.thresholds": {
    "cognitive": [15, 30],
    "fanOut": [10, 20],
    "coverage": [80, 50]
  },
  "dunderstory.quality.exclude": ["generated/**", "**/migrations/**"],
  "dunderstory.quality.testPatterns": ["**/tests/**", "**/test_*.py"],
  "dunderstory.quality.layers": {
    "data": ["src/data/**"],
    "ui": ["src/ui/**"]
  },
  "dunderstory.quality.dependencyRules": [
    {"from": "data", "to": "ui", "allow": false, "kinds": ["import", "call"]}
  ],
  "dunderstory.quality.enabledRules": {"indirection": false},
  "dunderstory.quality.exceptions": [
    {"rule": "cognitive", "subject": "src/data/legacy.py", "reason": "Legacy decoder", "expiry": "2027-06-01"}
  ],
  "dunderstory.quality.coveragePath": "coverage.json",
  "dunderstory.quality.coveragePathMappings": {"/build/project": "."},
  "dunderstory.quality.problems.enabled": true
}
```

Globs are relative to the analysis root. `*` matches within one path component and `**` can span directories. Layer allow lists restrict only the declared source and edge kinds. Empty kinds select all. Overlapping or conflicting rules are flagged. Use descending thresholds for coverage, cohesion and maintainability. Exceptions match a rule plus a qualified name, internal ID or path pattern. Hover a finding to see its rule ID. Measurements remain visible.

`coveragePath` is relative to the workspace. Accepts coverage.py JSON with executed, missing and excluded lines. Prefix mappings resolve report paths against the analysis root. Ordinary reports are unverified even if recent. An optional per-file `source_sha256` matching the exact file bytes verifies that file. A mismatch or older undigested report is stale. Only verified observations on both sides support measured coverage deltas. No coverage is transferred from saved files to a Git revision.
