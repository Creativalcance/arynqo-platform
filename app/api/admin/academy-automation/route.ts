import { NextRequest, NextResponse } from "next/server";
import {
  requireActor,
  enforceApiLimit,
  apiErrorResponse,
  ApiError,
} from "@/lib/api-auth";
import {
  academyAdminClient,
  runAcademyAutomation,
} from "@/lib/academy/service";
import { safeSourceURL, validateArticle } from "@/lib/academy/quality";
import { isLocale } from "@/lib/i18n/config";
import { scheduleAcademyEmails } from "@/lib/academy/email-after";
export const runtime = "nodejs";
export const maxDuration = 300;
function check<T>(result: { data: T; error: unknown }): T {
  if (result.error)
    throw new ApiError(500, "Não foi possível atualizar a Academy.");
  return result.data;
}
function uuid(value: unknown): value is string {
  return (
    typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
  );
}
export async function GET(request: NextRequest) {
  try {
    await requireActor(request, ["admin"]);
    const db = academyAdminClient();
    const postId = request.nextUrl.searchParams.get("post_id");
    if (postId !== null) {
      if (!uuid(postId)) throw new ApiError(400, "Artigo inválido.");
      const [post, versions, run] = await Promise.all([
        db.from("academy_posts").select("id,title,status").eq("id", postId).maybeSingle(),
        db.from("academy_post_translations")
          .select("locale,title,excerpt,content,seo_title,seo_description,reading_time,quality_passed,review_required,updated_at")
          .eq("post_id", postId).order("locale"),
        db.from("academy_generation_runs").select("id,status,sources,error_code").eq("post_id", postId).maybeSingle(),
      ]);
      const article = check(post);
      if (!article) throw new ApiError(404, "Artigo não encontrado.");
      const generation = check(run);
      return NextResponse.json({
        post: article,
        versions: check(versions),
        sources: generation?.sources ?? [],
        run: generation ? { id: generation.id, status: generation.status, error_code: generation.error_code } : null,
        editing_locked: generation?.status === "running",
      }, { headers: { "Cache-Control": "private, no-store" } });
    }
    const [settings, runs, topics, usage, emailPending, emailSent, emailAttention] = await Promise.all([
      db.from("academy_automation_settings").select("*").single(),
      db
        .from("academy_generation_runs")
        .select(
          "*,academy_topics(title),academy_posts(title,slug,academy_post_translations(locale,quality_passed))",
        )
        .neq("status", "deleted")
        .order("created_at", { ascending: false })
        .limit(30),
      db
        .from("academy_topics")
        .select("id,title,enabled,source_urls,academy_generation_runs(id)", { count: "exact" })
        .eq("enabled", true)
        .is("academy_generation_runs", null)
        .order("priority")
        .order("created_at")
        .order("id")
        .limit(100),
      db
        .from("academy_monthly_usage")
        .select("*")
        .eq("month", new Date().toISOString().slice(0, 7) + "-01")
        .maybeSingle(),
      db.from("academy_email_deliveries").select("id", { count: "exact", head: true }).in("status", ["pending", "processing", "retry"]),
      db.from("academy_email_deliveries").select("id", { count: "exact", head: true }).eq("status", "sent"),
      db.from("academy_email_deliveries").select("id", { count: "exact", head: true }).in("status", ["failed", "uncertain"]),
    ]);
    const history = check(runs) ?? [];
    const parentIds = [...new Set(history.map(run => run.regenerated_from).filter((id): id is string => typeof id === "string"))];
    // Resolve parents independently of the history limit: a regeneration may
    // refer to an older article that is no longer among the latest 30 runs.
    const parents = parentIds.length
      ? check(await db.from("academy_generation_runs").select("id,post_id,status").in("id", parentIds).neq("status", "deleted")) ?? []
      : [];
    const parentsById = new Map(parents.map(parent => [parent.id, parent]));
    return NextResponse.json({
      settings: check(settings),
      runs: history.map(run => ({ ...run, original: parentsById.get(run.regenerated_from) ?? null })),
      topics: check(topics),
      upcoming_count: topics.count ?? topics.data?.length ?? 0,
      usage: check(usage),
      emails: {
        pending: emailPending.error ? null : emailPending.count,
        sent: emailSent.error ? null : emailSent.count,
        attention: emailAttention.error ? null : emailAttention.count,
      },
      ready: {
        cron: !!process.env.CRON_SECRET,
        provider: !!process.env.OPENAI_API_KEY,
        email: !!process.env.RESEND_API_KEY,
      },
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return (
      apiErrorResponse(error) ||
      NextResponse.json({ error: "Academy unavailable" }, { status: 503 })
    );
  }
}
export async function DELETE(request: NextRequest) {
  try {
    const actor = await requireActor(request, ["admin"]);
    await enforceApiLimit(actor, "academy_admin", 20);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || (body.post_id !== undefined) === (body.run_id !== undefined)
      || !uuid(body.post_id ?? body.run_id)) {
      throw new ApiError(400, "invalid_deletion");
    }
    const { data, error } = await academyAdminClient().rpc("academy_delete_content", {
      target_post: body.post_id ?? null, target_run: body.run_id ?? null,
    });
    if (error) {
      if (error.message === "academy_delete_busy") throw new ApiError(409, "academy_delete_busy");
      throw new ApiError(500, "academy_delete_failed");
    }
    if (!data?.success) throw new ApiError(500, "academy_delete_failed");
    return NextResponse.json(data, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return apiErrorResponse(error) || NextResponse.json({ error: "academy_delete_failed" }, { status: 503 });
  }
}
export async function POST(request: NextRequest) {
  try {
    const actor = await requireActor(request, ["admin"]);
    await enforceApiLimit(actor, "academy_admin", 20);
    const body = await request.json().catch(() => { throw new ApiError(400, "Pedido inválido."); });
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "Pedido inválido.");
    const db = academyAdminClient();
    if (body.action === "settings") {
      if (
        typeof body.enabled !== "boolean" ||
        typeof body.auto_publish !== "boolean" ||
        !Number.isInteger(body.monthly_request_limit) ||
        body.monthly_request_limit < 6 ||
        body.monthly_request_limit > 600
      )
        throw new ApiError(400, "Configuração inválida.");
      if (body.auto_publish) throw new ApiError(400, "Todos os artigos exigem aprovação de um administrador.");
      if (
        body.enabled &&
        (!process.env.CRON_SECRET || !process.env.OPENAI_API_KEY)
      )
        throw new ApiError(
          409,
          "Configura CRON_SECRET e OPENAI_API_KEY em produção antes de ativar.",
        );
      const saved = check(
        await db
          .from("academy_automation_settings")
          .update({
            enabled: body.enabled,
            auto_publish: body.auto_publish,
            monthly_request_limit: body.monthly_request_limit,
            updated_at: new Date().toISOString(),
          })
          .eq("id", true)
          .select("enabled,auto_publish,monthly_request_limit,next_due_at,interval_days")
          .single(),
      );
      if (!saved) throw new ApiError(500, "Não foi possível guardar a configuração.");
      return NextResponse.json({ success: true, settings: saved }, { headers: { "Cache-Control": "private, no-store" } });
    } else if (body.action === "preview" || body.action === "retry" || body.action === "regenerate") {
      if (body.action !== "preview" && !uuid(body.run_id))
        throw new ApiError(400, "Execução inválida.");
      if (body.action === "regenerate" && !uuid(body.request_id))
        throw new ApiError(400, "Pedido de geração inválido.");
      await enforceApiLimit(actor, "ai", 10);
      const result = await runAcademyAutomation(
        body.action === "retry" ? body.run_id : undefined,
        body.action === "preview",
        body.action === "regenerate" ? { sourceRunId: body.run_id, requestId: body.request_id } : undefined,
      );
      scheduleAcademyEmails();
      return NextResponse.json(result, { status: result.success ? 200 : 502 });
    } else if (body.action === "topic") {
      if (
        typeof body.title !== "string" ||
        body.title.trim().length < 10 ||
        body.title.length > 160 ||
        typeof body.category !== "string" ||
        body.category.length > 80 ||
        !["Candidatos", "Empresas", "Todos"].includes(body.audience) ||
        !Array.isArray(body.source_urls) ||
        body.source_urls.length < 1 ||
        body.source_urls.length > 2 ||
        !body.source_urls.every(safeSourceURL)
      )
        throw new ApiError(
          400,
          "Tema inválido. Usa uma ou duas fontes oficiais permitidas.",
        );
      check(
        await db
          .from("academy_topics")
          .insert({
            title: body.title.trim(),
            category: body.category,
            audience: body.audience,
            source_urls: body.source_urls,
            priority: 100,
          }),
      );
    } else if (body.action === "translation") {
      if (!uuid(body.post_id) || !isLocale(body.locale))
        throw new ApiError(400, "Versão inválida.");
      const original = body.locale === "pt" ? null : check(await db
        .from("academy_post_translations").select("content")
        .eq("post_id", body.post_id).eq("locale", "pt").single());
      let draft;
      try {
        draft = validateArticle(
          { ...body.article, locale: body.locale },
          body.locale,
          original?.content,
        );
      } catch {
        throw new ApiError(
          400,
          "A versão não cumpre os critérios de estrutura, extensão ou conteúdo. Revê o texto e os metadados.",
        );
      }
      check(
        await db.rpc("academy_edit_translation", {
          post: body.post_id,
          language: body.locale,
          payload: draft,
        }),
      );
    } else if (body.action === "publish") {
      if (!uuid(body.post_id)) throw new ApiError(400, "Artigo inválido.");
      // The administrator confirms human review. Publication and run status change atomically.
      check(await db.rpc("academy_publish_reviewed", { post: body.post_id, reviewer: actor.id }));
      scheduleAcademyEmails();
    } else if (body.action === "deliver_emails") {
      scheduleAcademyEmails();
    } else throw new ApiError(400, "Operação inválida.");
    return NextResponse.json({ success: true });
  } catch (error) {
    return (
      apiErrorResponse(error) ||
      NextResponse.json({ error: "Academy unavailable" }, { status: 503 })
    );
  }
}
