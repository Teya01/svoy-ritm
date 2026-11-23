/**
 * Functional frontend checks in a minimal document adapter. These tests run
 * application handlers and the real scheduler; they do NOT claim browser,
 * layout, accessibility-tree, or screenshot verification.
 * Run: node --test tests/app.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as scheduler from '../public/scheduler.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sourcePath = new URL('../public/app.mjs', import.meta.url);
const content = JSON.parse(readFileSync(new URL('../data/content.json', import.meta.url), 'utf8'));
const initial = JSON.parse(execFileSync(process.env.PYTHON || 'python3', [
  '-c', 'import json,server; print(json.dumps(server.initial_state(),ensure_ascii=False))',
], { cwd: root, encoding: 'utf8' }));
const fixedNow = '2026-11-24T00:00:00.000Z';

function harness() {
  const nodes = new Map();
  const listeners = new Map();
  const storage = new Map();
  const blobs = [];
  const downloads = [];
  const requests = [];
  let responseFactory = async (path, options = {}) => {
    requests.push({ path, options });
    if (options.method === 'PUT') {
      const body = JSON.parse(options.body);
      return { ok: true, status: 200, json: async () => ({ ...body, revision: body.revision + 1 }) };
    }
    const result = path === '/api/state' ? initial : path === '/api/content' ? content : { llmConfigured: false };
    return { ok: true, status: 200, json: async () => structuredClone(result) };
  };
  function element(selector = '') {
    return {
      selector, innerHTML: '', textContent: '', dataset: {}, value: '', disabled: false,
      style: {}, classList: { values: new Set(), add(...x) { x.forEach(v => this.values.add(v)); }, remove(...x) { x.forEach(v => this.values.delete(v)); } },
      focus() {}, select() {}, setSelectionRange() {}, scrollTo() {}, remove() {}, reset() {},
      querySelector() { return null; }, querySelectorAll() { return []; },
      click() { downloads.push({ filename: this.download, url: this.href }); },
    };
  }
  const document = {
    body: { style: {}, append() {} }, activeElement: null, hidden: false,
    addEventListener(name, fn) { (listeners.get(name) || listeners.set(name, []).get(name)).push(fn); },
    querySelector(selector) {
      if (selector === '.modal') return null;
      if (!nodes.has(selector)) nodes.set(selector, element(selector));
      return nodes.get(selector);
    },
    querySelectorAll() { return []; }, createElement() { return element(); },
  };
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return Date.parse(fixedNow); }
  }
  class CapturingURL extends URL {
    static createObjectURL(blob) { blobs.push(blob); return `blob:test-${blobs.length}`; }
    static revokeObjectURL() {}
  }
  class FormAdapter {
    constructor(form) { this.fields = form.fields || {}; }
    get(name) { const v = this.fields[name]; return Array.isArray(v) ? v[0] : v ?? null; }
    getAll(name) { const v = this.fields[name]; return v === undefined ? [] : Array.isArray(v) ? v : [v]; }
    has(name) { return Object.hasOwn(this.fields, name); }
  }
  const sandbox = {
    ...scheduler, Date: FixedDate, URL: CapturingURL, Blob, TextEncoder, crypto: { randomUUID },
    document, FormData: FormAdapter, location: { hash: '' }, history: { replaceState() {} },
    localStorage: { getItem: k => storage.get(k) || null, setItem: (k, v) => storage.set(k, v) },
    window: { scrollTo() {}, open() {} }, navigator: { clipboard: { async writeText() {} } },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1,
    fetch: (...args) => responseFactory(...args),
    __initial: structuredClone(initial), __content: structuredClone(content),
    console,
  };
  const context = vm.createContext(sandbox);
  const source = readFileSync(sourcePath, 'utf8')
    .replace(/^import[^\n]+\n/, '')
    .replace(/void init\(\);\s*$/, '');
  vm.runInContext(source, context, { filename: 'app.mjs' });
  const run = code => vm.runInContext(code, context);
  run("state=normalize(__initial); content=__content; mode='offline'; selectedDate='2026-11-24'; weekStart='2026-11-23'; replan(false);");
  return {
    run, nodes, storage, blobs, downloads, requests,
    json(code) { return JSON.parse(run(`JSON.stringify(${code})`)); },
    setFetch(factory) { responseFactory = factory; },
    async click(dataset) {
      const el = element(); el.dataset = dataset;
      for (const listener of listeners.get('click') || []) await listener({ target: { closest: () => el } });
      await run('savePromise.catch(()=>{})');
    },
    async submit(id, fields, dataset = {}) {
      const form = { id, fields, dataset, reset() {} };
      for (const listener of listeners.get('submit') || []) await listener({ target: form, preventDefault() {} });
      await run('savePromise.catch(()=>{})');
    },
  };
}

function isolateTasks(h) {
  h.run('state.tasks=[];state.lectures=[];state.events=[];state.completedIds=[];replan(false);');
}
function taskForm(overrides = {}) {
  return { title: 'Проверить спецификацию', category: 'work', minutes: '100', deadline: '2026-11-25T18:00', priority: 'high', chunkMinutes: '50', notes: 'Готово после проверки схемы.', url: '', ...overrides };
}

test('all ten views and three meal tabs render against the actual imported snapshot', () => {
  const h = harness();
  assert.equal(h.json('state.lectures.length'), initial.lectures.length);
  assert.equal(h.json('state.tasks.length'), initial.tasks.length);
  for (const name of ['home', 'plan', 'tasks', 'study', 'meals', 'health', 'olympiads', 'finance', 'coach', 'settings']) {
    h.run(`page=${JSON.stringify(name)};render();`);
    const html = h.nodes.get('#app').innerHTML;
    assert.match(html, /<h1>/, name);
    assert.ok(html.length > 1000, name);
    assert.doesNotMatch(html, /(?:>undefined<|NaN|\[object Object\])/, name);
  }
  for (const tab of ['menu', 'shopping', 'prep']) {
    const html = h.run(`mealTab=${JSON.stringify(tab)};mealsView();`);
    assert.ok(html.includes(tab === 'menu' ? 'Понедельник' : tab === 'shopping' ? '36' : 'Заготовки'));
  }
});

test('creating a work task through the submit handler allocates exactly the requested minutes before its deadline', async () => {
  const h = harness(); isolateTasks(h);
  await h.submit('task-form', taskForm());
  const task = h.json('state.tasks[0]');
  assert.equal(task.title, 'Проверить спецификацию');
  const events = h.json('state.events.filter(e=>e.taskId===state.tasks[0].id)');
  assert.equal(events.reduce((n, e) => n + (Date.parse(e.end) - Date.parse(e.start)) / 60000, 0), 100);
  for (const e of events) {
    assert.ok(Date.parse(e.end) <= Date.parse(task.deadline));
    const from = scheduler.localTime(e.start, 'Asia/Novosibirsk');
    const to = scheduler.localTime(e.end, 'Asia/Novosibirsk');
    assert.ok(from >= '13:00' && to <= '22:00');
    assert.ok(to <= '14:00' || from >= '15:00');
  }
});

test('whole-task done and undo survive a full replan without stale completed flags', async () => {
  const h = harness(); isolateTasks(h);
  await h.submit('task-form', taskForm());
  const id = h.json('state.tasks[0].id');
  await h.click({ completeTask: id });
  assert.equal(h.json('state.tasks[0].status'), 'done');
  assert.ok(h.json('state.events.filter(e=>e.taskId===state.tasks[0].id).every(isDone)'));
  await h.click({ completeTask: id });
  assert.equal(h.json('state.tasks[0].status'), 'todo');
  assert.ok(h.json('state.events.filter(e=>e.taskId===state.tasks[0].id).every(e=>!isDone(e))'));
  assert.equal(h.json('state.completedIds.length'), 0);
});

test('partial-event completion and undo preserve total duration without completing the entire task', async () => {
  const h = harness(); isolateTasks(h);
  await h.submit('task-form', taskForm());
  const block = h.json('state.events.find(e=>e.taskId===state.tasks[0].id)');
  const id = block.id;
  const blockMinutes = (Date.parse(block.end) - Date.parse(block.start)) / 60000;
  await h.click({ completeEvent: id });
  assert.equal(h.json('state.tasks[0].status'), 'todo');
  assert.equal(h.json('state.events.filter(e=>e.taskId===state.tasks[0].id&&isDone(e)).reduce((s,e)=>s+mins(e),0)'), blockMinutes);
  assert.equal(h.json('state.events.filter(e=>e.taskId===state.tasks[0].id).reduce((s,e)=>s+mins(e),0)'), 100);
  await h.click({ completeEvent: id });
  assert.equal(h.json('state.events.filter(e=>e.taskId===state.tasks[0].id&&isDone(e)).length'), 0);
  assert.equal(h.json('state.events.filter(e=>e.taskId===state.tasks[0].id).reduce((s,e)=>s+mins(e),0)'), 100);
});

test('pinned task allocation stays at its exact time after urgent work is added', async () => {
  const h = harness(); isolateTasks(h);
  await h.submit('task-form', taskForm({ priority: 'low' }));
  const event = h.json('state.events.find(e=>e.taskId===state.tasks[0].id)');
  await h.click({ pinEvent: event.id });
  await h.submit('task-form', taskForm({ title: 'Срочная задача', minutes: '50', deadline: '2026-11-24T17:00' }));
  const pinned = h.json(`state.events.find(e=>e.id===${JSON.stringify(event.id)})`);
  assert.equal(pinned.start, event.start);
  assert.equal(pinned.end, event.end);
  assert.equal(pinned.pinned, true);
});

test('right quiz answer persists lesson progress and closes the related scheduled learning task', async () => {
  const h = harness(); isolateTasks(h);
  h.run('state.settings.learningInitialized=false;seedLearning();replan(false);');
  const lesson = content.investmentLessons[0];
  await h.click({ lessonAnswer: lesson.id, option: String(lesson.correctIndex) });
  assert.equal(h.json(`state.investmentProgress[${JSON.stringify(lesson.id)}].passed`), true);
  assert.equal(h.json(`state.tasks.find(t=>t.lessonId===${JSON.stringify(lesson.id)}).status`), 'done');
});

test('user-entered task names and chat messages are escaped, unsafe URL protocols are rejected', () => {
  const h = harness();
  const malicious = '<img src=x onerror="alert(1)"> & \'test\'';
  h.run(`state.tasks.push({id:'xss-task',title:${JSON.stringify(malicious)},category:'work',minutes:25,status:'todo'});page='tasks';render();`);
  const html = h.nodes.get('#app').innerHTML;
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=&quot;/);
  assert.equal(h.run("safeUrl('javascript:alert(1)')"), '');
  assert.equal(h.run("safeUrl('data:text/html,secret')"), '');
  h.run(`getChat().messages.push({role:'user',content:${JSON.stringify(malicious)}});page='coach';render();`);
  assert.doesNotMatch(h.nodes.get('#app').innerHTML, /<img src=x/);
});

test('ICS export emits UTC instants, escapes event text and folds UTF-8 lines without splitting characters', async () => {
  const h = harness(); isolateTasks(h);
  await h.submit('task-form', taskForm({ title: 'Спецификация; проверить, согласовать\\продолжить '.repeat(5) }));
  h.run('exportICS();');
  assert.equal(h.blobs.length, 1);
  const text = await h.blobs[0].text();
  assert.match(text, /^BEGIN:VCALENDAR\r\n/);
  assert.match(text, /DTSTART:\d{8}T\d{6}Z/);
  assert.match(text, /Спецификация\\;/);
  assert.match(text, /проверить\\,/);
  assert.doesNotMatch(text, /\uFFFD/);
  for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line);
  assert.match(h.downloads[0].filename, /\.ics$/);
});

test('form helper actions do not submit the surrounding settings or restore form', () => {
  const h = harness();
  const html = h.run("button('Экспорт','export-state')");
  assert.match(html, /<button\b[^>]*type="button"/);
});

test('sequential queued saves use the preceding returned revision and retain the later user changes', async () => {
  const h = harness(); h.run("mode='server';state.revision=7;");
  let expected = 7;
  h.setFetch(async (path, options) => {
    const saved = JSON.parse(options.body);
    assert.equal(saved.revision, expected);
    expected += 1;
    return { ok: true, status: 200, json: async () => ({ ...saved, revision: expected }) };
  });
  await h.run("state.settings.displayName='Первая версия';const p1=persist();state.settings.displayName='Вторая версия';const p2=persist();Promise.all([p1,p2]);");
  assert.equal(h.json('state.revision'), 9);
  assert.equal(h.json('state.settings.displayName'), 'Вторая версия');
});

test('a 409 save conflict is reported and the local recovery copy remains available', async () => {
  const h = harness(); h.run("mode='server';state.revision=3;state.settings.displayName='Новая локальная правка';");
  h.setFetch(async () => ({ ok: false, status: 409, json: async () => ({ error: 'План обновился.' }) }));
  await h.run('persist();');
  assert.equal(h.json('state.revision'), 3);
  assert.equal(JSON.parse(h.storage.get('svoy-ritm-backup-v1')).settings.displayName, 'Новая локальная правка');
  assert.match(h.nodes.get('#toast').textContent, /другой вкладке|обновился|Конфликт/i);
});

test('malformed imported chat records are rejected before replacing a usable offline plan', async () => {
  const h = harness();
  h.run("state.settings.displayName='Сохранённый план';document.querySelector('#import-file');page='settings';");
  const broken = structuredClone(initial);
  broken.settings.displayName = 'Повреждённый импорт';
  broken.chats = [null];
  const text = JSON.stringify(broken);
  h.nodes.get('#import-file').files = [{ size: Buffer.byteLength(text), text: async () => text }];
  await h.submit('import-form', {});
  assert.equal(h.json('state.settings.displayName'), 'Сохранённый план');
  assert.ok(h.nodes.get('#import-error')?.textContent);
  assert.doesNotThrow(() => h.run("page='coach';render();"));
});
