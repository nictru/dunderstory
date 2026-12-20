# Static review benchmark

Run `npm run build && npm run test:scale` from the repository root after installing locked dependencies. The tests create temporary files and delete them afterwards. Timings are a local reference, not CI performance thresholds.

The 2026-12-20 local run used macOS on arm64, Node.js 24.16.0 and Python 3.14.5. The quality fixture has 100 modules containing 100 simple functions each. The measurement includes reading eligible files, isolated Python startup, parsing, structural facts, fingerprints and Complexipy. The comparison uses a source-free projection of the same data to verify that an unchanged checkpoint produces no regressions or improvements.

| Operation | Observed |
| --- | ---: |
| Capture and analyze saved files | 1,638 ms |
| Project the checkpoint, evaluate both sides and compare | 380 ms |
| Re-read identical files with in-memory analysis reuse | 25 ms |
| Serialized checkpoint projection | 14,287,847 bytes |
| Packaged preview | 1,561,334 bytes |

The separate existing explorer fixture has 10,000 functions, a 100-module cycle and a tiny sibling. Its legacy scan took 389 ms and validation, indexing and layout took 28 ms. The two fixtures have different workloads and do not establish a speedup or slowdown. The benchmark does not measure peak memory, remote latency, arbitrary repository shapes or marketplace delivery. Use the installed walkthrough to test the actual editor.
