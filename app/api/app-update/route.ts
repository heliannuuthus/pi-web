import { NextResponse, type NextRequest } from "next/server";
import type { AppUpdateResponse, AppUpdateStartResponse } from "@/lib/api-types";
import { getPiWebReleaseUrl, isNewerStableVersion } from "@/lib/app-update";
import { createRefreshingCache } from "@/lib/refreshing-cache";
import { errorMessage } from "@/lib/errors";
import { isPiOffline } from "@/lib/pi-offline";
import { getRunningRpcSessionIds } from "@/lib/rpc-manager";
import { hasLauncherIpc, requestLauncherIpc } from "@/lib/server-process";
import { getSessionIdsWithUnsettledSubagentRuns } from "@/lib/subagent-runtime";
import { getTerminalStats } from "@/lib/terminal-manager";

export const dynamic = "force-dynamic";

const CURRENT_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0";
const NPM_LATEST_URL = "https://registry.npmjs.org/@heliannuuthus%2Fpi-web/latest";
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const IPC_CAPABILITY_TIMEOUT_MS = 3_000;
const IPC_START_TIMEOUT_MS = 10_000;
const SKIP_VERSION_CHECK = process.env.PI_WEB_SKIP_VERSION_CHECK === "1" || isPiOffline();
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

interface UpgradeCapabilityReply {
  type: "pi-web:upgrade-capability-result";
  id?: string;
  supported: boolean;
  reason?: string;
}

interface UpgradeStartReply {
  type: "pi-web:upgrade-start-result";
  id?: string;
  accepted: boolean;
  status?: number;
  error?: string;
  targetVersion?: string;
}

async function fetchLatestVersion(): Promise<AppUpdateResponse> {
  const response = await fetch(NPM_LATEST_URL, {
    cache: "no-store",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);

  const body = await response.json() as { version?: unknown };
  const latestVersion = typeof body.version === "string" ? body.version : "";
  const releaseUrl = getPiWebReleaseUrl(latestVersion);
  if (!releaseUrl) throw new Error("npm registry returned an invalid version");

  return {
    currentVersion: CURRENT_VERSION,
    latestVersion,
    updateAvailable: isNewerStableVersion(latestVersion, CURRENT_VERSION),
    releaseUrl,
  };
}

const loadUpdateStatus = createRefreshingCache("pi-web:app-update", CACHE_TTL_MS, fetchLatestVersion);

async function queryAutoUpdateCapability(): Promise<{ supported: boolean; reason?: string }> {
  if (!hasLauncherIpc()) {
    return { supported: false, reason: "no-launcher" };
  }
  try {
    const reply = await requestLauncherIpc<UpgradeCapabilityReply>(
      { type: "pi-web:upgrade-capability" },
      "pi-web:upgrade-capability-result",
      { timeoutMs: IPC_CAPABILITY_TIMEOUT_MS },
    );
    return { supported: Boolean(reply.supported), reason: reply.reason };
  } catch {
    return { supported: false, reason: "launcher-unavailable" };
  }
}

function readActiveWorkload(): { activeSessions: number; activeTerminals: number } {
  const activeSessionIds = new Set([
    ...getRunningRpcSessionIds(),
    ...getSessionIdsWithUnsettledSubagentRuns(),
  ]);
  const terminalStats = getTerminalStats();
  return {
    activeSessions: activeSessionIds.size,
    activeTerminals: Math.max(0, terminalStats.count - terminalStats.exited),
  };
}

export async function GET() {
  if (SKIP_VERSION_CHECK) {
    return NextResponse.json(
      {
        currentVersion: CURRENT_VERSION,
        latestVersion: CURRENT_VERSION,
        updateAvailable: false,
        releaseUrl: "",
        canAutoUpdate: false,
      } satisfies AppUpdateResponse,
      { headers: NO_STORE_HEADERS },
    );
  }
  try {
    const [status, capability] = await Promise.all([
      loadUpdateStatus(),
      queryAutoUpdateCapability(),
    ]);
    const workload = readActiveWorkload();
    return NextResponse.json(
      {
        ...status,
        canAutoUpdate: capability.supported,
        ...(capability.reason ? { autoUpdateReason: capability.reason } : {}),
        activeSessions: workload.activeSessions,
        activeTerminals: workload.activeTerminals,
      } satisfies AppUpdateResponse,
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: 502, headers: NO_STORE_HEADERS },
    );
  }
}

export async function POST(request: NextRequest) {
  if (SKIP_VERSION_CHECK) {
    return NextResponse.json(
      { error: "Update checks are disabled." },
      { status: 409, headers: NO_STORE_HEADERS },
    );
  }
  if (!hasLauncherIpc()) {
    return NextResponse.json(
      { error: "Automatic upgrade is only available when Pi Web is started via the CLI launcher." },
      { status: 409, headers: NO_STORE_HEADERS },
    );
  }

  let requestedVersion: string | undefined;
  try {
    const text = await request.text();
    if (text.trim()) {
      const parsed = JSON.parse(text) as { targetVersion?: unknown };
      if (typeof parsed.targetVersion === "string" && parsed.targetVersion.trim()) {
        requestedVersion = parsed.targetVersion.trim();
      }
    }
  } catch {
    return NextResponse.json(
      { error: "Invalid request body." },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  let status: AppUpdateResponse;
  try {
    status = await loadUpdateStatus();
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: 502, headers: NO_STORE_HEADERS },
    );
  }

  if (!status.updateAvailable) {
    return NextResponse.json(
      { error: "Pi Web is already up to date." },
      { status: 409, headers: NO_STORE_HEADERS },
    );
  }
  if (requestedVersion && requestedVersion !== status.latestVersion) {
    return NextResponse.json(
      { error: `Available version changed to v${status.latestVersion}. Refresh and try again.` },
      { status: 409, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const reply = await requestLauncherIpc<UpgradeStartReply>(
      { type: "pi-web:upgrade-start", version: status.latestVersion },
      "pi-web:upgrade-start-result",
      { timeoutMs: IPC_START_TIMEOUT_MS },
    );
    if (!reply.accepted) {
      return NextResponse.json(
        { error: reply.error || "Could not start upgrade." },
        { status: reply.status ?? 409, headers: NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      {
        ok: true,
        currentVersion: CURRENT_VERSION,
        targetVersion: reply.targetVersion ?? status.latestVersion,
      } satisfies AppUpdateStartResponse,
      { status: 202, headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
