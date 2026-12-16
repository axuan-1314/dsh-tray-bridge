# Tray bridge

Adds three items to the official DeepSeek Harness desktop tray menu — **New Session**, **Open GUI in Browser**, and **Restart DeepSeek Harness** — without adding a tray icon.

## Getting started

1. Open the **Plugins → Tray bridge** detail page.
2. On first use or after a DSH update, click **Enable tray bridge and restart DSH** (or follow the prompt after turning the plugin switch on).
3. DSH closes, installs the tray bridge, and reopens; the three items are then available in the tray menu.

If there is active work you will be asked to confirm first. It is normal for the plugin switch to stay on while the plugin page toggle is enabled; check the badge and detail section for the real state of the in-shell bridge. New Session aligns to the delivered cursor on its first poll, so a freshly queued request is not lost; if the main window is unavailable, a notice is shown and nothing is queued.

## Open GUI in Browser

Opens the on-demand web GUI (`dsh --profile web`, `http://127.0.0.1:3080`) if it is already running; otherwise starts it once. It is not kept resident and does not start at login. The web GUI keeps running after the desktop app exits. If startup fails or times out (about 70 seconds at most), the desktop host entry is used instead.

- If the existing web service process is alive but not responding to the probe yet, the bridge retries within a 3-second grace period and does not start a second instance; if it is still unreachable after the grace period, the desktop entry is used.
- If the launcher does not appear within 15 seconds or exits early, the action fails fast and falls back to the desktop entry instead of waiting the full 70 seconds.
- Double-clicking the tray item quickly runs the action only once.

To stop the web service: use **Exit web service** on the Tray bridge page in the web GUI settings, or run `node scripts/web-service.mjs stop`.

## Restart and quit

If you cancel the official confirmation after clicking **Restart DeepSeek Harness**, a subsequent official **Quit** is a normal quit and will not restart the app: the tray's quit item cancels the pending restart intent first. Click **Restart DeepSeek Harness** again when you really want to restart.

## Disable

Disabling the plugin in plugin management immediately restores the two official tray items; enabling it again restores the three items without restarting DSH. Disabling does not uninstall the bridge files already installed in the DSH installation directory.

## After an update

A DSH update replaces the tray bridge with a fresh `app.asar`. The badge then shows "not enabled" and the bridge is not repaired automatically; open the detail page and click **Re-enable tray bridge and restart DSH** once.

If the badge shows "needs re-enable", common causes are: the plugin was upgraded, the `main.js` bridge snippet has an unrecognized shape, bridge modules are missing or changed, or the two CLI patches were reverted or removed. A plugin upgrade, missing or changed bridge modules, or reverted/missing CLI patches can be fixed by clicking re-enable once; if the `main.js` bridge snippet has an unrecognized shape (for example DSH changed the `main.js` structure), re-enabling is refused and you need to restore the official `main.js` manually or update the plugin.

## Boundaries

- This is still an in-shell bridge (unpack `app.asar` + static import in `main.js`), not an official tray API; changes to DSH anchors require an update.
- Windows desktop only. See `README.md` and `docs/DESIGN.md` for details.
