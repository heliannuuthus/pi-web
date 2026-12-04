/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const path = require("path");
const lockfile = require("proper-lockfile");
const {
  PACKAGE_NAME,
  findNpmInvocation,
  formatCustomUpdateInvocation,
  getAutoUpdateCapability,
  getGlobalNpmRoot,
  parseCustomUpdateCommand,
  parseStableVersion,
} = require("./pi-web-update");
const records = require("./run-records");

const IPC_UPGRADE_CAPABILITY = "pi-web:upgrade-capability";
const IPC_UPGRADE_CAPABILITY_RESULT = "pi-web:upgrade-capability-result";
const IPC_UPGRADE_START = "pi-web:upgrade-start";
const IPC_UPGRADE_START_RESULT = "pi-web:upgrade-start-result";

const DEFAULT_FLUSH_DELAY_MS = 150;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_FAILURE_DISPLAY_MS = 3_500;
const DEFAULT_RESTARTING_DISPLAY_MS = 400;
const MAX_OUTPUT_TAIL_CHARS = 2_048;
const SUPERVISOR_RESTART_EXIT_CODE = 75;

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function appendTail(current, chunk, maxChars = MAX_OUTPUT_TAIL_CHARS) {
  const combined = current + chunk;
  return combined.length > maxChars ? combined.slice(combined.length - maxChars) : combined;
}

function extractErrorSummary(output, fallback) {
  const lines = String(output || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const npmErr = [...lines].reverse().find((line) => /npm (?:ERR!|error)/i.test(line));
  return npmErr || lines[lines.length - 1] || fallback;
}

function isLaunchdServiceLabel(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "0") return false;
  if (trimmed.startsWith("application.")) return false;
  if (trimmed.includes("/") || /\s/.test(trimmed)) return false;
  return true;
}

function resolveRestartStrategy({
  platform = process.platform,
  env = process.env,
  ppid = process.ppid,
  getuid = typeof process.getuid === "function" ? process.getuid.bind(process) : null,
} = {}) {
  if (env.PI_WEB_RESTART_VIA_SUPERVISOR === "1") {
    return { kind: "supervisor", exitCode: SUPERVISOR_RESTART_EXIT_CODE };
  }
  if (platform === "darwin" && ppid === 1 && isLaunchdServiceLabel(env.XPC_SERVICE_NAME) && getuid) {
    return {
      kind: "launchd",
      target: `gui/${getuid()}/${env.XPC_SERVICE_NAME.trim()}`,
      exitCode: SUPERVISOR_RESTART_EXIT_CODE,
    };
  }
  if (platform === "linux" && typeof env.INVOCATION_ID === "string" && env.INVOCATION_ID.trim() !== "") {
    return { kind: "supervisor", exitCode: SUPERVISOR_RESTART_EXIT_CODE };
  }
  return { kind: "detached" };
}

function buildDetachedRestartArgs(rawArgs = process.argv.slice(2)) {
  const args = Array.isArray(rawArgs) ? [...rawArgs] : [];
  if (!args.includes("--no-open")) {
    args.push("--no-open");
  }
  return args;
}

function resolveInstallInvocation(version, {
  customCommand = parseCustomUpdateCommand(),
  findNpm = findNpmInvocation,
} = {}) {
  if (customCommand) {
    return formatCustomUpdateInvocation(customCommand, version);
  }
  return findNpm(["install", "-g", `${PACKAGE_NAME}@${version}`]);
}

function killWindowsProcessTree(pid) {
  const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { encoding: "utf8" });
  if (result.error) throw result.error;
}

function stopChildProcess(child, {
  platform = process.platform,
  timeoutMs = DEFAULT_STOP_TIMEOUT_MS,
  killTree = killWindowsProcessTree,
} = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      child.removeListener("exit", finish);
      child.removeListener("error", finish);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      try {
        if (platform === "win32" && child.pid) killTree(child.pid);
        else child.kill("SIGKILL");
      } catch {
        // Process already gone.
      }
      setTimeout(finish, 500).unref();
    }, timeoutMs);
    forceTimer.unref();

    child.once("exit", finish);
    child.once("error", finish);
    try {
      if (platform === "win32" && child.pid) killTree(child.pid);
      else child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

function runInstallAsync(invocation, {
  spawnImpl = spawn,
  timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let outputTail = "";
    let child;
    try {
      child = spawnImpl(invocation.command, invocation.args, {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error on timeout.
      }
      done(new Error(`Upgrade command timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk) => {
      outputTail = appendTail(outputTail, chunk.toString());
    });
    child.stderr?.on("data", (chunk) => {
      outputTail = appendTail(outputTail, chunk.toString());
    });
    child.once("error", (error) => {
      done(new Error(`Could not run upgrade command: ${error.message}`));
    });
    child.once("exit", (code, signal) => {
      if (code === 0) {
        done(null);
      } else {
        const fallback = signal
          ? `Upgrade command terminated by ${signal}.`
          : `Upgrade command exited with code ${code ?? 1}.`;
        done(new Error(extractErrorSummary(outputTail, fallback)));
      }
    });
  });
}

function buildMaintenanceHtml(state) {
  const target = escapeHtml(state.targetVersion || "");
  const title = state.phase === "failed"
    ? "Pi Web upgrade failed"
    : `Updating Pi Web to v${target}…`;
  const detail = state.phase === "failed"
    ? escapeHtml(state.error || "Restoring previous version…")
    : "Pi Web is installing the update and will restart automatically.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="refresh" content="2" />
<title>${title}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; display: flex; min-height: 100vh; margin: 0; align-items: center; justify-content: center; background: #111; color: #eee; }
  main { max-width: 420px; padding: 24px; text-align: center; }
  h1 { font-size: 16px; margin: 0 0 8px; }
  p { font-size: 13px; color: #aaa; margin: 0; line-height: 1.5; }
</style>
</head>
<body><main><h1>${title}</h1><p>${detail}</p></main></body>
</html>`;
}

function startUpgradeStatusServer({
  hostname,
  port,
  getState,
  createServer = http.createServer,
}) {
  return new Promise((resolve) => {
    const sockets = new Set();
    const server = createServer((req, res) => {
      const state = getState();
      const rawUrl = req.url || "/";
      const pathname = rawUrl.split("?")[0];

      if (pathname === "/api/app-update/status") {
        const body = JSON.stringify({
          upgrading: true,
          phase: state.phase,
          currentVersion: state.currentVersion,
          targetVersion: state.targetVersion,
          ...(state.error ? { error: state.error } : {}),
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(body);
        return;
      }

      if (pathname === "/api/app-update") {
        const body = JSON.stringify({
          currentVersion: state.currentVersion,
          latestVersion: state.targetVersion,
          updateAvailable: true,
          releaseUrl: `https://github.com/heliannuuthus/pi-web/releases/tag/v${state.targetVersion}`,
          canAutoUpdate: true,
          upgrading: true,
          phase: state.phase,
          ...(state.error ? { error: state.error } : {}),
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(body);
        return;
      }

      res.writeHead(503, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Retry-After": "2",
      });
      res.end(buildMaintenanceHtml(state));
    });

    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });

    const close = () => new Promise((done) => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      server.close(() => done());
    });

    server.once("error", () => {
      resolve(null);
    });
    server.listen(Number(port), hostname, () => {
      resolve({ server, close });
    });
  });
}

async function acquireUpgradeLock(runDir, { lockImpl = lockfile.lock } = {}) {
  fs.mkdirSync(runDir, { recursive: true });
  const targetFile = path.join(runDir, ".upgrade-lock-target");
  fs.writeFileSync(targetFile, "", { flag: "a" });
  const lockfilePath = path.join(runDir, ".upgrade.lock");
  return lockImpl(targetFile, {
    realpath: false,
    lockfilePath,
    stale: 10 * 60 * 1000,
  });
}

function executeRestart(strategy, {
  pkgDir,
  rawArgs = process.argv.slice(2),
  env = process.env,
  execPath = process.execPath,
  spawnImpl = spawn,
  exit = process.exit,
  warn = console.warn,
} = {}) {
  if (strategy.kind === "launchd") {
    try {
      const child = spawnImpl("launchctl", ["kickstart", "-k", strategy.target], {
        stdio: "ignore",
      });
      child.once("error", () => {
        exit(strategy.exitCode ?? SUPERVISOR_RESTART_EXIT_CODE);
      });
      child.once("exit", (code) => {
        if (code !== 0) {
          warn(`[pi-web] launchctl kickstart failed (code ${code}); falling back to supervisor exit.`);
          exit(strategy.exitCode ?? SUPERVISOR_RESTART_EXIT_CODE);
        }
      });
      return;
    } catch {
      exit(strategy.exitCode ?? SUPERVISOR_RESTART_EXIT_CODE);
      return;
    }
  }

  if (strategy.kind === "supervisor") {
    exit(strategy.exitCode ?? SUPERVISOR_RESTART_EXIT_CODE);
    return;
  }

  const binPath = path.join(pkgDir, "bin", "pi-web.js");
  const args = buildDetachedRestartArgs(rawArgs);
  const restarted = spawnImpl(execPath, [binPath, ...args], {
    detached: true,
    stdio: "ignore",
    env: { ...env, PI_WEB_NO_OPEN: "1" },
  });
  if (typeof restarted.unref === "function") restarted.unref();
  exit(0);
}

function createSelfUpgradeController({
  pkgDir,
  hostname,
  port,
  currentVersion,
  currentPid = process.pid,
  rawArgs = process.argv.slice(2),
  getChild,
  detachLifecycle,
  clearRunRecord,
  restartCurrentServer,
  getRunDir = records.getRunDir,
  listRecords = () => records.listRunRecords(getRunDir()),
  getNpmRoot = getGlobalNpmRoot,
  customCommand = parseCustomUpdateCommand(),
  getCapability = () => getAutoUpdateCapability({ pkgDir, npmRoot: getNpmRoot(), customCommand }),
  resolveInvocation = (version) => resolveInstallInvocation(version, { customCommand }),
  acquireLock = (dir) => acquireUpgradeLock(dir),
  stopChild = (child) => stopChildProcess(child),
  startStatusServer = (opts) => startUpgradeStatusServer(opts),
  runInstall = (invocation) => runInstallAsync(invocation),
  resolveStrategy = () => resolveRestartStrategy(),
  restart = (strategy) => executeRestart(strategy, { pkgDir, rawArgs }),
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  flushDelayMs = DEFAULT_FLUSH_DELAY_MS,
  failureDisplayMs = DEFAULT_FAILURE_DISPLAY_MS,
  restartingDisplayMs = DEFAULT_RESTARTING_DISPLAY_MS,
  log = console.log,
  warn = console.warn,
}) {
  let cachedCapability = null;
  let starting = false;
  let upgrading = false;
  let state = {
    phase: "idle",
    currentVersion,
    targetVersion: "",
    error: undefined,
  };

  function readCapability() {
    if (!cachedCapability) {
      cachedCapability = getCapability();
    }
    return cachedCapability;
  }

  async function runUpgradeWorkflow(version, invocation, releaseLock) {
    let statusHandle = null;
    try {
      state = {
        phase: "stopping",
        currentVersion,
        targetVersion: version,
        error: undefined,
      };
      if (flushDelayMs > 0) await delay(flushDelayMs);

      detachLifecycle();
      clearRunRecord();
      await stopChild(getChild());

      statusHandle = await startStatusServer({
        hostname,
        port,
        getState: () => state,
      });

      state = { ...state, phase: "installing" };
      log(`[pi-web] upgrading from v${currentVersion} to v${version}...`);
      await runInstall(invocation);

      state = { ...state, phase: "restarting" };
      if (restartingDisplayMs > 0) await delay(restartingDisplayMs);
      if (statusHandle) {
        await statusHandle.close();
        statusHandle = null;
      }
      await releaseLock().catch(() => {});
      releaseLock = null;

      const strategy = resolveStrategy();
      log(`[pi-web] upgraded to v${version}; restarting (${strategy.kind})...`);
      restart(strategy);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warn(`[pi-web] upgrade to v${version} failed: ${message}`);
      state = {
        phase: "failed",
        currentVersion,
        targetVersion: version,
        error: message,
      };
      if (failureDisplayMs > 0) await delay(failureDisplayMs);
      if (statusHandle) {
        await statusHandle.close();
        statusHandle = null;
      }
      if (releaseLock) {
        await releaseLock().catch(() => {});
        releaseLock = null;
      }
      upgrading = false;
      state = {
        phase: "idle",
        currentVersion,
        targetVersion: "",
        error: undefined,
      };
      restartCurrentServer();
    }
  }

  async function handleMessage(message, reply) {
    if (!message || typeof message !== "object") return;

    if (message.type === IPC_UPGRADE_CAPABILITY) {
      const capability = readCapability();
      reply({
        type: IPC_UPGRADE_CAPABILITY_RESULT,
        id: message.id,
        supported: Boolean(capability.supported),
        mode: capability.mode,
        reason: capability.reason,
      });
      return;
    }

    if (message.type === IPC_UPGRADE_START) {
      const version = typeof message.version === "string" ? message.version.trim() : "";
      if (!parseStableVersion(version)) {
        reply({
          type: IPC_UPGRADE_START_RESULT,
          id: message.id,
          accepted: false,
          status: 400,
          error: "Invalid target version.",
        });
        return;
      }
      if (starting || upgrading) {
        reply({
          type: IPC_UPGRADE_START_RESULT,
          id: message.id,
          accepted: false,
          status: 409,
          error: "An upgrade is already in progress.",
        });
        return;
      }
      const capability = readCapability();
      if (!capability.supported) {
        reply({
          type: IPC_UPGRADE_START_RESULT,
          id: message.id,
          accepted: false,
          status: 409,
          error: `Automatic upgrade is not supported for this installation (${capability.reason || "unsupported"}).`,
        });
        return;
      }
      const invocation = resolveInvocation(version);
      if (!invocation) {
        reply({
          type: IPC_UPGRADE_START_RESULT,
          id: message.id,
          accepted: false,
          status: 409,
          error: "Could not locate npm to run the upgrade.",
        });
        return;
      }

      starting = true;
      let releaseLock;
      try {
        const running = await listRecords();
        const others = running.filter((record) => record.pid !== currentPid);
        if (others.length > 0) {
          reply({
            type: IPC_UPGRADE_START_RESULT,
            id: message.id,
            accepted: false,
            status: 409,
            error: `Another pi-web server is running (${others.map((record) => record.url).join(", ")}). Stop it before upgrading.`,
          });
          return;
        }

        try {
          releaseLock = await acquireLock(getRunDir());
        } catch (error) {
          const messageText = error && error.code === "ELOCKED"
            ? "Another upgrade is already running."
            : `Could not acquire upgrade lock: ${error instanceof Error ? error.message : String(error)}`;
          reply({
            type: IPC_UPGRADE_START_RESULT,
            id: message.id,
            accepted: false,
            status: 409,
            error: messageText,
          });
          return;
        }

        upgrading = true;
      } finally {
        starting = false;
      }

      reply({
        type: IPC_UPGRADE_START_RESULT,
        id: message.id,
        accepted: true,
        targetVersion: version,
      });

      void runUpgradeWorkflow(version, invocation, releaseLock);
    }
  }

  return {
    handleMessage,
    getState: () => state,
    isUpgrading: () => upgrading,
  };
}

module.exports = {
  IPC_UPGRADE_CAPABILITY,
  IPC_UPGRADE_CAPABILITY_RESULT,
  IPC_UPGRADE_START,
  IPC_UPGRADE_START_RESULT,
  SUPERVISOR_RESTART_EXIT_CODE,
  acquireUpgradeLock,
  buildDetachedRestartArgs,
  createSelfUpgradeController,
  executeRestart,
  isLaunchdServiceLabel,
  resolveInstallInvocation,
  resolveRestartStrategy,
  runInstallAsync,
  startUpgradeStatusServer,
  stopChildProcess,
};
