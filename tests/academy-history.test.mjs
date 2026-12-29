import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../app/admin/academia/components/AutomationPanel.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
}).outputText;

function render(run, upcoming_count = 0) {
  const data = {
    settings: { enabled: true, auto_publish: false, next_due_at: '2026-10-26T09:00:00Z', monthly_request_limit: 300, interval_days: 4 },
    ready: { cron: true, provider: true, email: true }, emails: {}, upcoming_count, topics: [], usage: null, runs: [run],
  };
  let stateIndex = 0;
  const exports = {};
  runInNewContext(compiled, { exports, require(name) {
    if (name === 'react') return { ...React, useEffect() {}, useCallback: fn => fn, useRef: value => ({ current: value }),
      useState: initial => [stateIndex++ === 0 ? data : initial, () => {}] };
    if (name === '@/lib/i18n/client') return { useI18n: () => ({ locale: 'pt' }) };
    if (name === '@/lib/authenticated-fetch') return { authenticatedFetch() { throw new Error('Unexpected network call'); } };
    if (name.startsWith('@/lib/')) return require(`../lib/${name.slice('@/lib/'.length)}`);
    if (name === './TopicCalendar') return { default: () => null };
    if (name === './ArticleGenerationButton') return { default: () => React.createElement('button', null, 'Gerar novamente') };
    if (name === './ArticleDeleteButton') return { default: props => React.createElement('button', null, props.postId ? 'Eliminar artigo' : 'Eliminar tentativa') };
    return require(name);
  } });
  return renderToStaticMarkup(React.createElement(exports.default, { onChanged: async () => {}, onGenerated: async () => {}, onReview() {}, revision: 0 }));
}

const failed = {
  id: 'failed-regeneration', post_id: null, status: 'failed', attempts: 2,
  created_at: '2026-10-22T15:32:52Z', error_code: 'source_unavailable', input_tokens: 0, output_tokens: 0,
  sources: [], academy_topics: { title: 'Como definir um plano de aprendizagem profissional' },
  academy_posts: null, regenerated_from: 'original-run', original: { post_id: 'original-post', status: 'published' },
};

test('failed regeneration explains the source error and keeps access to the published original', () => {
  const html = render(failed);
  for (const text of ['Tentativa de nova versão', 'Não consegui ler nenhuma das fontes', 'O artigo original já está publicado', 'Ler artigo original', 'Repetir geração', 'Gerar novamente', 'Eliminar tentativa']) assert.ok(html.includes(text), text);
  assert.ok(!html.includes('source_unavailable'));
  assert.ok(!html.includes('Ainda por gerar'), 'do not show six unusable language buttons without a draft');
});

test('a partial draft still exposes saved versions and retries only missing versions', () => {
  const html = render({ ...failed, post_id: 'partial-post', regenerated_from: null, original: null,
    error_code: 'provider_output_empty_en', academy_posts: { academy_post_translations: [{ locale: 'pt', quality_passed: true }] } });
  assert.ok(html.includes('Repetir versões em falta'));
  assert.ok(html.includes('Ler versão'));
  assert.ok(html.includes('Eliminar artigo'));
  assert.ok(!html.includes('Ler artigo original'));
});

test('empty calendar is visible without expanding history and does not promise a stale generation date', () => {
  const empty = render(failed);
  assert.match(empty,/Já usei todos os temas disponíveis/);
  assert.doesNotMatch(empty,/Próximo tema a partir de/);
  assert.match(render(failed, 2),/poucos temas em reserva/);
  const ready = render(failed, 24);
  assert.match(ready,/Temas por preparar: 24/);
  assert.match(ready,/Próximo tema a partir de/);
  assert.doesNotMatch(ready,/poucos temas em reserva/);
});

test('the first panel shows progress, exposes review before settings and removes the shortcut after publication', () => {
  const article = {
    ...failed, id: 'new-run', post_id: 'new-post', regenerated_from: null, original: null, error_code: null,
    academy_posts: { title: 'Como escrever uma carta', academy_post_translations: [
      { locale: 'pt', quality_passed: true }, { locale: 'fr', quality_passed: false },
    ] },
  };
  const top = status => render({ ...article, status }, 23).split('Temas por preparar')[0];
  assert.match(top('running'), /Versões prontas: 1\/6/);
  assert.doesNotMatch(top('running'), /Ir para a aprovação/);
  assert.match(top('review'), /Aguarda aprovação.*Como escrever uma carta.*Ler e rever versões.*href="#academy-run-new-run"/);
  assert.match(top('published'), /Última geração · Publicado/);
  assert.doesNotMatch(top('published'), /Aguarda aprovação|Ir para a aprovação/);
  assert.match(top('failed'), /Ver o que falhou/);
});
