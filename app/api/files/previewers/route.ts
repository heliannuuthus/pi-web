import { NextRequest, NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { listFilePreviewers } from "@/lib/file-previewers";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  try {
    const { previewers, diagnostics, directory } = await listFilePreviewers();
    return NextResponse.json({
      directory,
      previewers: previewers.map((plugin) => ({
        name: plugin.name,
        label: plugin.label,
        extensions: plugin.extensions,
        maxBytes: plugin.maxBytes,
        allowScripts: plugin.allowScripts,
        source: plugin.source,
      })),
      diagnostics: diagnostics.map((diag) => ({
        source: diag.source,
        error: diag.error,
      })),
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
