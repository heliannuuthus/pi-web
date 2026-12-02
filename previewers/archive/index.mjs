import { execFile } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_ENTRIES = 5000;
const EXEC_TIMEOUT_MS = 10_000;
const EXEC_MAX_BUFFER = 16 * 1024 * 1024;
const GZIP_PREVIEW_MAX_BYTES = 64 * 1024;

const ZIP_EXTS = new Set(["zip", "jar", "war", "whl", "apk", "ipa", "epub"]);

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatZipTimestamp(raw) {
  const m = /^(\d{4})(\d{2})(\d{2})\.(\d{2})(\d{2})(\d{2})$/.exec(raw);
  if (!m) return raw;
  return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`;
}

function normalizeEntryPath(rawPath) {
  return rawPath.replace(/^\.\//, "").replace(/^\/+/, "");
}

function parseZipinfoOutput(stdout) {
  const entries = [];
  let totalEntries = 0;
  let totalUncompressed = 0;
  let totalCompressed = 0;

  for (const line of stdout.split(/\r?\n/)) {
    // Example:
    // -rw-r--r--  3.0 unx        8 tx        8 stor 20261202.111537 sub/data.json
    const match = /^([dl\-?][rwxstST\-]{9})\s+\S+\s+\S+\s+(\d+)\s+\S+\s+(\d+)\s+\S+\s+(\d{8}\.\d{6})\s+(.+)$/.exec(line);
    if (!match) continue;
    const [, perms, uncompStr, compStr, ts, rawName] = match;
    const path = normalizeEntryPath(rawName);
    if (!path || path === ".") continue;
    const isDir = perms.startsWith("d") || path.endsWith("/");
    const isLink = perms.startsWith("l");
    const size = Number(uncompStr) || 0;
    const compressedSize = Number(compStr) || 0;
    totalEntries++;
    if (!isDir) {
      totalUncompressed += size;
      totalCompressed += compressedSize;
    }
    if (entries.length < MAX_ENTRIES) {
      entries.push({
        path: isDir ? path.replace(/\/+$/, "") + "/" : path,
        isDir,
        isLink,
        size,
        compressedSize,
        perms,
        modified: formatZipTimestamp(ts),
        linkTarget: "",
      });
    }
  }
  return { entries, totalEntries, totalUncompressed, totalCompressed, hasCompressed: true };
}

function parseTarOutput(stdout) {
  const entries = [];
  let totalEntries = 0;
  let totalUncompressed = 0;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // bsdtar -tvf:
    // -rw-r--r--  0 user group     12 Dec  2 11:15 ./readme.txt
    // GNU tar -tvf:
    // -rw-r--r-- user/group        12 2026-12-02 11:15 ./readme.txt
    let match =
      /^([dlcbps\-?][rwxstST\-@+.]{9,11})\s+\d+\s+\S+\s+\S+\s+(\d+)\s+([A-Z][a-z]{2}\s+\d+\s+[\d:]+)\s+(.+)$/.exec(line);
    if (!match) {
      match =
        /^([dlcbps\-?][rwxstST\-@+.]{9,11})\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)\s+(.+)$/.exec(line);
    }
    if (!match) continue;
    const [, perms, sizeStr, modified, rawRest] = match;
    let rawName = rawRest;
    let linkTarget = "";
    const isLink = perms.startsWith("l");
    if (isLink) {
      const arrowIdx = rawRest.indexOf(" -> ");
      if (arrowIdx !== -1) {
        rawName = rawRest.slice(0, arrowIdx);
        linkTarget = rawRest.slice(arrowIdx + 4);
      }
    }
    const path = normalizeEntryPath(rawName);
    if (!path || path === "." || path === "./") continue;
    const isDir = perms.startsWith("d") || path.endsWith("/");
    const size = Number(sizeStr) || 0;
    totalEntries++;
    if (!isDir) totalUncompressed += size;
    if (entries.length < MAX_ENTRIES) {
      entries.push({
        path: isDir ? path.replace(/\/+$/, "") + "/" : path,
        isDir,
        isLink,
        size,
        compressedSize: null,
        perms: perms.slice(0, 10),
        modified,
        linkTarget,
      });
    }
  }
  return { entries, totalEntries, totalUncompressed, totalCompressed: null, hasCompressed: false };
}

async function listArchiveEntries(filePath, fileName) {
  const lower = fileName.toLowerCase();
  const lastExt = lower.split(".").pop() ?? "";

  if (ZIP_EXTS.has(lastExt)) {
    try {
      const { stdout } = await execFileAsync("zipinfo", ["-l", "-T", filePath], {
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: EXEC_MAX_BUFFER,
        encoding: "utf8",
      });
      return parseZipinfoOutput(stdout);
    } catch (err) {
      // Empty zip returns exit code 1 or 2 with "Empty zipfile" in stderr/stdout
      const combined = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}`;
      if (/Empty zipfile/i.test(combined)) {
        return { entries: [], totalEntries: 0, totalUncompressed: 0, totalCompressed: 0, hasCompressed: true };
      }
      // Fall through to bsdtar
    }
  }

  const { stdout } = await execFileAsync("tar", ["-tvf", filePath], {
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BUFFER,
    encoding: "utf8",
  });
  return parseTarOutput(stdout);
}

async function readGzipPrefix(filePath) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let truncated = false;
    let settled = false;

    const src = fs.createReadStream(filePath);
    const gunzip = zlib.createGunzip();

    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({ buffer: Buffer.concat(chunks), truncated });
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      src.destroy();
      gunzip.destroy();
      reject(err);
    };

    src.on("error", fail);
    gunzip.on("error", (err) => {
      if (truncated) {
        finish();
        return;
      }
      fail(err);
    });
    gunzip.on("data", (chunk) => {
      if (total + chunk.length > GZIP_PREVIEW_MAX_BYTES) {
        const remain = GZIP_PREVIEW_MAX_BYTES - total;
        if (remain > 0) chunks.push(chunk.subarray(0, remain));
        total = GZIP_PREVIEW_MAX_BYTES;
        truncated = true;
        src.destroy();
        gunzip.destroy();
        finish();
        return;
      }
      chunks.push(chunk);
      total += chunk.length;
    });
    gunzip.on("end", finish);

    src.pipe(gunzip);
  });
}

function isBinaryBuffer(buf) {
  const sample = buf.subarray(0, 8192);
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  return false;
}

const SHARED_STYLES = `
  :root {
    --bg: #ffffff;
    --bg-panel: #f6f8fa;
    --bg-head: #f0f2f5;
    --bg-hover: #eef4ff;
    --border: #d8dee4;
    --text: #1f2328;
    --text-dim: #656d76;
    --accent: #0969da;
    --badge-bg: #eaeef2;
    --warn-bg: #fff8c5;
    --warn-text: #7d4e00;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111317;
      --bg-panel: #161920;
      --bg-head: #1c2029;
      --bg-hover: #1e293b;
      --border: #2a303c;
      --text: #e6edf3;
      --text-dim: #8b949e;
      --accent: #58a6ff;
      --badge-bg: #232833;
      --warn-bg: #332701;
      --warn-text: #facc15;
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg);
    color: var(--text);
    font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", sans-serif;
  }
  .app { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding: 7px 12px;
    background: var(--bg-panel);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .search-input {
    width: 240px;
    max-width: 50vw;
    padding: 4px 8px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font-size: 12px;
    outline: none;
  }
  .search-input:focus { border-color: var(--accent); }
  .seg {
    display: inline-flex;
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
  }
  .seg button, .btn {
    padding: 3px 9px;
    border: 0;
    background: var(--bg);
    color: var(--text-dim);
    font-size: 12px;
    cursor: pointer;
  }
  .btn {
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .seg button + button { border-left: 1px solid var(--border); }
  .seg button.active { background: var(--accent); color: #fff; font-weight: 600; }
  .btn:hover, .seg button:not(.active):hover { background: var(--bg-head); color: var(--text); }
  .stats {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 12px;
    color: var(--text-dim);
    white-space: nowrap;
  }
  .banner {
    padding: 5px 12px;
    font-size: 12px;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .body-wrap { flex: 1; min-height: 0; overflow: auto; }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--bg-head);
    color: var(--text-dim);
    font-weight: 600;
    font-size: 11px;
    text-align: left;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
    user-select: none;
    cursor: pointer;
    white-space: nowrap;
  }
  thead th.num { text-align: right; }
  tbody tr { border-bottom: 1px solid var(--border); }
  tbody tr:hover { background: var(--bg-hover); }
  td {
    padding: 5px 10px;
    vertical-align: middle;
    white-space: nowrap;
  }
  td.path-cell {
    white-space: normal;
    word-break: break-all;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
  }
  td.num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    color: var(--text-dim);
  }
  td.dim { color: var(--text-dim); font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .link-target { color: var(--accent); margin-left: 6px; }
  .tree-root { padding: 8px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12.5px; }
  .tree-dir-row, .tree-file-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 3px 6px;
    border-radius: 5px;
  }
  .tree-dir-row { cursor: pointer; user-select: none; font-weight: 600; }
  .tree-dir-row:hover, .tree-file-row:hover { background: var(--bg-hover); }
  .tree-children { padding-left: 18px; border-left: 1px dashed var(--border); margin-left: 9px; }
  .tree-dir.collapsed > .tree-children { display: none; }
  .caret { display: inline-block; width: 12px; text-align: center; color: var(--text-dim); font-size: 10px; }
  .tree-name { word-break: break-all; }
  .tree-meta { margin-left: auto; color: var(--text-dim); font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .badge {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--badge-bg);
    color: var(--text-dim);
    font-size: 11px;
    font-weight: 500;
  }
  .empty {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-dim);
    padding: 24px;
  }
  pre.gz-text {
    margin: 0;
    padding: 12px 16px;
    font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    white-space: pre-wrap;
    word-break: break-word;
  }
`;

function renderGzipHtml(fileName, compressedSize, { buffer, truncated }) {
  const binary = isBinaryBuffer(buffer);
  const banner = truncated
    ? `<div class="banner">仅解压并展示前 ${formatBytes(GZIP_PREVIEW_MAX_BYTES)} 内容（原压缩包 ${formatBytes(compressedSize)}）。</div>`
    : "";
  const body = binary
    ? `<div class="empty">解压后内容为二进制数据（已读取前 ${formatBytes(buffer.length)}，压缩包大小 ${formatBytes(compressedSize)}），请点击右上角下载查看。</div>`
    : `<pre class="gz-text">${escapeHtml(buffer.toString("utf8"))}</pre>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(fileName)}</title>
<style>${SHARED_STYLES}</style>
</head>
<body>
<div class="app">
  <div class="toolbar">
    <strong>${escapeHtml(fileName)}</strong>
    <span class="stats">
      <span>gzip 单文件</span>
      <span>压缩后 ${formatBytes(compressedSize)}</span>
      <span>已解压 ${formatBytes(buffer.length)}${truncated ? "+" : ""}</span>
    </span>
  </div>
  ${banner}
  <div class="body-wrap">${body}</div>
</div>
</body>
</html>`;
}

function renderArchiveHtml(fileName, archiveSize, listing) {
  const fileCount = listing.entries.filter((e) => !e.isDir).length;
  const dirCount = listing.entries.filter((e) => e.isDir).length;
  const ratio =
    listing.totalUncompressed > 0 && archiveSize > 0
      ? Math.max(0, Math.round((1 - archiveSize / listing.totalUncompressed) * 100))
      : null;

  const truncated = listing.totalEntries > listing.entries.length;
  const banner = truncated
    ? `<div class="banner">压缩包共包含 ${listing.totalEntries} 项，为保证流畅仅展示前 ${listing.entries.length} 项。</div>`
    : "";

  // Serialize entries safely for client-side tree/list/sort/filter inside sandbox="allow-scripts".
  const safeJson = JSON.stringify(listing.entries).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(fileName)}</title>
<style>${SHARED_STYLES}</style>
</head>
<body>
<div class="app">
  <div class="toolbar">
    <input id="filter" class="search-input" type="search" placeholder="筛选文件或目录路径..." autocomplete="off" />
    <div class="seg" role="tablist">
      <button id="mode-tree" type="button" class="active">目录树</button>
      <button id="mode-list" type="button">列表</button>
    </div>
    <button id="toggle-all" type="button" class="btn">全部折叠</button>
    <span id="stats" class="stats">
      <span>${fileCount} 个文件${dirCount > 0 ? ` · ${dirCount} 个目录` : ""}</span>
      <span>原始 ${formatBytes(listing.totalUncompressed)}</span>
      <span>压缩 ${formatBytes(archiveSize)}${ratio !== null ? ` (省 ${ratio}%)` : ""}</span>
    </span>
  </div>
  ${banner}
  <div id="view" class="body-wrap"></div>
</div>
<script>
(function () {
  var entries = ${safeJson};
  var hasCompressed = ${listing.hasCompressed ? "true" : "false"};
  var viewEl = document.getElementById("view");
  var filterEl = document.getElementById("filter");
  var modeTreeBtn = document.getElementById("mode-tree");
  var modeListBtn = document.getElementById("mode-list");
  var toggleAllBtn = document.getElementById("toggle-all");
  var mode = "tree";
  var sortKey = "path";
  var sortAsc = true;
  var allCollapsed = false;

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function fmtBytes(b) {
    if (b === null || b === undefined || isNaN(b)) return "—";
    if (b < 1024) return b + " B";
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
    if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + " MB";
    return (b / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function iconFor(entry) {
    if (entry.isDir) return "📁";
    if (entry.isLink) return "🔗";
    var ext = (entry.path.split(".").pop() || "").toLowerCase();
    if (["png","jpg","jpeg","gif","webp","svg","ico"].indexOf(ext) !== -1) return "🖼️";
    if (["zip","tar","gz","tgz","bz2","xz","7z","rar"].indexOf(ext) !== -1) return "📦";
    if (["json","yaml","yml","toml","xml","ini","env"].indexOf(ext) !== -1) return "⚙️";
    if (["md","txt","pdf","doc","docx","xlsx","csv"].indexOf(ext) !== -1) return "📄";
    return "📃";
  }

  function filteredEntries() {
    var q = (filterEl.value || "").trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(function (e) {
      return e.path.toLowerCase().indexOf(q) !== -1;
    });
  }

  function buildTree(list) {
    var root = { name: "", dirs: {}, files: [], fileCount: 0, totalSize: 0 };
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      var clean = e.path.replace(/\\/+$/, "");
      if (!clean) continue;
      var parts = clean.split("/");
      var node = root;
      if (e.isDir) {
        for (var d = 0; d < parts.length; d++) {
          var seg = parts[d];
          if (!node.dirs[seg]) node.dirs[seg] = { name: seg, dirs: {}, files: [], fileCount: 0, totalSize: 0 };
          node = node.dirs[seg];
        }
      } else {
        for (var p = 0; p < parts.length - 1; p++) {
          var dirName = parts[p];
          if (!node.dirs[dirName]) node.dirs[dirName] = { name: dirName, dirs: {}, files: [], fileCount: 0, totalSize: 0 };
          node = node.dirs[dirName];
        }
        node.files.push({ name: parts[parts.length - 1], entry: e });
      }
    }
    function rollup(n) {
      var count = n.files.length;
      var size = 0;
      for (var f = 0; f < n.files.length; f++) size += n.files[f].entry.size || 0;
      var keys = Object.keys(n.dirs);
      for (var k = 0; k < keys.length; k++) {
        var child = rollup(n.dirs[keys[k]]);
        count += child.fileCount;
        size += child.totalSize;
      }
      n.fileCount = count;
      n.totalSize = size;
      return n;
    }
    return rollup(root);
  }

  function renderTreeNode(node) {
    var html = "";
    var dirKeys = Object.keys(node.dirs).sort(function (a, b) { return a.localeCompare(b); });
    for (var i = 0; i < dirKeys.length; i++) {
      var d = node.dirs[dirKeys[i]];
      html += '<div class="tree-dir' + (allCollapsed ? ' collapsed' : '') + '">'
        + '<div class="tree-dir-row">'
        + '<span class="caret">' + (allCollapsed ? '▸' : '▾') + '</span>'
        + '<span>📁</span>'
        + '<span class="tree-name">' + esc(d.name) + '/</span>'
        + '<span class="badge">' + d.fileCount + '</span>'
        + '<span class="tree-meta">' + fmtBytes(d.totalSize) + '</span>'
        + '</div>'
        + '<div class="tree-children">' + renderTreeNode(d) + '</div>'
        + '</div>';
    }
    var files = node.files.slice().sort(function (a, b) { return a.name.localeCompare(b.name); });
    for (var f = 0; f < files.length; f++) {
      var item = files[f];
      var e = item.entry;
      var linkHtml = e.linkTarget ? '<span class="link-target">→ ' + esc(e.linkTarget) + '</span>' : "";
      html += '<div class="tree-file-row">'
        + '<span class="caret"></span>'
        + '<span>' + iconFor(e) + '</span>'
        + '<span class="tree-name">' + esc(item.name) + linkHtml + '</span>'
        + '<span class="tree-meta">' + fmtBytes(e.size) + (e.modified ? ' · ' + esc(e.modified) : '') + '</span>'
        + '</div>';
    }
    return html;
  }

  function renderList(list) {
    var sorted = list.slice().sort(function (a, b) {
      var cmp = 0;
      if (sortKey === "size") cmp = (a.size || 0) - (b.size || 0);
      else if (sortKey === "compressed") cmp = (a.compressedSize || 0) - (b.compressedSize || 0);
      else if (sortKey === "modified") cmp = String(a.modified || "").localeCompare(String(b.modified || ""));
      else cmp = a.path.localeCompare(b.path);
      return sortAsc ? cmp : -cmp;
    });
    function arrow(key) { return sortKey === key ? (sortAsc ? " ▲" : " ▼") : ""; }
    var rows = "";
    for (var i = 0; i < sorted.length; i++) {
      var e = sorted[i];
      var linkHtml = e.linkTarget ? '<span class="link-target">→ ' + esc(e.linkTarget) + '</span>' : "";
      rows += '<tr>'
        + '<td class="path-cell">' + iconFor(e) + ' ' + esc(e.path) + linkHtml + '</td>'
        + '<td class="num">' + (e.isDir ? "—" : fmtBytes(e.size)) + '</td>'
        + (hasCompressed ? '<td class="num">' + (e.isDir ? "—" : fmtBytes(e.compressedSize)) + '</td>' : '')
        + '<td class="dim">' + esc(e.perms || "") + '</td>'
        + '<td class="dim">' + esc(e.modified || "") + '</td>'
        + '</tr>';
    }
    return '<table><thead><tr>'
      + '<th data-sort="path">路径' + arrow("path") + '</th>'
      + '<th class="num" data-sort="size">大小' + arrow("size") + '</th>'
      + (hasCompressed ? '<th class="num" data-sort="compressed">压缩后' + arrow("compressed") + '</th>' : '')
      + '<th>权限</th>'
      + '<th data-sort="modified">修改时间' + arrow("modified") + '</th>'
      + '</tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function render() {
    var list = filteredEntries();
    toggleAllBtn.style.display = mode === "tree" ? "" : "none";
    if (list.length === 0) {
      viewEl.innerHTML = '<div class="empty">' + (entries.length === 0 ? '压缩包为空' : '没有匹配的路径') + '</div>';
      return;
    }
    if (mode === "tree") {
      var tree = buildTree(list);
      viewEl.innerHTML = '<div class="tree-root">' + renderTreeNode(tree) + '</div>';
    } else {
      viewEl.innerHTML = renderList(list);
    }
  }

  viewEl.addEventListener("click", function (ev) {
    var dirRow = ev.target.closest(".tree-dir-row");
    if (dirRow) {
      var dir = dirRow.parentElement;
      dir.classList.toggle("collapsed");
      var caret = dirRow.querySelector(".caret");
      if (caret) caret.textContent = dir.classList.contains("collapsed") ? "▸" : "▾";
      return;
    }
    var th = ev.target.closest("th[data-sort]");
    if (th) {
      var key = th.getAttribute("data-sort");
      if (sortKey === key) sortAsc = !sortAsc;
      else { sortKey = key; sortAsc = key === "path"; }
      render();
    }
  });

  modeTreeBtn.addEventListener("click", function () {
    mode = "tree";
    modeTreeBtn.classList.add("active");
    modeListBtn.classList.remove("active");
    render();
  });

  modeListBtn.addEventListener("click", function () {
    mode = "list";
    modeListBtn.classList.add("active");
    modeTreeBtn.classList.remove("active");
    render();
  });

  toggleAllBtn.addEventListener("click", function () {
    allCollapsed = !allCollapsed;
    toggleAllBtn.textContent = allCollapsed ? "全部展开" : "全部折叠";
    render();
  });

  filterEl.addEventListener("input", render);
  render();
})();
</script>
</body>
</html>`;
}

const archivePreviewer = {
  name: "archive",
  label: "archive preview",
  extensions: [
    "zip",
    "jar",
    "war",
    "whl",
    "apk",
    "ipa",
    "epub",
    "tar",
    "tar.gz",
    "tgz",
    "tar.bz2",
    "tbz2",
    "tar.xz",
    "txz",
    "tar.zst",
    "tzst",
    "7z",
    "gz",
  ],
  maxBytes: 100 * 1024 * 1024,
  allowScripts: true,
  async render({ filePath, fileName, size }) {
    const lower = fileName.toLowerCase();
    // Standalone .gz (not .tar.gz): stream-decompress first 64KB safely.
    if (lower.endsWith(".gz") && !lower.endsWith(".tar.gz")) {
      const preview = await readGzipPrefix(filePath);
      return {
        html: renderGzipHtml(fileName, size, preview),
        label: "gzip preview",
      };
    }

    const listing = await listArchiveEntries(filePath, fileName);
    return {
      html: renderArchiveHtml(fileName, size, listing),
      label: "archive preview",
    };
  },
};

export default archivePreviewer;
