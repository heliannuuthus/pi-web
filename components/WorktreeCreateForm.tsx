"use client";

import { useState } from "react";
import { useI18n } from "@/hooks/useI18n";

/**
 * A worktree menu's "New worktree…" body (components/ProjectWorktreePicker.tsx,
 * in the files tab and the bar above a fresh composer): a branch name and
 * Create. On a phone the sheet brings its own Cancel and title; in the files
 * tab's classic menu it shows under the list, as on main.
 */
export function WorktreeCreateForm({
  heading,
  busy,
  error,
  showCancel,
  onCreate,
  onCancel,
}: {
  heading: string | null;
  busy: boolean;
  error: string | null;
  showCancel: boolean;
  onCreate: (branch?: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [autoName, setAutoName] = useState(false);
  const [branch, setBranch] = useState("");
  const trimmed = branch.trim();
  const canSubmit = !busy && (autoName || Boolean(trimmed));
  const submit = () => {
    if (!canSubmit) return;
    onCreate(autoName ? undefined : trimmed);
  };
  return (
    <div className="sidebar-worktree-form">
      {heading && <div className="sidebar-menu-header">{heading}</div>}
      <button
        type="button"
        role="switch"
        aria-checked={autoName}
        disabled={busy}
        className="sidebar-worktree-form-switch"
        onClick={() => { if (!busy) setAutoName((prev) => !prev); }}
      >
        <span className="sidebar-worktree-auto-switch-label">{t("sidebar.autoBranchName")}</span>
        <span className="config-switch is-small" aria-checked={autoName} aria-hidden="true">
          <span className="config-switch-knob" />
        </span>
      </button>
      {!autoName && (
        <input
          className="sidebar-worktree-input"
          data-sidebar-menu-autofocus=""
          value={branch}
          readOnly={busy}
          placeholder={t("sidebar.branchName")}
          aria-label={t("sidebar.branchName")}
          onChange={(event) => setBranch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            submit();
          }}
        />
      )}
      <div className="sidebar-worktree-form-buttons">
        <button
          type="button"
          className="sidebar-worktree-create"
          data-sidebar-menu-autofocus={autoName ? "" : undefined}
          disabled={!canSubmit}
          onClick={submit}
        >
          {busy ? t("sidebar.creating") : t("sidebar.create")}
        </button>
        {showCancel && (
          <button type="button" className="sidebar-worktree-cancel" onClick={onCancel}>
            {t("sidebar.cancel")}
          </button>
        )}
      </div>
      {error && <div className="sidebar-worktree-error" role="alert">{error}</div>}
    </div>
  );
}
