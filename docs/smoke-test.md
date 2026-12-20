# Installed extension walkthrough

Build with `npm run verify`. Run `npm run test:installed` with a desktop session. It installs the artifact in a temporary VS Code profile and uses a disposable copy of the sample project. The following steps also work manually.

1. Create a clean VS Code profile with Python 3.11+ on PATH. Install the VSIX locally and disconnect from the network. Open a copy of `fixtures/shop-project` as a trusted folder.
2. Right-click `src/shop` and choose **Dunderstory: Explore Folder**. Expect four parsed files, the three children orders, pricing and report, and no admin package or EXECUTED file.
3. Double-click orders. Inspect Order, then total. Check the docstring, signature and module imports. Open source and verify line 12. Move to another definition and run **Dunderstory: Reveal Current Symbol**.
4. Find `_tiny`, enable Public only and repeat the search. The helper disappears. Reveal it from its editor to clear the filter. Repeat with keyboard navigation and switch to a light theme.
5. Select total. Break `report.py` and save. Expect a named issue with three files parsed and the selection preserved. Repair and save to clear the warning.
6. Explore `src/admin` in the same tab. Break its only file and save. Check that stale source actions are disabled, then repair it and retry. Close the tab and verify editing no longer starts scans.

Record the OS, VS Code and Python versions, VSIX filename and any deviations.
