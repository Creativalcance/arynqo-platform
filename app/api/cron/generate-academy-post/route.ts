import { NextRequest, NextResponse } from "next/server";
import { runAcademyAutomation } from "@/lib/academy/service";
import { scheduleAcademyEmails } from "@/lib/academy/email-after";
export const runtime = "nodejs";
export const maxDuration = 300;
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret)
    return NextResponse.json(
      { error: "CRON_SECRET não está configurado." },
      { status: 503 },
    );
  if (request.headers.get("authorization") !== `Bearer ${secret}`)
    return NextResponse.json(
      { error: "Pedido não autorizado." },
      { status: 401 },
    );
  try {
    const result = await runAcademyAutomation();
    if (!result.skipped) scheduleAcademyEmails();
    const empty = result.reason === "calendar_empty";
    if (empty) console.error("academy_calendar_empty");
    return NextResponse.json(empty ? { ...result, success: false } : result, {
      status: empty ? 503 : result.success ? 200 : 502,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    return NextResponse.json(
      { error: "Não foi possível executar a automação da Academy." },
      { status: 503 },
    );
  }
}
