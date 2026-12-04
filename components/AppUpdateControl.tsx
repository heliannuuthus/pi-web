"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import type { AppUpdateResponse, AppUpdateStatusResponse } from "@/lib/api-types";
import { isNewerStableVersion } from "@/lib/app-update";
import { errorMessage } from "@/lib/errors";
import { openStackedDialog } from "@/lib/stacked-dialog";

const STATUS_POLL_INTERVAL_MS = 1_000;
const STATUS_REQUEST_TIMEOUT_MS = 3_000;
const UPGRADE_POLL_DEADLINE_MS = 3.5 * 60 * 1000;
const RELOAD_DELAY_MS = 300;

export type AppUpgradeUiPhase = "confirm" | "stopping" | "installing" | "restarting" | "reloading" | "failed";

// One update check per page. Every fresh composer mounts the header again
// (each move of the new-session bar does), and a link that turned up late
// each time would lengthen the versions line under the reader's eyes; from
// the second header on it is there in the first paint.
let appUpdateCheck: Promise<AppUpdateResponse | null> | null = null;
let appUpdateFound: AppUpdateResponse | null = null;

async function fetchAppUpdate(): Promise<AppUpdateResponse | null> {
  const response = await fetch("/api/app-update", { cache: "no-store" });
  if (!response.ok) return null;
  const result = await response.json() as AppUpdateResponse;
  return result.updateAvailable && result.latestVersion && result.releaseUrl ? result : null;
}

function checkAppUpdate(): Promise<AppUpdateResponse | null> {
  appUpdateCheck ??= fetchAppUpdate()
    .then((result) => {
      appUpdateFound = result;
      return result;
    })
    .catch(() => {
      // Update checks are best-effort and must not interrupt a new session;
      // a later header asks again.
      appUpdateCheck = null;
      return null;
    });
  return appUpdateCheck;
}

export function isUpgradeBusy(phase: AppUpgradeUiPhase): boolean {
  return phase === "stopping" || phase === "installing" || phase === "restarting" || phase === "reloading";
}

export function AppUpdateDialog({
  update,
  phase,
  error,
  onCancel,
  onConfirm,
}: {
  update: AppUpdateResponse;
  phase: AppUpgradeUiPhase;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const busy = isUpgradeBusy(phase);
  const busyRef = useRef(busy);
  const onCancelRef = useRef(onCancel);

  useEffect(() => {
    busyRef.current = busy;
    onCancelRef.current = onCancel;
  }, [busy, onCancel]);

  useEffect(() => openStackedDialog(document, dialogRef.current, () => {
    if (!busyRef.current) onCancelRef.current();
  }), []);

  const activeSessions = update.activeSessions ?? 0;
  const activeTerminals = update.activeTerminals ?? 0;
  const statusText = phase === "stopping"
    ? t("appUpdate.status.stopping")
    : phase === "installing"
      ? t("appUpdate.status.installing", { version: update.latestVersion })
      : phase === "restarting"
        ? t("appUpdate.status.restarting")
        : phase === "reloading"
          ? t("appUpdate.status.reloading", { version: update.latestVersion })
          : null;

  return (
    <div
      role="presentation"
      className="project-trust-backdrop motion-open-backdrop"
      onClick={(event) => {
        if (!busy && event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-update-title"
        aria-describedby="app-update-description"
        tabIndex={-1}
        className="project-trust-dialog app-update-dialog motion-open-dialog"
      >
        <div className="project-trust-body">
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className="project-trust-icon"
          >
            <path d="M12 19V5" />
            <path d="m5 12 7-7 7 7" />
          </svg>
          <div className="project-trust-content">
            <div id="app-update-title" className="project-trust-title">
              {t("appUpdate.dialogTitle")}
            </div>
            <div id="app-update-description" className="project-trust-text">
              {t("appUpdate.dialogBody", { latest: update.latestVersion })}
            </div>
            <div className="app-update-version-row">
              <code className="app-update-version-badge">
                v{update.currentVersion} → v{update.latestVersion}
              </code>
              <a
                className="app-update-release-link"
                href={update.releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("appUpdate.viewReleaseNotes")}
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M7 17 17 7" />
                  <path d="M7 7h10v10" />
                </svg>
              </a>
            </div>
            {!busy && (activeSessions > 0 || activeTerminals > 0) && (
              <div className="app-update-warnings">
                {activeSessions > 0 && (
                  <p className="project-trust-mcp-line is-warning">
                    {t("appUpdate.activeSessionsWarning", { count: activeSessions })}
                  </p>
                )}
                {activeTerminals > 0 && (
                  <p className="project-trust-mcp-line is-warning">
                    {t("appUpdate.activeTerminalsWarning", { count: activeTerminals })}
                  </p>
                )}
              </div>
            )}
            {statusText && (
              <p role="status" className="app-update-status">
                <span className="app-update-spinner" aria-hidden="true" />
                <span>{statusText}</span>
              </p>
            )}
          </div>
        </div>
        {error && (
          <div role="alert" className="project-trust-error">
            {error}
          </div>
        )}
        <div className="project-trust-footer">
          <button
            type="button"
            className="project-trust-button"
            onClick={onCancel}
            disabled={busy}
          >
            {phase === "failed" ? t("appUpdate.close") : t("appUpdate.cancel")}
          </button>
          <button
            type="button"
            className="project-trust-button is-primary"
            onClick={onConfirm}
            disabled={busy}
          >
            {phase === "failed" ? t("appUpdate.retry") : t("appUpdate.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function AppUpdateBadge({
  update,
  onOpenDialog,
}: {
  update: AppUpdateResponse;
  onOpenDialog: () => void;
}) {
  const { t } = useI18n();

  if (!update.canAutoUpdate) {
    const accessibleLabel = t("appUpdate.releaseNotes", { version: update.latestVersion });
    return (
      <>
        <span className="new-session-meta-arrow" aria-hidden="true">→</span>
        <a
          className="new-session-update"
          href={update.releaseUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={accessibleLabel}
          aria-label={accessibleLabel}
        >
          v{update.latestVersion}
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M7 17 17 7" />
            <path d="M7 7h10v10" />
          </svg>
        </a>
      </>
    );
  }

  const actionTitle = t("appUpdate.actionTitle", { version: update.latestVersion });
  return (
    <>
      <span className="new-session-meta-arrow" aria-hidden="true">→</span>
      <button
        type="button"
        className="new-session-update"
        onClick={onOpenDialog}
        title={actionTitle}
        aria-label={actionTitle}
      >
        v{update.latestVersion}
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 19V5" />
          <path d="m5 12 7-7 7 7" />
        </svg>
      </button>
    </>
  );
}

export function AppUpdateControl() {
  const { t } = useI18n();
  const [update, setUpdate] = useState<AppUpdateResponse | null>(() => appUpdateFound);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [phase, setPhase] = useState<AppUpgradeUiPhase>("confirm");
  const [error, setError] = useState<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRunRef = useRef(0);

  useEffect(() => {
    if (appUpdateFound) return;
    let cancelled = false;
    void checkAppUpdate().then((result) => {
      if (!cancelled && result) setUpdate(result);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    return () => {
      activeRunRef.current += 1;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, []);

  if (!update) return null;

  const stopPolling = () => {
    activeRunRef.current += 1;
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const handleOpenDialog = () => {
    setPhase("confirm");
    setError(null);
    setDialogOpen(true);
    void fetchAppUpdate()
      .then((fresh) => {
        if (fresh) {
          appUpdateFound = fresh;
          setUpdate(fresh);
        }
      })
      .catch(() => {
        // Keep the snapshot we already have.
      });
  };

  const handleCancel = () => {
    if (isUpgradeBusy(phase)) return;
    stopPolling();
    setDialogOpen(false);
    setPhase("confirm");
    setError(null);
  };

  const handleConfirm = async () => {
    if (isUpgradeBusy(phase)) return;
    stopPolling();
    const runId = activeRunRef.current + 1;
    activeRunRef.current = runId;
    const startingVersion = update.currentVersion;
    const targetVersion = update.latestVersion;

    setPhase("stopping");
    setError(null);

    try {
      const response = await fetch("/api/app-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetVersion }),
      });
      if (activeRunRef.current !== runId) return;

      if (!response.ok) {
        let message = t("appUpdate.error.startFailed");
        try {
          const body = await response.json() as { error?: unknown };
          if (typeof body.error === "string" && body.error.trim()) message = body.error;
        } catch {
          // Non-JSON error body.
        }
        setPhase("failed");
        setError(message);
        return;
      }
    } catch (fetchError) {
      if (activeRunRef.current !== runId) return;
      setPhase("failed");
      setError(errorMessage(fetchError));
      return;
    }

    const deadline = Date.now() + UPGRADE_POLL_DEADLINE_MS;
    let sawUpgrading = false;
    let sawInstalling = false;

    const poll = async () => {
      if (activeRunRef.current !== runId) return;
      if (Date.now() > deadline) {
        setPhase("failed");
        setError(t("appUpdate.error.timedOut"));
        return;
      }

      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), STATUS_REQUEST_TIMEOUT_MS);
        let response: Response;
        try {
          response = await fetch("/api/app-update/status", {
            cache: "no-store",
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timeout);
        }
        if (activeRunRef.current !== runId) return;

        if (response.ok) {
          const status = await response.json() as AppUpdateStatusResponse;
          if (activeRunRef.current !== runId) return;

          if (status.upgrading) {
            sawUpgrading = true;
            if (status.phase === "failed") {
              setPhase("failed");
              setError(status.error || t("appUpdate.error.startFailed"));
              return;
            }
            if (status.phase === "installing") sawInstalling = true;
            if (status.phase === "stopping" || status.phase === "installing" || status.phase === "restarting") {
              setPhase(status.phase);
            }
          } else {
            const upgraded = status.currentVersion === targetVersion
              || isNewerStableVersion(status.currentVersion, startingVersion);
            if (upgraded) {
              setPhase("reloading");
              pollTimerRef.current = setTimeout(() => {
                window.location.reload();
              }, RELOAD_DELAY_MS);
              return;
            }
            if (sawUpgrading) {
              setPhase("failed");
              setError(t("appUpdate.error.startFailed"));
              return;
            }
          }
        }
      } catch {
        // Expected during brief port handoff between Next.js and launcher status server.
        if (activeRunRef.current !== runId) return;
        sawUpgrading = true;
        if (sawInstalling) setPhase("restarting");
      }

      if (activeRunRef.current !== runId) return;
      pollTimerRef.current = setTimeout(() => {
        void poll();
      }, STATUS_POLL_INTERVAL_MS);
    };

    pollTimerRef.current = setTimeout(() => {
      void poll();
    }, STATUS_POLL_INTERVAL_MS);
  };

  return (
    <>
      <AppUpdateBadge update={update} onOpenDialog={handleOpenDialog} />
      {dialogOpen && typeof document !== "undefined" && createPortal(
        <AppUpdateDialog
          update={update}
          phase={phase}
          error={error}
          onCancel={handleCancel}
          onConfirm={() => { void handleConfirm(); }}
        />,
        document.body,
      )}
    </>
  );
}
