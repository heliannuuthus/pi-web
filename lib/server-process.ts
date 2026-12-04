/**
 * Process-level guards for the Next.js server, registered first thing from
 * instrumentation-node.ts (#1856).
 */

/** Set by bin/pi-web.js on the server it starts, together with an IPC channel. */
export const LAUNCHER_IPC_ENV = "PI_WEB_LAUNCHER_IPC";

/** The launcher's own force-kill delay after it forwards SIGTERM (bin/process-lifecycle.js). */
export const LAUNCHER_GONE_EXIT_MS = 5_000;

const LAUNCHER_IPC_SLOT = Symbol.for("pi-web:launcher-ipc");
const IPC_DEFAULT_TIMEOUT_MS = 3_000;

interface ServerProcess {
  env: Record<string, string | undefined>;
  pid: number;
  connected?: boolean;
  send?: (message: unknown) => boolean;
  on?(event: "message", listener: (message: unknown) => void): unknown;
  off?(event: "message", listener: (message: unknown) => void): unknown;
  removeListener?(event: "message" | "disconnect", listener: (...args: unknown[]) => void): unknown;
  once(event: "disconnect", listener: () => void): unknown;
  kill(pid: number, signal: string): unknown;
  exit(code: number): unknown;
}

function getLauncherIpcGlobal(): Record<symbol, boolean | undefined> {
  return globalThis as Record<symbol, boolean | undefined>;
}

/**
 * The server bin/pi-web.js starts must not outlive it. The launcher forwards
 * SIGINT/SIGTERM and force-kills after 5 s, but a launcher that is killed or
 * crashes does neither, and the server ran on for days with nobody to stop it.
 * The OS closes the launcher's IPC channel however it ends, SIGKILL included,
 * so on 'disconnect' the server sends itself the SIGTERM the launcher would
 * have forwarded. Next's cleanup waits for every open connection without a
 * timeout, so the launcher's force-kill delay still bounds it. This matters on
 * POSIX: on Windows a child that is not detached already ends with its parent
 * (libuv's kill-on-close job object), and a SIGTERM there ends it at once, as
 * the launcher's own `child.kill()` does.
 *
 * `next dev`, and a plain `next start`, carry no marker and are left alone.
 */
export function exitWithLauncher(proc: ServerProcess = process, deadlineMs = LAUNCHER_GONE_EXIT_MS): void {
  if (proc.env[LAUNCHER_IPC_ENV] !== "1") return;
  // The marker is for this process alone, not for the shells and tools it starts.
  delete proc.env[LAUNCHER_IPC_ENV];
  if (typeof proc.send !== "function") return;
  if (proc === process) {
    getLauncherIpcGlobal()[LAUNCHER_IPC_SLOT] = true;
  }

  const shutDown = () => {
    setTimeout(() => proc.exit(143), deadlineMs).unref();
    proc.kill(proc.pid, "SIGTERM");
  };
  // The launcher may already be gone by the time this hook runs.
  if (proc.connected) proc.once("disconnect", shutDown);
  else shutDown();
}

/** Whether this Next.js server was launched with an active IPC channel to bin/pi-web.js. */
export function hasLauncherIpc(proc: ServerProcess = process): boolean {
  const marked = proc === process
    ? Boolean(getLauncherIpcGlobal()[LAUNCHER_IPC_SLOT]) || proc.env[LAUNCHER_IPC_ENV] === "1"
    : proc.env[LAUNCHER_IPC_ENV] === "1";
  return marked && typeof proc.send === "function" && proc.connected !== false;
}

let ipcSequence = 0;

/** Send a request message over the launcher IPC channel and await the matching reply. */
export function requestLauncherIpc<TResponse extends { type: string; id?: string }>(
  request: { type: string; [key: string]: unknown },
  expectedReplyType: TResponse["type"],
  {
    timeoutMs = IPC_DEFAULT_TIMEOUT_MS,
    proc = process,
  }: { timeoutMs?: number; proc?: ServerProcess } = {},
): Promise<TResponse> {
  const send = proc.send;
  const on = proc.on;
  if (!hasLauncherIpc(proc) || typeof send !== "function" || typeof on !== "function") {
    return Promise.reject(new Error("Launcher IPC channel is not available."));
  }

  ipcSequence += 1;
  const id = `${Date.now()}-${ipcSequence}`;

  return new Promise<TResponse>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (typeof proc.removeListener === "function") {
        proc.removeListener("message", onMessage);
        proc.removeListener("disconnect", onDisconnect);
      } else if (typeof proc.off === "function") {
        proc.off("message", onMessage);
      }
    };
    const finish = (error: Error | null, reply?: TResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(reply as TResponse);
    };
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const candidate = message as { type?: unknown; id?: unknown };
      if (candidate.type === expectedReplyType && candidate.id === id) {
        finish(null, message as TResponse);
      }
    };
    const onDisconnect = () => {
      finish(new Error("Launcher IPC channel disconnected."));
    };
    const timer = setTimeout(() => {
      finish(new Error("Timed out waiting for launcher response."));
    }, timeoutMs);
    timer.unref();

    on.call(proc, "message", onMessage);
    proc.once("disconnect", onDisconnect);
    try {
      send.call(proc, { ...request, id });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Output with nowhere to go is dropped instead of raised. Once the reader of
 * the server's stdout or stderr is gone (a closed terminal, a launcher or GUI
 * app that quit), every write fails with EPIPE or EIO. Node's stdio streams
 * never stay destroyed, so after the first failure each failed write, from
 * `console.*` too, ends as an 'error' event nobody handles. Next logs that
 * uncaughtException with console.error, to the same dead stderr, which raises
 * the next one: a loop that held a core at 100%.
 */
export function ignoreClosedOutput(streams: NodeJS.EventEmitter[] = [process.stdout, process.stderr]): void {
  for (const stream of streams) stream.on("error", () => {});
}
