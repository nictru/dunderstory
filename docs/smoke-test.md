# Installed extension walkthrough

Build with `npm run verify`. Use `xvfb-run -a npm run test:integration` and `xvfb-run -a npm run test:installed` on Linux with a virtual display. It installs the artifact in a temporary VS Code profile and uses a disposable copy of the sample project. The following steps also work manually.

1. Create a clean VS Code profile with Python 3.11+ on PATH. Install the VSIX locally and disconnect from the network. Open a copy of `fixtures/shop-project` as a trusted folder.
2. Right-click `src/shop` and choose **Dunderstory: Explore Folder**. Expect five parsed files with the three children orders, pricing and report in focus. Search for Admin outside the initial focus. Check that no EXECUTED file exists.
3. Double-click orders. Inspect Order, then total. Check the docstring, signature and module imports. Open source and verify line 12. Move to another definition and run **Dunderstory: Reveal Current Symbol**.
4. Find `_tiny`, enable Public only and repeat the search. The helper disappears. Reveal it from its editor to clear the filter. Repeat with keyboard navigation and switch to a light theme.
5. Select total. Break `report.py` and save. Expect a named issue with four files parsed and the selection preserved. Repair and save to clear the warning.
6. Capture a checkpoint and edit the body of `Order.total`. Open Changes, select the checkpoint and check the before and after measurements. Review and copy the evidence. Verify that neither the docstring nor function body appears.
7. Explore `src/admin` in the same tab. Check that focus changes without losing repository scope. Break its file and verify a partial result. Restore the file. Enable Problems, trigger a violation and close the tab. Verify that diagnostics clear and editing no longer starts scans.

Record the OS, VS Code and Python versions, VSIX filename and any deviations.

## Remote SSH

1. Connect to a Linux host with Python 3.11+ on PATH. Copy `fixtures/shop-project` to a path that exists only on that host. Open the remote copy as a trusted folder and install the VSIX on the SSH host.
2. Use the Explorer context menu to explore `src/shop`. Select `Order.total` and check that Relationships lists `discount` as an outgoing call and Complexity shows **Within limit**.
3. Open source and confirm that the remote `orders.py` opens. Right-click inside `_tiny` and run **Dunderstory: Reveal Current Symbol**. Verify that the map selects `_tiny`.
4. Break and repair `report.py` from a separate SSH session. Expect a warning followed by exactly **5 files parsed**, with the selection preserved.
5. Set `dunderstory.pythonPath` to a nonexistent desktop path in User Settings. In Remote Settings, try an absolute path to the host's Python, then an empty string. Refresh after each change and verify that both scans succeed.
