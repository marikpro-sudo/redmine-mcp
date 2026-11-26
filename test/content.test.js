import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { RedmineClient } from '../src/client.js';
import { RedmineService } from '../src/service.js';
import { createMcpServer } from '../src/mcp-server.js';

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'redmine-content-test-'));
  t.after(() => rm(root, { recursive: true }));
  const state = { puts: [], posts: [], nextNews: 10,
    pages: { 'Инструменты': { title: 'Инструменты', version: 3, text: '# Инструменты\n\nстарый текст\n', author: { id: 8, name: 'Other' }, updated_on: '2026-01-01T00:00:00Z' } },
    news: [{ id: 5, title: 'Старая', summary: null, description: 'было', author: { id: 8, name: 'Other' }, project: { id: 3, name: 'SAP' }, created_on: '2026-01-01T00:00:00Z' }] };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const json = (data, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const body = async () => { const c = []; for await (const x of req) c.push(x); return JSON.parse(Buffer.concat(c).toString()); };
    const path = decodeURIComponent(url.pathname);
    if (path === '/users/current.json') return json({ user: { id: 7, login: 'dev', firstname: 'Dev' } });
    if (path === '/projects/sap.json') return json({ project: { id: 3, name: 'SAP', enabled_modules: [{ name: options.noNews ? 'wiki' : 'news' }] } });
    if (path === '/projects/sap/wiki/index.json') return json({ wiki_pages: Object.values(state.pages).map(p => ({ title: p.title, version: p.version, updated_on: p.updated_on, ...(p.parent ? { parent: { title: p.parent } } : {}) })) });
    const wiki = /^\/projects\/sap\/wiki\/([^/]+)(?:\/(\d+))?\.json$/.exec(path);
    if (wiki && req.method === 'GET') {
      const page = state.pages[wiki[1]];
      return page ? json({ wiki_page: { ...page, parent: page.parent ? { title: page.parent } : undefined } }) : json({}, 404);
    }
    if (wiki && req.method === 'PUT') {
      const { wiki_page: w } = await body(); state.puts.push({ title: wiki[1], ...w });
      if (options.rejectPut) return json({}, options.rejectPut);
      const page = state.pages[wiki[1]];
      if (page && w.version !== page.version) return json({}, 409);
      if (!options.ignoreWrite) {
        state.pages[wiki[1]] = { title: wiki[1], text: w.text, version: (page?.version ?? 0) + 1, author: { id: 7, name: 'Dev' }, parent: page?.parent ?? w.parent_title, updated_on: '2026-02-01T00:00:00Z' };
      }
      if (!page) return json({ wiki_page: state.pages[wiki[1]] }, 201);
      res.writeHead(204); return res.end();
    }
    if (path === '/projects/sap/news.json' && req.method === 'GET') {
      const offset = Number(url.searchParams.get('offset') || 0); const limit = Number(url.searchParams.get('limit') || 25);
      const sorted = [...state.news].sort((a, b) => b.id - a.id);
      return json({ news: sorted.slice(offset, offset + limit), total_count: sorted.length, offset, limit });
    }
    if (path === '/projects/sap/news.json' && req.method === 'POST') {
      const { news } = await body(); state.posts.push(news);
      if (options.rejectPost) return json({}, options.rejectPost);
      if (!options.ignoreWrite) state.news.push({ id: state.nextNews++, ...news, author: { id: 7, name: 'Dev' }, project: { id: 3, name: 'SAP' }, created_on: '2026-02-01T00:00:00Z' });
      res.writeHead(204); return res.end();
    }
    json({}, 404);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  const config = { baseUrl: `http://127.0.0.1:${server.address().port}/`, apiKey: 'fake', stateDir: join(root, 'state'), defaultProject: 'sap',
    timeoutMs: 2000, maxJsonBytes: 1000000, maxAttachmentBytes: 5000000, maxUploadBytes: 1000000, timeZone: 'Asia/Almaty', maxPages: 100 };
  return { service: new RedmineService(new RedmineClient(config)), state, root };
}
const apply = (service, plan) => service.invoke('redmine_apply_change', { operation_id: plan.operation_id });

test('wiki read: index and page text', async t => {
  const { service } = await fixture(t);
  const list = await service.invoke('redmine_list_wiki_pages', {});
  assert.equal(list.total, 1); assert.equal(list.pages[0].title, 'Инструменты'); assert.match(list.pages[0].url, /wiki\/%D0%98/);
  const page = await service.invoke('redmine_get_wiki_page', { title: 'Инструменты' });
  assert.equal(page.version, 3); assert.match(page.text, /старый текст/);
  await assert.rejects(service.invoke('redmine_get_wiki_page', { title: 'Нет' }), { code: 'NOT_FOUND' });
  await assert.rejects(service.invoke('redmine_get_wiki_page', { title: 'a/b' }), { code: 'INVALID_ARGUMENTS' });
});

test('wiki update: draft writes nothing; apply sends version once and verifies text', async t => {
  const { service, state } = await fixture(t);
  const plan = await service.invoke('redmine_prepare_wiki_page', { title: 'Инструменты', text: '# Инструменты\n\nновый текст\n', comments: 'обновил' });
  assert.equal(plan.action, 'update_wiki_page'); assert.equal(plan.base_version, 3);
  assert.deepEqual(plan.change.removed, ['старый текст']); assert.deepEqual(plan.change.added, ['новый текст']);
  assert.equal(state.puts.length, 0);
  const result = await apply(service, plan);
  assert.equal(result.state, 'applied'); assert.equal(result.version, 4);
  assert.deepEqual(state.puts, [{ title: 'Инструменты', text: '# Инструменты\n\nновый текст\n', comments: 'обновил', version: 3 }]);
  assert.equal((await apply(service, plan)).replayed, true); assert.equal(state.puts.length, 1);
});

test('wiki create from text_file with parent; same text is NO_CHANGES; Textile refused', async t => {
  const { service, state, root } = await fixture(t);
  const file = join(root, 'page.md'); await writeFile(file, '﻿## Установка\r\n\r\n- шаг\r\n');
  const plan = await service.invoke('redmine_prepare_wiki_page', { title: 'Установка', text_file: file, parent_title: 'Инструменты' });
  assert.equal(plan.action, 'create_wiki_page'); assert.equal(plan.base_version, null); assert.equal(plan.text_source, file);
  const result = await apply(service, plan);
  assert.equal(result.state, 'applied'); assert.equal(result.version, 1);
  assert.equal(state.puts[0].parent_title, 'Инструменты'); assert.equal(state.puts[0].version, undefined);
  await assert.rejects(service.invoke('redmine_prepare_wiki_page', { title: 'Установка', text: '## Установка\n\n- шаг' }), { code: 'NO_CHANGES' });
  await assert.rejects(service.invoke('redmine_prepare_wiki_page', { title: 'X', text: 'h2. Заголовок' }), { code: 'TEXTILE_MARKUP' });
  await assert.rejects(service.invoke('redmine_prepare_wiki_page', { title: 'X', text: 'a', text_file: file }), { code: 'INVALID_ARGUMENTS' });
  await assert.rejects(service.invoke('redmine_prepare_wiki_page', { title: 'X', text: 'a', parent_title: 'Нет' }), { code: 'NOT_FOUND' });
});

test('wiki: concurrent edit, rejection and ignored write are not success', async t => {
  const a = await fixture(t);
  const plan = await a.service.invoke('redmine_prepare_wiki_page', { title: 'Инструменты', text: 'новое' });
  a.state.pages['Инструменты'].version = 4;
  const conflict = await apply(a.service, plan);
  assert.equal(conflict.state, 'rejected'); assert.equal(conflict.error.code, 'CONFLICT'); assert.equal(a.state.puts.length, 0);
  const b = await fixture(t, { rejectPut: 403 });
  const r = await apply(b.service, await b.service.invoke('redmine_prepare_wiki_page', { title: 'Инструменты', text: 'новое' }));
  assert.equal(r.state, 'rejected'); assert.equal(r.error.code, 'HTTP_403');
  const c = await fixture(t, { ignoreWrite: true });
  const v = await apply(c.service, await c.service.invoke('redmine_prepare_wiki_page', { title: 'Инструменты', text: 'новое' }));
  assert.equal(v.state, 'verification_failed'); assert.deepEqual(v.mismatches, ['text', 'version']);
});

test('news: list, draft writes nothing, apply posts once and finds the new item', async t => {
  const { service, state } = await fixture(t);
  const list = await service.invoke('redmine_list_news', {});
  assert.equal(list.total_count, 1); assert.equal(list.news[0].title, 'Старая');
  const plan = await service.invoke('redmine_prepare_news', { title: 'Обновление dassian', summary: 'Исправлена блокировка', description: '## Что нового\n\n- патч' });
  assert.equal(plan.action, 'create_news'); assert.match(plan.notification_notice, /emails/); assert.equal(state.posts.length, 0);
  const result = await apply(service, plan);
  assert.equal(result.state, 'applied'); assert.equal(result.news_id, 10); assert.match(result.url, /news\/10$/);
  await apply(service, plan); assert.equal(state.posts.length, 1);
});

test('news: disabled module, rejected and unverified posts are not success', async t => {
  const a = await fixture(t, { noNews: true });
  await assert.rejects(a.service.invoke('redmine_prepare_news', { title: 'T', description: 'd' }), { code: 'MODULE_DISABLED' });
  const b = await fixture(t, { rejectPost: 422 });
  const r = await apply(b.service, await b.service.invoke('redmine_prepare_news', { title: 'T', description: 'd' }));
  assert.equal(r.state, 'rejected'); assert.equal(r.error.code, 'HTTP_422');
  const c = await fixture(t, { ignoreWrite: true });
  const v = await apply(c.service, await c.service.invoke('redmine_prepare_news', { title: 'T', description: 'd' }));
  assert.equal(v.state, 'verification_failed'); assert.deepEqual(v.mismatches, ['news']);
  await assert.rejects(c.service.invoke('redmine_prepare_news', { title: 'x'.repeat(61), description: 'd' }), { code: 'INVALID_ARGUMENTS' });
});

test('MCP lists wiki and news tools', async t => {
  const { service } = await fixture(t); const server = createMcpServer(service);
  const client = new Client({ name: 'content-test', version: '1' });
  const [x, y] = InMemoryTransport.createLinkedPair(); await server.connect(x); await client.connect(y);
  t.after(async () => { await client.close(); await server.close(); });
  const tools = (await client.listTools()).tools;
  for (const n of ['redmine_list_wiki_pages', 'redmine_get_wiki_page', 'redmine_list_news', 'redmine_prepare_wiki_page', 'redmine_prepare_news']) assert.ok(tools.some(x => x.name === n), n);
  assert.equal(tools.find(x => x.name === 'redmine_prepare_news').annotations.readOnlyHint, false);
});
