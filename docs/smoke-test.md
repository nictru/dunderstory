# Installed extension walkthrough

Build with `npm run verify`. Use `xvfb-run -a npm run test:integration` and `xvfb-run -a npm run test:installed` on Linux with a virtual display. The installed test uses a temporary VS Code profile and a disposable copy of the sample project. The first scan needs PyPI and GitHub access. Use `npm run test:managed` to test a canceled setup, offline reuse and recovery with an empty PATH, without opening VS Code. The following steps also work manually.

1. Create a clean VS Code profile and install the VSIX locally. Open a copy of `fixtures/shop-project` as a trusted folder.
2. Right-click `src/shop` and choose **Dunderstory: Explore Folder**. Watch setup install uv, CPython 3.14 and the analysis packages in extension storage. Expect five parsed files with the three children orders, pricing and report in focus. Search for Admin outside the initial focus. Check that no EXECUTED file exists. After the first successful scan, disconnect from the network, reload the window and verify that the map still loads from the isolated dependency cache.
3. Double-click orders. Inspect Order, then total. Check the docstring, signature and module imports. Open source and verify line 12. Move to another definition and run **Dunderstory: Reveal Current Symbol**.
4. Find `_tiny`, enable Public only and repeat the search. The helper disappears. Reveal it from its editor to clear the filter. Repeat with keyboard navigation and switch to a light theme.
5. Select total. Break `report.py` and save. Expect a named issue with four files parsed and the selection preserved. Repair and save to clear the warning.
6. Capture a checkpoint and edit the body of `Order.total`. Open Changes, select the checkpoint and check the before and after measurements. Review and copy the evidence. Verify that neither the docstring nor function body appears.
7. Explore `src/admin` in the same tab. Check that focus changes without losing repository scope. Break its file and verify a partial result. Restore the file. Close the map.
8. Copy `fixtures/shipping.py` into the sample project root. Open **Dunderstory: Show Findings by File**. Expand `shipping.py` and select **Complexity 31**. Verify that line 4 of `quote_shipping` opens. Use the active-file filter, switch to `orders.py` and back, and check the listing follows the editor.
9. Select **… → Show Confirmed Findings in Problems**. Confirm measured violations appear and candidates stay in the sidebar. Edit the file without saving, verify its diagnostics clear, then undo and verify they return. Close the sidebar and confirm diagnostics still refresh after a save.
10. Use the sidebar row's **Reveal in Map** action, inspect the selection, then close the map and disable Problems. Check that Dunderstory diagnostics clear. Remove the demo file.

Record the OS, VS Code and Python versions, VSIX filename and any deviations.

## Remote SSH

1. Connect to a Linux host that can reach PyPI and GitHub. Copy `fixtures/shop-project` to a path that exists only on that host. Open the remote copy as a trusted folder and install the VSIX on the SSH host.
2. Use the Explorer context menu to explore `src/shop`. Select `Order.total` and check that Relationships lists `discount` as an outgoing call and Complexity shows **Within limit**.
3. Open source and confirm that the remote `orders.py` opens. Right-click inside `_tiny` and run **Dunderstory: Reveal Current Symbol**. Verify that the map selects `_tiny`.
4. Break and repair `report.py` from a separate SSH session. Expect a warning followed by exactly **5 files parsed**, with the selection preserved.
5. Reload the remote window and repeat the scan. Check that it reuses the remote host’s cached Python and dependencies without running setup again.
