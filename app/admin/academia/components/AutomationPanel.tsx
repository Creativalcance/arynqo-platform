"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { useI18n } from "@/lib/i18n/client";
import { locales, localeNames, type Locale } from "@/lib/i18n/config";
import { academyCopy, academyRunMessage, type AcademyCopyKey } from "@/lib/academy/admin-copy";
import ArticleGenerationButton from "./ArticleGenerationButton";
import ArticleDeleteButton from "./ArticleDeleteButton";
import TopicCalendar, { type CalendarTopic } from "./TopicCalendar";
type Version = { locale: Locale; quality_passed: boolean };
type Run = {
  id: string;
  post_id: string | null;
  regenerated_from: string | null;
  original: { post_id: string | null; status: string } | null;
  status: string;
  attempts: number;
  lease_until: string | null;
  created_at: string;
  completed_at: string | null;
  error_code: string | null;
  input_tokens: number;
  output_tokens: number;
  sources: { url: string; checked_at: string }[];
  academy_topics: { title: string };
  academy_posts: {
    title: string;
    slug: string;
    academy_post_translations: Version[];
  } | null;
};
type Data = {
  settings: {
    enabled: boolean;
    auto_publish: boolean;
    next_due_at: string;
    monthly_request_limit: number;
    interval_days: number;
  };
  runs: Run[];
  upcoming_count: number;
  topics: (CalendarTopic & {
    source_urls: string[];
  })[];
  usage: { reserved_requests: number } | null;
  ready: { cron: boolean; provider: boolean; email: boolean };
  emails: { pending: number | null; sent: number | null; attention: number | null };
};

function postListChanged(previous: Run[], current: Run[]) {
  const statuses = new Map(previous.filter(run => run.post_id).map(run => [run.post_id, run.status]));
  const posts = current.filter(run => run.post_id);
  return statuses.size !== posts.length || posts.some(run => statuses.get(run.post_id) !== run.status);
}

async function fetchPanel(): Promise<Data> {
  const response = await authenticatedFetch("/api/admin/academy-automation");
  if (!response.ok) throw new Error("academy_panel_unavailable");
  return response.json();
}

export default function AutomationPanel({
  onChanged,
  onReview,
  onGenerated,
  onDeleted,
  revision,
}: {
  onChanged: () => Promise<void>;
  onReview: (postId: string, language?: Locale) => void;
  revision: number;
  onGenerated: (postId?: string) => Promise<void>;
  onDeleted: (postId?: string) => Promise<void>;
}) {
  const { locale } = useI18n();
  const c = useCallback(
    (key: AcademyCopyKey) => academyCopy(locale, key),
    [locale],
  );
  const [data, setData] = useState<Data | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const [enabled, setEnabled] = useState(false), [cap, setCap] = useState(300);
  const actionInFlight = useRef(false);
  const settingsDirty = !!data && (enabled !== data.settings.enabled || cap !== data.settings.monthly_request_limit);
  const validCap = Number.isInteger(cap) && cap >= 6 && cap <= 600;
  const [topic, setTopic] = useState(""),
    [category, setCategory] = useState("Carreira"),
    [audience, setAudience] = useState("Todos"),
    [sources, setSources] = useState(
      "https://europass.europa.eu/en/create-europass-cv",
    );
  const [reviewed, setReviewed] = useState<Record<string, boolean>>({});
  const updatePanel = useCallback((json: Data) => {
    setData(json);
    setEnabled(json.settings.enabled);
    setCap(json.settings.monthly_request_limit);
    setMessage(current => current === c("refreshError") ? "" : current);
  }, [c]);
  const load = useCallback(async () => {
    try {
      updatePanel(await fetchPanel());
    } catch {
      throw new Error(c("error"));
    }
  }, [c, updatePanel]);
  useEffect(() => {
    let active = true;
    fetchPanel()
      .then((json) => {
        if (active) {
          updatePanel(json);
          setReviewed({});
        }
      })
      .catch(() => {
        if (active) setMessage(c("error"));
      });
    return () => {
      active = false;
    };
  }, [c, revision, updatePanel]);
  // The cron runs outside this page. Refresh visible tabs, without overwriting
  // unsaved settings or racing a manual generation, save or deletion.
  useEffect(() => {
    if (!data || busy || settingsDirty) return;
    let active = true;
    let refreshing = false;
    const generating = data.runs.some(run => run.status === "running");
    const refresh = async () => {
      if (document.hidden || refreshing || actionInFlight.current) return;
      refreshing = true;
      try {
        const next = await fetchPanel();
        if (!active || actionInFlight.current) return;
        updatePanel(next);
        if (postListChanged(data.runs, next.runs)) await onChanged();
      } catch {
        if (active) setMessage(c("refreshError"));
      } finally {
        refreshing = false;
      }
    };
    const timer = window.setInterval(refresh, generating ? 15000 : 60000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [busy, c, data, onChanged, settingsDirty, revision, updatePanel]);
  async function action(body: Record<string, unknown>) {
    if (actionInFlight.current) return;
    if (settingsDirty && (body.action === "preview" || body.action === "retry")) {
      setMessage(c("unsavedSettings"));
      return;
    }
    actionInFlight.current = true;
    setBusy(true);
    setMessage("");
    try {
      const response = await authenticatedFetch(
        "/api/admin/academy-automation",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const result = await response.json();
      if (!response.ok) {
        if (body.action !== "settings") await load();
        if (result.post_id) await onGenerated(result.post_id);
        throw new Error(academyRunMessage(locale, result.error || c("error")));
      }
      setMessage(
        result.skipped
          ? academyRunMessage(locale, String(result.reason))
          : body.action === "settings"
            ? c("settingsSaved")
          : result.status === "review"
            ? c("held")
            : c("done"),
      );
      await load();
      await onChanged();
      if (result.post_id) await onGenerated(result.post_id);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : c("error"));
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }
  const button =
    "rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold disabled:opacity-50";
  const input =
    "w-full rounded-xl border border-slate-300 bg-white p-3 text-sm";
  if (!data)
    return (
      <section className="my-8 rounded-3xl border bg-white p-6">
        <h2>{c("title")}</h2>
        <p role="status">{message || "…"}</p>
        <button
          className={button}
          onClick={() => load().catch(() => setMessage(c("error")))}
        >
          {c("refresh")}
        </button>
      </section>
    );

  const upcoming = data.upcoming_count ?? data.topics.length;
  const latest = data.runs[0];
  const pending = data.runs.find(run => run.status === "review" && run.post_id);
  const pendingId = pending?.post_id;
  return (
    <section
      id="academy-automation"
      className="my-8 min-w-0 rounded-3xl border border-slate-200 bg-white p-5 sm:p-8"
    >
      <h2 className="text-2xl font-bold">{c("title")}</h2>
      {latest && (
        <div aria-live="polite" className="mt-4 rounded-2xl bg-slate-50 p-4">
          <p className="text-sm font-medium text-slate-700">
            {c("latestRun")} · {c(latest.status === "review" ? "reviewState" : latest.status as AcademyCopyKey)}
            {" · "}{new Date(latest.completed_at ?? latest.created_at).toLocaleString(locale, {
              dateStyle: "short", timeStyle: "short",
            })}
          </p>
          <p className="mt-1 break-words font-semibold">
            {latest.academy_posts?.title || latest.academy_topics.title}
          </p>
          {latest.status === "running" && (
            <p className="mt-1 text-sm">{c("versionsReady")}: {latest.academy_posts?.academy_post_translations.filter(v => v.quality_passed).length ?? 0}/{locales.length}</p>
          )}
          {latest.status === "failed" && (
            <a className="mt-2 inline-block text-sm font-semibold text-blue-700 underline" href={`#academy-run-${latest.id}`}>{c("seeFailure")}</a>
          )}
          {pending && pendingId && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              {pending !== latest && <p className="w-full break-words text-sm">{c("reviewState")}: {pending.academy_posts?.title || pending.academy_topics.title}</p>}
              <button type="button" className={button} disabled={busy} onClick={() => onReview(pendingId)}>
                {c("readVersions")}
              </button>
              <a className="text-sm font-semibold text-blue-700 underline" href={`#academy-run-${pending.id}`}>{c("seeApproval")}</a>
            </div>
          )}
        </div>
      )}
      <p className="mt-3 max-w-4xl text-sm leading-6 text-slate-600">
        {c("intro").replaceAll("{days}", String(data.settings.interval_days))}
      </p>
      {!data.ready.cron && (
        <p className="mt-3 text-amber-800">{c("missing")}</p>
      )}
      {!data.ready.provider && (
        <p className="mt-3 text-red-700">{c("provider")}</p>
      )}
      {!data.ready.email && <p className="mt-3 text-amber-800">{c("emailMissing")}</p>}
      <p className="mt-3 text-sm text-slate-600">{c("approvalRequired")}</p>
      <p className="mt-3 text-sm" role="status">
        {c("emailPending")}: {data.emails?.pending ?? "—"} · {c("emailSent")}: {data.emails?.sent ?? "—"} · {c("emailAttention")}: {data.emails?.attention ?? "—"}
      </p>
      <div className="mt-5 grid gap-4 md:grid-cols-2">
        <label className="flex items-center gap-3">
          <input
            type="checkbox"
            disabled={busy}
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          {c("enabled")}
        </label>
        <label>
          {c("cap")}
          <input
            className={input}
            type="number"
            disabled={busy}
            min={6}
            max={600}
            step={1}
            aria-invalid={!validCap}
            value={cap}
            onChange={(event) => setCap(Number(event.target.value))}
          />
        </label>
        <div className="text-sm">
          <p>{c("availableTopics")}: {upcoming}</p>
          {upcoming > 0 && data.settings.enabled && <p>
            {c("next")}:{" "}
            {new Date(data.settings.next_due_at).toLocaleString(locale, {
              timeZone: "UTC",
            })}{" "}
            UTC
          </p>}
          <p>
            {c("usage")}: {data.usage?.reserved_requests || 0} /{" "}
            {data.settings.monthly_request_limit}
          </p>
          <p>{c("remaining")}: {Math.max(0, data.settings.monthly_request_limit - (data.usage?.reserved_requests || 0))}</p>
        </div>
      </div>
      {upcoming <= 3 && (
        <p role="status" className="mt-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
          {c(upcoming === 0 ? "calendarEmpty" : "calendarLow")}
        </p>
      )}
      <p className="mt-3 text-xs text-slate-600">{c("budget")}</p>
      {settingsDirty && <p role="status" className="mt-3 text-sm text-amber-800">{c("unsavedSettings")}</p>}
      {!validCap && <p role="alert" className="mt-3 text-sm text-red-700">{c("invalidCap")}</p>}
      {data.settings.monthly_request_limit - (data.usage?.reserved_requests || 0) < 6 && (
        <p className="mt-3 text-sm text-amber-800">{c("monthlyLimit")}</p>
      )}
      <div className="mt-4 flex flex-wrap gap-3">
        <button
          disabled={busy || !validCap || !settingsDirty}
          className={button + (settingsDirty ? " border-blue-600 text-blue-700" : "")}
          onClick={() =>
            action({
              action: "settings",
              enabled,
              auto_publish: false,
              monthly_request_limit: cap,
            })
          }
        >
          {c("save")}
        </button>
        <button
          disabled={busy || settingsDirty || !data.ready.provider}
          className={button}
          onClick={() => action({ action: "preview" })}
        >
          {c("preview")}
        </button>
        <button
          disabled={busy}
          className={button}
          onClick={() => load().catch(() => setMessage(c("error")))}
        >
          {c("refresh")}
        </button>
      </div>
      <p role="status" aria-live="polite" className="mt-4 break-words text-sm">
        {busy ? "…" : message}
      </p>
      <details className="mt-6" open={upcoming <= 3}>
        <summary className="cursor-pointer font-semibold">
          {c("calendar")}
        </summary>
        {upcoming > 0 && data.settings.enabled && <p className="mt-3 text-xs text-slate-600">{c("calendarDates")}</p>}
        <TopicCalendar topics={data.topics} nextDueAt={data.settings.enabled ? data.settings.next_due_at : undefined} intervalDays={data.settings.interval_days} locale={locale} />
        <div className="grid gap-3 md:grid-cols-2">
          <label>
            {c("titleField")}
            <input
              className={input}
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
            />
          </label>
          <label>
            {c("category")}
            <input
              className={input}
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            />
          </label>
          <label>
            {c("sources")}
            <textarea
              className={input}
              value={sources}
              onChange={(e) => setSources(e.target.value)}
            />
          </label>
          <label>
            {c("everyone")}
            <select
              className={input}
              value={audience}
              onChange={(e) => setAudience(e.target.value)}
            >
              <option value="Todos">{c("everyone")}</option>
              <option value="Candidatos">{c("candidate")}</option>
              <option value="Empresas">{c("company")}</option>
            </select>
          </label>
        </div>
        <button
          disabled={busy || topic.length < 10}
          className={button + " mt-3"}
          onClick={() =>
            action({
              action: "topic",
              title: topic,
              category,
              audience,
              source_urls: sources
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean),
            })
          }
        >
          {c("add")}
        </button>
      </details>
      <h3 className="mt-8 text-lg font-semibold">{c("history")}</h3>
      {!data.runs.length && <p className="mt-3 text-sm">{c("empty")}</p>}
      <div className="mt-4 space-y-4">
        {data.runs.map((run) => (
          <details id={`academy-run-${run.id}`} key={run.id} open={run.status === "review" || run.status === "failed"} className="min-w-0 scroll-mt-24 rounded-2xl border p-4">
            <summary className="cursor-pointer break-words font-semibold">
              {run.academy_topics.title} · {run.regenerated_from ? `${c("newVersionAttempt")} · ` : ""}
              {c(
                run.status === "review"
                  ? "reviewState"
                  : (run.status as AcademyCopyKey),
              )}
            </summary>
            <p className="my-3 text-xs text-slate-500">
              {new Date(run.created_at).toLocaleString(locale)} ·{" "}
              {run.input_tokens + run.output_tokens} tokens · {c("attempts")}: {run.attempts}
            </p>
            {run.error_code && (
              <p className="break-words text-sm text-red-700">
                {academyRunMessage(locale, run.error_code)}
              </p>
            )}
            {run.regenerated_from && run.original?.post_id && (
              <div className="mt-3 space-y-2 rounded-xl bg-blue-50 p-3 text-sm text-blue-950">
                <p>{c(run.original.status === "published" ? "originalPublished" : "originalAvailable")}</p>
                <button type="button" className={button} disabled={busy} onClick={() => onReview(run.original!.post_id!)}>
                  {c("readOriginal")}
                </button>
              </div>
            )}
            <p className="mt-3 text-sm text-slate-600">{c(run.post_id ? "reviewInstructions" : "noDraftYet")}</p>
            {run.post_id && (
            <div className="my-3 flex flex-wrap gap-2">
              {locales.map((language) => {
                const version =
                  run.academy_posts?.academy_post_translations.find(
                    (v) => v.locale === language,
                  );
                return (
                  <button
                    key={language}
                    className={button}
                    disabled={!version || !run.post_id || busy}
                    onClick={() =>
                      version &&
                      run.post_id &&
                      onReview(run.post_id, language)
                    }
                  >
                    {version ? c("readVersion") : c("versionMissing")} · {localeNames[language]}
                  </button>
                );
              })}
            </div>
            )}
            <ul className="my-3 space-y-2 text-xs">
              {run.sources.map((source) => (
                <li key={source.url}>
                  <a
                    className="break-all underline"
                    href={source.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {source.url}
                  </a>{" "}
                  · {new Date(source.checked_at).toLocaleDateString(locale)}
                </li>
              ))}
            </ul>
            {run.status === "failed" && (
              <button
                disabled={busy || settingsDirty || !data.ready.provider}
                className={button}
                onClick={() => action({ action: "retry", run_id: run.id })}
              >
                {c(run.post_id ? "retry" : "retryGeneration")}
              </button>
            )}
            {["failed", "review", "published"].includes(run.status) && (
              <div className="mt-3">
                <ArticleGenerationButton runId={run.id} disabled={busy || settingsDirty || !data.ready.provider} onBusyChange={setBusy} onCompleted={onGenerated} />
              </div>
            )}
            <div className="mt-3">
              <ArticleDeleteButton {...(run.post_id ? { postId: run.post_id } : { runId: run.id })}
                title={run.academy_posts?.title || run.academy_topics.title} disabled={busy}
                onBusyChange={setBusy} onDeleted={async postId => { await onDeleted(postId); await load(); }} />
            </div>
            {run.status === "review" && (
              <div className="mt-3 space-y-3">
                <p className="text-sm text-slate-600">{c("publicationEmails")}</p>
                <label className="flex gap-3 text-sm">
                  <input
                    type="checkbox"
                    checked={!!reviewed[run.id]}
                    onChange={(e) =>
                      setReviewed({ ...reviewed, [run.id]: e.target.checked })
                    }
                  />
                  {c("review")}
                </label>
                <button
                  disabled={busy || !reviewed[run.id] || !locales.every(language => run.academy_posts?.academy_post_translations.some(version => version.locale === language && version.quality_passed))}
                  className={button}
                  onClick={() =>
                    action({ action: "publish", post_id: run.post_id })
                  }
                >
                  {c("publish")}
                </button>
              </div>
            )}
          </details>
        ))}
      </div>
    </section>
  );
}
