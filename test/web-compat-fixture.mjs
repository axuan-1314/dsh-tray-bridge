// test/web-compat-fixture.mjs —— engine/CLI 测试用的临时 DSH_HOME + unpacked 安装目录 fixture
// 只使用合成插件名，不含任何本机个人插件。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compatPaths } from "../lib/web-profile-compat/constants.js";

export function pluginManifest(name, version = "1.0.0", dsh = {}) {
  return {
    name,
    version,
    dsh: { bundle: { patch: "./cordis.patch.yml" }, ...dsh },
  };
}

export function writeJson(path, value) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function createFixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "dsh-web-compat-fx-"));
  const installRoot = join(root, "install");
  const appRoot = join(installRoot, "resources", "app");
  const runtimeVersion = options.runtimeVersion ?? "0.3.0-rc.3";
  writeJson(join(appRoot, "dsh", "node_modules", "@deepseek-ai", "dsh-app-boot", "package.json"), {
    name: "@deepseek-ai/dsh-app-boot",
    version: runtimeVersion,
  });
  const cliDir = join(appRoot, "dsh", "node_modules", "@deepseek-ai", "dsh");
  writeJson(join(cliDir, "package.json"), { name: "@deepseek-ai/dsh", version: runtimeVersion });
  mkdirSync(join(cliDir, "lib"), { recursive: true });
  writeFileSync(join(cliDir, "lib", "bin.js"), "// fixture cli\n");

  const dshHome = options.dshHome ?? join(root, "home");
  const desktopProfileName = options.desktopProfile ?? "desktop";
  const webProfileName = options.webProfile ?? "web";
  const desktopDir = join(dshHome, "profiles", desktopProfileName);
  const webDir = join(dshHome, "profiles", webProfileName);
  const paths = compatPaths(dshHome);

  const desktopBundles = options.desktopBundles ?? [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "demo-web",
    "dsh-tray-bridge",
  ];
  const manifests = {
    "dsh-tray-bridge": pluginManifest("dsh-tray-bridge", "0.3.6", { client: { platform: "web" } }),
    "demo-web": pluginManifest("demo-web", "1.0.0", { client: { platform: "web" } }),
    "demo-probe": pluginManifest("demo-probe", "2.0.0"),
    ...(options.bundles ?? {}),
  };
  let desktopDeps = options.desktopDeps;
  if (desktopDeps === undefined) {
    desktopDeps = {};
    for (const name of desktopBundles) {
      if (name.startsWith("@deepseek-ai/")) continue;
      desktopDeps[name] = `link:D:/plugins/${name}`;
    }
  }
  writeJson(join(desktopDir, "package.json"), {
    name: `dsh-profile-${desktopProfileName}`,
    private: true,
    dependencies: desktopDeps,
    dsh: { profile: { bundles: desktopBundles } },
  });
  for (const [name, manifest] of Object.entries(manifests)) {
    writeJson(join(desktopDir, "node_modules", name, "package.json"), manifest);
  }

  if (options.webManifest !== null) {
    const webManifest = options.webManifest ?? {
      name: `dsh-profile-${webProfileName}`,
      private: true,
      dependencies: options.webDeps ?? { "dsh-tray-bridge": "link:D:/web/tray-bridge" },
      dsh: {
        profile: {
          bundles: options.webBundles ?? ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tray-bridge"],
        },
      },
    };
    writeJson(join(webDir, "package.json"), webManifest);
  }
  if (options.webCompatibility !== null && options.webCompatibility !== undefined) {
    writeJson(join(webDir, "compatibility.json"), options.webCompatibility);
  }
  if (options.policy !== null && options.policy !== undefined) {
    writeJson(paths.policyPath, options.policy);
  }
  if (options.state !== null && options.state !== undefined) {
    writeJson(paths.statePath, options.state);
  }

  return {
    root,
    installRoot,
    dshHome,
    desktopDir,
    webDir,
    paths,
    desktopProfile: desktopProfileName,
    webProfile: webProfileName,
    runtimeVersion,
    readWebManifest() {
      const path = join(webDir, "package.json");
      return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
    },
    writeWebManifest(manifest) {
      writeJson(join(webDir, "package.json"), manifest);
    },
    readState() {
      return existsSync(paths.statePath) ? JSON.parse(readFileSync(paths.statePath, "utf8")) : null;
    },
    writeState(state) {
      writeJson(paths.statePath, state);
    },
    writePolicy(policy) {
      writeJson(paths.policyPath, policy);
    },
    writePolicyText(text) {
      mkdirSync(paths.dataDir, { recursive: true });
      writeFileSync(paths.policyPath, text);
    },
    writeWebCompatibility(compatibility) {
      writeJson(join(webDir, "compatibility.json"), compatibility);
    },
    writeDesktopManifest(manifest) {
      writeJson(join(desktopDir, "package.json"), manifest);
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** engine 测试通用注入：记录 install/probe 调用时 web 清单与 overlay 状态。 */
export function createRecorder(fx, overrides = {}) {
  const calls = { install: [], probe: [], stop: [], capture: 0, restore: [] };
  const readOverlay = () => {
    const packagePath = join(fx.paths.overlayDir, "package.json");
    const patchPath = join(fx.paths.overlayDir, "cordis.patch.yml");
    return {
      overlayExists: existsSync(packagePath) && existsSync(patchPath),
      overlayPatch: existsSync(patchPath) ? readFileSync(patchPath, "utf8") : null,
    };
  };
  const deps = {
    now: () => new Date("2026-12-17T00:00:00.000Z"),
    isPidAlive: () => false,
    detectService: () => ({ running: false, source: null, pid: null, origin: null }),
    stopServiceFn: async (options) => {
      calls.stop.push(options);
      return { stopped: true, pids: [] };
    },
    runInstall: async (options) => {
      calls.install.push({
        options,
        manifest: fx.readWebManifest(),
        ...readOverlay(),
      });
      return { code: 0, stdout: "", stderr: "", timedOut: false, mode: "node" };
    },
    runProbe: async (options) => {
      calls.probe.push({
        options,
        manifest: fx.readWebManifest(),
        ...readOverlay(),
      });
      return { ok: true, ready: true, failures: [], exitCode: null, timedOut: false, error: null, logTail: "", port: 41000 };
    },
    ...overrides,
  };
  return { calls, deps, readOverlay };
}
