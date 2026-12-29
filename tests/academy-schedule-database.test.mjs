import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const migration = new URL('../supabase/migrations/20261025215806_academy_four_day_schedule.sql', import.meta.url);
async function fixture(limit = 120) {
  const db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    grant usage on schema public to anon,authenticated,service_role;
    create schema auth; create function auth.uid() returns uuid language sql as 'select null::uuid';
    create table profiles(id uuid primary key,role text); grant select on profiles to authenticated;
    create table academy_posts(id uuid primary key default gen_random_uuid(),title text,slug text unique,excerpt text,content text,category text,audience text,reading_time text,status text,source_type text,trend_topic text,seo_title text,seo_description text,published_at timestamptz,updated_at timestamptz default now());
    grant all on academy_posts to service_role;`);
  for (const name of ['20261001233305_academy_multilingual_automation','20261011224500_academy_manual_retry','20261018215739_academy_regenerate_draft']) {
    await db.exec(await readFile(new URL(`../supabase/migrations/${name}.sql`, import.meta.url),'utf8'));
  }
  await db.exec(`update academy_automation_settings set enabled=true,monthly_request_limit=${limit},next_due_at=date_trunc('day',now())+interval '1 day 9 hours';
    insert into academy_monthly_usage values(date_trunc('month',now())::date,120);
    insert into academy_posts(title,slug,status,content) values('Existing article','existing','published','Preserved content');`);
  return db;
}

test('four-day migration raises the applied limit, extends the next slot and preserves usage and articles', async () => {
  const db = await fixture();
  try {
    const previous = (await db.query('select next_due_at from academy_automation_settings')).rows[0].next_due_at;
    await db.exec(await readFile(migration,'utf8'));
    const settings = (await db.query('select * from academy_automation_settings')).rows[0];
    assert.equal(settings.interval_days,4);
    assert.equal(settings.monthly_request_limit,300);
    assert.equal(settings.enabled,true);
    assert.equal(settings.auto_publish,false);
    assert.equal(+new Date(settings.next_due_at)-+new Date(previous),2*86_400_000);
    assert.equal((await db.query('select reserved_requests from academy_monthly_usage')).rows[0].reserved_requests,120);
    assert.equal((await db.query('select content from academy_posts')).rows[0].content,'Preserved content');
    for (const role of ['anon','authenticated']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query('select academy_claim_run()'),/permission denied/);
      await assert.rejects(db.query('update academy_automation_settings set monthly_request_limit=600'),/permission denied/);
      await db.exec('reset role');
    }
  } finally { await db.close(); }
});

test('cron uses four days at 09:00 UTC without catch-up, while retries preserve the slot and respect quota', async () => {
  const db = await fixture(450);
  try {
    await db.exec(await readFile(migration,'utf8'));
    assert.equal((await db.query('select monthly_request_limit from academy_automation_settings')).rows[0].monthly_request_limit,450,'preserve a higher configured limit');
    await db.exec("set role service_role; set time zone 'Pacific/Auckland'");
    assert.equal((await db.query('select academy_claim_run() as claim')).rows[0].claim.reason,'not_due');
    await db.exec("update academy_automation_settings set next_due_at=now()-interval '20 days',monthly_request_limit=300");
    const run = (await db.query('select academy_claim_run() as claim')).rows[0].claim;
    assert.ok(run.id,'120 existing reservations no longer block generation');
    const dates = (await db.query("select next_due_at, ((date_trunc('day',now() at time zone 'UTC')+interval '9 hours') at time zone 'UTC')+interval '96 hours' as expected from academy_automation_settings")).rows[0];
    assert.equal(+new Date(dates.next_due_at),+new Date(dates.expected));
    assert.equal((await db.query('select academy_claim_run() as claim')).rows[0].claim.reason,'already_running');
    await db.query("select academy_fail_run($1,$2,'provider_error')",[run.id,run.lease_token]);
    const retry = (await db.query('select academy_claim_run($1,true) as claim',[run.id])).rows[0].claim;
    assert.equal(retry.id,run.id);
    assert.equal(retry.attempts,2);
    assert.equal(+new Date((await db.query('select next_due_at from academy_automation_settings')).rows[0].next_due_at),+new Date(dates.next_due_at));
    await db.query("update academy_generation_runs set status='review',lease_token=null,lease_until=null where id=$1",[run.id]);
    assert.equal((await db.query('select academy_claim_run() as claim')).rows[0].claim.reason,'not_due');
    await db.exec("update academy_monthly_usage set reserved_requests=300; update academy_automation_settings set next_due_at=now()-interval '1 day'");
    assert.equal((await db.query('select academy_claim_run() as claim')).rows[0].claim.reason,'monthly_limit');
    assert.equal((await db.query('select count(*)::int n from academy_generation_runs')).rows[0].n,1);
    await db.exec('update academy_automation_settings set enabled=false');
    assert.equal((await db.query('select academy_claim_run() as claim')).rows[0].claim.reason,'paused');
  } finally { await db.close(); }
});

test('a long-overdue migration resumes at the next daily check and does not create a run', async () => {
  const db = await fixture();
  try {
    await db.exec("update academy_automation_settings set next_due_at=now()-interval '20 days'");
    await db.exec(await readFile(migration,'utf8'));
    const next = (await db.query("select next_due_at>now() and next_due_at<=now()+interval '1 day' as next_check, to_char(next_due_at at time zone 'UTC','HH24:MI') as time from academy_automation_settings")).rows[0];
    assert.equal(next.next_check,true);
    assert.equal(next.time,'09:00');
    assert.equal((await db.query('select count(*)::int n from academy_generation_runs')).rows[0].n,0);
  } finally { await db.close(); }
});

const recovery = new URL('../supabase/migrations/20261229220443_academy_calendar_recovery.sql', import.meta.url);
const originalRetry = new URL('../supabase/migrations/20261229222837_academy_original_retry.sql', import.meta.url);

test('one early retry of a rejected Portuguese original keeps the same slot and respects the quota', async () => {
  const db = await fixture(300);
  try {
    for (const file of [migration, recovery, originalRetry]) await db.exec(await readFile(file, 'utf8'));
    await db.exec('set role service_role; update academy_automation_settings set next_due_at=now()');
    const claim = async () => (await db.query('select academy_claim_run() as claim')).rows[0].claim;
    const due = async () => (await db.query('select next_due_at from academy_automation_settings')).rows[0].next_due_at;
    const fail = run => db.query("select academy_fail_run($1,$2,'invalid_length_pt_585_3731')",[run.id,run.lease_token]);
    const first = await claim();
    const scheduled = await due();
    await fail(first);
    assert.equal((await claim()).reason,'retry_pending');
    await db.exec("update academy_generation_runs set started_at=now()-interval '10 minutes',preview_only=true");
    assert.equal((await claim()).reason,'retry_pending','manual previews do not get an early retry');
    await db.exec("update academy_generation_runs set preview_only=false,error_code='provider_or_generation_failed'");
    assert.equal((await claim()).reason,'retry_pending','unrelated failures wait for the usual backoff');
    await db.exec("update academy_generation_runs set error_code='invalid_length_pt_585_3731'; update academy_automation_settings set monthly_request_limit=126");
    assert.equal((await claim()).reason,'monthly_limit');
    await db.exec('update academy_automation_settings set monthly_request_limit=300');
    const retry = await claim();
    assert.equal(retry.id,first.id);
    assert.equal(retry.topic_id,first.topic_id);
    assert.equal(retry.attempts,2);
    assert.equal((await claim()).reason,'already_running');
    await fail(retry);
    await db.exec("update academy_generation_runs set started_at=now()-interval '10 minutes'");
    assert.equal((await claim()).reason,'retry_pending','no third attempt on the same day');
    assert.equal(+(await due()),+scheduled);
    assert.equal((await db.query('select reserved_requests from academy_monthly_usage')).rows[0].reserved_requests,132);
  } finally { await db.close(); }
});

test('empty calendar recovers one slot and replenishes it only from a leased original, with no extra AI reservations', async () => {
  const db = await fixture(300);
  try {
    await db.exec(await readFile(migration,'utf8'));
    await db.exec(`update academy_automation_settings set next_due_at=now()-interval '12 days';
      insert into academy_generation_runs(topic_id,slot_at,status)
        select id,now()-priority*interval '4 days','published' from academy_topics;`);
    const claim = async () => (await db.query('select academy_claim_run() as claim')).rows[0].claim;
    assert.equal((await claim()).reason,'calendar_empty');
    await db.exec(await readFile(recovery,'utf8'));
    assert.equal((await db.query('select count(*)::int as n from academy_topics')).rows[0].n,48);
    for(const role of ['anon','authenticated']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query("select academy_extend_calendar(null,null,'[]')"),/permission denied/);
      await assert.rejects(db.query('select academy_claim_run()'),/permission denied/);
      await db.exec('reset role');
    }
    await db.exec(`set role service_role;
      update academy_automation_settings set next_due_at=least(next_due_at,now());`);
    const run = await claim();
    assert.ok(run.id);
    assert.equal(run.suggest_topics,false,'no suggestions while the calendar is full');
    assert.equal((await claim()).reason,'already_running');
    const topic = (await db.query('select * from academy_topics where id=$1',[run.topic_id])).rows[0];
    assert.match(topic.title,/carta de apresentação/);
    const ideas = ['Como rever o primeiro parágrafo de uma carta de apresentação',
      'Como organizar a leitura da carta antes de a enviar','Como estruturar uma carta de motivação curta'];
    const extend = async (values, token=run.lease_token) => (await db.query('select academy_extend_calendar($1,$2,$3) as n',[run.id,token,JSON.stringify(values)])).rows[0].n;
    await db.query("update academy_generation_runs set post_id=(select id from academy_posts limit 1) where id=$1",[run.id]);
    await db.exec(`insert into academy_post_translations(post_id,locale,title,excerpt,content,seo_title,seo_description,reading_time,quality_passed)
      select id,'pt','Title','Excerpt','Content','SEO','Description','3 min',true from academy_posts;`);
    assert.equal(await extend(ideas),0,'queue already full');
    await db.exec('update academy_topics set enabled=false where priority>101');
    assert.equal(await extend(ideas,run.id),0,'stale lease');
    assert.equal(await extend([topic.title.toUpperCase()+'!', 'Como encontrar trabalho em https://invalid.example', 'Título curto']),0);
    assert.equal(await extend(ideas),2,'bounded batch');
    assert.equal(await extend(ideas.slice(0,2)),0,'do not repeat earlier ideas');
    const rows=(await db.query('select * from academy_topics where priority=200')).rows;
    assert.equal(rows.length,2);
    for(const row of rows) {
      assert.deepEqual(row.source_urls,topic.source_urls);
      assert.equal(row.audience,topic.audience);
      assert.equal(row.category,topic.category);
    }
    await db.query("select academy_fail_run($1,$2,'provider_error')",[run.id,run.lease_token]);
    assert.equal((await claim()).reason,'retry_pending','recovery checks must not burn attempts every few minutes');
    assert.equal(await extend(ideas),0);
    assert.equal((await db.query('select reserved_requests from academy_monthly_usage')).rows[0].reserved_requests,126);
    const retry=(await db.query('select academy_claim_run($1,true) as r',[run.id])).rows[0].r;
    assert.equal(retry.attempts,2);
    assert.equal(retry.suggest_topics,false);
    assert.equal(await extend(ideas,retry.lease_token),0,'manual retries cannot fill the queue');
    await db.query("update academy_generation_runs set status='review' where id=$1",[run.id]);
    assert.equal((await claim()).reason,'not_due');
    assert.equal((await db.query('select count(*)::int n from academy_generation_runs')).rows[0].n,25);
    await db.exec("update academy_automation_settings set next_due_at=now()");
    const next = await claim();
    assert.equal(next.suggest_topics,true,'request suggestions for an automatic original when few topics remain');
    assert.notEqual(next.topic_id,run.topic_id);
  } finally { await db.close(); }
});
