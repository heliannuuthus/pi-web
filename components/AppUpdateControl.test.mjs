import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { AppUpdateBadge, AppUpdateDialog, isUpgradeBusy } = await jiti.import("./AppUpdateControl.tsx");

const h = React.createElement;

function render(element) {
  return renderToStaticMarkup(h(I18nProvider, null, element));
}

const baseUpdate = {
  currentVersion: "0.2.0",
  latestVersion: "0.2.2",
  updateAvailable: true,
  releaseUrl: "https://github.com/heliannuuthus/pi-web/releases/tag/v0.2.2",
};

test("renders external release link when auto-update is unavailable", () => {
  const html = render(h(AppUpdateBadge, {
    update: { ...baseUpdate, canAutoUpdate: false },
    onOpenDialog() {},
  }));
  assert.match(html, /<a class="new-session-update" href="https:\/\/github\.com\/heliannuuthus\/pi-web\/releases\/tag\/v0\.2\.2"/);
  assert.doesNotMatch(html, /<button/);
});

test("renders clickable upgrade button when auto-update is supported", () => {
  const html = render(h(AppUpdateBadge, {
    update: { ...baseUpdate, canAutoUpdate: true },
    onOpenDialog() {},
  }));
  assert.match(html, /<button type="button" class="new-session-update"/);
  assert.match(html, /Update Pi Web to v0\.2\.2/);
  assert.doesNotMatch(html, /<a /);
});

test("renders confirm dialog with version diff, release notes link, and active workload warnings", () => {
  const html = render(h(AppUpdateDialog, {
    update: {
      ...baseUpdate,
      canAutoUpdate: true,
      activeSessions: 2,
      activeTerminals: 1,
    },
    phase: "confirm",
    error: null,
    onCancel() {},
    onConfirm() {},
  }));

  assert.match(html, /role="dialog" aria-modal="true" aria-labelledby="app-update-title"/);
  assert.match(html, /v0\.2\.0 → v0\.2\.2/);
  assert.match(html, /View release notes/);
  assert.match(html, /2 active session\(s\) will be interrupted by the restart\./);
  assert.match(html, /1 active terminal\(s\) will be closed by the restart\./);
  assert.match(html, /Update &amp; restart/);
});

test("disables controls and shows spinner while upgrade is running", () => {
  assert.equal(isUpgradeBusy("confirm"), false);
  assert.equal(isUpgradeBusy("failed"), false);
  assert.equal(isUpgradeBusy("stopping"), true);
  assert.equal(isUpgradeBusy("installing"), true);
  assert.equal(isUpgradeBusy("restarting"), true);
  assert.equal(isUpgradeBusy("reloading"), true);

  const html = render(h(AppUpdateDialog, {
    update: { ...baseUpdate, canAutoUpdate: true, activeSessions: 1 },
    phase: "installing",
    error: null,
    onCancel() {},
    onConfirm() {},
  }));

  assert.match(html, /role="status" class="app-update-status"/);
  assert.match(html, /Installing v0\.2\.2…/);
  assert.match(html, /<button type="button" class="project-trust-button" disabled="">Cancel<\/button>/);
  assert.match(html, /<button type="button" class="project-trust-button is-primary" disabled="">Update &amp; restart<\/button>/);
});

test("shows error alert and retry button when upgrade fails", () => {
  const html = render(h(AppUpdateDialog, {
    update: { ...baseUpdate, canAutoUpdate: true },
    phase: "failed",
    error: "npm ERR! network timeout",
    onCancel() {},
    onConfirm() {},
  }));

  assert.match(html, /role="alert" class="project-trust-error">npm ERR! network timeout<\/div>/);
  assert.match(html, />Close<\/button>/);
  assert.match(html, />Retry<\/button>/);
});
