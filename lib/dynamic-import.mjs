/**
 * Native ESM dynamic import wrapper.
 * Kept in a `.mjs` module so `jiti` (tests) delegates to Node's native ESM loader
 * instead of stripping `?v=<mtime>` cache-busting query strings, while
 * `webpackIgnore` / `turbopackIgnore` keep Next.js from statically bundling
 * runtime plugin paths.
 *
 * @param {string} url
 * @returns {Promise<Record<string, unknown>>}
 */
export function importExternalModule(url) {
  return import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url);
}
