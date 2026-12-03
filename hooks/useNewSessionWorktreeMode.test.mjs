import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, Script } from "node:vm";
import { createJiti } from "jiti";
import ts from "typescript";

const compile = (file) => new Script(`(function (exports, require) {\n${ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText}\n})`);
const modeScript = compile("./useNewSessionWorktreeMode.ts");
const storeScript = compile("./useStoredChoice.ts");
const KEY = "pi-web:new-session-worktree-mode";

function modeFixture({ initial = {}, server = false } = {}) {
  const stored = new Map(Object.entries(initial));
  const events = new Map();
  let unsubscribe = null;
  const react = {
    useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) {
      if (server) return getServerSnapshot();
      unsubscribe ??= subscribe(() => {});
      return getSnapshot();
    },
  };
  const context = createContext({
    ...(!server && {
      window: {
        localStorage: {
          getItem: (k) => stored.get(k) ?? null,
          setItem: (k, v) => stored.set(k, v),
        },
        addEventListener: (type, listener) => events.set(type, listener),
        removeEventListener: (type) => events.delete(type),
      },
    }),
  });
  const require = (id) => {
    if (id === "react") return react;
    if (id === "./useStoredChoice") return run(storeScript);
    throw new Error(`Unexpected import ${id}`);
  };
  const run = (script) => {
    const moduleExports = {};
    script.runInContext(context)(moduleExports, require);
    return moduleExports;
  };
  return { ...run(modeScript), stored, unmount: () => unsubscribe?.() };
}

test("useNewSessionWorktreeMode defaults to current and persists auto", () => {
  const store = modeFixture();
  for (const [raw, expected] of [[null, "current"], ["current", "current"], ["auto", "auto"], ["AUTO", "current"], ["", "current"]]) {
    assert.equal(store.parseNewSessionWorktreeMode(raw), expected);
  }
  assert.equal(store.NEW_SESSION_WORKTREE_MODE_STORAGE_KEY, KEY);
  assert.equal(store.useNewSessionWorktreeMode(), "current");
  store.setNewSessionWorktreeMode("auto");
  assert.equal(store.stored.get(KEY), "auto");
  assert.equal(store.useNewSessionWorktreeMode(), "auto");
  store.unmount();

  const ssr = modeFixture({ server: true, initial: { [KEY]: "auto" } });
  assert.equal(ssr.useNewSessionWorktreeMode(), "current");
});

const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(pathToFileURL(shimPath).href);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");

globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
globalThis.window ??= new EventTarget();

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const settle = async () => { for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve)); };

test("newSessionAutoWorktree stays lazy during slash-command inspection and materializes on first send", async () => {
  const newSessionCalls = [];
  const createdSessions = [];
  const sources = [];

  globalThis.EventSource = class {
    readyState = 0;
    onmessage = null;
    onerror = null;
    constructor(url) {
      this.url = url;
      sources.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onmessage?.({ data: JSON.stringify({ type: "connected", isStreaming: false }) });
      });
    }
    close() { this.readyState = 2; }
  };

  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.startsWith("/api/models")) return json({ models: {}, modelList: [] });
    if (url === "/api/agent/new") {
      newSessionCalls.push(body);
      if (body.autoWorktree) {
        return json({
          sessionId: "wt-session",
          cwd: "/project-worktrees/20261203-210509-a1b2",
          worktree: {
            path: "/project-worktrees/20261203-210509-a1b2",
            branch: "20261203-210509-a1b2",
            projectRoot: "/project",
            projectKey: "project-key",
          },
        });
      }
      return json({ sessionId: "preview-session", cwd: "/project" });
    }
    if (url === "/api/agent/preview-session" && body?.type === "get_commands") {
      return json({ commands: [{ name: "help", description: "Help" }] });
    }
    if (url === "/api/agent/wt-session" && body?.type === "prompt") {
      return json({ success: true, data: null });
    }
    if (url === "/api/agent/wt-session") {
      return json({ running: true, state: { isStreaming: true, isPromptRunning: true } });
    }
    throw new Error(`unexpected fetch ${url} ${init.body ?? ""}`);
  };

  const hook = renderHook(useAgentSession, {
    session: null,
    newSessionCwd: "/project",
    newSessionDraftKey: "new:draft:/project",
    newSessionAutoWorktree: true,
    onSessionCreated: (session) => createdSessions.push(session),
    t: (key) => key,
  });
  await settle();
  hook.flush();

  // Typing "/" inspects slash commands without creating a Git worktree on disk.
  await hook.result.loadSlashCommands();
  assert.equal(newSessionCalls.length, 1);
  assert.equal(newSessionCalls[0].autoWorktree, undefined);

  // Sending the first prompt replaces the unpersisted preview session and materializes the worktree.
  await hook.result.handleSend("implement feature");
  await settle();
  assert.equal(newSessionCalls.length, 2);
  assert.equal(newSessionCalls[1].autoWorktree, true);
  assert.equal(newSessionCalls[1].replaceSessionId, "preview-session");
  assert.equal(createdSessions.length, 1);
  assert.equal(createdSessions[0].id, "wt-session");
  assert.equal(createdSessions[0].cwd, "/project-worktrees/20261203-210509-a1b2");
  assert.equal(createdSessions[0].branch, "20261203-210509-a1b2");
  assert.equal(createdSessions[0].projectRoot, "/project");
  assert.equal(createdSessions[0].projectKey, "project-key");
  assert.equal(createdSessions[0].isWorktree, true);

  hook.unmount();
  for (const source of sources) source.close();
});
