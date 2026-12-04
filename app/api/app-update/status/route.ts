import { NextResponse } from "next/server";
import type { AppUpdateStatusResponse } from "@/lib/api-types";

export const dynamic = "force-dynamic";

const CURRENT_VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0";

export async function GET() {
  return NextResponse.json(
    {
      upgrading: false,
      phase: "idle",
      currentVersion: CURRENT_VERSION,
    } satisfies AppUpdateStatusResponse,
    { headers: { "Cache-Control": "no-store" } },
  );
}
