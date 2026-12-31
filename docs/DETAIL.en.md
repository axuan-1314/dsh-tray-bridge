# Tray Bridge

Adds three actions to the DeepSeek Harness desktop tray menu: **New Session**, **Open in Browser**, and **Restart DeepSeek Harness**. No additional tray icon is added.

## How to use

1. Open the **Plugins → Tray Bridge** page.
2. On first use or after a DSH update, click **Enable Tray Bridge and restart DSH** (or turn on the plugin switch and follow the prompt).
3. DSH closes, installs the in-shell bridge, and reopens; the three actions are then available in the tray context menu.

If there is active work, you will be asked to confirm first. Keep the plugin switch enabled; check the badge and description on the plugin page for the actual installation state. New Session requests are not lost; if the main window cannot be opened, a notice is shown.

## Open in Browser

Opens the web version if it is already running (`http://127.0.0.1:3080`); otherwise starts it on demand. It does not stay resident and does not start with the system. The web version remains available after the desktop app exits. If startup fails or times out (about 70 seconds at most), the desktop entry is opened instead and a notification explains why. Repeated clicks run the action only once.

To stop the web version: open the Tray Bridge page in the web settings and click **Exit web service**, or run `node scripts/web-service.mjs stop`.

## Restart and quit

If you cancel a restart and then click the official Quit item, DSH quits normally without restarting. Click **Restart DeepSeek Harness** again when you want to restart.

## Disable

Disabling the plugin in plugin management restores the two official tray items. Enabling it again restores the three actions without restarting DSH. Disabling does not remove the installed in-shell bridge files.

## After an update

A DSH update overwrites the in-shell bridge in the installation directory. The plugin page then shows "not enabled" and does not repair itself; open the plugin page and click **Re-enable Tray Bridge and restart DSH** once.

If the page shows "needs re-enable", common causes are a plugin upgrade, missing or changed bridge files, or reverted DSH startup patches. Re-enabling once usually resolves the issue. If the `main.js` snippet is not recognized, restore the official file manually or wait for a plugin update.

## Web plugin compatibility (optional)

The **Web plugin compatibility** section on the plugin page supports reviewing the plan, applying it to the web version, and recovering from a failed attempt. If the web service is running and blocks applying, click the 「停止网页版服务并应用」 (Stop Web Service and Apply) button in that section to stop only the web side and continue (the desktop app is not affected). See `docs/WEB-PROFILE-COMPAT.md` for details.

## Limitations

- The in-shell bridge modifies the DSH installation directory and is not an official tray API. Changes to the DSH entry structure require a plugin update.
- Windows desktop only. See `README.md` and `docs/DESIGN.md` for more information.
