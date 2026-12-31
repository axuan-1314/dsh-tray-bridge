# dsh-tray-bridge · Tray Bridge

[简体中文](README.md) | **English**

[![CI](https://github.com/axuan-1314/dsh-tray-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/axuan-1314/dsh-tray-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/axuan-1314/dsh-tray-bridge)](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest)

Adds three quick actions to the system tray menu of DeepSeek Harness Desktop: **New Session**, **Open in Browser**, and **Restart DeepSeek Harness**. The plugin does not add a new tray icon.

> [!NOTE]
> This is an unofficial community plugin and is not affiliated with DeepSeek. When enabled, the plugin unpacks and modifies files in the DeepSeek Harness Desktop installation directory (`app.asar`, `main.js`, and the CLI entry point), and starts a local loopback web service on demand. Read this document and [SECURITY.md](SECURITY.md) before enabling it.

```
Open DeepSeek Harness
New Session
Open GUI in Browser
Restart DeepSeek Harness
────────────
Quit DeepSeek Harness
```

- Current version: 0.3.10 (see [CHANGELOG.md](CHANGELOG.md))
- Requirements: Windows 10/11 x64; DSH Desktop `>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`
- Release packages: [GitHub Releases](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest)
- License: MIT (see [LICENSE](LICENSE))

## Features

- **Tray menu extension**: inserts three actions between "Open" and "Quit" in the official tray menu without adding a new tray icon or changing the official menu's existing behavior.
- **On-demand web version**: the standalone web service (`http://127.0.0.1:3080`) starts only when "Open in Browser" is clicked. It does not stay resident or start with the system, and it keeps running after the desktop app exits.
- **Stops the web service before updates**: before a DSH desktop update is installed, the web service is stopped automatically so file locks do not block the installer.
- **Single plugin-page entry**: view install status and enable or re-enable the in-shell bridge on the **Plugins → Tray Bridge** detail page. After a DSH update overwrites it, re-enable once.
- **Web plugin compatibility (optional)**: brings plugins enabled in the desktop app into the web version according to unified rules, plugin metadata, and user policy; supports startup probing, failure isolation, and transactional recovery. See [docs/WEB-PROFILE-COMPAT.md](docs/WEB-PROFILE-COMPAT.md).
- **Zero runtime dependencies**: uses only Node.js built-in modules; no build step.

## Installation

### Option 1: Plugin index installation (recommended)

1. Open DSH **Plugins → Experimental Plugins → Custom Plugin Index**.
2. Go to **Discover → Add Index Source** and enter:
   ```
   git+https://github.com/axuan-1314/dsh-tray-bridge.git
   ```
   The repository is public and can be cloned directly without extra credentials.
3. Find **Tray Bridge** on the Discover page and install it. The index file is [index.json](index.json) at the repository root.

### Option 2: Release package installation

1. Download from [Releases](https://github.com/axuan-1314/dsh-tray-bridge/releases/latest):
   - `dsh-tray-bridge-0.3.10.tgz`: install package containing the files required at runtime;
   - `dsh-tray-bridge-0.3.10.zip`: full source archive containing tests and documentation.
2. In DSH **Plugins → Add Plugin**, select the install package `dsh-tray-bridge-0.3.10.tgz` or enter its absolute path.

## Usage

### First-time enable and re-enabling after updates

After first installation or a DSH update, open the **Plugins → Tray Bridge** detail page and click **"Enable Tray Bridge and Restart DSH"** (a guide also appears when turning on the plugin switch if the bridge is not yet enabled):

1. DSH closes, installs the in-shell bridge, and reopens automatically. If there are active tasks, you will be asked to confirm first.
2. After reopening, the tray context menu shows the three new actions.
3. Leave the plugin switch on; whether the tray bridge is active is shown by the badge and status text on the detail page.

> The desktop app has no separate "Settings → Tray Bridge" page. All enable and status actions live on the **Plugins → Tray Bridge** detail page. The web version keeps a "Tray Bridge" settings page for viewing and stopping the web service.

To verify: the detail page badge shows "In-shell bridge enabled" and the tray context menu shows all five items.

### The three tray actions

- **New Session**: opens the main DSH window and starts a new session. The first poll aligns with the delivered cursor so requests are not lost; if the main window cannot be opened, a message is shown directly and the request is not queued.
- **Open GUI in Browser**: opens an already-running web version first; otherwise starts one on demand. Startup waits up to about 70 seconds; on failure or timeout it falls back to the desktop app entry and notifies the reason. Repeated clicks run the action only once; if an existing service is temporarily unresponsive, it retries within a 3-second grace period without starting a duplicate.
- **Restart DeepSeek Harness**: restarts the desktop app through the official quit flow. After canceling the restart confirmation, clicking the official "Quit" performs a normal quit and does not trigger a restart.

### On-demand web service

- Not running by default; it starts only when "Open in Browser" is clicked in the tray and no usable web instance exists.
- The web version is an independent process: closing the desktop app does not affect a web version in use; both can run at the same time and share the same `DSH_HOME`.
- Closing the browser page does not stop the service immediately. To stop it: web settings page "Tray Bridge" → "Quit Web Service", or run:
  ```powershell
  node scripts/web-service.mjs stop
  ```
- Optional "auto exit after all pages close": set `config.autoExitWhenPageClosed: true` for `dsh-tray-bridge` in `profiles/web/cordis.patch.yml` (or set the environment variable `DSH_TRAY_BRIDGE_WEB_AUTO_EXIT=1`). It triggers after the service has been online, has had no connections for at least 60 consecutive seconds, and has no active tasks.

Run the following commands from the plugin installation directory (the desktop profile's `node_modules/dsh-tray-bridge`):

```powershell
node scripts/web-service.mjs install [--cwd <workspace>] [--port 3080]
node scripts/web-service.mjs status | start | stop | restart | open | uninstall
```

Before enabling the web version for the first time, mount this plugin in the web profile (`profiles/web`): declare `dsh-tray-bridge` in `profiles/web/package.json` under `dependencies` (use the same source form as in the desktop profile `profiles/desktop/package.json`, e.g. `file:<absolute path to the install package>` for a release package install), add `dsh-tray-bridge` to `dsh.profile.bundles`, run `pnpm install`, then run `node scripts/web-service.mjs install`. Alternatively, use "Apply to Web" in the "Web Plugin Compatibility" area of the detail page to bring desktop plugins (including this one) into the web profile by rule.

> After upgrading from a version earlier than 0.3.6, if you use the web version, re-run `node scripts/web-service.mjs install` to update the launcher (fixes encoding issues under non-ASCII paths).

### Web plugin compatibility (optional)

This module brings plugins enabled in the desktop app into the web version on demand. The entry is the "Web Plugin Compatibility" section on the **Plugins → Tray Bridge** detail page; you can also use the CLI:

```powershell
node scripts/web-profile-compat.mjs plan [--json]      # read-only, no writes, no probing
node scripts/web-profile-compat.mjs status [--json]
node scripts/web-profile-compat.mjs apply [--stop-service]
node scripts/web-profile-compat.mjs recover [--json]
```

Workflow:

1. **View plan**: shows how each plugin will be handled (carried over directly, auto-probed, skipped for now, etc.).
2. **Apply to web**: saves a snapshot of the current configuration and starts a temporary web host once for probing. Plugins whose compatibility cannot be confirmed are kept if they load normally; plugins that clearly fail to load are isolated automatically without affecting other plugins. If the web service is running, the apply is rejected first; click the 「停止网页版服务并应用」 (Stop Web Service and Apply) button shown in the section to stop only the web side and continue (the desktop app is not affected).
3. **Recover last failure**: after a failure or interruption, restores the state from before the operation.

This module only adjusts the set of plugins loaded by the web version; it does not modify desktop configuration or third-party plugin files. See [docs/WEB-PROFILE-COMPAT.md](docs/WEB-PROFILE-COMPAT.md) for the complete rules.

### Disable, uninstall, and update

- **Disable plugin**: the tray menu reverts to the official two items within a short time (about 750 ms) without restarting DSH; re-enabling the plugin restores the three items automatically.
- **After a DSH update**: the update overwrites the in-shell bridge in the installation directory, and the detail page shows "Not enabled / In-shell bridge not enabled". Go back to the detail page and click "Re-enable Tray Bridge and Restart DSH" again.
- **Uninstall plugin**: remove `dsh-tray-bridge` from DSH plugin management. Current versions do not automatically delete the in-shell bridge files installed in the DSH installation directory. If it was previously installed via a local `link:`, uninstalling automatically cleans up the stale `node_modules/dsh-tray-bridge` link in the profile to avoid `EPERM` failures on the next install; if DSH has already exited before cleanup runs, delete that link manually and reinstall.

### Status reference

| Status | Meaning |
|---|---|
| Enabled | Host plugin is running normally, in-shell bridge modules match the current plugin package, and startup patches are intact |
| Not enabled | `app.asar` is active (first install or after a DSH update), or no in-shell bridge marker exists in the unpacked directory |
| Re-enable required | Plugin upgrade made the installed copy inconsistent, bridge modules are missing or changed, CLI patches were reverted, or the `main.js` snippet is unrecognized |
| Enabling | Background helper is installing the in-shell bridge and waiting for a heartbeat |
| Last enable failed | Enable flow did not finish; the detail page shows the failure reason |
| Installation not found | DeepSeek Harness Desktop installation directory was not found |

### FAQ / Troubleshooting

**The plugin switch is on, but the tray menu has not changed.**
The plugin switch controls the host plugin; whether the in-shell bridge is active is shown by the detail page badge. If it shows "In-shell bridge not enabled" or "Re-enable required", click "Enable Tray Bridge and Restart DSH". If it reports an unrecognized `main.js` snippet (usually because DSH changed its entry structure), restore the official file or wait for a compatibility update.

**The three tray items disappeared after a DSH update.**
The update overwrites the in-shell bridge files; this is expected. Return to the **Plugins → Tray Bridge** detail page and enable it once again.

**"Open in Browser" does not respond or takes a long time.**
The first use starts the web version on demand and can take up to about 70 seconds, showing "Starting web service..." while waiting. On failure or timeout it falls back to the desktop app entry and notifies the reason. Check `web-service.log` and `bridge.log` when troubleshooting.

**The web version keeps running after closing the browser page.**
This is normal; background tasks may still be running. Click "Quit Web Service" on the web settings page "Tray Bridge", or run `node scripts/web-service.mjs stop`.

**Why does the detail page show "Re-enable required"?**
Common causes include plugin upgrades, missing or changed bridge modules, and lost or reverted CLI patches. Re-enabling once fixes most cases; if the `main.js` snippet is unrecognized, restore the official file or wait for a plugin update.

### Compatibility and known limitations

- Windows 10/11 x64 desktop only; DSH Desktop `>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`.
- The in-shell bridge is implemented by unpacking `app.asar` and patching `main.js` and the CLI entry point; it is not an official tray API. If DSH changes its entry structure, CLI shape, or tray menu anchors, the plugin needs a matching update.
- Startup probing in web plugin compatibility only verifies that the web host can boot and become ready with a trial configuration; it is not a full compatibility test of every plugin feature.
- See [docs/DESIGN.md](docs/DESIGN.md) and [docs/WEB-PROFILE-COMPAT.md](docs/WEB-PROFILE-COMPAT.md) for implementation details and boundaries (Chinese).

## Documentation

- [docs/DESIGN.md](docs/DESIGN.md): architecture, components, data flow, and state files (Chinese)
- [docs/WEB-PROFILE-COMPAT.md](docs/WEB-PROFILE-COMPAT.md): web plugin compatibility module specification (Chinese)
- [docs/DETAIL.md](docs/DETAIL.md) / [docs/DETAIL.en.md](docs/DETAIL.en.md): plugin detail page copy (Chinese / English)
- [docs/RELEASING.md](docs/RELEASING.md): release process (Chinese)
- [CONTRIBUTING.md](CONTRIBUTING.md): contributing guide (Chinese)
- [SECURITY.md](SECURITY.md): security policy and vulnerability reporting (Chinese)

## Development and testing

Requires Node.js 22 or later.

For local development, link this repository in the DSH desktop profile (`profiles/desktop/package.json`) under `dependencies`:

```json
"dsh-tray-bridge": "link:<absolute path to the local repository>"
```

Make sure `dsh.profile.bundles` includes `dsh-tray-bridge`, then run `pnpm install` in that profile directory.

```bash
npm test                            # syntax/JSON self-check + all tests
node scripts/check.mjs              # syntax and JSON checks only
node --test "test/*.test.mjs"       # tests only
```

See [docs/RELEASING.md](docs/RELEASING.md) for the release process. Contributor-facing docs are currently in Chinese.

## License

[MIT](LICENSE)
