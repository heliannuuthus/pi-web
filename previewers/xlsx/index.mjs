import ExcelJS from "exceljs";

const MAX_RENDER_ROWS = 2000;
const MAX_RENDER_COLS = 100;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function columnLetters(index) {
  let n = index;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function formatDate(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const y = date.getUTCFullYear();
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const hh = date.getUTCHours();
  const mm = date.getUTCMinutes();
  const ss = date.getUTCSeconds();
  if (hh === 0 && mm === 0 && ss === 0) return `${y}-${m}-${d}`;
  return `${y}-${m}-${d} ${pad(hh)}:${pad(mm)}:${pad(ss)}`;
}

function parseCellRef(ref) {
  const match = /^([A-Z]+)(\d+)$/i.exec(ref);
  if (!match) return null;
  let col = 0;
  for (const ch of match[1].toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { row: Number(match[2]), col };
}

function buildMergeMaps(worksheet) {
  const spans = new Map();
  const covered = new Set();
  const merges = worksheet.model?.merges ?? [];
  for (const range of merges) {
    const [startRef, endRef] = String(range).split(":");
    const start = parseCellRef(startRef);
    const end = parseCellRef(endRef);
    if (!start || !end) continue;
    const rowSpan = Math.max(1, end.row - start.row + 1);
    const colSpan = Math.max(1, end.col - start.col + 1);
    spans.set(`${start.row}:${start.col}`, { rowSpan, colSpan });
    for (let r = start.row; r <= end.row; r++) {
      for (let c = start.col; c <= end.col; c++) {
        if (r === start.row && c === start.col) continue;
        covered.add(`${r}:${c}`);
      }
    }
  }
  return { spans, covered };
}

function isSafeHref(href) {
  if (typeof href !== "string") return false;
  try {
    const parsed = new URL(href);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

function extractCellDisplay(cell) {
  const raw = cell?.value;
  if (raw === null || raw === undefined) {
    return { text: "", kind: "empty", title: "", href: null };
  }
  if (raw instanceof Date) {
    return { text: formatDate(raw), kind: "date", title: "", href: null };
  }
  if (typeof raw === "number") {
    return { text: String(raw), kind: "number", title: "", href: null };
  }
  if (typeof raw === "boolean") {
    return { text: raw ? "TRUE" : "FALSE", kind: "boolean", title: "", href: null };
  }
  if (typeof raw === "string") {
    return { text: raw, kind: "string", title: "", href: null };
  }
  if (typeof raw === "object") {
    if ("richText" in raw && Array.isArray(raw.richText)) {
      const text = raw.richText.map((part) => part?.text ?? "").join("");
      return { text, kind: "string", title: "", href: null };
    }
    if ("hyperlink" in raw) {
      const text = typeof raw.text === "string" ? raw.text : String(raw.hyperlink ?? "");
      const href = isSafeHref(raw.hyperlink) ? raw.hyperlink : null;
      return { text, kind: "link", title: href ?? "", href };
    }
    if ("error" in raw) {
      return { text: String(raw.error), kind: "error", title: "", href: null };
    }
    if ("formula" in raw || "sharedFormula" in raw) {
      const formula = raw.formula ? `=${raw.formula}` : "";
      const res = raw.result;
      if (res === null || res === undefined) {
        return { text: formula, kind: "formula", title: formula, href: null };
      }
      if (res instanceof Date) {
        return { text: formatDate(res), kind: "date", title: formula, href: null };
      }
      if (typeof res === "object" && "error" in res) {
        return { text: String(res.error), kind: "error", title: formula, href: null };
      }
      const kind = typeof res === "number" ? "number" : typeof res === "boolean" ? "boolean" : "string";
      return { text: String(res), kind, title: formula, href: null };
    }
  }
  return { text: String(raw), kind: "string", title: "", href: null };
}

function renderSheetPanel(worksheet, index) {
  const totalRows = worksheet.actualRowCount > 0 ? worksheet.rowCount : 0;
  const totalCols = worksheet.actualColumnCount > 0 ? worksheet.columnCount : 0;
  const rowLimit = Math.min(totalRows, MAX_RENDER_ROWS);
  const colLimit = Math.min(totalCols, MAX_RENDER_COLS);
  const truncatedRows = totalRows > rowLimit;
  const truncatedCols = totalCols > colLimit;

  if (rowLimit === 0 || colLimit === 0) {
    return {
      name: worksheet.name,
      totalRows,
      totalCols,
      panelHtml: `<section class="sheet-panel${index === 0 ? " active" : ""}" data-sheet="${index}">
        <div class="empty-sheet">此工作表为空</div>
      </section>`,
    };
  }

  const { spans, covered } = buildMergeMaps(worksheet);

  let thead = "<thead><tr><th class=\"corner\"></th>";
  for (let c = 1; c <= colLimit; c++) {
    thead += `<th class="col-head">${columnLetters(c)}</th>`;
  }
  thead += "</tr></thead>";

  const rowsHtml = [];
  for (let r = 1; r <= rowLimit; r++) {
    const row = worksheet.getRow(r);
    const cells = [`<th class="row-head">${r}</th>`];
    for (let c = 1; c <= colLimit; c++) {
      const key = `${r}:${c}`;
      if (covered.has(key)) continue;
      const span = spans.get(key);
      const cell = row.getCell(c);
      const display = extractCellDisplay(cell);
      const attrs = [];
      if (span) {
        const clampedRowSpan = Math.min(span.rowSpan, rowLimit - r + 1);
        const clampedColSpan = Math.min(span.colSpan, colLimit - c + 1);
        if (clampedRowSpan > 1) attrs.push(`rowspan="${clampedRowSpan}"`);
        if (clampedColSpan > 1) attrs.push(`colspan="${clampedColSpan}"`);
      }
      const classes = ["cell", `kind-${display.kind}`];
      if (r === 1) classes.push("first-row");
      attrs.push(`class="${classes.join(" ")}"`);
      const tooltip = display.title || (display.text.length > 40 ? display.text : "");
      if (tooltip) attrs.push(`title="${escapeHtml(tooltip)}"`);

      const inner = display.href
        ? `<a href="${escapeHtml(display.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(display.text)}</a>`
        : escapeHtml(display.text);
      cells.push(`<td ${attrs.join(" ")}>${inner}</td>`);
    }
    rowsHtml.push(`<tr>${cells.join("")}</tr>`);
  }

  const truncationBanner =
    truncatedRows || truncatedCols
      ? `<div class="truncation-banner">为保证渲染流畅，当前仅展示前 ${rowLimit} / ${totalRows} 行、${colLimit} / ${totalCols} 列。</div>`
      : "";

  const panelHtml = `<section class="sheet-panel${index === 0 ? " active" : ""}" data-sheet="${index}" data-rows="${totalRows}" data-cols="${totalCols}">
    ${truncationBanner}
    <div class="table-wrap">
      <table>${thead}<tbody>${rowsHtml.join("")}</tbody></table>
    </div>
  </section>`;

  return { name: worksheet.name, totalRows, totalCols, panelHtml };
}

function buildHtml(fileName, sheets) {
  const tabsHtml = sheets
    .map(
      (sheet, idx) =>
        `<button type="button" class="sheet-tab${idx === 0 ? " active" : ""}" data-sheet="${idx}" title="${escapeHtml(sheet.name)} (${sheet.totalRows}×${sheet.totalCols})">${escapeHtml(sheet.name)}<span class="tab-dim">${sheet.totalRows}×${sheet.totalCols}</span></button>`,
    )
    .join("");

  const panelsHtml = sheets.map((sheet) => sheet.panelHtml).join("");
  const firstMeta = sheets[0] ? `${sheets[0].totalRows} 行 × ${sheets[0].totalCols} 列` : "0 个工作表";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(fileName)}</title>
<style>
  :root {
    --bg: #ffffff;
    --bg-panel: #f6f8fa;
    --bg-head: #f0f2f5;
    --bg-hover: #eef4ff;
    --bg-match: #fef08a;
    --border: #d8dee4;
    --text: #1f2328;
    --text-dim: #656d76;
    --accent: #0969da;
    --danger: #cf222e;
    --warn-bg: #fff8c5;
    --warn-text: #7d4e00;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111317;
      --bg-panel: #161920;
      --bg-head: #1c2029;
      --bg-hover: #1e293b;
      --bg-match: #6b5200;
      --border: #2a303c;
      --text: #e6edf3;
      --text-dim: #8b949e;
      --accent: #58a6ff;
      --danger: #f87171;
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
  .app {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 12px;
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
  .meta {
    margin-left: auto;
    font-size: 12px;
    color: var(--text-dim);
    white-space: nowrap;
  }
  .sheets {
    flex: 1;
    min-height: 0;
    position: relative;
  }
  .sheet-panel {
    display: none;
    flex-direction: column;
    height: 100%;
  }
  .sheet-panel.active { display: flex; }
  .truncation-banner {
    padding: 5px 12px;
    font-size: 12px;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .table-wrap {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  table {
    border-collapse: separate;
    border-spacing: 0;
    width: max-content;
    min-width: 100%;
  }
  th, td {
    border-right: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    padding: 4px 10px;
    vertical-align: top;
    max-width: 420px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--bg-head);
    color: var(--text-dim);
    font-weight: 600;
    font-size: 11px;
    text-align: center;
    user-select: none;
  }
  th.corner {
    left: 0;
    z-index: 3;
    width: 44px;
    min-width: 44px;
  }
  th.row-head {
    position: sticky;
    left: 0;
    z-index: 1;
    background: var(--bg-head);
    color: var(--text-dim);
    font-weight: 500;
    font-size: 11px;
    text-align: right;
    font-variant-numeric: tabular-nums;
    width: 44px;
    min-width: 44px;
    user-select: none;
  }
  tbody tr:hover td { background: var(--bg-hover); }
  td.first-row { font-weight: 600; }
  td.kind-number {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  td.kind-boolean { text-align: center; color: var(--accent); }
  td.kind-date { font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.kind-error { color: var(--danger); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  td.kind-link a { color: var(--accent); text-decoration: underline; }
  tbody tr.row-hidden { display: none; }
  td.cell-match { background: var(--bg-match) !important; }
  .empty-sheet {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-dim);
  }
  .tab-bar {
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 4px 8px;
    background: var(--bg-panel);
    border-top: 1px solid var(--border);
    overflow-x: auto;
    flex-shrink: 0;
  }
  .sheet-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--text-dim);
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .sheet-tab:hover { background: var(--bg-head); color: var(--text); }
  .sheet-tab.active {
    background: var(--bg);
    color: var(--text);
    border-color: var(--border);
    font-weight: 600;
  }
  .tab-dim {
    font-size: 11px;
    color: var(--text-dim);
    font-variant-numeric: tabular-nums;
  }
</style>
</head>
<body>
<div class="app">
  <div class="toolbar">
    <input id="filter" class="search-input" type="search" placeholder="筛选当前工作表..." autocomplete="off" />
    <span id="match-count" class="meta">${escapeHtml(firstMeta)}</span>
  </div>
  <div class="sheets">${panelsHtml}</div>
  <div class="tab-bar">${tabsHtml}</div>
</div>
<script>
(function () {
  var tabs = Array.prototype.slice.call(document.querySelectorAll(".sheet-tab"));
  var panels = Array.prototype.slice.call(document.querySelectorAll(".sheet-panel"));
  var filterInput = document.getElementById("filter");
  var metaEl = document.getElementById("match-count");
  var activeIdx = 0;

  function applyFilter() {
    var panel = panels[activeIdx];
    if (!panel) return;
    var query = (filterInput.value || "").trim().toLowerCase();
    var rows = panel.querySelectorAll("tbody tr");
    var totalRows = panel.getAttribute("data-rows") || String(rows.length);
    var totalCols = panel.getAttribute("data-cols") || "0";
    if (!query) {
      for (var i = 0; i < rows.length; i++) {
        rows[i].classList.remove("row-hidden");
        var cells = rows[i].querySelectorAll("td.cell-match");
        for (var j = 0; j < cells.length; j++) cells[j].classList.remove("cell-match");
      }
      metaEl.textContent = totalRows + " 行 × " + totalCols + " 列";
      return;
    }
    var matchedRows = 0;
    for (var r = 0; r < rows.length; r++) {
      var tds = rows[r].querySelectorAll("td");
      var hit = false;
      for (var c = 0; c < tds.length; c++) {
        var text = (tds[c].textContent || "").toLowerCase();
        if (text.indexOf(query) !== -1) {
          tds[c].classList.add("cell-match");
          hit = true;
        } else {
          tds[c].classList.remove("cell-match");
        }
      }
      if (hit) {
        rows[r].classList.remove("row-hidden");
        matchedRows++;
      } else {
        rows[r].classList.add("row-hidden");
      }
    }
    metaEl.textContent = "匹配 " + matchedRows + " / " + rows.length + " 行";
  }

  for (var t = 0; t < tabs.length; t++) {
    tabs[t].addEventListener("click", function () {
      var idx = Number(this.getAttribute("data-sheet"));
      if (idx === activeIdx) return;
      tabs[activeIdx].classList.remove("active");
      panels[activeIdx].classList.remove("active");
      activeIdx = idx;
      tabs[activeIdx].classList.add("active");
      panels[activeIdx].classList.add("active");
      applyFilter();
    });
  }

  filterInput.addEventListener("input", applyFilter);
})();
</script>
</body>
</html>`;
}

const xlsxPreviewer = {
  name: "xlsx",
  label: "xlsx preview",
  extensions: ["xlsx", "xlsm"],
  maxBytes: 20 * 1024 * 1024,
  allowScripts: true,
  async render({ filePath, fileName }) {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(filePath);
    const sheets = workbook.worksheets.map((ws, idx) => renderSheetPanel(ws, idx));
    return {
      html: buildHtml(fileName, sheets),
      label: "xlsx preview",
    };
  },
};

export default xlsxPreviewer;
