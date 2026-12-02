# Hot-Pluggable File Previewer Plugins

Pi Web supports runtime hot-pluggable file previewers without rebuilding the web app or restarting the server.

## Discovery & Precedence

Pi Web scans two global, trusted locations on demand (never untrusted project repositories):

1. **Hot-plug directory** (highest priority): `~/.pi/agent/web-previewers/` (follows `PI_CODING_AGENT_DIR`; can be overridden with `PI_WEB_PREVIEWERS_DIR`).
   - Single files: `*.mjs`, `*.js`, `*.cjs`
   - Subdirectories: reads `package.json` (`piWebPreviewer` or `main`), or falls back to `index.mjs` / `index.js` / `index.cjs`
2. **Installed `pi` npm packages**: `~/.pi/agent/npm/node_modules/<pkg>` (including `@scope/<pkg>`) whose `package.json` declares `"piWebPreviewer": "./dist/index.mjs"` (or `{ "entry": "./dist/index.mjs" }`).
3. **Bundled built-in previewers** (lowest priority, overridable): `<pi-web>/previewers/` (e.g. `xlsx`, `archive`). Set `PI_WEB_DISABLE_BUILTIN_PREVIEWERS=1` to disable bundled previewers.

Changes (add, edit, remove) take effect on the next file preview request without restarting Pi Web.

You can inspect loaded previewers and load diagnostics at `GET /api/files/previewers`.

## Plugin Contract

```js
// ~/.pi/agent/web-previewers/example.mjs
export default {
  name: "example",
  label: "example preview",      // optional, shown in the viewer header
  extensions: ["xlsx", "xlsm"],  // matched case-insensitively without leading dot
  maxBytes: 10 * 1024 * 1024,    // optional, defaults to 10MB (capped at 100MB)
  allowScripts: true,            // optional, defaults to false
  async render({ filePath, fileName, ext, size }) {
    return "<!doctype html><html><body>...</body></html>";
  },
};
```

A module may also export an array of previewer objects as `default` (or named `previewer` / `previewers`).

## Security Model

- Previewer HTML is always rendered inside a sandboxed `<iframe>`:
  - `allowScripts: false` (default): `sandbox=""` with `CSP: default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`.
  - `allowScripts: true`: `sandbox="allow-scripts"` (**never** `allow-same-origin`) with `CSP: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`.
- Plugin code runs inside the local Pi Web server process (same trust level as global `pi` extensions), so only install plugins you trust.
