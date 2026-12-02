import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-previewers-")));
const agentDir = path.join(root, "agent");
const previewersDir = path.join(agentDir, "web-previewers");
const npmNodeModules = path.join(agentDir, "npm", "node_modules");

process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_WEB_PREVIEWERS_DIR;
process.env.PI_WEB_DISABLE_BUILTIN_PREVIEWERS = "1";

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});

const {
  buildPreviewerHeaders,
  clearFilePreviewerCache,
  findFilePreviewer,
  getPreviewersDir,
  listFilePreviewers,
} = await jiti.import("./file-previewers.ts");

function writeWithNewMtime(filePath, content, offsetMs = 0) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  if (offsetMs !== 0) {
    const t = (Date.now() + offsetMs) / 1000;
    fs.utimesSync(filePath, t, t);
  }
}

test("getPreviewersDir defaults to <agentDir>/web-previewers and respects PI_WEB_PREVIEWERS_DIR", () => {
  assert.equal(getPreviewersDir(), previewersDir);
  const custom = path.join(root, "custom-previewers");
  process.env.PI_WEB_PREVIEWERS_DIR = custom;
  try {
    assert.equal(getPreviewersDir(), custom);
  } finally {
    delete process.env.PI_WEB_PREVIEWERS_DIR;
  }
});

test("hot-plugs single-file ESM previewer: add, modify in place, and remove without restart", async () => {
  clearFilePreviewerCache();
  assert.equal(await findFilePreviewer("/tmp/report.xlsx"), null);

  const pluginPath = path.join(previewersDir, "xlsx.mjs");
  writeWithNewMtime(
    pluginPath,
    `export default {
      name: "xlsx",
      extensions: [".XLSX", "xlsm"],
      allowScripts: true,
      async render(ctx) {
        return "<h1>v1:" + ctx.fileName + "</h1>";
      },
    };`,
  );

  const first = await findFilePreviewer("/tmp/report.xlsx");
  assert.ok(first);
  assert.equal(first.name, "xlsx");
  assert.equal(first.label, "xlsx preview");
  assert.equal(first.allowScripts, true);
  assert.equal(await first.render({ filePath: "/tmp/report.xlsx", fileName: "report.xlsx", ext: "xlsx", size: 10 }), "<h1>v1:report.xlsx</h1>");

  // Modify the plugin file with a bumped mtime: next call picks up v2 immediately.
  writeWithNewMtime(
    pluginPath,
    `export default {
      name: "xlsx",
      label: "Excel v2",
      extensions: ["xlsx"],
      allowScripts: false,
      async render(ctx) {
        return { html: "<h1>v2:" + ctx.fileName + "</h1>" };
      },
    };`,
    5_000,
  );

  const second = await findFilePreviewer("/tmp/report.xlsx");
  assert.ok(second);
  assert.equal(second.label, "Excel v2");
  assert.equal(second.allowScripts, false);
  const rendered = await second.render({ filePath: "/tmp/report.xlsx", fileName: "report.xlsx", ext: "xlsx", size: 10 });
  assert.equal(rendered.html, "<h1>v2:report.xlsx</h1>");
  // xlsm was dropped in v2
  assert.equal(await findFilePreviewer("/tmp/macro.xlsm"), null);

  // Removing the file immediately unregisters it.
  fs.unlinkSync(pluginPath);
  assert.equal(await findFilePreviewer("/tmp/report.xlsx"), null);
});

test("discovers npm packages with piWebPreviewer field and lets directory plugins override them", async () => {
  clearFilePreviewerCache();
  const scopedPkgDir = path.join(npmNodeModules, "@demo", "pi-web-previewer-parquet");
  writeWithNewMtime(
    path.join(scopedPkgDir, "package.json"),
    JSON.stringify({ name: "@demo/pi-web-previewer-parquet", piWebPreviewer: "./dist/index.mjs" }),
  );
  writeWithNewMtime(
    path.join(scopedPkgDir, "dist", "index.mjs"),
    `export default {
      name: "parquet-pkg",
      extensions: ["parquet"],
      render() { return "<p>from-package</p>"; },
    };`,
  );

  const fromPkg = await findFilePreviewer("/tmp/data.parquet");
  assert.ok(fromPkg);
  assert.equal(fromPkg.source, "package");
  assert.equal(fromPkg.name, "parquet-pkg");

  // A directory plugin claiming the same extension wins over the npm package.
  const dirOverride = path.join(previewersDir, "parquet-local", "index.mjs");
  writeWithNewMtime(
    dirOverride,
    `export default {
      name: "parquet-local",
      extensions: ["parquet"],
      render() { return "<p>from-directory</p>"; },
    };`,
  );

  const fromDir = await findFilePreviewer("/tmp/data.parquet");
  assert.ok(fromDir);
  assert.equal(fromDir.source, "directory");
  assert.equal(fromDir.name, "parquet-local");

  fs.rmSync(path.join(previewersDir, "parquet-local"), { recursive: true, force: true });
  fs.rmSync(scopedPkgDir, { recursive: true, force: true });
});

test("rejects path traversal in piWebPreviewer and isolates broken plugins into diagnostics", async () => {
  clearFilePreviewerCache();
  // Traversal attempt in package.json must be ignored.
  const outsideFile = path.join(root, "escape.mjs");
  writeWithNewMtime(
    outsideFile,
    `export default { name: "escape", extensions: ["bad"], render() { return "nope"; } };`,
  );
  const badPkgDir = path.join(npmNodeModules, "bad-traversal-pkg");
  writeWithNewMtime(
    path.join(badPkgDir, "package.json"),
    JSON.stringify({ name: "bad-traversal-pkg", piWebPreviewer: "../../../escape.mjs" }),
  );

  // Broken plugin in directory must not prevent healthy plugins from loading.
  const brokenPath = path.join(previewersDir, "broken.mjs");
  writeWithNewMtime(brokenPath, `export default { name: "missing-render", extensions: ["foo"] };`);
  const healthyPath = path.join(previewersDir, "healthy.mjs");
  writeWithNewMtime(
    healthyPath,
    `export default { name: "healthy", extensions: ["ok"], render() { return "<p>ok</p>"; } };`,
  );

  const { previewers, diagnostics } = await listFilePreviewers();
  assert.equal(previewers.some((p) => p.name === "escape"), false);
  assert.equal(previewers.some((p) => p.name === "healthy"), true);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].entryPath, brokenPath);

  fs.unlinkSync(brokenPath);
  fs.unlinkSync(healthyPath);
  fs.rmSync(badPkgDir, { recursive: true, force: true });
});

test("buildPreviewerHeaders enforces strict CSP with and without inline scripts", () => {
  const staticHeaders = buildPreviewerHeaders(false);
  assert.match(staticHeaders["Content-Security-Policy"], /default-src 'none'/);
  assert.doesNotMatch(staticHeaders["Content-Security-Policy"], /script-src/);

  const scriptHeaders = buildPreviewerHeaders(true);
  assert.match(scriptHeaders["Content-Security-Policy"], /default-src 'none'/);
  assert.match(scriptHeaders["Content-Security-Policy"], /script-src 'unsafe-inline'/);
  assert.match(scriptHeaders["Content-Security-Policy"], /frame-ancestors 'self'/);
});

test("findFilePreviewer prefers longest compound extension such as tar.gz over gz", async () => {
  clearFilePreviewerCache();
  const tarGzPlugin = path.join(previewersDir, "targz.mjs");
  const gzPlugin = path.join(previewersDir, "gz.mjs");
  writeWithNewMtime(
    tarGzPlugin,
    `export default { name: "tar-gz", extensions: ["tar.gz"], render() { return "targz"; } };`,
  );
  writeWithNewMtime(
    gzPlugin,
    `export default { name: "gz", extensions: ["gz"], render() { return "gz"; } };`,
  );

  const tarMatch = await findFilePreviewer("/tmp/backup.tar.gz");
  assert.ok(tarMatch);
  assert.equal(tarMatch.name, "tar-gz");

  const gzMatch = await findFilePreviewer("/tmp/app.log.gz");
  assert.ok(gzMatch);
  assert.equal(gzMatch.name, "gz");

  fs.unlinkSync(tarGzPlugin);
  fs.unlinkSync(gzPlugin);
});

test("bundled built-in xlsx previewer renders multi-sheet workbook and escapes HTML", async () => {
  const ExcelJS = (await import("exceljs")).default;
  const workbookPath = path.join(root, "sample.xlsx");
  const wb = new ExcelJS.Workbook();
  const s1 = wb.addWorksheet("Summary");
  s1.mergeCells("A1:B1");
  s1.getCell("A1").value = "Q4";
  s1.addRow(["Item", "Value"]);
  s1.addRow(["<script>alert(1)</script>", { formula: "SUM(1,2)", result: 3 }]);
  const s2 = wb.addWorksheet("Second");
  s2.addRow(["ok"]);
  await wb.xlsx.writeFile(workbookPath);

  delete process.env.PI_WEB_DISABLE_BUILTIN_PREVIEWERS;
  clearFilePreviewerCache();
  try {
    const plugin = await findFilePreviewer(workbookPath);
    assert.ok(plugin);
    assert.equal(plugin.name, "xlsx");
    assert.equal(plugin.source, "builtin");
    const rendered = await plugin.render({
      filePath: workbookPath,
      fileName: "sample.xlsx",
      ext: "xlsx",
      size: fs.statSync(workbookPath).size,
    });
    const html = typeof rendered === "string" ? rendered : rendered.html;
    assert.match(html, /colspan="2"/);
    assert.match(html, /data-sheet="1"/);
    assert.match(html, /title="=SUM\(1,2\)"/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  } finally {
    process.env.PI_WEB_DISABLE_BUILTIN_PREVIEWERS = "1";
    clearFilePreviewerCache();
  }
});

test("bundled built-in archive previewer renders tar.gz and standalone gz safely", async () => {
  const { execFileSync } = await import("node:child_process");
  const zlib = await import("node:zlib");
  const srcDir = path.join(root, "archive-src");
  fs.mkdirSync(path.join(srcDir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(srcDir, "readme.md"), "# Archive\n");
  fs.writeFileSync(path.join(srcDir, "sub", "data.json"), "{\"ok\":true}\n");

  const tarGzPath = path.join(root, "release.tar.gz");
  execFileSync("tar", ["-czf", tarGzPath, "."], { cwd: srcDir });

  const gzPath = path.join(root, "app.log.gz");
  fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from("LINE1\n<script>alert(1)</script>\n")));

  delete process.env.PI_WEB_DISABLE_BUILTIN_PREVIEWERS;
  clearFilePreviewerCache();
  try {
    const tarPlugin = await findFilePreviewer(tarGzPath);
    assert.ok(tarPlugin);
    assert.equal(tarPlugin.name, "archive");
    assert.equal(tarPlugin.source, "builtin");
    const tarRendered = await tarPlugin.render({
      filePath: tarGzPath,
      fileName: "release.tar.gz",
      ext: "gz",
      size: fs.statSync(tarGzPath).size,
    });
    const tarHtml = typeof tarRendered === "string" ? tarRendered : tarRendered.html;
    assert.match(tarHtml, /readme\.md/);
    assert.match(tarHtml, /sub\/data\.json/);

    const gzPlugin = await findFilePreviewer(gzPath);
    assert.ok(gzPlugin);
    assert.equal(gzPlugin.name, "archive");
    const gzRendered = await gzPlugin.render({
      filePath: gzPath,
      fileName: "app.log.gz",
      ext: "gz",
      size: fs.statSync(gzPath).size,
    });
    const gzHtml = typeof gzRendered === "string" ? gzRendered : gzRendered.html;
    assert.match(gzHtml, /LINE1/);
    assert.match(gzHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.doesNotMatch(gzHtml, /<script>alert\(1\)<\/script>/);
  } finally {
    process.env.PI_WEB_DISABLE_BUILTIN_PREVIEWERS = "1";
    clearFilePreviewerCache();
  }
});
