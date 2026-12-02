import fs from "fs";
import path from "path";
import { createRequire } from "module";
import { pathToFileURL } from "url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DOCX_PREVIEW_MAX_BYTES } from "@/lib/file-types";
import { importExternalModule } from "@/lib/dynamic-import.mjs";
import { frameAncestorsDirective } from "@/lib/frame-ancestors";

export const DEFAULT_PREVIEWER_MAX_BYTES = DOCX_PREVIEW_MAX_BYTES; // 10 MB
export const MAX_PREVIEWER_MAX_BYTES = 100 * 1024 * 1024; // 100 MB

export interface FilePreviewerRenderContext {
  filePath: string;
  fileName: string;
  ext: string;
  size: number;
}

export interface FilePreviewerRenderResult {
  html: string;
  label?: string;
}

export interface FilePreviewerPlugin {
  name: string;
  extensions: string[];
  label?: string;
  maxBytes?: number;
  allowScripts?: boolean;
  render(
    ctx: FilePreviewerRenderContext,
  ): Promise<string | FilePreviewerRenderResult> | string | FilePreviewerRenderResult;
}

export interface FilePreviewerPublicMeta {
  name: string;
  label: string;
  maxBytes: number;
  allowScripts: boolean;
}

export type FilePreviewerSource = "directory" | "package" | "builtin";

export interface FilePreviewerDescriptor extends FilePreviewerPublicMeta {
  extensions: string[];
  source: FilePreviewerSource;
  entryPath: string;
}

export interface FilePreviewerDiagnostic {
  entryPath: string;
  source: FilePreviewerSource;
  error: string;
}

export interface LoadedFilePreviewer extends FilePreviewerDescriptor {
  render: FilePreviewerPlugin["render"];
}

interface DiscoveredEntry {
  entryPath: string;
  source: FilePreviewerSource;
  mtimeMs: number;
}

interface CachedEntry {
  mtimeMs: number;
  previewers: LoadedFilePreviewer[];
  error?: string;
}

const VALID_EXTENSION_RE = /^[a-z0-9][a-z0-9.+-]{0,31}$/;
const ENTRY_EXTENSIONS = new Set([".mjs", ".js", ".cjs"]);
const DEFAULT_INDEX_FILES = ["index.mjs", "index.js", "index.cjs"];


// Keep cache on globalThis so Next.js dev HMR shares one registry state.
const CACHE_KEY = Symbol.for("pi-web:file-previewers-cache");
const globalStore = globalThis as Record<symbol, Map<string, CachedEntry> | undefined>;
function getEntryCache(): Map<string, CachedEntry> {
  if (!globalStore[CACHE_KEY]) {
    globalStore[CACHE_KEY] = new Map<string, CachedEntry>();
  }
  return globalStore[CACHE_KEY]!;
}

/**
 * 热插拔预览器目录：默认 `<agentDir>/web-previewers`（即 `~/.pi/agent/web-previewers`），
 * 可通过环境变量 `PI_WEB_PREVIEWERS_DIR` 覆盖。
 */
export function getPreviewersDir(): string {
  const configured = process.env.PI_WEB_PREVIEWERS_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.join(getAgentDir(), "web-previewers");
}

function getInstalledPackagesNodeModulesDir(): string {
  return path.join(getAgentDir(), "npm", "node_modules");
}

function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolvePackagePreviewerEntry(
  packageDir: string,
  requireManifestField: boolean,
): string | null {
  const pkgJsonPath = path.join(packageDir, "package.json");
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
        piWebPreviewer?: unknown;
        main?: unknown;
      };
      const field =
        typeof pkg.piWebPreviewer === "string"
          ? pkg.piWebPreviewer
          : typeof pkg.piWebPreviewer === "object"
              && pkg.piWebPreviewer !== null
              && typeof (pkg.piWebPreviewer as { entry?: unknown }).entry === "string"
            ? (pkg.piWebPreviewer as { entry: string }).entry
            : !requireManifestField && typeof pkg.main === "string"
              ? pkg.main
              : null;

      if (field) {
        const resolved = path.resolve(packageDir, field);
        if (!isPathInsideRoot(resolved, packageDir)) {
          return null;
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          return resolved;
        }
        return null;
      }
      if (requireManifestField) return null;
    } catch {
      return null;
    }
  } else if (requireManifestField) {
    return null;
  }

  for (const candidate of DEFAULT_INDEX_FILES) {
    const full = path.join(packageDir, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return full;
    }
  }
  return null;
}

function safeMtimeMs(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

function discoverDirectoryEntries(dir: string, source: "directory" | "builtin"): DiscoveredEntry[] {
  if (!fs.existsSync(dir)) return [];
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const entries: DiscoveredEntry[] = [];
  const sorted = dirents.slice().sort((a, b) => a.name.localeCompare(b.name));

  for (const dirent of sorted) {
    if (dirent.name.startsWith(".") || dirent.name === "node_modules") continue;
    const fullPath = path.join(dir, dirent.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }

    if (stat.isFile()) {
      const ext = path.extname(dirent.name).toLowerCase();
      if (!ENTRY_EXTENSIONS.has(ext) || dirent.name.includes(".test.")) continue;
      entries.push({ entryPath: fullPath, source, mtimeMs: stat.mtimeMs });
    } else if (stat.isDirectory()) {
      const entry = resolvePackagePreviewerEntry(fullPath, false);
      if (!entry) continue;
      const mtimeMs = safeMtimeMs(entry);
      if (mtimeMs !== null) {
        entries.push({ entryPath: entry, source, mtimeMs });
      }
    }
  }
  return entries;
}

function discoverPackageEntries(nodeModulesDir: string): DiscoveredEntry[] {
  if (!fs.existsSync(nodeModulesDir)) return [];
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const packageDirs: string[] = [];
  const sorted = dirents.slice().sort((a, b) => a.name.localeCompare(b.name));
  for (const dirent of sorted) {
    if (dirent.name.startsWith(".")) continue;
    const fullPath = path.join(nodeModulesDir, dirent.name);
    if (dirent.name.startsWith("@")) {
      let scoped: fs.Dirent[];
      try {
        scoped = fs.readdirSync(fullPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of scoped.slice().sort((a, b) => a.name.localeCompare(b.name))) {
        if (child.name.startsWith(".")) continue;
        packageDirs.push(path.join(fullPath, child.name));
      }
    } else {
      packageDirs.push(fullPath);
    }
  }

  const entries: DiscoveredEntry[] = [];
  for (const pkgDir of packageDirs) {
    const entry = resolvePackagePreviewerEntry(pkgDir, true);
    if (!entry) continue;
    const mtimeMs = safeMtimeMs(entry);
    if (mtimeMs !== null) {
      entries.push({ entryPath: entry, source: "package", mtimeMs });
    }
  }
  return entries;
}

function normalizeExtensions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().toLowerCase().replace(/^\.+/, "");
    if (!cleaned || !VALID_EXTENSION_RE.test(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

function normalizeMaxBytes(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_PREVIEWER_MAX_BYTES;
  }
  return Math.min(Math.floor(raw), MAX_PREVIEWER_MAX_BYTES);
}

function parsePluginExports(
  mod: Record<string, unknown>,
  entry: DiscoveredEntry,
): LoadedFilePreviewer[] {
  const rawCandidate = mod.default ?? mod.previewer ?? mod.previewers ?? mod;
  const list = Array.isArray(rawCandidate) ? rawCandidate : [rawCandidate];
  const parsed: LoadedFilePreviewer[] = [];

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const plugin = item as Partial<FilePreviewerPlugin>;
    const name = typeof plugin.name === "string" ? plugin.name.trim() : "";
    const extensions = normalizeExtensions(plugin.extensions);
    if (!name || extensions.length === 0 || typeof plugin.render !== "function") {
      continue;
    }
    const label =
      typeof plugin.label === "string" && plugin.label.trim()
        ? plugin.label.trim()
        : `${name} preview`;
    parsed.push({
      name,
      label,
      extensions,
      maxBytes: normalizeMaxBytes(plugin.maxBytes),
      allowScripts: plugin.allowScripts === true,
      source: entry.source,
      entryPath: entry.entryPath,
      render: plugin.render.bind(plugin),
    });
  }

  if (parsed.length === 0) {
    throw new Error("Module does not export a valid FilePreviewerPlugin ({ name, extensions, render })");
  }
  return parsed;
}

async function loadDiscoveredEntry(entry: DiscoveredEntry): Promise<CachedEntry> {
  const cache = getEntryCache();
  const cached = cache.get(entry.entryPath);
  if (cached && cached.mtimeMs === entry.mtimeMs) {
    return cached;
  }

  try {
    let mod: Record<string, unknown>;
    if (entry.entryPath.endsWith(".cjs")) {
      const localRequire = createRequire(entry.entryPath);
      const resolved = localRequire.resolve(entry.entryPath);
      delete localRequire.cache[resolved];
      const loaded = localRequire(resolved) as unknown;
      mod =
        loaded && typeof loaded === "object"
          ? { default: loaded, ...(loaded as Record<string, unknown>) }
          : { default: loaded };
    } else {
      const url = `${pathToFileURL(entry.entryPath).href}?v=${entry.mtimeMs}`;
      mod = await importExternalModule(url);
    }

    const previewers = parsePluginExports(mod, entry);
    const next: CachedEntry = { mtimeMs: entry.mtimeMs, previewers };
    cache.set(entry.entryPath, next);
    return next;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const next: CachedEntry = { mtimeMs: entry.mtimeMs, previewers: [], error: message };
    cache.set(entry.entryPath, next);
    return next;
  }
}

export async function listFilePreviewers(): Promise<{
  previewers: LoadedFilePreviewer[];
  diagnostics: FilePreviewerDiagnostic[];
  directory: string;
}> {
  const directory = getPreviewersDir();
  const dirEntries = discoverDirectoryEntries(directory, "directory");
  const pkgEntries = discoverPackageEntries(getInstalledPackagesNodeModulesDir());
  const builtinEntries =
    process.env.PI_WEB_DISABLE_BUILTIN_PREVIEWERS === "1"
      ? []
      : discoverDirectoryEntries(path.join(process.cwd(), "previewers"), "builtin");
  // 优先级：用户热插拔目录 > 已安装 npm 包 > 仓库内置预览器。
  const allEntries = [...dirEntries, ...pkgEntries, ...builtinEntries];

  const activePaths = new Set(allEntries.map((entry) => entry.entryPath));
  const cache = getEntryCache();
  for (const cachedPath of cache.keys()) {
    if (!activePaths.has(cachedPath)) {
      cache.delete(cachedPath);
    }
  }

  const previewers: LoadedFilePreviewer[] = [];
  const diagnostics: FilePreviewerDiagnostic[] = [];
  const claimedExtensions = new Set<string>();

  for (const entry of allEntries) {
    const loaded = await loadDiscoveredEntry(entry);
    if (loaded.error) {
      diagnostics.push({
        entryPath: entry.entryPath,
        source: entry.source,
        error: loaded.error,
      });
      continue;
    }
    for (const plugin of loaded.previewers) {
      const unclaimed = plugin.extensions.filter((ext) => !claimedExtensions.has(ext));
      if (unclaimed.length === 0) continue;
      for (const ext of unclaimed) claimedExtensions.add(ext);
      previewers.push({ ...plugin, extensions: unclaimed });
    }
  }

  return { previewers, diagnostics, directory };
}

function candidateExtensions(filePath: string): string[] {
  const base = (filePath.replace(/\\/g, "/").split("/").pop() ?? "").toLowerCase();
  const candidates: string[] = [];
  let idx = base.indexOf(".");
  while (idx > 0 && idx < base.length - 1) {
    const ext = base.slice(idx + 1);
    if (VALID_EXTENSION_RE.test(ext)) {
      candidates.push(ext);
    }
    idx = base.indexOf(".", idx + 1);
  }
  return candidates;
}

export async function findFilePreviewer(filePath: string): Promise<LoadedFilePreviewer | null> {
  const candidates = candidateExtensions(filePath);
  if (candidates.length === 0) return null;
  const { previewers } = await listFilePreviewers();
  for (const ext of candidates) {
    const match = previewers.find((plugin) => plugin.extensions.includes(ext));
    if (match) return match;
  }
  return null;
}

export function toPublicPreviewerMeta(plugin: FilePreviewerPublicMeta): FilePreviewerPublicMeta {
  return {
    name: plugin.name,
    label: plugin.label,
    maxBytes: plugin.maxBytes,
    allowScripts: plugin.allowScripts,
  };
}

export function buildPreviewerHeaders(allowScripts: boolean): Record<string, string> {
  const frameAncestors = frameAncestorsDirective();
  const csp = allowScripts
    ? `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; ${frameAncestors}`
    : `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestors}`;

  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-cache",
    "Content-Security-Policy": csp,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

export function clearFilePreviewerCache(): void {
  getEntryCache().clear();
}
