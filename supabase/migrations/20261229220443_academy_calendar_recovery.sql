-- Restore the editorial queue without reusing processed, deleted or disabled topics.
-- New manually entered topics (priority 100) take precedence over this reserve.
with sources as (
  select 'https://europass.europa.eu/en/create-europass-cv' as cv,
    'https://europass.europa.eu/en/create-europass-cover-letter' as letter,
    'https://europass.europa.eu/en/learn-europe/plan-your-learning' as learning,
    'https://europass.europa.eu/en/work-europe' as work,
    'https://europass.europa.eu/en/europass-tools/test-your-digital-skills' as digital,
    'https://www.ilo.org/topics-and-sectors/apprenticeships' as apprenticeship,
    'https://www.ilo.org/topics-and-sectors/skills-and-lifelong-learning' as skills,
    'https://europass.europa.eu/en/learn-europe' as study
)
insert into public.academy_topics(title,category,audience,priority,source_urls)
select t.title,t.category,t.audience,100+t.position,jsonb_build_array(t.first_url,t.second_url)
from sources s cross join lateral (values
 (1,'O que escrever na carta de apresentação sem repetir o CV','Candidaturas','Candidatos',s.letter,s.cv),
 (2,'Que tarefas confiar a um aprendiz nas primeiras semanas de trabalho','Empresas e Recrutamento','Empresas',s.apprenticeship,s.skills),
 (3,'Como mostrar no CV o que aprendi em trabalho voluntário','CV e Perfil','Candidatos',s.learning,s.cv),
 (4,'Como escolher uma formação a partir das tarefas que ainda não domino','Skills','Todos',s.learning,s.digital),
 (5,'O que comparar ao receber candidaturas com percursos académicos diferentes','Empresas e Recrutamento','Empresas',s.study,s.skills),
 (6,'Como organizar os documentos para procurar emprego noutro país europeu','Carreira','Candidatos',s.work,s.cv),
 (7,'Como explicar uma pausa no percurso profissional sem expor a vida pessoal','CV e Perfil','Candidatos',s.cv,s.work),
 (8,'Como escolher um tutor e definir objetivos para uma aprendizagem em contexto de trabalho','Empresas e Recrutamento','Empresas',s.apprenticeship,s.learning),
 (9,'O que fazer depois de avaliar as minhas competências digitais','Skills','Candidatos',s.digital,s.learning),
 (10,'Como adaptar a mesma candidatura a duas funções diferentes na mesma empresa','Candidaturas','Candidatos',s.letter,s.cv),
 (11,'Como distinguir uma competência que se pode ensinar de um requisito de entrada','Empresas e Recrutamento','Empresas',s.skills,s.apprenticeship),
 (12,'Como aproveitar um trabalho de verão para procurar o primeiro emprego na minha área','Primeiro Emprego','Candidatos',s.cv,s.learning),
 (13,'Como explicar a uma empresa estrangeira o que aprendi no meu curso','Carreira','Candidatos',s.study,s.work),
 (14,'Como identificar necessidades de formação numa equipa pequena','Empresas e Recrutamento','Empresas',s.skills,s.learning),
 (15,'Como escolher entre um curso curto e um projeto prático para aprender uma ferramenta','Skills','Todos',s.digital,s.study),
 (16,'Como preparar uma candidatura a um estágio quando ainda estou a estudar','Primeiro Emprego','Candidatos',s.letter,s.study),
 (17,'Como avaliar o progresso de um aprendiz com exemplos do trabalho diário','Empresas e Recrutamento','Empresas',s.apprenticeship,s.skills),
 (18,'O que retirar de um CV extenso para o tornar mais fácil de ler','CV e Perfil','Candidatos',s.cv,s.letter),
 (19,'Como acompanhar várias candidaturas sem trocar versões do CV e da carta','Candidaturas','Candidatos',s.work,s.cv),
 (20,'Como preparar uma conversa sobre mobilidade interna a partir de competências transferíveis','Carreira','Todos',s.skills,s.learning),
 (21,'Como descrever uma ferramenta digital através de uma tarefa que sei executar','Skills','Candidatos',s.digital,s.cv),
 (22,'Como planear a passagem de conhecimentos entre dois colegas','Empresas e Recrutamento','Empresas',s.skills,s.apprenticeship),
 (23,'Que perguntas fazer antes de escolher uma experiência de aprendizagem no estrangeiro','Carreira','Candidatos',s.study,s.work),
 (24,'Como ligar uma necessidade da empresa a um exemplo concreto na candidatura','Candidaturas','Candidatos',s.letter,s.work)
) as t(position,title,category,audience,first_url,second_url)
where not exists(select 1 from public.academy_posts p where lower(btrim(p.title))=lower(t.title))
on conflict (title) do nothing;

-- Keep the current slot due for one recovery run, never replay the missed ones.
update public.academy_automation_settings
set next_due_at=(date_trunc('day',now() at time zone 'UTC')+interval '9 hours') at time zone 'UTC',
    updated_at=now()
where id and enabled and next_due_at < (date_trunc('day',now() at time zone 'UTC') at time zone 'UTC')
  and not exists(select 1 from public.academy_generation_runs where status in ('running','queued','failed'));

create or replace function public.academy_claim_run(retry_id uuid default null, manual boolean default false) returns jsonb language plpgsql security invoker set search_path='' as $$
declare cfg public.academy_automation_settings; r public.academy_generation_runs; topic uuid; used integer; month_key date=date_trunc('month',now() at time zone 'UTC')::date;
begin
 select * into cfg from public.academy_automation_settings where id=true for update;
 if retry_id is null and not manual and not cfg.enabled then return jsonb_build_object('reason','paused'); end if;
 update public.academy_generation_runs set status='failed',error_code='worker_timeout',lease_token=null,lease_until=null where status='running' and lease_until<=now();
 if exists(select 1 from public.academy_generation_runs where status='running' and lease_until>now()) then return jsonb_build_object('reason','already_running'); end if;
 if retry_id is not null then
   select * into r from public.academy_generation_runs where id=retry_id and status in ('failed','queued','running') and (attempts<3 or manual) for update;
   if r.id is null then return jsonb_build_object('reason','not_retryable'); end if;
 else
   select * into r from public.academy_generation_runs where status in ('queued','failed','running') and attempts<3
     -- Recovery probes may start a missed slot, but may not spend all three
     -- automatic attempts on the same day. Explicit admin retries are unaffected.
     and (manual or status='queued' or started_at is null or
       ((now() at time zone 'UTC')::time >= time '09:00'
        and (started_at at time zone 'UTC')::date < (now() at time zone 'UTC')::date))
     order by created_at,id limit 1 for update;
   if r.id is null and not manual and exists (
     select 1 from public.academy_generation_runs where status='failed' and attempts<3
   ) then return jsonb_build_object('reason','retry_pending'); end if;
 end if;
 if r.id is null and not manual and cfg.next_due_at>now() then return jsonb_build_object('reason','not_due'); end if;
 insert into public.academy_monthly_usage(month) values(month_key) on conflict do nothing;
 select reserved_requests into used from public.academy_monthly_usage where month=month_key for update;
 if used+6>cfg.monthly_request_limit then return jsonb_build_object('reason','monthly_limit'); end if;
 if r.id is null then
  select t.id into topic from public.academy_topics t where t.enabled and not exists(select 1 from public.academy_generation_runs g where g.topic_id=t.id) order by t.priority,t.created_at,t.id limit 1;
  if topic is null then return jsonb_build_object('reason','calendar_empty'); end if;
  insert into public.academy_generation_runs(topic_id,slot_at,preview_only) values(topic,cfg.next_due_at,manual) returning * into r;
  -- Keep the configured spacing at 09:00 UTC across months, time zones and cron delays. Never catch up in a burst.
  update public.academy_automation_settings set next_due_at=greatest(next_due_at,(date_trunc('day',now() at time zone 'UTC')+interval '9 hours') at time zone 'UTC')+make_interval(hours=>cfg.interval_days*24),updated_at=now() where id;
 end if;
 update public.academy_monthly_usage set reserved_requests=reserved_requests+6 where month=month_key;
 update public.academy_generation_runs set status='running',preview_only=preview_only or manual,attempts=attempts+1,lease_token=gen_random_uuid(),lease_until=now()+interval '10 minutes',started_at=now(),error_code=null where id=r.id returning * into r;
 return to_jsonb(r) || jsonb_build_object('suggest_topics',
   not r.preview_only and r.regenerated_from is null and r.post_id is null and
   (select count(*) from (select 1 from public.academy_topics t where t.enabled and not exists
      (select 1 from public.academy_generation_runs g where g.topic_id=t.id) limit 12) upcoming)<12);
end $$;
revoke all on function public.academy_claim_run(uuid,boolean) from public,anon,authenticated;
grant execute on function public.academy_claim_run(uuid,boolean) to service_role;

-- Only the generation worker may add follow-up ideas. The worker supplies
-- validated titles, never model-provided URLs, roles, priorities or categories.
create function public.academy_extend_calendar(run_id uuid, token uuid, ideas jsonb)
returns integer language plpgsql security invoker set search_path='' as $$
declare
  source_topic public.academy_topics;
  available integer;
  added integer := 0;
  idea text;
  proposal text;
  key_title text;
begin
  perform 1 from public.academy_automation_settings where id and enabled for update;
  if not found or jsonb_typeof(ideas) is distinct from 'array' then return 0; end if;
  select t.* into source_topic from public.academy_generation_runs r
    join public.academy_topics t on t.id=r.topic_id
    where r.id=run_id and r.lease_token=token and r.status='running' and r.lease_until>now()
      and r.post_id is not null and r.regenerated_from is null and not r.preview_only
      and exists(select 1 from public.academy_post_translations p where p.post_id=r.post_id and p.locale='pt' and p.quality_passed)
    for update of r;
  if not found then return 0; end if;
  select count(*) into available from public.academy_topics t where t.enabled and not exists
    (select 1 from public.academy_generation_runs r where r.topic_id=t.id);
  if available>=12 then return 0; end if;

  for idea in select value from jsonb_array_elements_text(ideas) limit 3 loop
    exit when available+added>=12 or added>=2;
    proposal := btrim(regexp_replace(idea,'[[:space:]]+',' ','g'));
    if proposal is null or char_length(proposal) not between 24 and 130
       or proposal ~* '(https?[:/]|www[.]|[<>@{}]|[[:digit:]]{4}|[[:cntrl:]])' then continue; end if;
    key_title := regexp_replace(lower(proposal),'[^[:alnum:]]','','g');
    if char_length(key_title)<15 or exists (
      select 1 from public.academy_topics t where regexp_replace(lower(t.title),'[^[:alnum:]]','','g')=key_title
      union all
      select 1 from public.academy_posts p where regexp_replace(lower(p.title),'[^[:alnum:]]','','g')=key_title
    ) then continue; end if;
    insert into public.academy_topics(title,category,audience,priority,source_urls)
      values(proposal,source_topic.category,source_topic.audience,200,source_topic.source_urls)
      on conflict (title) do nothing;
    if found then added:=added+1; end if;
  end loop;
  return added;
end $$;

revoke all on function public.academy_extend_calendar(uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.academy_extend_calendar(uuid,uuid,jsonb) to service_role;
