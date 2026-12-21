# Static review benchmark

Run `npm run build && npm run test:scale` from the repository root after installing the locked dependencies. The tests create temporary files and delete them afterwards. The following timings are observations from one run. The tests check correctness without enforcing a time threshold.

The 2026-12-21 local run used macOS on arm64, Node.js 24.16.0 and managed CPython 3.14.11. The first fixture contains 100 modules of 100 simple functions each. The benchmark uses the extension's Python bridge with a warm dependency cache. The capture includes interpreter startup, file discovery, Griffe, syntax analysis, fingerprints, relationship resolution and native Complexipy scoring. The comparison projects a source-free checkpoint and verifies that all 10,101 subjects match with no regressions or improvements.

| Operation | Observed |
| --- | ---: |
| Capture and analyze saved files | 1,238 ms |
| Project the checkpoint, evaluate both sides and compare | 830 ms |
| Re-read identical files with in-memory analysis reuse | 260 ms |
| Serialized checkpoint projection | 14,287,855 bytes |
| Dunderstory 0.4.0 VSIX including the Python wheel | 246,807 bytes |
| Standalone Python wheel | 72,531 bytes |

The explorer fixture has 10,000 functions, a 100-module import cycle and a tiny sibling. Its scan took 1,562 ms. Snapshot validation, indexing, graph projection and layout took 26 ms. The two fixtures do different work. These results exclude first-run Python and dependency installation, network latency and peak memory. Use the [installed walkthrough](smoke-test.md) to exercise the real editor.
