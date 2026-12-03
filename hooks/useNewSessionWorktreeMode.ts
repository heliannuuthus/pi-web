import { createStoredChoice } from "./useStoredChoice";

/** How a fresh composer in a Git repository root picks its checkout by default: stay in the selected checkout, or create a new `<timestamp>-<rand4>` worktree when the first message is sent. */
export type NewSessionWorktreeMode = "current" | "auto";

export const NEW_SESSION_WORKTREE_MODE_STORAGE_KEY = "pi-web:new-session-worktree-mode";
export const NEW_SESSION_WORKTREE_MODE_DEFAULT: NewSessionWorktreeMode = "current";

export function parseNewSessionWorktreeMode(raw: string | null): NewSessionWorktreeMode {
  return raw === "auto" ? "auto" : NEW_SESSION_WORKTREE_MODE_DEFAULT;
}

const worktreeMode = createStoredChoice(
  NEW_SESSION_WORKTREE_MODE_STORAGE_KEY,
  parseNewSessionWorktreeMode,
  NEW_SESSION_WORKTREE_MODE_DEFAULT,
);

export function setNewSessionWorktreeMode(next: NewSessionWorktreeMode): void {
  worktreeMode.set(next);
}

export function useNewSessionWorktreeMode(): NewSessionWorktreeMode {
  return worktreeMode.use();
}
