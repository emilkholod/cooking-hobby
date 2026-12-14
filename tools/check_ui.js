#!/usr/bin/env node
/*
 * Headless walk through the UI with jsdom (needs the jsdom package): opens
 * every page, filters «Все рецепты» and the dish pickers by dish type (with
 * search inside a type, the reserve toggle and the greyed remakes), creates plans of both kinds («Неделя», «Набор блюд»), fills a
 * week from the menu, picks dishes through the picker, ticks shopping lines,
 * switches, renames, copies and deletes plans, imports a shared link, adds
 * dishes from a recipe page through «Добавить в план» (sets, weeks, a
 * replaced slot, a remake, a new plan), checks that the list, its shared
 * text and every recipe page show decimals rather than fraction glyphs, checks
 * the sidebar footer (version and data self-check), and starts new pages from the storage of older site
 * versions to check the migration, a reload after it and a plan holding a
 * removed recipe.
 * Pages start the way a browser starts them: index.html loads boot.js, which
 * fetches and checks the data through a simulated network. That network can
 * cut a response or change one byte of it, so the walk also checks the data
 * files against data/manifest.json, a cut or altered data/recipes.js or
 * app.js (the notice and its working «Обновить сайт» with the confirmation),
 * the retry, the length check without crypto.subtle, a broken page chunk,
 * and sw.js run against an in-memory cache: verified precache, nothing
 * unverified cached or served, a failed install, and a recipe page rendered
 * offline from the cache. Last, the update banner «Доступна новая версия
 * сайта» with a simulated navigator.serviceWorker: a waiting worker,
 * «Обновить» (SKIP_WAITING, one reload, plans kept, the toast after it),
 * «Позже», a newer manifest without a waiting worker (the full refresh), the
 * first install and offline (no banner).
 * Prints what it checked and exits non-zero if anything failed.
 * Usage: node tools/check_ui.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const util = require('util');
const nodeCrypto = require('crypto');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');

const site = path.resolve(__dirname, '..');
const BASE = 'https://example.github.io/cookbook/';
const DATA_KEY = 'cookbook.data';
const PLANS_KEY = 'cookbook.plans.v2';
const OLD_PLAN_KEY = 'cookbook.plan.v1';
const LOAD_ERROR = 'Данные сайта загрузились не полностью. Нажмите «Обновить сайт».';
const html = fs.readFileSync(path.join(site, 'index.html'), 'utf8');
let cacheKeyCalls = 0; // calls of caches.keys(): «Обновить сайт» really started

let window;
let doc;
let main;
let shared = null;
let confirmed = [];
let promptAnswer = null;
let pageErrors = []; // uncaught errors of the current page
let consoleErrors = []; // console.error calls of the current page

/*
 * The network the pages and the service worker see: site files from disk,
 * each with its Content-Length. `net.cut[path] = { keep, times }` hands out
 * only the first `keep` bytes under the full Content-Length — a response cut
 * in transit — `times` times (Infinity: always); `net.flip[path]` does the
 * same with one byte changed and the length kept; `net.offline` fails every
 * request, `net.replace[path]` serves other content. `net.log` records the
 * paths asked for, with their query.
 */
const net = { cut: {}, flip: {}, replace: {}, offline: false, log: [] };
function resetNet() {
  Object.assign(net, { cut: {}, flip: {}, replace: {}, offline: false, log: [] });
}
function sitePath(url) {
  const u = new URL(url, BASE);
  return decodeURIComponent(u.pathname.slice(new URL(BASE).pathname.length)) || 'index.html';
}
function takeFault(table, file) {
  const fault = table[file];
  if (!fault || fault.times <= 0) return null;
  fault.times -= 1;
  return fault;
}
function network(url) {
  const file = sitePath(url);
  net.log.push(file + new URL(url, BASE).search);
  if (net.offline) return Promise.reject(new TypeError('network is offline'));
  const full = path.join(site, file);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return Promise.resolve(new Response('not found', { status: 404 }));
  const content = net.replace[file] || fs.readFileSync(full);
  let body = content;
  const cut = takeFault(net.cut, file);
  if (cut) body = content.subarray(0, cut.keep);
  const flip = takeFault(net.flip, file);
  if (flip) {
    body = Buffer.from(content);
    const at = Math.floor(body.length / 2);
    body[at] = body[at] === 0x61 ? 0x62 : 0x61; // 'a' ↔ 'b': same length, another checksum
  }
  return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Length': String(content.length) } }));
}
/** Every request of a page: through the service worker when one controls the page, else straight to the network. */
let worker = null;
function request(url) {
  return worker ? worker.handle(new URL(url, BASE).href) : network(url);
}
class SiteLoader extends ResourceLoader {
  fetch(url) {
    const loading = request(url).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
      return response.arrayBuffer();
    }).then((body) => Buffer.from(body));
    loading.abort = () => {};
    return loading;
  }
}

/**
 * Run sw.js against an in-memory CacheStorage and `network`, through its
 * install and activate steps; returns { caches, installed, handle(url) }.
 * `installed` is false when the install step failed. `options.waits` stops
 * after install, as a worker does while an older one controls the pages:
 * message(data) delivers a page's postMessage, `skipped` counts the calls of
 * self.skipWaiting(), onSkip(fn) runs fn on each, activate() runs the
 * activate step.
 */
async function startWorker(options = {}) {
  const listeners = {};
  const caches = memoryCaches();
  let skipped = 0;
  let onSkip = null;
  const self = {
    location: new URL('sw.js', BASE),
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
    skipWaiting: () => {
      skipped += 1;
      if (onSkip) onSkip();
      return Promise.resolve();
    },
    clients: { claim: () => Promise.resolve() },
  };
  const context = vm.createContext({
    self, caches, Response, Headers, Request, URL, console,
    crypto: nodeCrypto.webcrypto,
    fetch: (input) => network(new URL(typeof input === 'string' ? input : input.url, self.location).href),
  });
  vm.runInContext(fs.readFileSync(path.join(site, 'sw.js'), 'utf8'), context);
  async function run(type) {
    let wait = Promise.resolve();
    listeners[type]({ waitUntil: (p) => (wait = p) });
    await wait;
  }
  let installed = true;
  try {
    await run('install');
    if (!options.waits) await run('activate');
  } catch (e) {
    installed = false;
  }
  return {
    caches,
    installed,
    FILES: context.FILES,
    CACHE: context.CACHE,
    get skipped() {
      return skipped;
    },
    message: (data) => listeners.message({ data }),
    onSkip: (fn) => {
      onSkip = fn;
    },
    activate: () => run('activate'),
    handle(url) {
      let answer = null;
      listeners.fetch({ request: new Request(url), respondWith: (p) => (answer = p) });
      return answer ? Promise.resolve(answer).then((r) => r || Promise.reject(new TypeError('no cached copy'))) : network(url);
    },
  };
}
/** A CacheStorage kept in memory, enough for sw.js: open, keys, delete; put and match with ignoreSearch. */
function memoryCaches() {
  const stores = new Map();
  const keyOf = (req, ignoreSearch) => {
    const u = new URL(typeof req === 'string' ? req : req.url, new URL('sw.js', BASE));
    if (ignoreSearch) u.search = '';
    return u.href;
  };
  function cache() {
    const entries = new Map();
    return {
      entries,
      put: (req, res) => res.arrayBuffer().then((body) => {
        entries.set(keyOf(req), { body, status: res.status, headers: [...res.headers] });
      }),
      match: (req, opts) => {
        const want = keyOf(req, opts && opts.ignoreSearch);
        const hit = [...entries].find(([key]) => (opts && opts.ignoreSearch ? keyOf(key, true) : key) === want);
        return Promise.resolve(hit ? new Response(hit[1].body.slice(0), { status: hit[1].status, headers: hit[1].headers }) : undefined);
      },
    };
  }
  return {
    stores,
    open: (name) => {
      if (!stores.has(name)) stores.set(name, cache());
      return Promise.resolve(stores.get(name));
    },
    keys: () => Promise.resolve([...stores.keys()]),
    delete: (name) => Promise.resolve(stores.delete(name)),
  };
}

/** Wait until `cond()` holds; fails the run after about five seconds. */
async function until(cond, what) {
  for (let i = 0; i < 1000; i++) {
    if (cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for ' + what);
}
/** Wait until the page has filled every part that waits for a page chunk. */
async function settle() {
  await until(() => !main.querySelector('[data-loading]'), 'the page chunk');
}

/**
 * Start a fresh page the way a browser does: index.html, then boot.js loads
 * and checks the data and the app scripts through `request`. `seed` is
 * written to localStorage (as JSON) before the app runs, `raw` as stored
 * strings — a snapshot of a previous page. `options.subtle === false` takes
 * crypto.subtle away, as on a page that is not a secure context.
 * `options.serviceWorker` becomes navigator.serviceWorker (see
 * serviceWorkerContainer), `options.session` is written to sessionStorage as
 * stored strings (the tab a reload keeps), `options.offline` starts the page
 * with navigator.onLine false. Resolves once start-up has settled, ready or
 * failed.
 */
async function boot(seed, raw, options = {}) {
  // Each page keeps its own lists, so a late error of the previous page is not counted here.
  const errors = (pageErrors = []);
  const logged = (consoleErrors = []);
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (e) => errors.push(String(e.message || e)));
  virtualConsole.on('error', (...args) => logged.push(args.map(String).join(' ')));
  const dom = new JSDOM(html, {
    url: BASE,
    runScripts: 'dangerously',
    resources: new SiteLoader(),
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(w) {
      w.caches = {
        keys() {
          cacheKeyCalls += 1;
          return Promise.resolve([]);
        },
        delete: () => Promise.resolve(true),
      };
      w.fetch = (url) => request(new URL(url, w.location.href).href);
      w.TextDecoder = util.TextDecoder;
      const crypto = options.subtle === false ? { getRandomValues: (a) => nodeCrypto.webcrypto.getRandomValues(a) } : nodeCrypto.webcrypto;
      Object.defineProperty(w, 'crypto', { configurable: true, value: crypto });
      for (const [key, value] of Object.entries(raw || {})) w.localStorage.setItem(key, value);
      for (const [key, value] of Object.entries(options.session || {})) w.sessionStorage.setItem(key, value);
      if (options.serviceWorker) Object.defineProperty(w.navigator, 'serviceWorker', { configurable: true, value: options.serviceWorker });
      if (options.offline) Object.defineProperty(w.navigator, 'onLine', { configurable: true, get: () => false });
      w.matchMedia = () => ({ matches: false, addListener() {}, addEventListener() {} });
      w.scrollTo = () => {};
      w.Element.prototype.scrollIntoView = function () {};
      w.confirm = (text) => {
        confirmed.push(text);
        return true;
      };
      w.prompt = () => promptAnswer;
      w.navigator.share = (payload) => {
        shared = payload;
        return Promise.resolve();
      };
      for (const [key, value] of Object.entries(seed || {})) w.localStorage.setItem(key, JSON.stringify(value));
    },
  });
  window = dom.window;
  doc = window.document;
  main = doc.getElementById('main');
  await until(() => window.CookbookBoot && window.CookbookBoot.status !== 'loading', 'start-up');
  if (window.COOKBOOK && window.COOKBOOK.recipes) recipeByTitle = Object.fromEntries(window.COOKBOOK.recipes.map((r) => [r.title, r]));
}

let failures = 0;
function expect(cond, what) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`);
  if (!cond) failures += 1;
}
function go(hash) {
  window.location.hash = hash;
  window.dispatchEvent(new window.HashChangeEvent('hashchange'));
}
function click(el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
}
function change(el, value) {
  el.value = value;
  el.dispatchEvent(new window.Event('change', { bubbles: true })); // a browser's change event bubbles
}
const norm = (text) => String(text).toLowerCase().replace(/ё/g, 'е');
let recipeByTitle = {};
/** The recipes behind the rows of a list («Все рецепты» links or picker buttons), in screen order. */
function rowRecipes(container) {
  return [...container.querySelectorAll('a.row, button.row:not(.special)')].map((row) => {
    const href = row.getAttribute('href');
    if (href) return window.COOKBOOK._byId[href.replace('#/r/', '')];
    return recipeByTitle[row.querySelector('.row-title').firstChild.textContent];
  });
}
const alphabetical = (list) => list.every((r, i) => !i || list[i - 1].title.replace(/^[«"]/, '').localeCompare(r.title.replace(/^[«"]/, ''), 'ru') <= 0);
const chipLabels = (container) => [...container.querySelectorAll('.chips [data-filter]')].map((b) => b.querySelector('.chip-label').textContent);
const chipCount = (container, filter) => +container.querySelector(`.chips [data-filter="${filter}"] .chip-count`).textContent;
const activeChip = (container) => container.querySelector('.chips button.active').getAttribute('data-filter');
const TYPE_CHIPS = 'Все / Каши / Блюда из яиц / Блины, оладьи, сырники / Супы / Горячее / Гарниры / Салаты / Сэндвичи и роллы / Выпечка и тесто / Закуски и соусы / Десерты';
function typeIdOf(label) {
  return window.COOKBOOK.dishTypes.find((t) => t.label === label).id;
}
/** Type the query into a search field and fire its input event. */
function typeQuery(input, query) {
  input.value = query;
  input.dispatchEvent(new window.Event('input'));
}
/** Cards of `type` whose title or products contain `query`, the way the site searches. */
function expectedHits(type, query) {
  const q = norm(query);
  return window.COOKBOOK.recipes.filter((r) => r.types.includes(type) &&
    norm([r.title, ...r.ing.flatMap((i) => [i.c, i.raw])].join(' | ')).includes(q));
}
const store = () => JSON.parse(window.localStorage.getItem(DATA_KEY) || 'null');
/** Every localStorage entry of the page as stored strings. */
const snapshot = () => Object.fromEntries([...Array(window.localStorage.length).keys()].map((i) => {
  const key = window.localStorage.key(i);
  return [key, window.localStorage.getItem(key)];
}));
const current = () => {
  const s = store();
  return s.plans.find((p) => p.id === s.current);
};
const byName = (name) => store().plans.find((p) => p.name === name);
const h1 = () => main.querySelector('h1').textContent;

/** Create a plan through the form on «Мои планы»; the planner of the new plan opens. */
function createPlan(kind, date, name) {
  go('#/plans');
  const btn = main.querySelector('[data-act="new-plan"]');
  if (btn) click(btn);
  const form = doc.getElementById('create-form');
  const radio = form.querySelector(`input[name="kind"][value="${kind}"]`);
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
  change(form.elements.date, date);
  form.elements.name.value = name;
  click(form.querySelector('button[type="submit"]'));
  go('#/planner');
}

/** Make a plan the open one through «Мои планы». */
function setCurrent(name) {
  go('#/plan/' + byName(name).id);
}

function switchTo(name) {
  change(doc.getElementById('plan-switch'), byName(name).id);
}

/** Add a dish to the open set through the picker, searching by `query`. */
function addDish(query, title) {
  click(main.querySelector('[data-act="add-dish"]'));
  const picker = doc.querySelector('.picker');
  const input = picker.querySelector('input');
  input.value = query;
  input.dispatchEvent(new window.Event('input'));
  const row = [...picker.querySelectorAll('button.row')].find((b) => b.textContent.includes(title));
  expect(!!row, `set picker finds «${title}» by «${query}»`);
  if (row) click(row);
}

function tickFirst() {
  const box = main.querySelector('.items input[type="checkbox"]:not(:checked)');
  box.checked = true;
  box.dispatchEvent(new window.Event('change'));
  return box.value;
}

// The walk below runs inside run(): every page start and every page that waits for a chunk is awaited.
async function run() {
// ------------------------------------------------------------ start, static pages
await boot();
expect(window.CookbookBoot.status === 'ready' && !pageErrors.length && !consoleErrors.length,
  `the site starts without errors${pageErrors.concat(consoleErrors).length ? ': ' + pageErrors.concat(consoleErrors).join('; ') : ''}`);
const navLabels = [...doc.querySelectorAll('.nav a')].map((a) => a.textContent);
expect(navLabels.join(' / ') === 'Мои планы / Планировщик / Все рецепты / Неделя 1 / Неделя 2 / Неделя 3 / Неделя 4 / Запасной план / Основы',
  `sidebar order: ${navLabels.join(' / ')}`);
expect(main.textContent.includes('Планов пока нет') && !doc.getElementById('create-form').hidden, 'start page without plans shows «Мои планы» with the create form open');
expect(store() && store().schema === 2 && store().plans.length === 0, 'first visit writes an empty envelope');

// ------------------------------------------------------------ sidebar footer: version and self-check
const foot = doc.querySelector('#sidebar > footer.sidebar-foot');
const versionLine = foot && foot.querySelector('#app-version');
const app = window.COOKBOOK.app;
expect(!!foot && foot === doc.getElementById('sidebar').lastElementChild && versionLine === foot.firstElementChild &&
  foot.children.length === 2 && !foot.querySelector('button') && !doc.getElementById('refresh-site'),
  'the sidebar ends with its footer: the version line and the self-check, no «Обновить сайт» button (the update banner replaces it)');
expect(versionLine && versionLine.textContent === `Версия ${app.date} · ${app.hash}` && /^\d{4}-\d\d-\d\d$/.test(app.date) && /^[0-9a-f]{6}$/.test(app.hash),
  `version shown in the footer (${versionLine && versionLine.textContent})`);
const sw = fs.readFileSync(path.join(site, 'sw.js'), 'utf8');
expect(sw.includes(`var CACHE = 'cookbook-${app.version}';`) && sw.includes('"storage-core.js": {'),
  `service-worker cache is named after the version and caches storage-core.js (cookbook-${app.version})`);
const dataStatus = doc.getElementById('data-status');
expect(versionLine.nextElementSibling === dataStatus && dataStatus.textContent === 'Данные проверены ✓' && !dataStatus.classList.contains('bad'),
  `the self-check status stands under the version (${dataStatus.textContent})`);
const css = fs.readFileSync(path.join(site, 'styles.css'), 'utf8');
const rule = (selector) => (css.match(new RegExp('\\n' + selector.replace(/[.*]/g, '\\$&') + ' \\{([^}]*)\\}')) || ['', ''])[1];
expect(/display: flex/.test(rule('.sidebar')) && /flex-direction: column/.test(rule('.sidebar')) && /overflow-y: auto/.test(rule('.nav')) &&
  /min-height: 0/.test(rule('.nav')) && /flex: none/.test(rule('.sidebar-foot')) && /safe-area-inset-bottom/.test(rule('.sidebar-foot')),
  'sidebar is a flex column: the nav list scrolls, the footer stays at the bottom above the safe area');

const allRecipes = window.COOKBOOK.recipes;
expect(allRecipes.every((r) => r.types.length >= 1 && r.types.every((t) => window.COOKBOOK.dishTypes.some((d) => d.id === t))),
  'every recipe carries at least one known dish type');
go('#/recipes');
const rows = main.querySelectorAll('.list a.row');
expect(rows.length === 112, `all recipes listed (${rows.length})`);
expect(chipLabels(main).join(' / ') === TYPE_CHIPS, `«Все рецепты» has the dish-type chips (${chipLabels(main).join(' / ')})`);
expect(!/Завтраки|Обеды|Ужины/.test(chipLabels(main).join()), 'no meal chips on «Все рецепты»');
expect(chipCount(main, 'all') === 112, `chip «Все» counts 112 (${chipCount(main, 'all')})`);
for (const type of window.COOKBOOK.dishTypes) {
  click(main.querySelector(`[data-filter="${type.id}"]`));
  const shown = rowRecipes(main);
  const want = allRecipes.filter((r) => r.types.includes(type.id));
  expect(shown.length === want.length && shown.every((r) => r.types.includes(type.id)) && alphabetical(shown) &&
    chipCount(main, type.id) === want.length,
    `chip «${type.label}» lists its ${want.length} cards alphabetically, its count says ${chipCount(main, type.id)} (${shown.length} shown)`);
}
click(main.querySelector('[data-filter="all"]'));
const remakeRows = [...main.querySelectorAll('.list a.row')].filter((a) => a.querySelector('.badge'));
const remakeCount = allRecipes.filter((r) => r.remakeOf).length;
expect(remakeRows.length === remakeCount && remakeRows.every((a) => a.querySelector('.badge').textContent === 'переделка — нужен вчерашний ужин' &&
  window.COOKBOOK._byId[a.getAttribute('href').replace('#/r/', '')].remakeOf),
  `the ${remakeCount} lunch remakes carry «переделка — нужен вчерашний ужин» (${remakeRows.length})`);
const search = doc.getElementById('rc-search');
typeQuery(search, 'нут');
expect(main.querySelectorAll('.list a.row').length >= 2, `search by ingredient «нут» finds ${main.querySelectorAll('.list a.row').length}`);
const mainId = typeIdOf('Горячее');
click(main.querySelector(`[data-filter="${mainId}"]`));
typeQuery(search, 'фасол');
const beans = rowRecipes(main);
const beansWant = expectedHits(mainId, 'фасол');
expect(beans.length === beansWant.length && beans.length >= 2 && beans.every((r) => r.types.includes(mainId)) &&
  chipCount(main, mainId) === beansWant.length,
  `ingredient search «фасол» inside «Горячее» finds ${beans.length} of ${beansWant.length} expected: ${beans.map((r) => r.title.slice(0, 20)).join('; ')}`);
typeQuery(search, '');
const mainHits = rowRecipes(main);
expect(mainHits.some((r) => r.kind === 'reserve') && mainHits.some((r) => r.kind !== 'reserve'),
  `«Горячее» mixes menu and reserve dishes in one list (${mainHits.length})`);
expect(!doc.getElementById('rc-reserve') && !main.textContent.includes('запасной план'),
  'no «из запасного плана» toggle and no reserve mark in the list');
click(main.querySelector('[data-filter="all"]'));
expect(main.querySelectorAll('.list a.row').length === 112, '«Все» shows every card');
go('#/r/day05-breakfast-breakfast-burrito');
const tags = [...main.querySelectorAll('.meta .tag')].map((t) => t.textContent);
expect(tags.includes('Блюда из яиц') && tags.includes('Сэндвичи и роллы') && tags.includes('в меню: завтрак дня 5'),
  `recipe page shows both dish types and «в меню: завтрак дня 5» (${tags.join(' | ')})`);

const withGlyph = [];
for (const r of allRecipes) {
  go('#/r/' + r.id);
  await settle();
  if (/[½¼¾⅓⅔⅛⅙⅕⅜⅝⅞]/.test(main.textContent)) withGlyph.push(r);
}
go('#/basics');
await settle();
const basicsText = main.textContent;
expect(withGlyph.length === 0 && !/[½¼¾⅓⅔⅛⅙]/.test(basicsText) && basicsText.includes('отмерить 0,5 и 0,25 ложки'),
  `no rendered recipe page or «Основы» shows a fraction glyph, they read as decimals («отмерить 0,5 и 0,25 ложки»)${withGlyph.length ? ': ' + withGlyph.map((r) => r.id).join(', ') : ''}`);
go('#/r/day02-lunch-paprikash-soup');
await settle();
expect(h1().startsWith('Суп-паприкаш'), 'recipe page renders');
expect(!!main.querySelector('a[href="#/r/day01-dinner-chicken-paprikash"]'), 'remake links to its dinner');
expect(!!main.querySelector('table'), 'ingredient table rendered');

go('#/week/2');
expect(main.querySelectorAll('.day').length === 8, `week 2 menu has 8 days (${main.querySelectorAll('.day').length})`);
go('#/week/2/prep');
await settle();
expect(main.textContent.includes('Сеанс заготовок'), 'week 2 prep plan rendered');
go('#/basics/4-хранение');
await settle();
expect(!!doc.getElementById('4-хранение'), 'basics anchor exists');
go('#/reserve');
await settle();
expect(main.querySelectorAll('a[href^="#/r/"]').length >= 26, 'reserve page links to cards');

// ------------------------------------------------------------ week plan
go('#/planner');
expect(main.textContent.includes('Плана пока нет') && !!doc.getElementById('create-form'), 'planner without a plan offers to create one');
createPlan('week', '2026-12-13', '');
expect(store().plans.length === 1 && current().name === 'Неделя с 13 дек.' && current().kind === 'week', `week created with the default name (${current().name})`);
expect(!!doc.getElementById('pl-start') && !!doc.getElementById('plan-switch'), 'planner of the week opens with the plan switcher');
const tpl = doc.getElementById('pl-template');
change(tpl, '1');
// 7 days × 3 meals; day 0 breakfast and lunch are reserve cards linked from the menu table.
expect(main.querySelectorAll('.slot-pick.filled').length === 21, `template week 1 fills 21 slots (${main.querySelectorAll('.slot-pick.filled').length})`);

// Remove Monday's lunch and pick it again through the picker.
click(main.querySelector('[data-act="remove"][data-day="1"][data-slot="l"]'));
click(main.querySelector('[data-act="pick"][data-day="1"][data-slot="l"]'));
const picker = doc.querySelector('.picker');
expect(!!picker, 'picker opens');
const first = picker.querySelector('button.row');
expect(first && first.textContent.includes('Кесадильи') && first.textContent.includes('из вчерашнего ужина'), 'paired remake is first in the lunch picker');
const second = picker.querySelectorAll('button.row')[1];
expect(second && second.textContent.includes('Разогреть запас') && second.classList.contains('special'), '«Разогреть запас» follows it');
expect(chipLabels(picker).join(' / ') === TYPE_CHIPS && activeChip(picker) === 'all',
  `lunch picker opens on «Все» with the dish-type chips (active: ${activeChip(picker)})`);
const lunchList = rowRecipes(picker);
expect(lunchList.length === allRecipes.length - 1 && alphabetical(lunchList), `lunch picker lists every other card alphabetically (${lunchList.length})`);
const lunchDim = [...picker.querySelectorAll('button.row.dim')];
expect(lunchDim.length === remakeCount - 1 && lunchDim.every((b) => b.textContent.includes('нужен запас ужина «')),
  `remakes of other dinners are greyed with the dinner they need (${lunchDim.length})`);
click(picker.querySelector(`[data-filter="${typeIdOf('Супы')}"]`));
expect([...picker.querySelectorAll('button.row')][0].textContent.includes('Кесадильи') && rowRecipes(picker).every((r) => r.types.includes('soup')),
  'with «Супы» chosen yesterday\'s remake stays first and the list holds soups only');
const input = picker.querySelector('input');
input.value = 'уха';
input.dispatchEvent(new window.Event('input'));
click([...picker.querySelectorAll('button.row')].find((b) => b.textContent.includes('Уха')));
expect(!doc.querySelector('.picker'), 'picker closes after a choice');
let plan = current();
expect(plan.days[1].l.r === 'ukha', 'fresh lunch saved to the plan');
for (const [slot, name] of [['b', 'breakfast'], ['d', 'dinner']]) {
  click(main.querySelector(`[data-act="pick"][data-day="2"][data-slot="${slot}"]`));
  const slotPicker = doc.querySelector('.picker');
  expect(activeChip(slotPicker) === 'all' && !slotPicker.querySelector('button.row.special') && rowRecipes(slotPicker).length === allRecipes.length,
    `${name} slot picker opens on «Все» with every card and no suggestions (${rowRecipes(slotPicker).length})`);
  click(slotPicker.querySelector('[data-act="close"]'));
}
expect(JSON.stringify(current().days) === JSON.stringify(plan.days), 'closing the picker leaves the plan unchanged');
const sunday = window.PlannerCore.resolve(window.COOKBOOK, plan)[0].d;
expect(sunday.portions === 4 && !!sunday.hint, `yesterday's dinner stays at 4 portions with a hint (${sunday.portions})`);
const set2 = main.querySelector('[data-act="set2"][data-day="0"][data-slot="d"]');
expect(!!set2, 'hint offers «Уменьшить до 2»');
click(set2);
plan = current();
expect(plan.days[0].d.p === 2, 'one tap sets the dinner to 2 portions');
const ukhaSlot = window.PlannerCore.resolve(window.COOKBOOK, plan)[1].l;
expect(ukhaSlot.portions === 2 && ukhaSlot.mainFactor === 0.5, 'reserve dinner as lunch counts 2 of its 4 portions');
click(main.querySelector('[data-act="pick"][data-day="3"][data-slot="l"]'));
click([...doc.querySelector('.picker').querySelectorAll('button.row')].find((b) => b.textContent.includes('Суп-лагман')));
expect(main.textContent.includes('Нет запаса: приготовьте ужин «Лагман'), 'remake without its dinner shows the warning');
change(doc.getElementById('pl-start'), '2026-12-14');
expect(current().name === 'Неделя с 14 дек.', `a default name follows the new start date (${current().name})`);
change(doc.getElementById('pl-start'), '2026-12-13');

go('#/shop');
expect(main.querySelectorAll('.items input[type="checkbox"]').length > 50, `shopping list lines: ${main.querySelectorAll('.items input').length}`);
expect(h1() === 'Список покупок — Неделя с 13 дек.', `shopping list header names the plan (${h1()})`);
const weekKey = tickFirst();
expect(current().checks[weekKey] === true, 'tick saved with the plan');
const section = main.querySelector('.items li.done').parentNode;
expect(section.lastElementChild.classList.contains('done'), 'ticked line moved to the bottom of its section');
click(main.querySelector('[data-act="share"]'));
const shareLines = shared.text.split('\n');
expect(shareLines.length > 30, 'share text built');
expect(shareLines[0] === 'Список покупок — Неделя с 13 дек.' && shareLines[1] === '' && /^Основная закупка — /.test(shareLines[2]),
  `share text starts with the plan name, then the shop header (${shareLines[0]} / ${shareLines[2]})`);
expect(shared.title === 'Список покупок — Неделя с 13 дек.', 'share title names the plan');
expect(!/^[-•\d]/m.test(shareLines.filter((l) => l.includes(' — ')).slice(1).join('\n')), 'share lines have no bullets or numbers');
console.log('--- share text (first 8 lines) ---\n' + shareLines.slice(0, 8).join('\n') + '\n---');
const FRACTION = /[½¼¾⅓⅔⅛⅙⅕⅜⅝⅞]/;
const DOT_DECIMAL = /\d\.\d/;
const PACK_HINT = /≈|купить упаков|упаковк|десят|банк[иу]? \(|головк|пучк/;
const shopAmounts = [...main.querySelectorAll('.items .item-text')].map((t) => t.querySelector('.item-name').textContent + t.childNodes[1].textContent);
expect(!FRACTION.test(main.textContent) && !DOT_DECIMAL.test(main.textContent) && !FRACTION.test(shared.text) && !DOT_DECIMAL.test(shared.text),
  'the week shopping list and its shared text have no fraction glyphs and no dot decimals');
expect(shopAmounts.every((a) => !PACK_HINT.test(a.split(' — ')[1] || '')) && shareLines.every((l) => !PACK_HINT.test(l.split(' — ')[1] || '')),
  `no pack hints on the list or in the shared text (${shopAmounts.find((a) => a.startsWith('Яйца'))})`);
expect(shopAmounts.filter((a) => a.startsWith('Яйца — ')).every((a) => /^Яйца — \d+ шт\.$/.test(a)) && shopAmounts.some((a) => a.startsWith('Яйца — ')),
  'eggs show as whole pieces');

go('#/planner');
click(main.querySelector('[data-act="remove"][data-day="5"][data-slot="b"]'));
expect(current().checks[weekKey] === true, 'ticks survive a plan edit');

go('#/');
expect(main.querySelectorAll('.day').length === 7 && h1() === 'Неделя с 13 дек.', '«/» opens the week: 7 days under the plan name');
expect(!!main.querySelector('a[href="#/shop"]'), 'plan page has the shopping list button');

// ------------------------------------------------------------ more plans
createPlan('week', '2026-12-20', 'Неделя 2');
change(doc.getElementById('pl-template'), '2');
expect(current().name === 'Неделя 2' && main.querySelectorAll('.slot-pick.filled').length > 15, 'second week created and filled from menu week 2');

createPlan('set', '2026-12-31', 'Новый год');
expect(current().kind === 'set' && current().date === '2026-12-31', 'set «Новый год» created on 31 Dec');
expect(!!doc.getElementById('pl-date') && !!main.querySelector('[data-act="add-dish"]') && !doc.getElementById('pl-start'), 'set planner shows the cooking day and the flat dish list');
click(main.querySelector('[data-act="add-dish"]'));
let sp = doc.querySelector('.picker');
const spGroups = [...sp.querySelectorAll('.letter')].map((x) => x.textContent);
const sorted = [...spGroups].sort((a, b) => a.localeCompare(b, 'ru'));
expect(spGroups.length > 15 && spGroups.every((g) => g.length === 1) && spGroups.join() === sorted.join(),
  `set picker lists cards alphabetically by letter: ${spGroups.join(' ')}`);
expect(sp.querySelectorAll('button.row').length === allRecipes.length, `set picker offers every card (${sp.querySelectorAll('button.row').length} of ${allRecipes.length})`);
const spDim = rowRecipes(sp).filter((r, i) => sp.querySelectorAll('button.row')[i].classList.contains('dim'));
expect(spDim.length === remakeCount && spDim.every((r) => r.remakeOf), `the ${remakeCount} lunch remakes are greyed in the set picker (${spDim.length})`);
expect(chipLabels(sp).join(' / ') === TYPE_CHIPS && activeChip(sp) === 'all', `set picker has the dish-type chips of «Все рецепты» and opens on «Все» (${chipLabels(sp).join(' / ')})`);
const soupId = typeIdOf('Супы');
click(sp.querySelector(`[data-filter="${soupId}"]`));
const soupRows = [...sp.querySelectorAll('button.row')];
const soups = rowRecipes(sp);
const soupWant = allRecipes.filter((r) => r.types.includes(soupId));
const freshSoups = ['day15-lunch-borscht', 'shchi', 'rassolnik', 'ukha'];
expect(soups.length === soupWant.length && soups.every((r) => r.types.includes(soupId)) && alphabetical(soups) && chipCount(sp, soupId) === soupWant.length,
  `chip «Супы» in a set lists the ${soupWant.length} soups alphabetically: ${soups.map((r) => r.title.slice(0, 18)).join('; ')}`);
expect(freshSoups.every((id) => soups.some((r, i) => r.id === id && !soupRows[i].classList.contains('dim'))),
  'borscht, schi, rassolnik and ukha are listed under «Супы» and not greyed');
const soupRemakes = soups.filter((r) => r.remakeOf);
expect(soupRemakes.length === soups.length - freshSoups.length && soups.every((r, i) => !r.remakeOf ||
  (soupRows[i].classList.contains('dim') && soupRows[i].textContent.includes('нужен запас ужина «' + window.COOKBOOK._byId[r.remakeOf].title))),
  `the ${soupRemakes.length} soup remakes (суп-лагман and others) are greyed with «нужен запас ужина»`);
const spInput = sp.querySelector('input');
typeQuery(spInput, 'картоф');
const potatoSoups = rowRecipes(sp);
const potatoWant = expectedHits(soupId, 'картоф');
expect(potatoSoups.length === potatoWant.length && potatoSoups.length >= 2 && potatoSoups.length < soups.length &&
  potatoSoups.every((r) => r.types.includes(soupId)) && chipCount(sp, soupId) === potatoWant.length,
  `ingredient search «картоф» inside «Супы» finds ${potatoSoups.length} of ${potatoWant.length} expected`);
click(sp.querySelector(`[data-filter="${typeIdOf('Блюда из яиц')}"]`));
typeQuery(spInput, '');
const eggs = rowRecipes(sp);
expect(eggs.length === allRecipes.filter((r) => r.types.includes('eggs')).length && eggs.some((r) => r.kind === 'reserve') && eggs.some((r) => r.kind === 'calendar'),
  `chip «Блюда из яиц» holds menu and reserve cards alike (${eggs.length})`);
click(sp.querySelector('[data-act="close"]'));
addDish('лагман', 'Суп-лагман');
expect(main.textContent.includes('Это переделка: нужен запас ужина «Лагман'), 'a greyed remake picked anyway shows the existing warning');
click(main.querySelector('[data-act="remove"][data-dish="0"]'));
expect(current().dishes.length === 0, 'the remake is removed from the set again');
addDish('лазан', 'Лазанья');
addDish('сулугуни', 'Хачапури по-аджарски');
addDish('тефтел', 'Тефтели');
addDish('гратен', 'Гратен');
let ny = current();
expect(ny.dishes.length === 4, `four dishes in the set (${ny.dishes.length})`);
let lasagna = window.PlannerCore.resolve(window.COOKBOOK, ny)[0];
expect(lasagna.portions === 2 && !ny.dishes[0].p, 'a dish in a set starts at 2 portions');
for (let i = 0; i < 6; i++) click(main.querySelector('[data-act="plus"][data-dish="0"]'));
ny = current();
expect(ny.dishes[0].p === 8, `stepper sets lasagna to 8 portions (${ny.dishes[0].p})`);
expect(window.PlannerCore.resolve(window.COOKBOOK, ny)[1].portions === 2, 'khachapuri keeps the card\'s 2 portions');
click(main.querySelector('[data-act="remove"][data-dish="3"]'));
expect(current().dishes.length === 3, 'a dish is removed from the set');
addDish('гратен', 'Гратен');

go('#/');
expect(h1() === 'Новый год' && main.textContent.includes('Набор блюд · готовим чт, 31 дек.'), '«/» opens the last plan worked with: the set');
expect(main.textContent.includes('Закупка: ср, 30 дек., накануне') && main.textContent.includes('замесить тесто'), 'set page shows the shop day and the evening-before reminders');
expect(main.querySelectorAll('.day .meal').length === 4 && main.textContent.includes('8 порц.'), 'set page lists its 4 dishes with portions');

go('#/shop');
expect(h1() === 'Список покупок — Новый год', 'set shopping list header names the plan');
expect(main.querySelectorAll('.shop h2')[0].textContent === 'Закупка накануне — среда, 30 дек.', `one shop the day before: ${main.querySelectorAll('.shop h2')[0].textContent}`);
expect(!main.textContent.includes('Закупка в середине недели'), 'set list has no mid-week shop');
const setKey = tickFirst();
expect(byName('Новый год').checks[setKey] === true && !byName('Новый год').checks[weekKey], 'set tick stored in the set only');
expect(Object.keys(byName('Неделя с 13 дек.').checks).join() === weekKey, 'week ticks unchanged by the set tick');
click(main.querySelector('[data-act="share"]'));
expect(shared.text.startsWith('Список покупок — Новый год\n\nЗакупка накануне — среда, 30 дек.'), 'set share text starts with its name and shop');

createPlan('set', '2027-01-09', 'Выходные');
addDish('фарш', 'Тефтели');
addDish('гречнев', 'Гречневая каша с молоком');
addDish('сырники', 'Сырники');
const weekend = current();
const weekendRes = window.PlannerCore.resolve(window.COOKBOOK, weekend);
expect(weekend.dishes.length === 3 && weekendRes[1].recipe.kind === 'reserve' && weekendRes[1].recipe.meal === 'breakfast' &&
  weekendRes[2].recipe.kind === 'calendar' && weekendRes[2].recipe.meal === 'breakfast', 'a reserve breakfast and a menu breakfast added to a set');
expect(weekendRes.every((s) => s.portions === 2), 'every set dish defaults to 2 portions');
expect(store().plans.length === 4, 'two weeks and two sets exist');

// Switching between plans.
go('#/shop');
switchTo('Неделя с 13 дек.');
expect(h1() === 'Список покупок — Неделя с 13 дек.' && main.querySelector(`input[value="${weekKey}"]`).checked, 'switcher on the list opens the week list with its own tick');
switchTo('Новый год');
expect(h1() === 'Список покупок — Новый год' && main.querySelectorAll('.items input:checked').length === 1, 'switching back shows only the set\'s tick');
go('#/planner');
switchTo('Неделя 2');
expect(!!doc.getElementById('pl-start') && current().name === 'Неделя 2', 'switcher in the planner opens the week editor');
switchTo('Выходные');
expect(!!doc.getElementById('pl-date') && current().name === 'Выходные', 'switcher in the planner opens the set editor');
go('#/');
switchTo('Неделя 2');
expect(h1() === 'Неделя 2', 'switcher on the plan page opens the other plan');

// Reset of ticks touches the open plan only.
switchTo('Новый год');
go('#/shop');
click(main.querySelector('[data-act="reset"]'));
expect(Object.keys(byName('Новый год').checks).length === 0 && byName('Неделя с 13 дек.').checks[weekKey], '«Сбросить отметки» clears the open plan only');

// ------------------------------------------------------------ rename, copy, delete
go('#/plans');
expect(main.querySelectorAll('.plans .plan-item').length === 4, 'plans page lists 4 plans');
expect(main.textContent.includes('Набор блюд · чт, 31 дек. · 4 блюда') && main.textContent.includes('Неделя · с вс, 13 дек. по сб, 19 дек.'), 'plan rows show kind, dates and dish count');
expect(!!main.querySelector('.plan-item.current') && main.querySelector('.plan-item.current').textContent.includes('Новый год'), 'open plan is marked');
const idOf = (name) => byName(name).id;
promptAnswer = 'Выходные у мамы';
click(main.querySelector(`[data-act="rename"][data-id="${idOf('Выходные')}"]`));
expect(!!byName('Выходные у мамы') && !byName('Выходные'), 'rename changes the name');
expect(main.textContent.includes('Выходные у мамы'), 'list redrawn with the new name');
const nyId = idOf('Новый год');
click(main.querySelector(`[data-act="copy"][data-id="${nyId}"]`));
const copy = byName('Новый год — копия');
expect(!!copy && copy.id !== nyId && copy.kind === 'set' && copy.dishes.length === 4 && Object.keys(copy.checks).length === 0, 'copy has a new id, the same dishes and no ticks');
expect(store().current === nyId, 'copy does not change the open plan');
click(main.querySelector(`[data-act="copy"][data-id="${nyId}"]`));
expect(!!byName('Новый год — копия (2)'), 'second copy gets a unique name');
confirmed = [];
click(main.querySelector(`[data-act="delete"][data-id="${nyId}"]`));
expect(confirmed.length === 1 && confirmed[0].includes('«Новый год»'), `delete asks with the plan name (${confirmed[0]})`);
expect(!byName('Новый год') && store().plans.length === 5, 'plan deleted, the others kept');
expect(store().current === store().plans[0].id, 'deleting the open plan opens the first remaining one');
window.confirm = (text) => {
  confirmed.push(text);
  return false;
};
click(main.querySelector(`[data-act="delete"][data-id="${idOf('Неделя 2')}"]`));
expect(!!byName('Неделя 2'), 'declined confirmation keeps the plan');
window.confirm = (text) => {
  confirmed.push(text);
  return true;
};

// ------------------------------------------------------------ share link import
const copyPlan = byName('Новый год — копия');
const before = store().plans.length;
const code = window.PlannerCore.encode(window.COOKBOOK, { ...copyPlan, name: 'Праздник' });
confirmed = [];
go('#/planner?p=' + encodeURIComponent(code));
expect(confirmed.length === 1 && confirmed[0].includes('«Праздник»') && confirmed[0].includes('набор блюд'), `import asks with the plan name and kind (${confirmed[0]})`);
expect(store().plans.length === before + 1 && current().name === 'Праздник' && current().kind === 'set', 'import adds a new set and opens it');
expect(current().dishes.length === 4 && current().dishes[0].p === 8, 'imported set keeps dishes and portions');
expect(!!byName('Новый год — копия') && !!byName('Неделя с 13 дек.'), 'existing plans are not overwritten');
go('#/planner?p=' + encodeURIComponent(code));
expect(!!byName('Праздник (2)'), 'importing the same link twice gives a unique name');
const weekPlan = byName('Неделя с 13 дек.');
setCurrent('Неделя с 13 дек.');
go('#/planner');
click(main.querySelector('[data-act="share-plan"]'));
const sharedCode = decodeURIComponent(shared.url.split('?p=')[1]);
expect(sharedCode.startsWith('2~W~'), `«Поделиться планом» puts the schema version in the code (${sharedCode.slice(0, 24)}…)`);
go('#/planner?p=' + encodeURIComponent(sharedCode));
expect(current().name === 'Неделя с 13 дек. (2)' && JSON.stringify(current().days) === JSON.stringify(weekPlan.days), 'a versioned link imports the same week');
store().plans.filter((p) => p.name === 'Неделя с 13 дек. (2)').forEach((p) => {
  go('#/plans');
  click(main.querySelector(`[data-act="delete"][data-id="${p.id}"]`));
});
const weekCode = window.PlannerCore.encode(window.COOKBOOK, weekPlan);
const legacyCode = weekCode.split('~').slice(2).join('~');
go('#/planner?p=' + encodeURIComponent(legacyCode));
const legacyPlan = current();
expect(legacyPlan.kind === 'week' && legacyPlan.name === 'Неделя с 13 дек. (2)' && legacyPlan.days[1].l.r === 'ukha', `old four-part week link imports as a new week (${legacyPlan.name})`);

// ------------------------------------------------------------ dates the app renders are Russian
expect(doc.documentElement.getAttribute('lang') === 'ru', '<html lang="ru">');
const RU_MONTH = /\d{1,2} (янв\.|февр\.|марта|апр\.|мая|июня|июля|авг\.|сент\.|окт\.|нояб\.|дек\.)/;
const FOREIGN_DATE = /\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b|\b\d{4}-\d\d-\d\d\b|\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d|\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/;
const dateTexts = [];
for (const name of ['Неделя с 13 дек.', 'Новый год — копия']) {
  setCurrent(name);
  for (const hash of ['#/', '#/shop', '#/planner']) {
    go(hash);
    dateTexts.push([`${name} ${hash}`, main.textContent]);
  }
  click(main.querySelector('[data-act="share-plan"]'));
  go('#/shop');
  click(main.querySelector('[data-act="share"]'));
  dateTexts.push([`${name} share text`, shared.text]);
}
go('#/plans');
dateTexts.push(['plans page', main.textContent]);
const badDates = dateTexts.filter(([, text]) => !RU_MONTH.test(text) || FOREIGN_DATE.test(text));
expect(badDates.length === 0, `rendered dates use Russian month names, no mm/dd or ISO dates (${dateTexts.length} pages${badDates.length ? '; bad: ' + badDates.map(([w, t]) => w + ' → ' + (t.match(FOREIGN_DATE) || ['no Russian month'])[0]).join(', ') : ''})`);

// ------------------------------------------------------------ migration from the plan list of the previous version
const listPlans = store().plans;
const listCurrent = byName('Новый год — копия').id;
const oldPlan = window.PlannerCore.template(window.COOKBOOK, window.PlannerCore.emptyPlan(new Date(2026, 11, 13)), 1);
delete oldPlan.kind;
oldPlan.start = '2026-12-13';
oldPlan.checks = { 'main|Лук репчатый': true, 'pantry|Соль': true };
await boot({ [PLANS_KEY]: { current: listCurrent, plans: listPlans }, [OLD_PLAN_KEY]: oldPlan });
expect(store().schema === 2 && store().app === window.COOKBOOK.app.version && JSON.stringify(store().plans) === JSON.stringify(listPlans) && store().current === listCurrent,
  `plans of cookbook.plans.v2 move into the envelope identical, ${listPlans.length} plans, the same one open`);
expect(h1() === 'Новый год — копия', 'site opens on the plan that was open before the update');
go('#/shop');
expect(main.querySelectorAll('.items input:checked').length === Object.keys(byName('Новый год — копия').checks).length, 'ticks of the open plan carried over');
expect(window.localStorage.getItem('cookbook.backup.1') !== null && window.localStorage.getItem('cookbook.backup.0') !== null &&
  window.localStorage.getItem(PLANS_KEY) === null && window.localStorage.getItem(OLD_PLAN_KEY) === null,
  'the old values are kept as cookbook.backup.1 and .0, the old keys removed');
const afterUpdate = snapshot();
await boot(null, afterUpdate);
expect(JSON.stringify(snapshot()) === JSON.stringify(afterUpdate) && JSON.stringify(store().plans) === JSON.stringify(listPlans),
  'reload after the update: no second migration, storage unchanged');

// ------------------------------------------------------------ migration from the single-plan storage
await boot({ [OLD_PLAN_KEY]: oldPlan, 'cookbook.ui.v1': { navCollapsed: false } });
const migrated = store();
expect(migrated && migrated.plans.length === 1, 'old single plan becomes the only plan');
const m = migrated.plans[0];
expect(m.name === 'Неделя с 13 дек.' && m.kind === 'week' && migrated.current === m.id, `migrated plan is named by its week and open (${m.name})`);
expect(JSON.stringify(m.days) === JSON.stringify(oldPlan.days) && m.checks['main|Лук репчатый'] && m.checks['pantry|Соль'], 'dishes and ticks carried over');
expect(window.localStorage.getItem('cookbook.backup.0') === JSON.stringify(oldPlan), 'old value kept as cookbook.backup.0');
expect(h1() === 'Неделя с 13 дек.' && main.querySelectorAll('.day').length === 7, 'site opens on the migrated plan');
go('#/shop');
expect(main.querySelector('input[value="main|Лук репчатый"]').checked, 'migrated tick shown on the list');
await boot({ [OLD_PLAN_KEY]: oldPlan, [PLANS_KEY]: { current: null, plans: [] } });
expect(store().plans.length === 0, 'old single plan is not migrated again once the list exists');

// ------------------------------------------------------------ renamed and removed recipes in a saved plan
const SET_DISHES = [{ r: 'gone-from-the-collection' }, { r: 'lasagna' }];
const weekOld = window.PlannerCore.emptyPlan(new Date(2026, 11, 13));
Object.assign(weekOld, { id: 'pold', name: 'Старая неделя', start: '2026-12-13' });
weekOld.days[0].d = { r: 'day14-dinner-chicken-kiev' };
weekOld.days[1].b = { r: 'removed-breakfast' };
weekOld.days[1].d = { r: 'tefteli' };
const setOld = { kind: 'set', id: 'psetold', name: 'Праздник', date: '2026-12-31', dishes: SET_DISHES, checks: {} };
await boot({ [DATA_KEY]: { schema: 2, app: 'old', savedAt: '', current: 'pold', plans: [weekOld, setOld] } });
expect(byName('Старая неделя').days[0].d.r === 'day14-dinner-stuffed-chicken-spinach', 'a renamed recipe id in a saved plan points at the new card');
expect(byName('Старая неделя').days[1].b.r === 'removed-breakfast', 'a removed recipe stays in the plan');
expect(h1() === 'Старая неделя' && main.querySelector('#day-1').textContent.includes('Блюдо удалено из сборника'), 'the plan page shows «Блюдо удалено из сборника»');
go('#/planner');
const gone = main.querySelector('.slot-missing [data-act="pick"][data-day="1"][data-slot="b"]');
expect(!!gone && gone.closest('.slot-missing').textContent.includes('Блюдо удалено из сборника') && gone.textContent === 'Выбрать другое',
  'the planner shows the removed dish with «Выбрать другое»');
const goneLines = () => {
  go('#/shop');
  return [...main.querySelectorAll('.items input')].map((x) => x.value).join();
};
const linesWithGone = goneLines();
const tefteliOnly = window.PlannerCore.shopping(window.COOKBOOK, { ...byName('Старая неделя'), days: byName('Старая неделя').days.map((d, i) => (i === 1 ? { ...d, b: null } : d)) });
const expectedLines = [...tefteliOnly.shops.flatMap((s) => s.sections.flatMap((x) => x.lines)), ...tefteliOnly.pantry];
expect(linesWithGone.split(',').length === expectedLines.length, `the removed dish adds nothing to the shopping list (${expectedLines.length} lines)`);
go('#/planner');
click(main.querySelector('.slot-missing [data-act="pick"][data-day="1"][data-slot="b"]'));
click([...doc.querySelector('.picker').querySelectorAll('button.row')].find((b) => b.textContent.includes('Сырники')));
expect(window.COOKBOOK._byId[current().days[1].b.r].title.includes('Сырники') && !main.querySelector('.slot-missing'), '«Выбрать другое» replaces the removed dish');
switchTo('Праздник');
expect(main.querySelectorAll('.slot-missing').length === 1 && main.querySelector('.slot-missing [data-act="pick"][data-dish="0"]'), 'a removed dish of a set shows the same notice');
go('#/shop');
expect(main.querySelectorAll('.items input').length > 0 && !main.textContent.includes('gone-from-the-collection'), 'the set list holds only the dishes that exist');
go('#/r/day14-dinner-chicken-kiev');
expect(window.location.hash === '#/r/day14-dinner-stuffed-chicken-spinach', 'a link to a renamed card leads to the new one');

// ------------------------------------------------------------ «Добавить в план» on a recipe page
/** Open the dialog of the recipe page `id`; returns it. */
function openAdd(id) {
  go('#/r/' + id);
  click(main.querySelector('[data-act="add-to-plan"]'));
  return doc.querySelector('.dialog-scrim .dialog-form');
}
const okText = (dlg) => dlg.querySelector('#atp-ok').textContent;
const toastEl = () => doc.getElementById('toast');
const titleOf = (id) => window.COOKBOOK._byId[id].title;

await boot();
go('#/r/lasagna');
const addBtn = main.querySelector('[data-act="add-to-plan"]');
expect(!!addBtn && addBtn.classList.contains('primary') && addBtn.textContent === 'Добавить в план' &&
  main.querySelector('h1').nextElementSibling.nextElementSibling.contains(addBtn),
  'a recipe page has the primary «Добавить в план» button under the title and its tags');
let dlg = openAdd('lasagna');
const planOptions = [...dlg.querySelectorAll('#atp-plan option')].map((o) => o.textContent);
expect(!!dlg && planOptions.join(' / ') === '＋ Новый набор блюд / ＋ Новая неделя' && dlg.querySelector('#atp-plan').value === 'new-week' &&
  dlg.querySelector('#atp-slot-d').classList.contains('active') && dlg.querySelector('#atp-day').value === '0',
  `without plans the dialog offers a new set or week, a new week chosen, a dinner card on ужин of its first day (${planOptions.join(' / ')})`);
click(dlg.querySelector('#atp-ok'));
let added = current();
expect(!doc.querySelector('.dialog-scrim') && store().plans.length === 1 && added.kind === 'week' && added.days[0].d.r === 'lasagna' &&
  added.name === window.PlannerCore.defaultName(added),
  `without plans «Добавить» creates a week with the default name and the dish (${added.name})`);
expect(toastEl().textContent === `Добавлено в «${added.name}» Открыть план` && toastEl().querySelector('a').getAttribute('href') === '#/plan/' + added.id,
  `toast names the plan and links to it (${toastEl().textContent})`);

const febWeek = window.PlannerCore.emptyPlan(new Date(2030, 1, 1));
Object.assign(febWeek, { id: 'pfeb', name: 'Февраль', start: '2030-02-04' });
febWeek.days[0].b = { r: 'breakfast-millet-porridge' };
febWeek.days[1].b = { r: 'breakfast-scotch-eggs' };
febWeek.days[0].d = { r: 'tefteli' };
febWeek.days[3].d = { r: 'day01-dinner-chicken-paprikash' };
const guests = { kind: 'set', id: 'pguests', name: 'Гости', date: '2030-02-09', dishes: [{ r: 'ukha' }], checks: {} };
await boot({ [DATA_KEY]: { schema: 2, app: '', savedAt: '', current: 'pfeb', plans: [febWeek, guests] } });
dlg = openAdd('lasagna');
expect([...dlg.querySelectorAll('#atp-plan option')].map((o) => o.textContent).join(' / ') === 'Февраль · неделя / Гости · набор блюд / ＋ Новый набор блюд / ＋ Новая неделя' &&
  dlg.querySelector('#atp-plan').value === 'pfeb', 'the dialog lists every plan by name, the open one chosen, then the two new ones');
change(dlg.querySelector('#atp-plan'), 'pguests');
expect(dlg.querySelector('.stepper output').textContent === '2 порц.' && okText(dlg) === 'Добавить' && !dlg.querySelector('#atp-day'),
  'a set asks for portions only, 2 by default');
click(dlg.querySelector('#atp-ok'));
expect(byName('Гости').dishes.length === 2 && JSON.stringify(byName('Гости').dishes[1]) === '{"r":"lasagna"}' && store().current === 'pguests',
  'a reserve dish lands in the set at the default 2 portions, and the set becomes the open plan');
dlg = openAdd('lasagna');
expect(dlg.querySelector('#atp-plan').value === 'pguests' && dlg.querySelector('.atp-taken').textContent.includes('уже в наборе: 2 порц.') &&
  okText(dlg) === 'Увеличить до 4 порц.', `the same dish again offers to add portions (${okText(dlg)})`);
click(dlg.querySelector('#atp-plus'));
expect(okText(dlg) === 'Увеличить до 5 порц.', '«+» changes the portions to add');
click(dlg.querySelector('#atp-minus'));
click(dlg.querySelector('#atp-ok'));
expect(byName('Гости').dishes.length === 2 && byName('Гости').dishes[1].p === 4, 'adding it again raises the portions to 4, no second line');
go('#/shop');
const shopNames = new Set([...main.querySelectorAll('.items .item-name')].map((x) => x.textContent));
const lasagnaItems = [...new Set(window.COOKBOOK._byId.lasagna.ing.map((i) => i.c))];
expect(h1() === 'Список покупок — Гости' && lasagnaItems.every((c) => shopNames.has(c)) && main.textContent.includes(titleOf('lasagna')),
  `the shopping list of the set holds the ${lasagnaItems.length} products of the lasagna`);

dlg = openAdd('breakfast-cheese-toast');
change(dlg.querySelector('#atp-plan'), 'pfeb');
expect(dlg.querySelector('#atp-slot-b').getAttribute('aria-pressed') === 'true' && dlg.querySelector('#atp-day').value === '2' && okText(dlg) === 'Добавить',
  'a breakfast card in a week opens on завтрак of the first day with that slot free');
click(dlg.querySelector('#atp-ok'));
expect(byName('Февраль').days[2].b.r === 'breakfast-cheese-toast' && store().current === 'pfeb', 'the breakfast lands on that day, the week becomes the open plan');

dlg = openAdd('moussaka');
expect(dlg.querySelector('#atp-day').value === '1' && !dlg.querySelector('.atp-taken'), 'a dinner card opens on the first free ужин');
change(dlg.querySelector('#atp-day'), '0');
expect(dlg.querySelector('.atp-taken').textContent.includes('Сейчас здесь: ' + titleOf('tefteli')) && okText(dlg) === 'Заменить',
  `an occupied slot names its dish and the button reads «Заменить» (${okText(dlg)})`);
click(dlg.querySelector('#atp-ok'));
expect(byName('Февраль').days[0].d.r === 'moussaka' && !byName('Февраль').days[0].d.p, '«Заменить» puts the dish in place of the old one');

const remakeId = 'day02-lunch-paprikash-soup';
const remakeWarn = `Нет запаса: приготовьте ужин «${titleOf('day01-dinner-chicken-paprikash')}» накануне или выберите другое блюдо.`;
dlg = openAdd(remakeId);
expect(dlg.querySelector('#atp-slot-l').classList.contains('active') && dlg.querySelector('#atp-day').value === '0' &&
  dlg.querySelector('.warn-box').textContent === remakeWarn && !dlg.querySelector('#atp-ok').disabled,
  'a lunch remake opens on обед; without its dinner the day before it shows the planner warning and can still be added');
change(dlg.querySelector('#atp-day'), '4');
expect(!dlg.querySelector('.warn-box'), 'with its dinner the day before the warning is gone');
change(dlg.querySelector('#atp-day'), '1');
click(dlg.querySelector('#atp-ok'));
expect(byName('Февраль').days[1].l.r === remakeId, 'the remake is added despite the warning');
go('#/planner');
expect(main.textContent.includes(remakeWarn), 'the planner shows the same warning for it');
dlg = openAdd(remakeId);
change(dlg.querySelector('#atp-plan'), 'pguests');
expect(dlg.querySelector('.warn-box').textContent.includes('нужен запас ужина'), 'in a set the remake shows «нужен запас ужина»');
change(dlg.querySelector('#atp-plan'), 'new-set');
const newSetName = window.PlannerCore.defaultName(window.PlannerCore.emptySet(new Date()));
expect(dlg.textContent.includes(`Будет создан план «${newSetName}»`), `«＋ Новый набор блюд» says which plan will be created (${newSetName})`);
click(dlg.querySelector('[data-act="cancel"]'));
expect(!doc.querySelector('.dialog-scrim') && store().plans.length === 2, '«Отмена» closes the dialog and changes nothing');
dlg = openAdd('lasagna');
change(dlg.querySelector('#atp-plan'), 'new-set');
click(dlg.querySelector('#atp-ok'));
added = current();
expect(store().plans.length === 3 && added.kind === 'set' && added.name === newSetName && JSON.stringify(added.dishes) === '[{"r":"lasagna"}]',
  `«＋ Новый набор блюд» creates the set with the default name and the dish, and opens it (${added.name})`);
go('#/');
expect(h1() === newSetName && main.textContent.includes(titleOf('lasagna')), 'the plan page shows the new set at once');

const today = new Date();
const thisWeek = window.PlannerCore.emptyPlan(today);
Object.assign(thisWeek, { id: 'pnow', name: 'Эта неделя', start: window.PlannerCore.isoDate(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 2)) });
await boot({ [DATA_KEY]: { schema: 2, app: '', savedAt: '', current: 'pnow', plans: [thisWeek] } });
dlg = openAdd('breakfast-cheese-toast');
expect(dlg.querySelector('#atp-day').value === '2', 'inside the week the dialog starts on today, not on a past day');
click(dlg.querySelector('#atp-slot-d'));
expect(dlg.querySelector('#atp-day').value === '2' && dlg.querySelector('#atp-slot-d').classList.contains('active'), 'another slot can be chosen');

// ------------------------------------------------------------ data files: split, manifest, checks on loading
const sha256 = (buf) => nodeCrypto.createHash('sha256').update(buf).digest('hex');
const diskEntry = (rel) => {
  const content = fs.readFileSync(path.join(site, rel === './' ? 'index.html' : rel));
  return { bytes: content.length, sha256: sha256(content) };
};
const manifest = JSON.parse(fs.readFileSync(path.join(site, 'data/manifest.json'), 'utf8'));
const dataFiles = Object.keys(manifest.files);
const KB = 1024;
const sizes = dataFiles.map((rel) => `${rel} ${Math.round(manifest.files[rel].bytes / KB)} KB`).join(', ');
expect(manifest.version === window.COOKBOOK.app.version && fs.readFileSync(path.join(site, 'boot.js'), 'utf8').includes(`var APP_VERSION = '${manifest.version}';`),
  `data/manifest.json and boot.js carry the site version (${manifest.version})`);
expect(dataFiles.length >= 5 && dataFiles.length <= 9 && dataFiles.every((rel) => manifest.files[rel].bytes <= 420 * KB),
  `the data is a handful of files, none over 420 KB: ${sizes}`);
expect(dataFiles.every((rel) => JSON.stringify(manifest.files[rel]) === JSON.stringify(diskEntry(rel))),
  'the manifest lists the byte length and SHA-256 of every data file as it is on disk');
const swFiles = JSON.parse(/^var FILES = (.*);$/m.exec(sw)[1]);
expect(Object.keys(swFiles).length >= 15 && ['./', 'boot.js', 'app.js', 'data/manifest.json'].concat(dataFiles).every((rel) => swFiles[rel]) &&
  Object.keys(swFiles).every((rel) => JSON.stringify(swFiles[rel]) === JSON.stringify(diskEntry(rel))),
  `sw.js precaches ${Object.keys(swFiles).length} files, the data among them, each with its length and SHA-256 as on disk`);
const metaRecipes = window.COOKBOOK.recipes;
const chunkOf = (name) => JSON.parse(fs.readFileSync(path.join(site, `data/pages/${name}.json`), 'utf8'));
expect(metaRecipes.every((r) => !('html' in r) && !('head' in r) && chunkOf(r.page).recipes[r.id].html) &&
  Object.entries(window.COOKBOOK.docs).every(([id, name]) => chunkOf(name).docs[id].html) && !window.COOKBOOK.pages,
  'data/recipes.js holds no page HTML; every recipe and document page sits in the chunk its metadata names');

// A recipe page takes its HTML from its chunk.
resetNet();
await boot();
expect(!net.log.some((p) => p.startsWith('data/pages/')), `start-up loads no page chunk (${net.log.join(', ')})`);
go('#/r/lasagna');
expect(!!main.querySelector('[data-loading]') && !!main.querySelector('[data-act="add-to-plan"]'),
  'a recipe page shows its title and «Добавить в план» at once, its text while the chunk loads');
await settle();
expect(net.log.includes(`data/pages/reserve.json?v=${manifest.version}`) && !!main.querySelector('.page-body table') && main.querySelector('.card-head'),
  `the reserve card «Лазанья» comes from data/pages/reserve.json (${net.log.filter((p) => p.startsWith('data/')).join(', ')})`);

/**
 * The site shows the failure notice with a working «Обновить сайт» button
 * and keeps the plans. A data file is checked before it runs, so it raises
 * nothing; a cut app script is loaded by a script tag, and the browser
 * reports its SyntaxError (`scriptCut`) before boot.js takes over.
 */
async function expectRecoverable(what, scriptCut) {
  const notice = main.querySelector('.load-error');
  const unexpected = pageErrors.filter((e) => !(scriptCut && /SyntaxError/.test(e)));
  expect(window.CookbookBoot.status === 'failed' && !!notice && notice.textContent.includes(LOAD_ERROR) && !unexpected.length,
    `${what}: ${scriptCut ? 'no error beyond the SyntaxError of the cut file' : 'no exception'}, the page says «${LOAD_ERROR}»${unexpected.length ? ' — errors: ' + unexpected.join('; ') : ''}`);
  const status = doc.getElementById('data-status');
  expect(status.textContent === 'Данные повреждены — обновите сайт' && status.classList.contains('bad'),
    `${what}: the sidebar says the data is broken (${status.textContent})`);
  cacheKeyCalls = 0;
  click(notice.querySelector('[data-act="refresh-site"]'));
  const question = doc.querySelector('.dialog-scrim [role="alertdialog"]');
  expect(!!question && question.querySelector('p').textContent.startsWith('Обновить сайт?'), `${what}: the button in the notice asks «Обновить сайт?»`);
  doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  expect(!doc.querySelector('.dialog-scrim') && cacheKeyCalls === 0, `${what}: Escape closes the question`);
  click(notice.querySelector('[data-act="refresh-site"]'));
  const asked = doc.querySelector('.dialog-scrim [role="alertdialog"]');
  expect(!!asked && asked.querySelector('p').textContent === 'Обновить сайт? Файлы и рецепты загрузятся заново, планы и отметки сохранятся.' &&
    [...asked.querySelectorAll('button')].map((b) => b.textContent).join(' / ') === 'Отмена / Обновить',
    `${what}: the question reads «Обновить сайт? …» with «Отмена» / «Обновить»`);
  click(asked.querySelector('[data-act="cancel"]'));
  expect(!doc.querySelector('.dialog-scrim') && cacheKeyCalls === 0, `${what}: «Отмена» closes the question and drops nothing`);
  const plansBefore = window.localStorage.getItem(DATA_KEY);
  click(notice.querySelector('[data-act="refresh-site"]'));
  click(doc.querySelector('.dialog-scrim [data-act="ok"]'));
  await until(() => cacheKeyCalls === 1, 'the refresh');
  expect(window.localStorage.getItem(DATA_KEY) === plansBefore && JSON.parse(plansBefore).plans.length === 1,
    `${what}: «Обновить» drops the caches and keeps the saved plans`);
  expect(doc.getElementById('update-banner').hidden, `${what}: no update banner over the failure notice`);
}
const savedWeek = { [DATA_KEY]: { schema: 2, app: '', savedAt: '', current: 'pkeep', plans: [Object.assign(window.PlannerCore.emptyPlan(new Date(2026, 11, 13)), { id: 'pkeep', name: 'Сохранённая', start: '2026-12-13', checks: {} })] } };
const recipesBytes = manifest.files['data/recipes.js'].bytes;

resetNet();
net.cut['data/recipes.js'] = { keep: Math.floor(recipesBytes / 2), times: Infinity };
await boot(savedWeek);
expect(net.log.filter((p) => p.startsWith('data/recipes.js')).length === 2 && net.log.some((p) => /^data\/recipes\.js\?v=.*&r=\d+$/.test(p)),
  `a cut data/recipes.js is fetched once more with a cache-busting query (${net.log.filter((p) => p.startsWith('data/recipes.js')).join(', ')})`);
await expectRecoverable('data/recipes.js cut in transit');

resetNet();
net.cut['data/recipes.js'] = { keep: Math.floor(recipesBytes / 2), times: 1 };
await boot();
go('#/recipes');
expect(window.CookbookBoot.status === 'ready' && main.querySelectorAll('.list a.row').length === 112 && doc.getElementById('data-status').textContent === 'Данные проверены ✓',
  'cut once, data/recipes.js arrives whole on the retry and the site works');

resetNet();
net.flip['data/recipes.js'] = { times: Infinity };
await boot(savedWeek);
await expectRecoverable('data/recipes.js with one byte changed, same length');

resetNet();
net.cut['app.js'] = { keep: 1000, times: Infinity };
await boot(savedWeek);
await expectRecoverable('app.js cut in transit', true);

resetNet();
await boot(null, null, { subtle: false });
const lengthOnly = doc.getElementById('data-status').textContent;
expect(window.CookbookBoot.status === 'ready' && lengthOnly === 'Данные проверены по размеру ✓ (SHA-256 — только по HTTPS)',
  `without crypto.subtle (not a secure page) the length is checked and the sidebar says so (${lengthOnly})`);
net.cut['data/recipes.js'] = { keep: recipesBytes - 1, times: Infinity };
await boot(savedWeek, null, { subtle: false });
await expectRecoverable('without crypto.subtle, data/recipes.js one byte short');

// A broken chunk: the recipe page shows the notice in place of its text; the next visit tries again.
resetNet();
await boot();
net.flip['data/pages/reserve.json'] = { times: Infinity };
go('#/r/lasagna');
await settle();
let notice = main.querySelector('.page-body .load-error');
expect(!!notice && notice.textContent.includes(LOAD_ERROR) && main.querySelector('h1').textContent === titleOf('lasagna') &&
  net.log.filter((p) => p.startsWith('data/pages/reserve.json')).length === 2 && doc.getElementById('data-status').textContent === 'Данные повреждены — обновите сайт',
  'a chunk with one byte changed is fetched twice, then the recipe page says «загрузились не полностью» under its title and the sidebar marks the data');
cacheKeyCalls = 0;
click(notice.querySelector('[data-act="refresh-site"]'));
click(doc.querySelector('.dialog-scrim [data-act="ok"]'));
await until(() => cacheKeyCalls === 1, 'the refresh');
expect(cacheKeyCalls === 1, 'its «Обновить сайт» button works');
net.flip = {};
go('#/recipes');
go('#/r/lasagna');
await settle();
expect(!!main.querySelector('.page-body table'), 'once the network is fine the next visit to the page loads the chunk');
resetNet();
net.flip['data/pages/week-1.json'] = { times: Infinity };
net.replace['data/manifest.json'] = Buffer.from(JSON.stringify({ ...manifest, version: '2099-01-01-abcdef' }));
go('#/r/day02-lunch-paprikash-soup');
await settle();
notice = main.querySelector('.page-body .load-error');
expect(!!notice && notice.textContent.includes('Вышла новая версия сайта') && doc.getElementById('data-status').textContent === 'Вышла новая версия — обновите сайт',
  'a chunk that does not match while the server already has a newer manifest says «Вышла новая версия сайта»');

// ------------------------------------------------------------ the service worker
resetNet();
let sworker = await startWorker();
const cached = sworker.caches.stores.get(sworker.CACHE);
const cachedBody = async (rel) => {
  const hit = await cached.match(rel);
  return hit ? Buffer.from(await hit.arrayBuffer()) : null;
};
const allCached = sworker.installed && (await Promise.all(Object.keys(swFiles).map(async (rel) => {
  const body = await cachedBody(rel);
  return body && sha256(body) === swFiles[rel].sha256;
}))).every(Boolean);
expect(allCached, `the service worker precaches all ${Object.keys(swFiles).length} files, each matching its checksum`);
net.cut['app.js'] = { keep: 1000, times: 1 };
let answer = Buffer.from(await (await sworker.handle(BASE + 'app.js?v=' + manifest.version)).arrayBuffer());
expect(sha256(answer) === swFiles['app.js'].sha256 && sha256(await cachedBody('app.js')) === swFiles['app.js'].sha256,
  'a response cut in transit is not cached: the worker answers with its verified copy');
net.flip['data/pages/basics.json'] = { times: 1 };
answer = Buffer.from(await (await sworker.handle(BASE + 'data/pages/basics.json')).arrayBuffer());
expect(sha256(answer) === swFiles['data/pages/basics.json'].sha256 && sha256(await cachedBody('data/pages/basics.json')) === swFiles['data/pages/basics.json'].sha256,
  'a response with one byte changed and the same length is neither cached nor served: the verified copy answers');

resetNet();
net.flip['data/pages/week-2.json'] = { times: Infinity };
let failed = await startWorker();
expect(!failed.installed && !failed.caches.stores.has(failed.CACHE) &&
  net.log.filter((p) => p.startsWith('data/pages/week-2.json')).length === 2,
  'install fetches a file that fails its checksum twice, then fails and leaves no cache behind');
resetNet();
net.cut['data/pages/week-2.json'] = { keep: 10, times: 1 };
failed = await startWorker();
expect(failed.installed, 'a file cut once during install is fetched again and the install succeeds');

// Offline after the precache: the site starts and a recipe page renders from the cache.
resetNet();
worker = sworker;
net.offline = true;
await boot();
go('#/r/day02-lunch-paprikash-soup');
await settle();
expect(window.CookbookBoot.status === 'ready' && !!main.querySelector('.page-body table') && h1().startsWith('Суп-паприкаш'),
  'offline, after the precache, the site starts and a recipe page renders from the cache');
go('#/basics');
await settle();
expect(main.textContent.includes('отмерить 0,5 и 0,25 ложки'), 'offline «Основы» renders from the cache too');
worker = null;
resetNet();

// ------------------------------------------------------------ update notice: «Доступна новая версия сайта»
{
  /**
   * navigator.serviceWorker of a page, driven by workers of startWorker:
   * `active` controls the page from the start (none: the first visit),
   * `waiting` already waits. newRelease(w) plays the browser installing a new
   * sw.js while the page runs (updatefound, then «installed», and it waits);
   * firstInstall(w) the first visit's install, which activates at once and
   * takes control. A waiting worker's postMessage reaches its sw.js; when
   * sw.js calls skipWaiting the worker activates and takes control of the
   * page (controllerchange), as in a browser.
   */
  const serviceWorkerContainer = ({ active = null, waiting = null } = {}) => {
    const events = () => {
      const fns = {};
      return {
        addEventListener: (type, fn) => (fns[type] = fns[type] || []).push(fn),
        fire: (type) => (fns[type] || []).forEach((fn) => fn({})),
      };
    };
    const container = Object.assign(events(), { controller: null, registered: 0, updates: 0, unregistered: 0, sent: [] });
    const registration = Object.assign(events(), {
      installing: null, waiting: null, active: null,
      update: () => {
        container.updates += 1;
        return Promise.resolve();
      },
      unregister: () => {
        container.unregistered += 1;
        return Promise.resolve(true);
      },
    });
    const view = (sworker, state) => {
      const w = Object.assign(events(), {
        state,
        postMessage: (data) => {
          container.sent.push(data);
          sworker.message(data);
        },
      });
      sworker.onSkip(() => sworker.activate().then(() => {
        if (registration.waiting === w) registration.waiting = null;
        registration.active = w;
        w.state = 'activated';
        w.fire('statechange');
        container.controller = w;
        container.fire('controllerchange');
      }));
      return w;
    };
    if (active) container.controller = registration.active = view(active, 'activated');
    if (waiting) registration.waiting = view(waiting, 'installed');
    container.register = () => {
      container.registered += 1;
      return Promise.resolve(registration);
    };
    container.getRegistrations = () => Promise.resolve([registration]);
    const install = (sworker) => {
      const w = view(sworker, 'installing');
      registration.installing = w;
      registration.fire('updatefound');
      registration.installing = null;
      w.state = 'installed';
      return w;
    };
    container.newRelease = (sworker) => {
      const w = install(sworker);
      registration.waiting = w;
      w.fire('statechange');
      return w;
    };
    container.firstInstall = (sworker) => {
      const w = install(sworker);
      w.fire('statechange');
      w.state = 'activated';
      registration.active = w;
      w.fire('statechange');
      container.controller = w;
      container.fire('controllerchange');
      return w;
    };
    return container;
  };
  const banner = () => doc.getElementById('update-banner');
  const bannerShown = () => !banner().hidden;
  const toastText = () => doc.getElementById('toast').textContent;
  // location.reload() is a navigation, which jsdom reports as not implemented: each report is one reload.
  const reloads = () => pageErrors.filter((e) => /Not implemented: navigation/.test(e)).length;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 30));
  const checks = () => net.log.filter((p) => p.startsWith('data/manifest.json?latest=')).length;
  /** sessionStorage of the page as stored strings: what a reload keeps in the tab. */
  const tabSnapshot = () => Object.fromEntries([...Array(window.sessionStorage.length).keys()].map((i) => {
    const key = window.sessionStorage.key(i);
    return [key, window.sessionStorage.getItem(key)];
  }));
  /** Move the page's clock past the gap between two checks, then show the page again. */
  const showAgainLater = () => {
    const at = window.Date.now() + 2 * 60 * 1000;
    window.Date.now = () => at;
    doc.dispatchEvent(new window.Event('visibilitychange'));
  };
  const serverManifest = (version) => Buffer.from(JSON.stringify({ ...manifest, version }));
  const label = (version) => version.replace(/-([0-9a-f]+)$/, ' · $1');
  /**
   * The files of a previous release OLD that a page needs to start: boot.js,
   * data/recipes.js and a manifest naming them; the page chunks are unchanged.
   */
  const OLD = '2026-01-01-000000';
  const oldRelease = () => {
    const bootFile = fs.readFileSync(path.join(site, 'boot.js'), 'utf8');
    const bootOld = bootFile.replace(`var APP_VERSION = '${manifest.version}';`, `var APP_VERSION = '${OLD}';`);
    const recipesOld = Buffer.from(fs.readFileSync(path.join(site, 'data/recipes.js'), 'utf8').split(manifest.version).join(OLD));
    if (bootOld === bootFile) throw new Error('boot.js does not carry the version ' + manifest.version);
    const old = { ...manifest, version: OLD, files: { ...manifest.files, 'data/recipes.js': { bytes: recipesOld.length, sha256: sha256(recipesOld) } } };
    return { 'boot.js': Buffer.from(bootOld), 'data/recipes.js': recipesOld, 'data/manifest.json': Buffer.from(JSON.stringify(old)) };
  };

  // sw.js: a worker that installs while an older one runs waits; «?latest=» goes past the cache.
  resetNet();
  const release = await startWorker({ waits: true });
  expect(release.installed && release.skipped === 0 && release.caches.stores.has(release.CACHE),
    `a worker installed while an older one runs verifies its files and waits: sw.js does not skip waiting on its own (${release.skipped} calls)`);
  net.replace['data/manifest.json'] = serverManifest('2099-01-01-abcdef');
  const manifestVia = async (query) => JSON.parse(Buffer.from(await (await sworker.handle(BASE + 'data/manifest.json' + query)).arrayBuffer())).version;
  const cachedVersion = await manifestVia('?v=' + manifest.version);
  const latestVersion = await manifestVia('?latest=1');
  expect(cachedVersion === manifest.version && latestVersion === '2099-01-01-abcdef',
    `the worker answers the manifest of its own release, but «?latest=» reaches the server (${cachedVersion}, ${latestVersion})`);

  // First visit: the worker installs and takes control; nothing is offered, nothing reloads.
  resetNet();
  let container = serviceWorkerContainer();
  await boot(savedWeek, null, { serviceWorker: container });
  await until(() => container.registered === 1 && checks() === 1, 'the registration and the first check');
  container.firstInstall(await startWorker());
  await tick();
  expect(!bannerShown() && reloads() === 0 && !!container.controller,
    `the first install takes control of the page without a banner or a reload; the start-up check (${checks()}) found the same version`);

  // A page of the previous release while the new worker installs: banner, «Обновить», one reload, plans kept.
  resetNet();
  Object.assign(net.replace, oldRelease());
  container = serviceWorkerContainer({ active: sworker });
  await boot(savedWeek, null, { serviceWorker: container });
  await until(() => checks() === 1, 'the start-up check');
  await tick();
  expect(window.CookbookBoot.status === 'ready' && window.CookbookBoot.version === OLD && !bannerShown(),
    'a page of the previous release starts without a banner while the server has the same release');
  net.replace = {};
  const fresh = container.newRelease(release);
  await tick();
  expect(bannerShown() && banner().textContent.includes('Доступна новая версия сайта') &&
    [...banner().querySelectorAll('button')].map((b) => b.textContent).join(' / ') === 'Позже / Обновить' && reloads() === 0,
    'a new worker installed and waiting while the page runs shows «Доступна новая версия сайта» with «Позже» / «Обновить»; nothing reloads on its own');
  const plansBefore = snapshot();
  cacheKeyCalls = 0;
  click(banner().querySelector('[data-act="update-now"]'));
  await until(() => reloads() === 1, 'the reload');
  container.fire('controllerchange');
  await tick();
  expect(JSON.stringify(container.sent) === '[{"type":"SKIP_WAITING"}]' && release.skipped === 1 && container.controller === fresh &&
    reloads() === 1 && !doc.querySelector('.dialog-scrim') && cacheKeyCalls === 0 && !bannerShown(),
    `«Обновить» sends SKIP_WAITING, sw.js skips waiting, the page reloads once the worker takes control — once, though the controller changed again (${reloads()} reloads), no question, no caches dropped`);
  expect(JSON.stringify(snapshot()) === JSON.stringify(plansBefore), 'the update leaves localStorage, plans and ticks, as it was');
  const tab = tabSnapshot();
  await boot(null, plansBefore, { serviceWorker: serviceWorkerContainer({ active: release }), session: tab });
  await tick();
  expect(window.CookbookBoot.status === 'ready' && !!byName('Сохранённая') && toastText() === `Сайт обновлён до версии ${label(manifest.version)}`,
    `after the reload the plans are there and a toast says «${toastText()}»`);

  // The manifest names another version and no worker waits: banner, «Позже», then the full refresh.
  resetNet();
  container = serviceWorkerContainer({ active: sworker });
  await boot(savedWeek, null, { serviceWorker: container });
  await until(() => checks() === 1, 'the start-up check');
  net.replace['data/manifest.json'] = serverManifest('2099-01-01-abcdef');
  showAgainLater();
  await until(bannerShown, 'the banner');
  expect(container.updates === 1 && checks() === 2,
    'shown again a while after the last check, the page asks the browser for a new sw.js and the server for its manifest; a new version there shows the banner');
  click(banner().querySelector('[data-act="update-later"]'));
  expect(!bannerShown(), '«Позже» hides the banner');
  showAgainLater();
  await until(() => checks() === 3, 'the next check');
  await tick();
  expect(!bannerShown(), 'the same version found again stays hidden');
  net.replace['data/manifest.json'] = serverManifest('2099-02-02-abcdef');
  showAgainLater();
  await until(bannerShown, 'the banner of the next version');
  expect(bannerShown(), 'another version found later shows the banner again');
  const plansKept = snapshot();
  cacheKeyCalls = 0;
  click(banner().querySelector('[data-act="update-now"]'));
  await until(() => reloads() === 1, 'the reload');
  await tick();
  expect(!doc.querySelector('.dialog-scrim') && cacheKeyCalls === 1 && container.unregistered === 1 && container.sent.length === 0 && reloads() === 1 &&
    JSON.stringify(snapshot()) === JSON.stringify(plansKept),
    '«Обновить» without a waiting worker falls back to the full refresh without asking again: caches and the worker dropped, one reload, plans kept');
  const triedTab = tabSnapshot();
  resetNet();
  await boot(null, plansKept, { serviceWorker: serviceWorkerContainer({ active: sworker }), session: triedTab });
  await tick();
  const notArrived = toastText();
  net.replace['data/manifest.json'] = serverManifest('2099-02-02-abcdef');
  showAgainLater();
  await until(() => checks() === 2, 'the check after the reload');
  await tick();
  expect(notArrived === 'Новая версия ещё не загрузилась — попробуйте обновить позже' && !bannerShown(),
    `a reload that did not bring the offered version says «${notArrived}» and does not offer the same version again at once`);
  net.replace = {};

  // Offline: no check and no banner, even with a worker waiting; back online the banner appears.
  resetNet();
  container = serviceWorkerContainer({ active: sworker, waiting: await startWorker({ waits: true }) });
  await boot(savedWeek, null, { serviceWorker: container, offline: true });
  await until(() => container.registered === 1, 'the registration');
  await tick();
  expect(!bannerShown() && checks() === 0, 'offline the page checks nothing and shows no banner, even with a worker waiting');
  delete window.navigator.onLine;
  window.dispatchEvent(new window.Event('online'));
  await tick();
  expect(bannerShown(), 'back online, the worker that waited since before the page opened is offered');
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => false });
  window.dispatchEvent(new window.Event('offline'));
  expect(!bannerShown(), 'going offline hides the banner');

  // The failure notice keeps its own button; offline it only says that the update needs the internet.
  resetNet();
  net.cut['data/recipes.js'] = { keep: 100, times: Infinity };
  await boot(savedWeek, null, { offline: true });
  cacheKeyCalls = 0;
  click(main.querySelector('.load-error [data-act="refresh-site"]'));
  expect(!doc.querySelector('.dialog-scrim') && cacheKeyCalls === 0 && toastText().includes('нужен интернет'),
    `offline the button of the failure notice only says that updating needs the internet (${toastText()})`);
  resetNet();
}

console.log(failures ? `${failures} FAILED` : 'all UI checks passed');
process.exit(failures ? 1 : 0);
}

run().catch((error) => {
  console.log('FAIL the walk stopped: ' + (error && error.stack || error));
  process.exit(1);
});
