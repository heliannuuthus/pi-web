import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-previewers-route-")));
const agentDir = path.join(root, "agent");
const previewersDir = path.join(agentDir, "web-previewers");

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

const { GET: fileGET } = await jiti.import("./[...path]/route.ts");
const { GET: previewersGET } = await jiti.import("./previewers/route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/allowed-roots.ts");
allowFileRoot(root);

function segmentsFor(filePath) {
  return filePath.replace(/\\/g, "/").split("/").filter(Boolean);
}

test("files route serves plugin preview metadata on read/meta, renders HTML on preview, and hot-unplugs cleanly", async () => {
  const sampleFile = path.join(root, "budget.xlsx");
  fs.writeFileSync(sampleFile, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02, 0x03]));

  // Before installing the plugin: binary read has no previewPlugin and preview returns 400.
  const beforeRead = await (
    await fileGET(new NextRequest("http://localhost/api/files/x?type=read"), {
      params: Promise.resolve({ path: segmentsFor(sampleFile) }),
    })
  ).json();
  assert.equal(beforeRead.binary, true);
  assert.equal(beforeRead.previewPlugin, undefined);

  const beforePreview = await fileGET(new NextRequest("http://localhost/api/files/x?type=preview"), {
    params: Promise.resolve({ path: segmentsFor(sampleFile) }),
  });
  assert.equal(beforePreview.status, 400);

  // Hot-plug an xlsx previewer into <agentDir>/web-previewers/.
  fs.mkdirSync(previewersDir, { recursive: true });
  const pluginPath = path.join(previewersDir, "xlsx.mjs");
  fs.writeFileSync(
    pluginPath,
    `export default {
      name: "xlsx",
      label: "xlsx preview",
      extensions: ["xlsx"],
      maxBytes: 1024,
      allowScripts: true,
      async render(ctx) {
        return "<!doctype html><html><body>Sheet: " + ctx.fileName + " (" + ctx.size + "B)</body></html>";
      },
    };`,
  );

  // Introspection route rejects missing Host header and lists the newly plugged previewer on localhost.
  const deniedListRes = await previewersGET(new NextRequest("http://localhost/api/files/previewers"));
  assert.equal(deniedListRes.status, 403);
  const listRes = await previewersGET(
    new NextRequest("http://localhost/api/files/previewers", { headers: { host: "localhost" } }),
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.previewers.length, 1);
  assert.equal(listJson.previewers[0].name, "xlsx");
  // type=read returns previewPlugin metadata so FileViewer switches to DocumentViewer.
  const afterRead = await (
    await fileGET(new NextRequest("http://localhost/api/files/x?type=read"), {
      params: Promise.resolve({ path: segmentsFor(sampleFile) }),
    })
  ).json();
  assert.equal(afterRead.previewPlugin.name, "xlsx");
  assert.equal(afterRead.previewPlugin.allowScripts, true);
  assert.equal(afterRead.previewPlugin.maxBytes, 1024);

  // type=meta reports previewKind: "plugin" and previewPlugin.
  const metaJson = await (
    await fileGET(new NextRequest("http://localhost/api/files/x?type=meta"), {
      params: Promise.resolve({ path: segmentsFor(sampleFile) }),
    })
  ).json();
  assert.equal(metaJson.previewKind, "plugin");
  assert.equal(metaJson.previewPlugin.name, "xlsx");

  // type=preview invokes plugin.render() and sets strict sandboxed CSP.
  const previewRes = await fileGET(new NextRequest("http://localhost/api/files/x?type=preview"), {
    params: Promise.resolve({ path: segmentsFor(sampleFile) }),
  });
  assert.equal(previewRes.status, 200);
  assert.match(previewRes.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(previewRes.headers.get("content-security-policy") ?? "", /script-src 'unsafe-inline'/);
  const html = await previewRes.text();
  assert.match(html, /Sheet: budget\.xlsx \(8B\)/);

  // Files larger than plugin.maxBytes return 413.
  const bigFile = path.join(root, "huge.xlsx");
  fs.writeFileSync(bigFile, Buffer.alloc(2048, 0x41));
  const bigRes = await fileGET(new NextRequest("http://localhost/api/files/x?type=preview"), {
    params: Promise.resolve({ path: segmentsFor(bigFile) }),
  });
  assert.equal(bigRes.status, 413);

  // Hot-unplug: deleting the plugin reverts immediately without restart.
  fs.unlinkSync(pluginPath);
  const afterUnplug = await (
    await fileGET(new NextRequest("http://localhost/api/files/x?type=meta"), {
      params: Promise.resolve({ path: segmentsFor(sampleFile) }),
    })
  ).json();
  assert.equal(afterUnplug.previewKind, null);
  assert.equal(afterUnplug.previewPlugin, null);
});
