import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  PACKAGE_NAME,
  formatCustomUpdateInvocation,
  getAutoUpdateCapability,
  parseCustomUpdateCommand,
} = require("../bin/pi-web-update.js");
const {
  IPC_UPGRADE_CAPABILITY,
  IPC_UPGRADE_CAPABILITY_RESULT,
  IPC_UPGRADE_START,
  IPC_UPGRADE_START_RESULT,
  SUPERVISOR_RESTART_EXIT_CODE,
  buildDetachedRestartArgs,
  createSelfUpgradeController,
  executeRestart,
  resolveInstallInvocation,
  resolveRestartStrategy,
  startUpgradeStatusServer,
} = require("../bin/self-upgrade.js");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-self-upgrade-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("detects auto-update capability across install kinds and permissions", () => {
  const npmRoot = "/usr/local/lib/node_modules";
  const globalPkg = path.join(npmRoot, "@heliannuuthus", "pi-web");
  const identity = (target) => target;
  const fakeNpm = (args) => ({ command: "npm", args });

  assert.deepEqual(
    getAutoUpdateCapability({
      pkgDir: globalPkg,
      npmRoot,
      realpath: identity,
      findNpm: fakeNpm,
      isWritable: () => true,
      customCommand: null,
    }),
    { supported: true, mode: "global" },
  );

  assert.deepEqual(
    getAutoUpdateCapability({
      pkgDir: globalPkg,
      npmRoot,
      realpath: identity,
      findNpm: fakeNpm,
      isWritable: () => false,
      customCommand: null,
    }),
    { supported: false, reason: "not-writable" },
  );

  assert.deepEqual(
    getAutoUpdateCapability({
      pkgDir: "/home/user/.npm/_npx/abc/node_modules/@heliannuuthus/pi-web",
      npmRoot,
      realpath: identity,
      findNpm: fakeNpm,
      isWritable: () => true,
      customCommand: null,
    }),
    { supported: false, reason: "npx" },
  );

  assert.deepEqual(
    getAutoUpdateCapability({
      pkgDir: "/Users/dev/pi-web",
      npmRoot,
      realpath: identity,
      findNpm: fakeNpm,
      isWritable: () => true,
      customCommand: null,
    }),
    { supported: false, reason: "not-global" },
  );

  assert.deepEqual(
    getAutoUpdateCapability({
      pkgDir: globalPkg,
      npmRoot,
      realpath: identity,
      findNpm: () => null,
      isWritable: () => true,
      customCommand: null,
    }),
    { supported: false, reason: "no-npm" },
  );

  assert.deepEqual(
    getAutoUpdateCapability({
      pkgDir: "/Users/dev/pi-web",
      npmRoot: null,
      realpath: identity,
      findNpm: () => null,
      isWritable: () => false,
      customCommand: ["pnpm", "add", "-g", "{installSpec}"],
    }),
    { supported: true, mode: "custom" },
  );
});

test("parses and formats custom self-update commands with placeholders", () => {
  const argv = parseCustomUpdateCommand("  pnpm add -g {installSpec} --tag {version} {packageName}  ");
  assert.deepEqual(argv, ["pnpm", "add", "-g", "{installSpec}", "--tag", "{version}", "{packageName}"]);
  assert.deepEqual(formatCustomUpdateInvocation(argv, "0.2.3"), {
    command: "pnpm",
    args: ["add", "-g", `${PACKAGE_NAME}@0.2.3`, "--tag", "0.2.3", PACKAGE_NAME],
  });
  assert.equal(parseCustomUpdateCommand("   "), null);
  assert.deepEqual(
    resolveInstallInvocation("0.2.3", { customCommand: argv, findNpm: () => null }),
    { command: "pnpm", args: ["add", "-g", `${PACKAGE_NAME}@0.2.3`, "--tag", "0.2.3", PACKAGE_NAME] },
  );
});

test("resolves restart strategy for launchd, systemd, explicit supervisor, and terminal", () => {
  assert.deepEqual(
    resolveRestartStrategy({
      platform: "darwin",
      ppid: 1,
      env: { XPC_SERVICE_NAME: "dev.agegr.pi-web" },
      getuid: () => 501,
    }),
    { kind: "launchd", target: "gui/501/dev.agegr.pi-web", exitCode: SUPERVISOR_RESTART_EXIT_CODE },
  );

  assert.deepEqual(
    resolveRestartStrategy({
      platform: "darwin",
      ppid: 1,
      env: { XPC_SERVICE_NAME: "0" },
      getuid: () => 501,
    }),
    { kind: "detached" },
  );

  assert.deepEqual(
    resolveRestartStrategy({
      platform: "darwin",
      ppid: 1234,
      env: { XPC_SERVICE_NAME: "dev.agegr.pi-web" },
      getuid: () => 501,
    }),
    { kind: "detached" },
  );

  assert.deepEqual(
    resolveRestartStrategy({
      platform: "linux",
      ppid: 1,
      env: { INVOCATION_ID: "abc123" },
    }),
    { kind: "supervisor", exitCode: SUPERVISOR_RESTART_EXIT_CODE },
  );

  assert.deepEqual(
    resolveRestartStrategy({
      platform: "darwin",
      ppid: 999,
      env: { PI_WEB_RESTART_VIA_SUPERVISOR: "1" },
    }),
    { kind: "supervisor", exitCode: SUPERVISOR_RESTART_EXIT_CODE },
  );

  assert.deepEqual(
    buildDetachedRestartArgs(["--port", "30141"]),
    ["--port", "30141", "--no-open"],
  );
  assert.deepEqual(
    buildDetachedRestartArgs(["--port", "30141", "--no-open"]),
    ["--port", "30141", "--no-open"],
  );
});

test("executes restart for launchd, supervisor, and detached modes", () => {
  // launchd kickstart success
  const launchdCalls = [];
  const launchdExits = [];
  executeRestart(
    { kind: "launchd", target: "gui/501/dev.agegr.pi-web", exitCode: 75 },
    {
      spawnImpl: (cmd, args, opts) => {
        launchdCalls.push({ cmd, args, opts });
        const emitter = new EventEmitter();
        queueMicrotask(() => emitter.emit("exit", 0));
        return emitter;
      },
      exit: (code) => launchdExits.push(code),
    },
  );
  assert.equal(launchdCalls.length, 1);
  assert.equal(launchdCalls[0].cmd, "launchctl");
  assert.deepEqual(launchdCalls[0].args, ["kickstart", "-k", "gui/501/dev.agegr.pi-web"]);
  assert.deepEqual(launchdExits, []);

  // launchd kickstart failure falls back to non-zero exit
  const fallbackExits = [];
  executeRestart(
    { kind: "launchd", target: "gui/501/dev.agegr.pi-web", exitCode: 75 },
    {
      spawnImpl: () => {
        const emitter = new EventEmitter();
        emitter.once = (event, listener) => {
          if (event === "exit") listener(1);
          return emitter;
        };
        return emitter;
      },
      exit: (code) => fallbackExits.push(code),
      warn: () => {},
    },
  );
  assert.deepEqual(fallbackExits, [75]);

  // supervisor exit
  const supervisorExits = [];
  executeRestart(
    { kind: "supervisor", exitCode: 75 },
    { exit: (code) => supervisorExits.push(code) },
  );
  assert.deepEqual(supervisorExits, [75]);

  // detached spawn + unref + exit(0)
  const detachedCalls = [];
  const detachedExits = [];
  let unreffed = false;
  executeRestart(
    { kind: "detached" },
    {
      pkgDir: "/opt/pi-web",
      rawArgs: ["--port", "30141"],
      env: { PATH: "/usr/bin" },
      execPath: "/usr/bin/node",
      spawnImpl: (cmd, args, opts) => {
        detachedCalls.push({ cmd, args, opts });
        return { unref() { unreffed = true; } };
      },
      exit: (code) => detachedExits.push(code),
    },
  );
  assert.equal(detachedCalls.length, 1);
  assert.equal(detachedCalls[0].cmd, "/usr/bin/node");
  assert.deepEqual(detachedCalls[0].args, [
    path.join("/opt/pi-web", "bin", "pi-web.js"),
    "--port",
    "30141",
    "--no-open",
  ]);
  assert.equal(detachedCalls[0].opts.detached, true);
  assert.equal(detachedCalls[0].opts.env.PI_WEB_NO_OPEN, "1");
  assert.equal(unreffed, true);
  assert.deepEqual(detachedExits, [0]);
});

test("temporary status server reports upgrade progress and closes cleanly", async () => {
  let state = { phase: "installing", currentVersion: "0.2.0", targetVersion: "0.2.2" };
  const handle = await startUpgradeStatusServer({
    hostname: "127.0.0.1",
    port: 0,
    getState: () => state,
  });
  assert.ok(handle);
  const { port } = handle.server.address();

  try {
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/app-update/status`);
    assert.equal(statusRes.status, 200);
    assert.deepEqual(await statusRes.json(), {
      upgrading: true,
      phase: "installing",
      currentVersion: "0.2.0",
      targetVersion: "0.2.2",
    });

    const pageRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(pageRes.status, 503);
    assert.match(await pageRes.text(), /Updating Pi Web to v0\.2\.2/);

    state = { phase: "failed", currentVersion: "0.2.0", targetVersion: "0.2.2", error: "EACCES" };
    const failedRes = await fetch(`http://127.0.0.1:${port}/api/app-update/status`);
    assert.deepEqual(await failedRes.json(), {
      upgrading: true,
      phase: "failed",
      currentVersion: "0.2.0",
      targetVersion: "0.2.2",
      error: "EACCES",
    });
  } finally {
    await handle.close();
  }
});

test("self-upgrade controller validates preconditions and orchestrates success", async (t) => {
  const runDir = tempDir(t);
  const events = [];
  let lockReleased = false;
  let statusClosed = false;
  let restartedWith = null;

  const controller = createSelfUpgradeController({
    pkgDir: "/global/@heliannuuthus/pi-web",
    hostname: "127.0.0.1",
    port: "30141",
    currentVersion: "0.2.0",
    currentPid: 100,
    getChild: () => ({ pid: 200 }),
    detachLifecycle: () => events.push("detach"),
    clearRunRecord: () => events.push("clear-record"),
    restartCurrentServer: () => events.push("recover"),
    getRunDir: () => runDir,
    listRecords: async () => [{ pid: 100, url: "http://127.0.0.1:30141" }],
    getCapability: () => ({ supported: true, mode: "global" }),
    resolveInvocation: (version) => ({ command: "npm", args: ["install", "-g", `${PACKAGE_NAME}@${version}`] }),
    acquireLock: async () => async () => {
      lockReleased = true;
      events.push("unlock");
    },
    stopChild: async () => { events.push("stop-child"); },
    startStatusServer: async () => {
      events.push("start-status");
      return {
        close: async () => {
          statusClosed = true;
          events.push("close-status");
        },
      };
    },
    runInstall: async (inv) => { events.push(`install:${inv.args.at(-1)}`); },
    resolveStrategy: () => ({ kind: "launchd", target: "gui/501/dev.agegr.pi-web", exitCode: 75 }),
    restart: (strategy) => {
      restartedWith = strategy;
      events.push(`restart:${strategy.kind}`);
    },
    delay: async () => {},
    flushDelayMs: 0,
    restartingDisplayMs: 0,
    failureDisplayMs: 0,
    log: () => {},
    warn: () => {},
  });

  // Capability query
  const capReplies = [];
  await controller.handleMessage({ type: IPC_UPGRADE_CAPABILITY, id: "cap-1" }, (r) => capReplies.push(r));
  assert.deepEqual(capReplies, [{
    type: IPC_UPGRADE_CAPABILITY_RESULT,
    id: "cap-1",
    supported: true,
    mode: "global",
    reason: undefined,
  }]);

  // Invalid version rejected
  const badReplies = [];
  await controller.handleMessage({ type: IPC_UPGRADE_START, id: "bad-1", version: "not-semver" }, (r) => badReplies.push(r));
  assert.equal(badReplies[0].accepted, false);
  assert.equal(badReplies[0].status, 400);

  // Start upgrade
  const startReplies = [];
  await controller.handleMessage({ type: IPC_UPGRADE_START, id: "up-1", version: "0.2.2" }, (r) => startReplies.push(r));
  assert.deepEqual(startReplies, [{
    type: IPC_UPGRADE_START_RESULT,
    id: "up-1",
    accepted: true,
    targetVersion: "0.2.2",
  }]);

  // Duplicate request while upgrading is rejected
  const dupReplies = [];
  await controller.handleMessage({ type: IPC_UPGRADE_START, id: "up-2", version: "0.2.2" }, (r) => dupReplies.push(r));
  assert.equal(dupReplies[0].accepted, false);
  assert.equal(dupReplies[0].status, 409);

  // Let async workflow settle
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(lockReleased, true);
  assert.equal(statusClosed, true);
  assert.deepEqual(restartedWith, { kind: "launchd", target: "gui/501/dev.agegr.pi-web", exitCode: 75 });
  assert.deepEqual(events, [
    "detach",
    "clear-record",
    "stop-child",
    "start-status",
    `install:${PACKAGE_NAME}@0.2.2`,
    "close-status",
    "unlock",
    "restart:launchd",
  ]);
});

test("self-upgrade controller recovers previous server when install fails", async (t) => {
  const runDir = tempDir(t);
  const events = [];
  let observedFailureState = null;

  const controller = createSelfUpgradeController({
    pkgDir: "/global/@heliannuuthus/pi-web",
    hostname: "127.0.0.1",
    port: "30141",
    currentVersion: "0.2.0",
    currentPid: 100,
    getChild: () => ({ pid: 200 }),
    detachLifecycle: () => events.push("detach"),
    clearRunRecord: () => events.push("clear-record"),
    restartCurrentServer: () => events.push("recover-server"),
    getRunDir: () => runDir,
    listRecords: async () => [],
    getCapability: () => ({ supported: true, mode: "global" }),
    resolveInvocation: (version) => ({ command: "npm", args: ["install", "-g", `${PACKAGE_NAME}@${version}`] }),
    acquireLock: async () => async () => { events.push("unlock"); },
    stopChild: async () => { events.push("stop-child"); },
    startStatusServer: async ({ getState }) => {
      events.push("start-status");
      return {
        close: async () => {
          observedFailureState = getState();
          events.push("close-status");
        },
      };
    },
    runInstall: async () => {
      throw new Error("npm ERR! network timeout");
    },
    restart: () => events.push("should-not-restart"),
    delay: async () => {},
    flushDelayMs: 0,
    failureDisplayMs: 0,
    log: () => {},
    warn: () => {},
  });

  const replies = [];
  await controller.handleMessage({ type: IPC_UPGRADE_START, id: "fail-1", version: "0.2.2" }, (r) => replies.push(r));
  assert.equal(replies[0].accepted, true);

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(observedFailureState?.phase, "failed");
  assert.match(observedFailureState?.error ?? "", /network timeout/);
  assert.equal(controller.isUpgrading(), false);
  assert.deepEqual(events, [
    "detach",
    "clear-record",
    "stop-child",
    "start-status",
    "close-status",
    "unlock",
    "recover-server",
  ]);
});

test("self-upgrade controller rejects when another pi-web instance is running", async (t) => {
  const runDir = tempDir(t);
  const controller = createSelfUpgradeController({
    pkgDir: "/global/@heliannuuthus/pi-web",
    hostname: "127.0.0.1",
    port: "30141",
    currentVersion: "0.2.0",
    currentPid: 100,
    getChild: () => ({ pid: 200 }),
    detachLifecycle: () => {},
    clearRunRecord: () => {},
    restartCurrentServer: () => {},
    getRunDir: () => runDir,
    listRecords: async () => [
      { pid: 100, url: "http://127.0.0.1:30141" },
      { pid: 999, url: "http://127.0.0.1:30142" },
    ],
    getCapability: () => ({ supported: true, mode: "global" }),
    resolveInvocation: (version) => ({ command: "npm", args: ["install", "-g", `${PACKAGE_NAME}@${version}`] }),
  });

  const replies = [];
  await controller.handleMessage({ type: IPC_UPGRADE_START, id: "other-1", version: "0.2.2" }, (r) => replies.push(r));
  assert.equal(replies[0].accepted, false);
  assert.equal(replies[0].status, 409);
  assert.match(replies[0].error, /30142/);
});
