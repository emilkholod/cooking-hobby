#!/usr/bin/env node
/*
 * Headless walk through the UI with jsdom (needs the jsdom package): opens
 * every page, filters «Все рецепты» and the dish pickers by dish type (with
 * search inside a type, reserve dishes listed with the menu ones and no
 * section of their own — no sidebar item, #/reserve landing on «Все
 * рецепты», no reserve mark on their pages — the greyed remakes), creates plans of both kinds («Неделя», «Набор блюд»), fills a
 * week from the menu, picks dishes through the picker, ticks shopping lines,
 * switches, renames, copies and deletes plans, imports a shared link, adds
 * dishes from a recipe page through «Добавить в план» (sets, weeks, a
 * replaced slot, a remake, a new plan), opens the shopping list of one
 * recipe (portions, a remake, nothing stored, the same list and shared text
 * as a set holding only that dish), swipes (back from the left
 * edge (20 px), the menu from further right, closing it, vertical moves, a
 * scrollable table, a field, a dialog), the menu dragged with the finger
 * (released short of or past 35 %, flings, a scroll, reduced motion), the
 * «back» strip claimed from the system's own swipe (its touchstart cancelled
 * only with a page behind, a tap there still clicking), the right strip
 * claimed from the system's swipe «forward» (always, also on the first page;
 * not 30 px from the edge or on a field; a tap there still clicking; no
 * gesture of the site but an open menu closed by a drag left), the page dragged
 * by the «back» swipe over the kept copy of the previous page (one
 * transformed element per layer, none nested; the copy's parallax and dim at
 * 0, 50 and 100 %; springing back under 30 % and dropping the copy; past it
 * or after a fling one history.back, the page rendered under cover of the
 * copy and swapped in the next frame at the copy's scroll; the menu
 * untouched throughout; the system taking the touch over; an empty layer
 * after a reload; the rubber band of the first page, reduced motion; no
 * listener added twice), «Содержание» (its button on «Основы», a week's
 * menu and prep plan and a recipe only; the entries read from the headings,
 * subsections under the active section only; the active entry following a
 * simulated scroll, the open list scrolled to it; a tap scrolling to the
 * heading with no history entry or hash change and closing the drawer; one
 * drawer at a time; the scrim, Escape and a route change closing it; the
 * drawer at the right edge, a drag right moving it right and closing it,
 * from the middle and from the left strip alike, as do a fling and a quick
 * swipe, with the menu, the page and history.back untouched during and
 * after; a touch in the right strip dragging it too; a swipe left doing
 * nothing while it is open; the left strip claimed while it is open, also
 * on the first page of a visit; reduced motion; once it has closed, a swipe
 * right opening the menu or going back again; no drawer and no id in the
 * kept page copy), the
 * «×» of every search field,
 * checks that the list, its shared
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
 * «Обновить» (SKIP_WAITING, one reload, plans kept, the toast after it), a
 * newer manifest that only asks the browser for the new sw.js (no banner
 * until its worker has installed), «Позже», no service workers (the
 * manifest offers, a reload), the first install and offline (no banner),
 * the full refresh of the failure notice refused without an answer from the
 * server. Then the background install against workers sharing one
 * CacheStorage, on fake timers where it waits: the start-up check finds a
 * newer manifest (no banner while the worker downloads, the banner once it
 * has verified everything), «Обновить» with the network down (the switch
 * from the cache, BOOT_OK, the old cache goes only after the start), an
 * install that fails on a checksum, a network lost half-way or files that
 * never arrive (nothing shown, the old release intact, the next check
 * succeeds), a takeover that does not happen (30 s, the old release keeps
 * working and opens offline), the new release fails to start (rollback
 * with a toast), and a connection that never answers (the app opens from
 * the cache at once, a lost file and a start without an offline copy end
 * after the timeouts). Then the menu button before the data and with a
 * field focused, and a page from the verified offline copy that renders
 * before any hashing or update check, with the background check catching a
 * copy spoiled on the device.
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
let digestCalls = 0; // SHA-256 digests the pages asked crypto.subtle for
let idleQueue = []; // background jobs a page with `idle: 'manual'` waits to run (see boot)
/** Run the background jobs of a page started with `idle: 'manual'`, and those they queue, until none is left. */
async function runIdle() {
  for (let round = 0; round < 20; round++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (!idleQueue.length) return;
    const jobs = idleQueue;
    idleQueue = [];
    jobs.forEach((fn) => fn({ didTimeout: false, timeRemaining: () => 50 }));
  }
}

/*
 * The network the pages and the service worker see: site files from disk,
 * each with its Content-Length. `net.cut[path] = { keep, times }` hands out
 * only the first `keep` bytes under the full Content-Length — a response cut
 * in transit — `times` times (Infinity: always); `net.flip[path]` does the
 * same with one byte changed and the length kept; `net.offline` fails every
 * request, `net.hang` leaves every request without an answer (a connection
 * that is up but dead; a function of the path picks the requests),
 * `net.dropAfter = n` serves n more requests and then
 * goes offline, `net.replace[path]` serves other content. `net.log` records
 * the paths asked for, with their query.
 */
const net = { cut: {}, flip: {}, replace: {}, offline: false, hang: false, dropAfter: null, log: [] };
function resetNet() {
  Object.assign(net, { cut: {}, flip: {}, replace: {}, offline: false, hang: false, dropAfter: null, log: [] });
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
  if (net.dropAfter !== null) {
    if (net.dropAfter <= 0) net.offline = true;
    else net.dropAfter -= 1;
  }
  if (net.hang === true || (net.hang && net.hang(file))) return new Promise(() => {});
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
 * Timers that run only when the walk moves them on with advance(ms): a page
 * or a worker given this clock waits out 30 seconds of its own time at once.
 */
function fakeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  const add = (fn, ms, every) => {
    seq += 1;
    timers.set(seq, { at: now + Math.max(0, +ms || 0), fn, every });
    return seq;
  };
  const drain = () => new Promise((resolve) => setTimeout(resolve, 10));
  return {
    setTimeout: (fn, ms) => add(fn, ms, 0),
    setInterval: (fn, ms) => add(fn, ms, Math.max(1, +ms || 0)),
    clearTimeout: (id) => timers.delete(id),
    clearInterval: (id) => timers.delete(id),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await drain();
        let next = null;
        for (const entry of timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        const [id, timer] = next;
        now = timer.at;
        if (timer.every) timer.at = now + timer.every;
        else timers.delete(id);
        timer.fn();
      }
      now = end;
      await drain();
    },
  };
}

/**
 * Run sw.js against an in-memory CacheStorage and `network`, through its
 * install and activate steps; returns { caches, installed, handle(url) }.
 * `installed` is false when the install step failed. `options.waits` stops
 * after install, as a worker does while an older one controls the pages:
 * message(data, ports) delivers a page's postMessage and resolves once the
 * worker has handled it, `skipped` counts the calls of self.skipWaiting(),
 * onSkip(fn) runs fn on each, activate() runs the activate step.
 * `options.source` runs another sw.js (a release built by the walk),
 * `options.caches` shares a CacheStorage between workers of one origin,
 * `options.clock` gives the worker the timers of fakeClock.
 */
async function startWorker(options = {}) {
  const listeners = {};
  const caches = options.caches || memoryCaches();
  const timers = options.clock || { setTimeout, clearTimeout };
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
    self, caches, Response, Headers, Request, URL, console, AbortController,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    // Node's webcrypto takes only its own realm's buffers; a body the worker assembled is copied over.
    crypto: { subtle: { digest: (alg, data) => nodeCrypto.webcrypto.subtle.digest(alg, Uint8Array.from(new Uint8Array(data))) } },
    fetch: (input) => network(new URL(typeof input === 'string' ? input : input.url, self.location).href),
  });
  vm.runInContext(options.source || fs.readFileSync(path.join(site, 'sw.js'), 'utf8'), context);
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
    message: (data, ports) => {
      let wait = Promise.resolve();
      listeners.message({ data, ports: ports || [], waitUntil: (p) => (wait = p) });
      return wait;
    },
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
/** A CacheStorage kept in memory, enough for sw.js: open, has, keys, delete; put and match with ignoreSearch. */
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
    has: (name) => Promise.resolve(stores.has(name)),
    keys: () => Promise.resolve([...stores.keys()]),
    delete: (name) => Promise.resolve(stores.delete(name)),
  };
}

/** Wait until `cond()` holds (it may return a promise); fails the run after about five seconds. */
async function until(cond, what) {
  for (let i = 0; i < 1000; i++) {
    if (await cond()) return;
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
 * stored strings (the tab a reload keeps), `options.history` ({ hash, state })
 * becomes the page's history entry (a reload deep in a visit), `options.reducedMotion` makes the
 * page prefer reduced motion, `options.offline` starts the page
 * with navigator.onLine false, `options.clock` gives the page the timers of
 * fakeClock, `options.idle === 'manual'` holds the page's background jobs
 * (requestIdleCallback) until runIdle(). Resolves once start-up has settled,
 * ready or failed — or at once with `options.noWait`, for a start that waits
 * on the clock.
 */
async function boot(seed, raw, options = {}) {
  idleQueue = [];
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
      const getRandomValues = (a) => nodeCrypto.webcrypto.getRandomValues(a);
      // Node's webcrypto takes only its own realm's buffers; a body the page assembled is copied over.
      const subtle = {
        digest: (alg, data) => {
          digestCalls += 1;
          return nodeCrypto.webcrypto.subtle.digest(alg, Uint8Array.from(new Uint8Array(data)));
        },
      };
      // Idle time: soon after it is asked for, or with `options.idle === 'manual'` only when the walk calls runIdle().
      w.requestIdleCallback = (fn) => {
        if (options.idle === 'manual') idleQueue.push(fn);
        else setTimeout(() => fn({ didTimeout: false, timeRemaining: () => 50 }), 0);
        return 0;
      };
      const crypto = options.subtle === false ? { getRandomValues } : { getRandomValues, subtle };
      Object.defineProperty(w, 'crypto', { configurable: true, value: crypto });
      for (const [key, value] of Object.entries(raw || {})) w.localStorage.setItem(key, value);
      for (const [key, value] of Object.entries(options.session || {})) w.sessionStorage.setItem(key, value);
      if (options.history) w.history.replaceState(options.history.state, '', options.history.hash);
      if (options.serviceWorker) Object.defineProperty(w.navigator, 'serviceWorker', { configurable: true, value: options.serviceWorker });
      if (options.offline) Object.defineProperty(w.navigator, 'onLine', { configurable: true, get: () => false });
      if (options.clock) {
        for (const name of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) w[name] = options.clock[name];
      }
      // jsdom has no MessageChannel; a reply posted to port2 reaches port1.onmessage on a later turn, as in a browser.
      w.MessageChannel = function MessageChannel() {
        const port1 = { onmessage: null };
        const port2 = { postMessage: (data) => Promise.resolve().then(() => port1.onmessage && port1.onmessage({ data })) };
        return { port1, port2 };
      };
      // A narrow screen; `options.reducedMotion` turns prefers-reduced-motion on.
      w.matchMedia = (query) => ({ matches: !!options.reducedMotion && query.includes('reduced-motion'), addListener() {}, addEventListener() {} });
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
  if (options.noWait) return;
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
/**
 * The «×» of the search field `input`: hidden while the field is empty,
 * shown with text; a tap empties the field, lists every card again and
 * keeps the focus. `count` gives the number of cards listed now.
 */
function checkSearchClear(input, where, count) {
  const clear = input.parentNode.querySelector('.search-clear');
  typeQuery(input, '');
  const all = count();
  const hiddenEmpty = !!clear && clear.hidden;
  typeQuery(input, 'фасол');
  const shown = !!clear && !clear.hidden;
  const narrowed = count();
  if (clear) click(clear);
  expect(hiddenEmpty && shown && narrowed < all && input.value === '' && count() === all && clear.hidden &&
    doc.activeElement === input && clear.getAttribute('aria-label') === 'Очистить поиск' && clear.getAttribute('type') === 'button',
    `${where}: «×» hidden while empty, shown with text; a tap clears the field, lists all ${all} again and keeps the focus (${narrowed} with «фасол»)`);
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
expect(navLabels.join(' / ') === 'Мои планы / Планировщик / Все рецепты / Неделя 1 / Неделя 2 / Неделя 3 / Неделя 4 / Основы',
  `sidebar order: ${navLabels.join(' / ')}`);
expect(!doc.getElementById('sidebar').textContent.includes('Запасной план'), 'the sidebar has no «Запасной план»');
expect(main.textContent.includes('Планов пока нет') && !doc.getElementById('create-form').hidden, 'start page without plans shows «Мои планы» with the create form open');
const kindRadios = [...doc.querySelectorAll('#create-form input[name="kind"]')];
const newSetDefault = window.PlannerCore.emptySet(new Date());
expect(kindRadios.map((r) => r.value + (r.checked ? '*' : '')).join() === 'set*,week' && doc.getElementById('cf-date-label').textContent === 'День готовки' &&
  doc.getElementById('create-form').elements.date.value === newSetDefault.date &&
  doc.getElementById('create-form').elements.name.placeholder === window.PlannerCore.defaultName(newSetDefault),
  `the create form preselects «Набор блюд» with its cooking day, «Неделя» is the second choice (${kindRadios.map((r) => r.value + (r.checked ? '*' : '')).join()})`);
/** The fields of the create form in screen order: «name,kind,kind,date» is Название, Что планируем, the date. */
const formOrder = () => [...doc.querySelectorAll('#create-form input')].map((i) => i.name).join();
expect(formOrder() === 'name,kind,kind,date', `the create form asks for the name first, then the kind, then the date (${formOrder()})`);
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
/** The declarations of the rule for `selector` in styles.css, also when it shares the rule with other selectors (`.a, .b {`). */
const rule = (selector) => (css.match(new RegExp('\\n(?:[^{}\\n]*, )?' + selector.replace(/[.*]/g, '\\$&') + '(?:, [^{}\\n]*)? \\{([^}]*)\\}')) || ['', ''])[1];
expect(/display: flex/.test(rule('.sidebar')) && /flex-direction: column/.test(rule('.sidebar')) && /overflow-y: auto/.test(rule('.nav')) &&
  /min-height: 0/.test(rule('.nav')) && /flex: none/.test(rule('.sidebar-foot')) && /safe-area-inset-bottom/.test(rule('.sidebar-foot')),
  'sidebar is a flex column: the nav list scrolls, the footer stays at the bottom above the safe area');

// iOS zooms in on a focused field under 16px: every rule that sizes the text of a field must end at 16px or more.
const atLeast16 = (value) => /^max\(16px,/.test(value) || (/^([\d.]+)px$/.test(value) && parseFloat(value) >= 16) || (/^([\d.]+)rem$/.test(value) && parseFloat(value) >= 1);
const fieldRules = [...css.matchAll(/(^|\n)([^{}\n@/][^{}]*?)\s*\{([^}]*)\}/g)]
  .map((m) => ({ selector: m[2].trim(), body: m[3] }))
  .filter((r) => /(^|[\s,>+~(])(input|select|textarea)\b/.test(r.selector) && !/::/.test(r.selector) && /(^|;|\s)font(-size)?\s*:/.test(r.body));
const smallFields = fieldRules.filter((r) => {
  const sizes = [...r.body.matchAll(/(?:^|;|\s)(font(?:-size)?)\s*:\s*([^;]+)/g)].map((d) => (d[1] === 'font' ? 'inherit' : d[2].trim().replace(/\s*\/\*.*$/, '')));
  return !atLeast16(sizes[sizes.length - 1]);
});
const viewport = /<meta name="viewport" content="([^"]*)"/.exec(html)[1];
expect(/(^|\n)input, select, textarea \{ font-size: max\(16px, 1em\); \}/.test(css) && fieldRules.length >= 2 && !smallFields.length &&
  !/maximum-scale|user-scalable/.test(viewport),
  `every input, select and textarea gets a font-size of at least 16px, so iOS does not zoom in on focus, and the viewport (${viewport}) leaves pinch zoom on (${fieldRules.length} rules size fields${smallFields.length ? '; under 16px: ' + smallFields.map((r) => r.selector).join(' | ') : ''})`);

const allRecipes = window.COOKBOOK.recipes;
expect(allRecipes.every((r) => r.types.length >= 1 && r.types.every((t) => window.COOKBOOK.dishTypes.some((d) => d.id === t))),
  'every recipe carries at least one known dish type');
go('#/recipes');
const rows = main.querySelectorAll('.list a.row');
expect(rows.length === 114, `all recipes listed (${rows.length})`);
expect(chipLabels(main).join(' / ') === TYPE_CHIPS, `«Все рецепты» has the dish-type chips (${chipLabels(main).join(' / ')})`);
expect(!/Завтраки|Обеды|Ужины/.test(chipLabels(main).join()), 'no meal chips on «Все рецепты»');
expect(chipCount(main, 'all') === 114, `chip «Все» counts 114 (${chipCount(main, 'all')})`);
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
expect(main.querySelectorAll('.list a.row').length === 114, '«Все» shows every card');
const reserveCards = allRecipes.filter((r) => r.kind === 'reserve');
const listedReserve = rowRecipes(main).filter((r) => r.kind === 'reserve');
expect(reserveCards.length === 29 && listedReserve.length === reserveCards.length,
  `«Все рецепты» lists every reserve card (${listedReserve.length} of ${reserveCards.length})`);
checkSearchClear(search, '«Все рецепты»', () => rowRecipes(main).length);
expect(JSON.parse(window.localStorage.getItem('cookbook.ui.v1')).query === '', 'the cleared query is remembered as empty');
expect(/width: 44px/.test(rule('.search-clear')) && /height: 44px/.test(rule('.search-clear')) && css.includes('\n.search-clear[hidden] { display: none; }') &&
  css.includes('::-webkit-search-cancel-button'), 'the «×» is a 44 px target and the browser\'s own cancel button is hidden');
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
await until(() => window.location.hash === '#/recipes' && h1() === 'Все рецепты', '«Все рецепты» after #/reserve');
expect(window.location.hash === '#/recipes' && h1() === 'Все рецепты' && doc.querySelector('.nav a.active').dataset.nav === 'recipes',
  `an old #/reserve address lands on «Все рецепты» (${window.location.hash}, ${h1()})`);
go('#/r/lasagna');
await settle();
const reserveTags = [...main.querySelectorAll('.meta .tag')].map((t) => t.textContent);
expect(!main.textContent.includes('Запасной план') && !main.querySelector('a[href="#/reserve"]') &&
  !reserveTags.some((t) => t.startsWith('в меню')) && doc.querySelector('.nav a.active').dataset.nav === 'recipes',
  `a reserve card's page says nothing of «Запасной план» and highlights «Все рецепты» (${reserveTags.join(' | ')})`);
expect(![...main.querySelectorAll('p.small')].some((p) => !p.textContent.trim()), 'a reserve card\'s page leaves no empty link line');

// ------------------------------------------------------------ week plan
go('#/planner');
expect(main.textContent.includes('Плана пока нет') && !!doc.getElementById('create-form') &&
  doc.querySelector('#create-form input[name="kind"]:checked').value === 'set' && formOrder() === 'name,kind,kind,date',
  'planner without a plan offers to create one, a set preselected, name, kind and date in that order');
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
checkSearchClear(input, 'the dish picker of a week', () => rowRecipes(picker).length);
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
checkSearchClear(spInput, 'the dish picker of a set', () => rowRecipes(sp).length);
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
go('#/r/day14-dinner-chicken-kiev/shop');
expect(window.location.hash === '#/r/day14-dinner-stuffed-chicken-spinach/shop', 'a link to the shopping list of a renamed card leads to the new card\'s list');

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
expect(!!dlg && planOptions.join(' / ') === '＋ Новый набор блюд / ＋ Новая неделя' && dlg.querySelector('#atp-plan').value === 'new-set' &&
  !dlg.querySelector('#atp-day') && dlg.querySelector('.stepper output').textContent === '2 порц.',
  `without plans the dialog offers a new set or week, the new set chosen at 2 portions (${planOptions.join(' / ')})`);
change(dlg.querySelector('#atp-plan'), 'new-week');
expect(!!dlg.querySelector('#atp-day') && dlg.querySelector('#atp-day').value === '0', 'the new week stays available as the second choice');
change(dlg.querySelector('#atp-plan'), 'new-set');
click(dlg.querySelector('#atp-ok'));
let added = current();
expect(!doc.querySelector('.dialog-scrim') && store().plans.length === 1 && added.kind === 'set' && JSON.stringify(added.dishes) === '[{"r":"lasagna"}]' &&
  added.name === window.PlannerCore.defaultName(added),
  `without plans «Добавить» creates a set with the default name and the dish (${added.name})`);
expect(toastEl().textContent === `Добавлено в «${added.name}» Открыть план` && toastEl().querySelector('a').getAttribute('href') === '#/plan/' + added.id,
  `toast names the plan and links to it (${toastEl().textContent})`);

const febWeek = window.PlannerCore.emptyPlan(new Date(2030, 1, 1));
Object.assign(febWeek, { id: 'pfeb', name: 'Февраль', start: '2030-02-04' });
febWeek.days[0].b = { r: 'breakfast-millet-porridge' };
febWeek.days[0].l = { r: 'ukha' };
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

/** The day and meal slot the dialog has chosen for a week: «1b» is завтрак of day index 1. */
const slotChosen = (dlg) => dlg.querySelector('#atp-day').value + dlg.querySelector('.chips [data-slot][aria-pressed="true"]').getAttribute('data-slot');
dlg = openAdd('moussaka');
change(dlg.querySelector('#atp-plan'), 'pfeb');
expect(slotChosen(dlg) === '1b' && !dlg.querySelector('.atp-taken') && okText(dlg) === 'Добавить',
  `a dinner card in a week opens on the first empty slot in time — завтрак of day 2 after a full day 1 — not on ужин (${slotChosen(dlg)})`);
click(dlg.querySelector('#atp-ok'));
expect(byName('Февраль').days[1].b.r === 'moussaka' && store().current === 'pfeb', 'the dish lands on that slot, the week becomes the open plan');
dlg = openAdd('breakfast-cheese-toast');
expect(slotChosen(dlg) === '1l' && okText(dlg) === 'Добавить', `the next dish goes to the next empty slot, обед of the same day (${slotChosen(dlg)})`);
click(dlg.querySelector('[data-act="cancel"]'));

dlg = openAdd('moussaka');
click(dlg.querySelector('#atp-slot-d'));
expect(slotChosen(dlg) === '1d' && !dlg.querySelector('.atp-taken'), 'another meal can be chosen: the day moves to the first one with it empty');
change(dlg.querySelector('#atp-day'), '0');
expect(dlg.querySelector('.atp-taken').textContent.includes('Сейчас здесь: ' + titleOf('tefteli')) && okText(dlg) === 'Заменить',
  `an occupied slot names its dish and the button reads «Заменить» (${okText(dlg)})`);
click(dlg.querySelector('#atp-ok'));
expect(byName('Февраль').days[0].d.r === 'moussaka' && !byName('Февраль').days[0].d.p, '«Заменить» puts the dish in place of the old one');

const remakeId = 'day02-lunch-paprikash-soup';
const remakeWarn = `Нет запаса: приготовьте ужин «${titleOf('day01-dinner-chicken-paprikash')}» накануне или выберите другое блюдо.`;
dlg = openAdd(remakeId);
expect(slotChosen(dlg) === '1l' && dlg.querySelector('.warn-box').textContent === remakeWarn && !dlg.querySelector('#atp-ok').disabled,
  'a lunch remake opens on the first empty slot; without its dinner the day before it shows the planner warning and can still be added');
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
thisWeek.days[2].b = { r: 'breakfast-millet-porridge' };
const fullWeek = window.PlannerCore.template(window.COOKBOOK, Object.assign(window.PlannerCore.emptyPlan(new Date(2030, 2, 1)), { id: 'pfull', name: 'Полная', checks: {} }), 1);
await boot({ [DATA_KEY]: { schema: 2, app: '', savedAt: '', current: 'pnow', plans: [thisWeek, fullWeek] } });
dlg = openAdd('breakfast-cheese-toast');
expect(slotChosen(dlg) === '2l', `inside the week the dialog starts from today: the empty slots of past days are skipped (${slotChosen(dlg)})`);
click(dlg.querySelector('#atp-slot-d'));
expect(slotChosen(dlg) === '2d', 'another slot can be chosen');
change(dlg.querySelector('#atp-plan'), 'pfull');
expect(slotChosen(dlg) === '0b' && dlg.querySelector('.atp-taken') && okText(dlg) === 'Заменить',
  `a full week opens on завтрак of its first day and offers «Заменить» (${slotChosen(dlg)}, ${okText(dlg)})`);
click(dlg.querySelector('[data-act="cancel"]'));

// ------------------------------------------------------------ «Список покупок» of one recipe
/** «Продукт — количество» of every line a one-dish set of `id` at `portions` buys, in the order the page shows them. */
function oneDishLines(id, portions) {
  const dish = portions === 2 ? { r: id } : { r: id, p: portions };
  const list = window.PlannerCore.shopping(window.COOKBOOK, { kind: 'set', date: '2030-01-05', dishes: [dish], checks: {} });
  return [...list.shops[0].sections.flatMap((s) => s.lines), ...list.pantry].map((l) => l.c + ' — ' + window.PlannerCore.lineAmount(l));
}
const shownLines = () => [...main.querySelectorAll('.items .item-text')].map((t) => t.querySelector('.item-name').textContent + t.childNodes[1].textContent);
const plansBeforeShop = JSON.stringify(store());
go('#/r/lasagna');
const recipeShop = main.querySelector('[data-act="recipe-shop"]');
expect(!!recipeShop && recipeShop.textContent === 'Список покупок' && recipeShop.getAttribute('href') === '#/r/lasagna/shop' &&
  recipeShop.parentNode === main.querySelector('[data-act="add-to-plan"]').parentNode,
  'a recipe page has «Список покупок» next to «Добавить в план», leading to #/r/<id>/shop');
go('#/r/lasagna/shop');
const lasagna2 = oneDishLines('lasagna', 2);
expect(h1() === 'Список покупок — ' + titleOf('lasagna') && doc.getElementById('topbar-title').textContent === 'Список покупок' &&
  main.querySelector('.stepper output').textContent === '2 порц.' && JSON.stringify(shownLines()) === JSON.stringify(lasagna2) &&
  !main.querySelector('.items input') && main.textContent.includes('Проверить, что есть дома') &&
  [...main.querySelectorAll('.shop h3')].every((h) => window.PlannerCore.SECTIONS.some((s) => s[1] === h.textContent)),
  `the recipe list starts at 2 portions, by store sections with the pantry part and no ticks (${lasagna2.length} lines)`);
expect(shownLines().every((t) => !FRACTION.test(t) && !DOT_DECIMAL.test(t)), 'the recipe list writes decimals with a comma, no fraction glyphs');
click(doc.getElementById('rs-plus'));
click(doc.getElementById('rs-plus'));
const lasagna4 = oneDishLines('lasagna', 4);
expect(main.querySelector('.stepper output').textContent === '4 порц.' && JSON.stringify(shownLines()) === JSON.stringify(lasagna4) &&
  JSON.stringify(lasagna4) !== JSON.stringify(lasagna2), '«+» twice gives 4 portions and the doubled quantities');
click(doc.getElementById('rs-minus'));
expect(main.querySelector('.stepper output').textContent === '3 порц.' && JSON.stringify(shownLines()) === JSON.stringify(oneDishLines('lasagna', 3)), '«−» goes back to 3 portions');
click(main.querySelector('[data-act="share"]'));
expect(shared.text.startsWith(`Список покупок — ${titleOf('lasagna')}, 3 порц.\n\nЗакупка накануне — `) &&
  oneDishLines('lasagna', 3).every((line) => shared.text.includes(line)) && shared.text.includes('\nПроверить, что есть дома\n'),
  'the shared text names the recipe and portions and lists every line');
expect(!!main.querySelector('[data-act="print"]'), 'the recipe list has «Печать»');
const remakeShopId = 'day02-lunch-paprikash-soup';
go(`#/r/${remakeShopId}/shop`);
const ownProducts = new Set(window.COOKBOOK._byId[remakeShopId].ing.map((i) => i.c));
const remakeNames = [...main.querySelectorAll('.items .item-name')].map((x) => x.textContent);
expect(main.querySelector('.warn-box').textContent.includes(`нужен запас ужина «${titleOf('day01-dinner-chicken-paprikash')}»`) &&
  remakeNames.length && remakeNames.every((c) => ownProducts.has(c)) && JSON.stringify(shownLines()) === JSON.stringify(oneDishLines(remakeShopId, 2)),
  `a remake card says it needs yesterday's dinner and lists only its own products (${remakeNames.join(', ')})`);
expect(JSON.stringify(store()) === plansBeforeShop, 'the recipe list adds nothing to the plans and stores nothing');

// The list of a recipe is the list of a set holding only that dish: the same lines, sections, flags, reminders and shared text.
const cookingDay = window.PlannerCore.emptySet(new Date()).date;
for (const [id, portions] of [['day26-dinner-chicken-tikka-masala', 2], ['day26-dinner-chicken-tikka-masala', 4], ['lasagna', 3], [remakeShopId, 2]]) {
  const name = `${titleOf(id)}, ${portions} порц.`;
  const oneDish = { id: 'pone', name, kind: 'set', date: cookingDay, dishes: [portions === 2 ? { r: id } : { r: id, p: portions }], checks: {} };
  await boot({ [DATA_KEY]: { schema: 2, app: '', savedAt: '', current: 'pone', plans: [oneDish] } });
  go('#/shop');
  const planLists = main.querySelector('.shop-lists').innerHTML.replace(/<label>|<\/label>|<input [^>]*>/g, '').replace(/ class="items"/g, ' class="items plain"');
  const planDates = main.querySelector('.shop > p.muted').textContent;
  click(main.querySelector('[data-act="share"]'));
  const planText = shared.text;
  go(`#/r/${id}/shop`);
  for (let p = 2; p < portions; p++) click(doc.getElementById('rs-plus'));
  click(main.querySelector('[data-act="share"]'));
  const recipeLists = main.querySelector('.shop-lists').innerHTML;
  expect(recipeLists === planLists && shared.text === planText && main.querySelector('.shop > p.muted').textContent === planDates &&
    main.querySelectorAll('.items li').length > 3 && !main.querySelector('.items input'),
    `«${titleOf(id)}» at ${portions} portions: the recipe list and the list of a one-dish set read the same, ticks aside, and share the same text (${planText.split('\n').length} lines)`);
}

// ------------------------------------------------------------ horizontal swipes
/** A one-finger touch from `from` to `to` ([x, y]) on `target`, as touchstart and touchend. */
function swipeOn(target, from, to) {
  for (const [type, [x, y]] of [['touchstart', from], ['touchend', to]]) {
    const e = new window.Event(type, { bubbles: true });
    const point = { clientX: x, clientY: y, target };
    Object.defineProperty(e, 'touches', { value: type === 'touchstart' ? [point] : [] });
    Object.defineProperty(e, 'changedTouches', { value: [point] });
    target.dispatchEvent(e);
  }
}
const menuOpen = () => doc.body.classList.contains('nav-open');
await boot();
let backs = 0;
window.history.back = () => {
  backs += 1;
  window.dispatchEvent(new window.PopStateEvent('popstate', { state: null })); // the browser reports the move back
};
const zone = 20; // the «back» strip along the left edge, in CSS px; from there on, the menu
swipeOn(main, [zone - 10, 300], [zone + 150, 310]);
expect(backs === 0 && !menuOpen(), 'on the first page of a visit a swipe right from the left edge does nothing');
go('#/recipes');
swipeOn(main, [zone - 10, 300], [zone + 150, 310]);
expect(backs === 1 && !menuOpen(), `a swipe right from x < 20 px goes back and does not open the menu (x = ${zone - 10})`);
swipeOn(main, [zone, 300], [zone + 150, 310]);
expect(menuOpen() && backs === 1, 'a swipe right from x = 20 px opens the menu');
click(doc.getElementById('scrim'));
swipeOn(main, [8, 300], [158, 310]);
expect(backs === 2 && !menuOpen(), 'a swipe right from 8 px goes back');
swipeOn(main, [30, 300], [180, 310]);
expect(menuOpen() && backs === 2, 'a swipe right from 30 px opens the menu');
swipeOn(doc.getElementById('scrim'), [zone + 200, 300], [zone + 20, 300]);
expect(!menuOpen(), 'a swipe left closes the open menu');
let forwards = 0;
window.history.forward = () => {
  forwards += 1;
};
window.history.go = () => {
  forwards += 1;
};
const hashBeforeLeft = window.location.hash;
swipeOn(main, [30 + 200, 300], [30, 305]);
swipeOn(main, [700, 300], [300, 305]);
expect(forwards === 0 && backs === 2 && !menuOpen() && window.location.hash === hashBeforeLeft,
  `with the menu closed a swipe left does nothing: no forward, no back, no menu (${forwards} forward calls, hash ${window.location.hash})`);
swipeOn(main, [zone + 50, 100], [zone + 130, 400]);
swipeOn(main, [zone - 10, 100], [zone + 60, 400]);
expect(!menuOpen() && backs === 2, 'a mostly vertical swipe neither opens the menu nor goes back');
swipeOn(main, [zone + 50, 300], [zone + 90, 300]);
expect(!menuOpen(), 'a move shorter than 60 px is not a swipe');
swipeOn(doc.getElementById('rc-search'), [zone + 10, 60], [zone + 200, 60]);
expect(!menuOpen(), 'a swipe that starts in a text field is left to the field');
go('#/r/lasagna');
await settle();
const wrap = main.querySelector('.table-wrap');
Object.defineProperty(wrap, 'scrollWidth', { configurable: true, value: 900 });
Object.defineProperty(wrap, 'clientWidth', { configurable: true, value: 300 });
if (window.getComputedStyle(wrap).overflowX !== 'auto') wrap.style.overflowX = 'auto'; // jsdom may not apply styles.css
const cell = wrap.querySelector('td');
swipeOn(cell, [zone + 10, 300], [zone + 200, 300]);
swipeOn(cell, [zone - 10, 300], [zone + 200, 300]);
expect(!menuOpen() && backs === 2, 'a swipe that starts in a horizontally scrollable table does nothing');
click(main.querySelector('[data-act="add-to-plan"]'));
swipeOn(doc.querySelector('.dialog-scrim'), [zone + 10, 300], [zone + 200, 300]);
expect(!menuOpen() && !!doc.querySelector('.dialog-scrim'), 'swipes are off while a dialog is open');
click(doc.querySelector('.dialog-scrim [data-act="cancel"]'));

// ------------------------------------------------------------ the menu follows the finger
/** One touch event of a one-finger gesture at [x, y] on `target`, stamped `t` ms; returns the event. */
function touch(type, target, [x, y], t) {
  const e = new window.Event(type, { bubbles: true, cancelable: type !== 'touchcancel' });
  const point = { clientX: x, clientY: y, target };
  Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : [point] });
  Object.defineProperty(e, 'changedTouches', { value: [point] });
  Object.defineProperty(e, 'timeStamp', { value: t });
  target.dispatchEvent(e);
  return e;
}
const frame = () => new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
/**
 * A drag on `target`: touchstart at the first point, a touchmove at each
 * next one `ms` apart, then — after `hold()` has looked at the page between
 * the last move and the release — touchend where the finger stopped, `ms`
 * later. Resolves to whether any move was cancelled.
 */
async function drag(target, points, ms, hold = () => {}) {
  let t = 1000;
  touch('touchstart', target, points[0], t);
  let prevented = false;
  for (const p of points.slice(1)) {
    t += ms;
    prevented = touch('touchmove', target, p, t).defaultPrevented || prevented;
  }
  await frame();
  hold();
  touch('touchend', target, points[points.length - 1], t + ms);
  return prevented;
}
const sidebarEl = doc.getElementById('sidebar');
const DRAWER_W = 300; // min(80vw, 300px) of the 1024 px test window
const dragX = (x0, ...dxs) => [[x0, 300], ...dxs.map((dx) => [x0 + dx, 302])];
const x0 = zone + 20;
go('#/recipes');
await frame(); // jsdom's own hashchange of go() routes again (and closes the menu) on a later task
let midDrag = '';
let preventedMove = await drag(main, dragX(x0, 40, 80), 100, () => {
  midDrag = `${sidebarEl.style.transform} ${doc.body.classList.contains('drawer-drag')}`;
});
expect(midDrag === `translateX(${80 - DRAWER_W}px) true` && preventedMove,
  `the menu follows a slow drag right from x ≥ 25 % without a transition, and the page does not scroll under it (${midDrag})`);
expect(!menuOpen() && sidebarEl.style.transform === '' && !doc.body.classList.contains('drawer-drag'),
  `released at 80 px (under 35 % of ${DRAWER_W}) without speed, the menu slides back closed`);
await drag(main, dragX(x0, 60, 120, 150), 100);
expect(menuOpen() && sidebarEl.style.transform === '' && !doc.body.classList.contains('drawer-drag'), 'released past 35 % of its width, the menu slides on open');
midDrag = '';
await drag(doc.getElementById('scrim'), dragX(x0 + 300, -30, -60), 100, () => {
  midDrag = sidebarEl.style.transform;
});
expect(menuOpen() && midDrag === 'translateX(-60px)', `the open menu follows a drag left (${midDrag}) and springs back open under 35 %`);
await drag(doc.getElementById('scrim'), dragX(x0 + 300, -50, -100, -150), 100);
expect(!menuOpen(), 'dragged left past 35 % of its width, the menu closes');
await drag(main, dragX(x0, 15, 35, 50), 16);
expect(menuOpen(), 'a quick flick of 50 px opens the menu by its speed, short of 35 % and of a 60 px swipe');
await drag(doc.getElementById('scrim'), dragX(x0 + 300, -15, -35, -50), 16);
expect(!menuOpen(), 'a quick flick left closes it the same way');
await drag(main, dragX(x0, 90, 180, 180, 180, 180, 180, 180, 150, 120, 110), 20);
expect(!menuOpen(), 'dragged to 180 px, held, then flung back left and released at 110 px (still past 35 %), the menu stays closed');
preventedMove = await drag(main, [[x0, 300], [x0 + 2, 315], [x0 + 150, 320]], 50, () => {
  midDrag = sidebarEl.style.transform;
});
expect(!menuOpen() && !preventedMove && midDrag === '', 'a touch that first moves down is a scroll: nothing follows it and no move is cancelled');
await drag(main, dragX(zone - 10, 40, 80), 100, () => {
  midDrag = sidebarEl.style.transform;
});
expect(!menuOpen() && midDrag === '', 'a drag from the «back» strip does not move the menu');
const hashBeforeFlick = window.location.hash;
await drag(main, dragX(500, -40, -120, -260), 16);
await drag(main, dragX(8, -4, -8), 16);
expect(forwards === 0 && !menuOpen() && window.location.hash === hashBeforeFlick && sidebarEl.style.transform === '',
  `with the menu closed a flick left, from the middle or from the left edge, does nothing: no forward, no menu (${forwards} forward calls)`);

await boot({}, null, { reducedMotion: true });
go('#/recipes');
await frame();
preventedMove = await drag(main, dragX(x0, 40, 80, 120), 50, () => {
  midDrag = `${sidebarEl.style.transform}${doc.body.classList.contains('drawer-drag')}`;
});
expect(menuOpen() && !preventedMove && midDrag === 'false',
  'reduced motion: the menu does not follow the finger, no move is cancelled, a quick 120 px swipe opens it at once');
await drag(doc.getElementById('scrim'), dragX(x0 + 300, -40, -80, -120), 400);
expect(menuOpen(), 'reduced motion: a slow swipe left of 120 px (1.6 s) is not a swipe, the menu stays open');
await drag(doc.getElementById('scrim'), dragX(x0 + 300, -40, -80), 50);
expect(!menuOpen() && /@media \(prefers-reduced-motion: reduce\) \{\s*\.sidebar \{ transition: none; \}/.test(css),
  'reduced motion: a quick 80 px swipe left closes the menu at once, with no slide in styles.css');

// ------------------------------------------------------------ the «back» strip is claimed from the system's own swipe
await boot();
window.history.back = () => {};
const claimedAt = (target, x) => {
  const e = touch('touchstart', target, [x, 300], 100);
  touch('touchcancel', target, [x, 300], 101);
  return e.defaultPrevented;
};
const claimFirst = claimedAt(main, 8);
const RIGHT = window.innerWidth; // the right strip is the last 20 px before it
const claimRightFirst = claimedAt(main, RIGHT - 8);
go('#/recipes');
await frame();
const claimStrip = claimedAt(main, 8);
const claimMenuZone = claimedAt(main, 30);
const claimField = claimedAt(doc.getElementById('rc-search'), 8);
expect(!claimFirst && claimStrip && !claimMenuZone && !claimField,
  `a touch in the 20 px strip cancels its touchstart, so iOS starts no swipe of its own, only with a page behind (first page: ${claimFirst}, ` +
  `with one: ${claimStrip}), not at 30 px (${claimMenuZone}) and not on a field (${claimField})`);
const togglePath = doc.querySelector('#nav-toggle path');
touch('touchstart', togglePath, [8, 20], 200);
touch('touchend', togglePath, [10, 22], 260);
const tappedMenu = menuOpen();
click(doc.getElementById('scrim'));
const firstRow = main.querySelector('a.row');
touch('touchstart', firstRow, [8, 300], 300);
touch('touchend', firstRow, [9, 301], 360);
await frame();
const tappedHash = window.location.hash;
go('#/recipes');
await frame();
const rowAgain = main.querySelector('a.row');
touch('touchstart', rowAgain, [8, 300], 400);
touch('touchmove', rowAgain, [8, 340], 420);
touch('touchend', rowAgain, [8, 340], 440);
await frame();
expect(tappedMenu && tappedHash === firstRow.getAttribute('href') && window.location.hash === '#/recipes',
  `a tap in the claimed strip still clicks: the menu button through its icon (${tappedMenu}), a recipe row (${tappedHash}); a touch that moved does not (${window.location.hash})`);

// The right strip: iOS would start its swipe «forward» there over a stale snapshot, and the site has no «forward».
const claimRight = claimedAt(main, RIGHT - 8);
const claimRightInner = claimedAt(main, RIGHT - 30);
const claimRightField = claimedAt(doc.getElementById('rc-search'), RIGHT - 8);
expect(claimRightFirst && claimRight && !claimRightInner && !claimRightField,
  `a touch in the 20 px strip at the right edge cancels its touchstart, so iOS starts no swipe «forward», also on the first page of a visit ` +
  `(first page: ${claimRightFirst}, with a page behind: ${claimRight}), not 30 px from the edge (${claimRightInner}) and not on a field (${claimRightField})`);
const rightRow = main.querySelector('a.row');
touch('touchstart', rightRow, [RIGHT - 8, 300], 500);
touch('touchend', rightRow, [RIGHT - 7, 301], 560);
await frame();
expect(window.location.hash === rightRow.getAttribute('href'), `a tap in the right strip still clicks a recipe row (${window.location.hash})`);
go('#/recipes');
await frame();
let rightForwards = 0;
window.history.forward = () => {
  rightForwards += 1;
};
window.history.go = () => {
  rightForwards += 1;
};
const hashBeforeRight = window.location.hash;
const rightSidebar = doc.getElementById('sidebar');
await drag(main, dragX(RIGHT - 8, -40, -120, -260), 16);
let rightMid = '';
await drag(main, dragX(RIGHT - 18, 6, 12, 16), 100, () => {
  rightMid = `${rightSidebar.style.transform}${doc.body.classList.contains('drawer-drag')}`;
});
expect(rightForwards === 0 && !menuOpen() && rightMid === 'false' && window.location.hash === hashBeforeRight && rightSidebar.style.transform === '',
  `a touch from the right strip starts no gesture of the site: no forward, the menu does not follow a drag right (${rightForwards} forward calls, ` +
  `mid-drag «${rightMid}», hash ${window.location.hash})`);
click(doc.getElementById('nav-toggle'));
const rightOpened = menuOpen();
await drag(doc.getElementById('scrim'), dragX(RIGHT - 8, -50, -100, -150), 100);
expect(rightOpened && !menuOpen() && rightSidebar.style.transform === '',
  `a drag left that starts in the claimed right strip still closes the open menu (opened: ${rightOpened}, open after: ${menuOpen()})`);

// ------------------------------------------------------------ the page follows a «back» swipe
await boot();
let pageView = doc.querySelector('.page-view');
let pageSidebar = doc.getElementById('sidebar');
const W = window.innerWidth;
const underEl = () => doc.querySelector('.page-under');
const dimOf = (under) => under && under.querySelector('.page-under-dim').style.opacity;
/** Where the layer under the drag stands with the page `x` px to the right: 30 % of the width to the left at 0, in place at W. */
const parallaxAt = (x) => `translateX(${Math.round(-0.3 * W * (1 - x / W) * 100) / 100}px)`;
/** Every element with a transform of its own (the site sets them inline), and whether one of them sits inside another. */
const transformed = () => {
  const els = [...doc.querySelectorAll('*')].filter((el) => el.style.transform);
  return { els, nested: els.some((a) => els.some((b) => a !== b && a.contains(b))) };
};
/** The menu as the eye sees it: the sidebar's class and inline style, and the menu classes of body. */
const menuState = () => `${pageSidebar.className}|${pageSidebar.style.cssText}|${menuOpen()}|${doc.body.classList.contains('drawer-drag')}`;
const pageRests = () => until(() => !doc.body.classList.contains('page-drag') && !pageView.style.transform && !underEl(), 'the page at rest');
let pageBacks = 0;
let scrolls = [];
window.scrollTo = (...args) => scrolls.push(args.join(','));
let realBack = window.history.back.bind(window.history);
let atBack = null; // the layers at the moment history.back() is called
window.history.back = () => {
  pageBacks += 1;
  const under = underEl();
  atBack = { view: pageView.style.transform, under: under && under.style.transform, dim: dimOf(under), menu: menuState() };
  realBack(); // the browser goes back on a later task: popstate, then hashchange
};
go('#/recipes');
await frame();
window.scrollY = 640; // «Все рецепты» is left scrolled down
go('#/r/lasagna');
await frame();
window.scrollY = 0;
const edge = 8; // well inside the «back» strip
const menuBefore = menuState();
let midPage = {};
preventedMove = await drag(main, dragX(edge, 100, 200), 100, () => {
  const under = underEl();
  midPage = {
    ...transformed(),
    view: pageView.style.transform,
    under: under && under.style.transform,
    dim: dimOf(under),
    title: under && under.querySelector('.topbar-title').textContent,
    h1: under && under.querySelector('h1').textContent,
    ids: under ? under.querySelectorAll('[id]').length : -1,
    scrollTop: under && under.querySelector('.page-under-scroll').scrollTop,
    live: h1(),
    menu: menuState(),
  };
});
const springing = `${pageView.style.transform || 'none'} ${underEl() && underEl().style.transform} ${dimOf(underEl())}`;
await pageRests();
expect(midPage.els.length === 2 && midPage.els[0] === pageView && midPage.els[1].className === 'page-under' && !midPage.nested &&
  midPage.view === 'translateX(200px)' && preventedMove,
  `during the drag exactly two elements are transformed, none inside the other: the page view (top bar, menu column, content) at the finger and the layer under it (${midPage.els.map((el) => el.className).join(', ')}: ${midPage.view})`);
expect(midPage.title === 'Все рецепты' && midPage.h1 === 'Все рецепты' && midPage.ids === 0 && midPage.scrollTop === 640 && midPage.live === titleOf('lasagna'),
  `the layer under the drag is the kept copy of the previous page, scrolled where it was left, without ids; the live page is untouched (${midPage.title}, ${midPage.scrollTop} px)`);
expect(midPage.under === parallaxAt(200) && midPage.dim === String(Math.round((1 - 200 / W) * 1000) / 1000) && midPage.menu === menuBefore,
  `the copy follows by parallax (${midPage.under}) under a dim fading with the progress (${midPage.dim}); the menu is neither moved nor opened`);
expect(springing === `none ${parallaxAt(0)} 1` && !underEl() && pageBacks === 0 && h1() === titleOf('lasagna') && menuState() === menuBefore,
  `released at 200 px (under 30 % of ${W}) without speed, the page slides back over the copy returning to 30 % left (${springing}), then the copy goes and the page stays`);

// Parallax and dim at 0, 50 and 100 % of the way.
let at = 5000;
touch('touchstart', main, [edge, 300], at);
const progress = {};
for (const dx of [20, W / 2, 0]) {
  at += 200;
  touch('touchmove', main, [edge + dx, 302], at);
  await frame();
  progress[dx] = `${underEl().style.transform} ${dimOf(underEl())} ${pageView.style.transform || 'none'}`;
}
touch('touchend', main, [edge, 302], at + 200);
await pageRests();
scrolls = [];
const backsBefore = pageBacks;
let atRender = null; // the layers right after the router rendered the page gone back to, before any frame
const onRender = () => {
  atRender = { view: pageView.style.transform, under: !!underEl(), h1: h1(), menu: menuState() };
};
window.addEventListener('hashchange', onRender); // after the site's own listener: right after its render
await drag(main, dragX(edge, 150, 350), 100);
await until(() => atRender, 'the previous page rendered');
await pageRests();
await frame();
window.removeEventListener('hashchange', onRender);
expect(progress[W / 2] === `${parallaxAt(W / 2)} 0.5 translateX(${W / 2}px)` && progress[0] === `${parallaxAt(0)} 1 none` &&
  atBack.under === 'translateX(0px)' && atBack.dim === '0' && atBack.view === `translateX(${W}px)`,
  `the copy under the page stands at 30 % left at 0 % (${progress[0]}), half that at 50 % (${progress[W / 2]}), in place with no dim once the page has slid out (${atBack.under} ${atBack.dim})`);
expect(pageBacks === backsBefore + 1 && atRender.h1 === 'Все рецепты' && atRender.under && atRender.view === `translateX(${W}px)` &&
  h1() === 'Все рецепты' && !underEl() && !pageView.style.transform && scrolls[scrolls.length - 1] === '0,640',
  `released past 30 %, history.back runs once; the router renders the previous page while the copy still covers the screen, and in the next frame it takes the copy's place at its scroll (scrollTo: ${scrolls.join(' | ')})`);
expect(atBack.menu === menuBefore && atRender.menu === menuBefore && menuState() === menuBefore,
  `the menu stays as it was through the slide, the render and after it: no class or transform of the sidebar changes (${menuState()})`);
go('#/r/lasagna');
await frame();
await drag(main, dragX(edge, 15, 35, 50), 16);
await until(() => pageBacks === backsBefore + 2, 'history.back after a fling');
await pageRests();
expect(h1() === 'Все рецепты', 'a quick flick of 50 px goes back by its speed');

// One «back» gesture: every frame moves one element per layer, the top bar inside the page's, the menu stays out of it, history.back runs once.
const topbarEl = doc.querySelector('.topbar');
go('#/r/lasagna');
await frame();
at = 5000;
touch('touchstart', main, [edge, 300], at);
const frames = [];
for (const dx of [30, 70, 120, 180, 260, 340]) {
  at += 30;
  touch('touchmove', main, [edge + dx, 302], at);
  await frame();
  const { els, nested } = transformed();
  frames.push({ moved: els.map((el) => el.className).join(','), nested, view: pageView.style.transform, menu: menuState(), drag: doc.body.classList.contains('page-drag') });
}
const backsOne = pageBacks;
touch('touchend', main, [edge + 340, 302], at + 30); // released fast and past 30 %: both rules would finish it
touch('touchend', main, [edge + 340, 302], at + 31); // the same release reported twice
touch('touchcancel', main, [edge + 340, 302], at + 32);
const sliding = transformed();
await until(() => pageBacks > backsOne, 'history.back of the gesture');
await pageRests();
await new Promise((resolve) => setTimeout(resolve, 300));
expect(frames.every((f) => f.moved === 'page-view,page-under' && !f.nested && f.view.startsWith('translateX(')) && sliding.els.length === 2 && !sliding.nested &&
  pageView.contains(topbarEl) && !topbarEl.style.transform,
  `in every frame of the drag and of the slide out exactly the page view and the layer under it move, neither inside the other; the top bar moves inside the page view (${frames.map((f) => f.view).join(', ')})`);
expect(frames.every((f) => f.menu === menuBefore && f.drag) && /body\.page-drag:not\(\.nav-open\) \.sidebar \{ visibility: hidden; \}/.test(css),
  'during the «back» drag the menu is neither moved nor opened, and styles.css keeps the closed drawer — of the page and of the copy — hidden');
expect(pageBacks === backsOne + 1 && h1() === 'Все рецепты',
  `a «back» drag released at fling speed past 30 %, with its touchend reported twice and a touchcancel after it, goes back once (${pageBacks - backsOne})`);

// After a walk through several pages no listener is added again, and a gesture still goes back once.
const addedAgain = { touchstart: 0, touchend: 0, touchcancel: 0, hashchange: 0, popstate: 0, keydown: 0 };
for (const target of [doc, window]) {
  const add = target.addEventListener;
  target.addEventListener = function (type, ...rest) {
    if (type in addedAgain) addedAgain[type] += 1;
    return add.call(this, type, ...rest);
  };
}
for (const hash of ['#/plans', '#/planner', '#/recipes', '#/week/1', '#/basics', '#/r/lasagna', '#/recipes', '#/r/lasagna']) {
  go(hash);
  await frame();
}
await settle();
const backsAfterWalk = pageBacks;
await drag(main, dragX(edge, 15, 35, 50), 16);
await until(() => pageBacks > backsAfterWalk, 'history.back after the walk');
await pageRests();
await new Promise((resolve) => setTimeout(resolve, 300));
expect(Object.values(addedAgain).every((n) => n === 0) && pageBacks === backsAfterWalk + 1,
  `after eight route renders no document or window listener was added again (${JSON.stringify(addedAgain)}) and one flick goes back once (${pageBacks - backsAfterWalk})`);

// A «back» whose page is slow to come blocks the next one; a navigation while the finger is down (the browser's own «back») is not repeated.
let slowBacks = 0;
window.history.back = () => {
  slowBacks += 1; // the previous page has not come yet
};
go('#/r/lasagna');
await frame();
swipeOn(main, [edge, 300], [edge + 150, 305]);
swipeOn(main, [edge, 300], [edge + 150, 305]);
await drag(main, dragX(edge, 15, 35, 50), 16);
await new Promise((resolve) => setTimeout(resolve, 300));
const blocked = slowBacks;
window.dispatchEvent(new window.PopStateEvent('popstate', { state: null }));
swipeOn(main, [edge, 300], [edge + 150, 305]);
const releasedBacks = slowBacks;
window.dispatchEvent(new window.PopStateEvent('popstate', { state: null }));
touch('touchstart', main, [edge, 300], 9000);
touch('touchmove', main, [edge + 150, 302], 9050);
touch('touchmove', main, [edge + 350, 302], 9100);
await frame();
window.dispatchEvent(new window.PopStateEvent('popstate', { state: null })); // the browser went back while the finger was down
touch('touchend', main, [edge + 350, 302], 9150);
await pageRests();
await new Promise((resolve) => setTimeout(resolve, 300));
expect(blocked === 1 && releasedBacks === 2 && slowBacks === 2,
  `while the page of a «back» has not come, a quick swipe and a flick do not go back again (${blocked}); once it came, the next swipe goes (${releasedBacks}); a drag during which the browser itself went back goes back no further (${slowBacks})`);

// The system takes a drag over: its touchcancel, or its own animated «back» (popstate with hasUAVisualTransition), drops ours at once.
const taken = [];
for (const takeOver of [
  () => touch('touchcancel', main, [edge + 200, 302], 9300),
  () => {
    const e = new window.PopStateEvent('popstate', { state: null });
    Object.defineProperty(e, 'hasUAVisualTransition', { value: true });
    window.dispatchEvent(e);
  },
]) {
  touch('touchstart', main, [edge, 300], 9200);
  touch('touchmove', main, [edge + 200, 302], 9250);
  await frame();
  const before = !!underEl() && !!pageView.style.transform;
  takeOver();
  taken.push(`${before}>${!!underEl()}/${pageView.style.transform || 'none'}/${pageView.style.transition || 'none'}/${doc.body.classList.contains('page-drag')}`);
  touch('touchend', main, [edge + 200, 302], 9400);
  await new Promise((resolve) => setTimeout(resolve, 50));
}
expect(slowBacks === 2 && taken.every((t) => t === 'true>false/none/none/false'),
  `a drag the system takes over — by touchcancel, or by going back with its own animation — returns at once, with no slide of its own and no «back» (${taken.join(' | ')})`);

// A reload forgets the kept copies: the layer under the drag is an empty page; when no page comes after history.back, the current one returns.
await boot({}, null, { history: { hash: '#/r/lasagna', state: { depth: 1 } } });
pageView = doc.querySelector('.page-view');
let reloadBacks = 0;
window.history.back = () => {
  reloadBacks += 1; // the entry before the reload is another site's page here: nothing of ours comes
};
midPage = {};
await drag(main, dragX(edge, 100, 200), 100, () => {
  midPage = { under: !!underEl(), copy: !!(underEl() && underEl().querySelector('.page-view')) };
});
await pageRests();
await drag(main, dragX(edge, 200, 400), 100);
await until(() => reloadBacks === 1, 'history.back after a reload');
const waiting = `${!!underEl()} ${pageView.style.transform}`;
await pageRests();
expect(midPage.under && !midPage.copy && waiting === `true translateX(${W}px)` && h1() === titleOf('lasagna'),
  `after a reload deep in a visit the layer under the drag is an empty page (${JSON.stringify(midPage)}); released past 30 % it goes back, and with no page coming the current one returns (${waiting})`);

await boot();
const firstView = doc.querySelector('.page-view');
let firstBacks = 0;
window.history.back = () => {
  firstBacks += 1;
};
midPage = '';
await drag(doc.getElementById('main'), dragX(edge, 100, 200), 100, () => {
  midPage = firstView.style.transform + (doc.querySelector('.page-under') ? ' under' : '');
});
const rubber = +(/translateX\(([\d.]+)px\)$/.exec(midPage) || [0, 0])[1];
await until(() => !doc.body.classList.contains('page-drag') && !firstView.style.transform, 'the first page at rest');
await drag(doc.getElementById('main'), dragX(edge, 15, 35, 50), 16);
await until(() => !doc.body.classList.contains('page-drag') && !firstView.style.transform, 'the first page at rest after a flick');
expect(rubber > 0 && rubber <= 40 && firstBacks === 0,
  `on the first page of a visit a drag of 200 px moves the page only ${Math.round(rubber)} px, with nothing under it, and it returns; neither it nor a flick goes back (${midPage})`);

await boot({}, null, { reducedMotion: true });
let calmBacks = 0;
window.history.back = () => {
  calmBacks += 1;
};
go('#/recipes');
await frame();
midPage = '';
preventedMove = await drag(doc.getElementById('main'), dragX(edge, 60, 120), 50, () => {
  midPage = doc.querySelector('.page-view').style.transform + doc.body.classList.contains('page-drag') + !!doc.querySelector('.page-under');
});
expect(calmBacks === 1 && midPage === 'falsefalse' && !preventedMove, 'reduced motion: the page does not move and nothing opens under it, a quick swipe right from the left edge goes back at once');

// ------------------------------------------------------------ «Содержание»: the contents drawer of text pages
await boot();
let tocBacks = 0;
window.history.back = () => {
  tocBacks += 1;
};
const tocToggle = doc.getElementById('toc-toggle');
const tocDrawer = doc.getElementById('toc-drawer');
const tocOpen = () => doc.body.classList.contains('toc-open');
/** Open `hash` and wait until the page, rendered again by jsdom's own hashchange, has filled in its chunk. */
async function visit(hash) {
  go(hash);
  await frame();
  await settle();
}
const TOC_PAGES = ['#/basics', '#/week/1', '#/week/1/prep', '#/r/lasagna'];
createPlan('week', '2026-12-14', 'Неделя для содержания');
const NO_TOC_PAGES = ['#/plans', '#/plan/' + byName('Неделя для содержания').id, '#/planner', '#/shop', '#/recipes', '#/r/lasagna/shop', '#/nowhere'];
const tocShown = {};
for (const hash of TOC_PAGES) {
  await visit(hash);
  tocShown[hash] = !tocToggle.hidden;
}
for (const hash of NO_TOC_PAGES) {
  await visit('#/basics'); // the button was there on the page before
  await visit(hash);
  tocShown[hash] = !tocToggle.hidden;
}
expect(TOC_PAGES.every((h) => tocShown[h]) && NO_TOC_PAGES.every((h) => !tocShown[h]),
  `the «Содержание» button shows on «Основы», a week's «Меню» and «Покупки и заготовки» and a recipe, and on no other page (${JSON.stringify(tocShown)})`);
expect(tocToggle.parentNode === doc.querySelector('.topbar') && tocToggle === doc.querySelector('.topbar').lastElementChild &&
  tocToggle.getAttribute('aria-label') === 'Содержание' && tocToggle.getAttribute('aria-controls') === 'toc-drawer' &&
  tocToggle.getAttribute('aria-expanded') === 'false' && tocToggle.classList.contains('icon-btn') && /width: 44px/.test(rule('.icon-btn')) &&
  /height: 44px/.test(rule('.icon-btn')) && /margin-left: auto/.test(rule('.toc-toggle')),
  'the button stands at the right end of the top bar: an icon button of 44 px with its label «Содержание», aria-controls and aria-expanded');
expect(!doc.querySelector('.page-view').contains(tocDrawer) && tocDrawer.hasAttribute('inert') &&
  /\.toc-drawer \{ transition: none; \}/.test(css) && /@media print \{[^@]*\.toc-drawer[^{]*\{ display: none !important; \}/.test(css) &&
  /\.content h2, \.content h3 \{ scroll-margin-top: calc\(var\(--topbar-h\)/.test(css),
  'the drawer stands outside .page-view and is inert while closed; styles.css drops its slide with reduced motion, hides it in print and stops headings below the top bar');

/**
 * Lay the page out for the scroll-spy, which jsdom does not: element i of
 * `els` stands `ys[i]` px down the page, the top bar ends at 52 px, and a
 * rect is read against window.scrollY.
 */
function layOut(els, ys) {
  els.forEach((el, i) => {
    el.getBoundingClientRect = () => ({ top: ys[i] - window.scrollY, bottom: ys[i] - window.scrollY + 30, left: 0, right: 0, width: 0, height: 30 });
  });
  doc.querySelector('.topbar').getBoundingClientRect = () => ({ top: 0, bottom: 52, left: 0, right: 0, width: 0, height: 52 });
}
/** Scroll the page to `y` and let the spy's animation frame run. */
async function scrollPage(y) {
  window.scrollY = y;
  window.dispatchEvent(new window.Event('scroll'));
  await frame();
}
const tocLinks = () => [...doc.querySelectorAll('#toc-list .toc-link')];
const topTexts = () => [...doc.querySelectorAll('#toc-list > li > .toc-link')].map((b) => b.textContent);
/** The entries listed now: top-level ones and the subsections of the one sub-list shown. */
const shownSubs = () => [...doc.querySelectorAll('#toc-list .toc-sub:not([hidden]) .toc-link')].map((b) => b.textContent);
const activeTexts = () => tocLinks().filter((b) => b.classList.contains('active') && b.getAttribute('aria-current') === 'location').map((b) => b.textContent);
/** The h3 headings between h2 `h` and the next h2. */
const subsOf = (heads, h) => {
  const from = heads.indexOf(h) + 1;
  const to = heads.findIndex((x, i) => i >= from && x.tagName === 'H2');
  return heads.slice(from, to < 0 ? heads.length : to).map((x) => x.textContent.trim());
};

await visit('#/basics');
window.scrollY = 0;
const heads = [...main.querySelectorAll('h2, h3')];
const h2s = heads.filter((h) => h.tagName === 'H2');
layOut(heads, heads.map((h, i) => 300 + i * 400));
await scrollPage(0);
const atTop = { tops: topTexts(), subs: shownSubs(), active: activeTexts() };
const withSubs = h2s.filter((h) => subsOf(heads, h).length).slice(-1)[0]; // the last section with subsections
const sub = heads[heads.indexOf(withSubs) + 2] || heads[heads.indexOf(withSubs) + 1];
await scrollPage(300 + heads.indexOf(sub) * 400 - 60); // the subsection's top 8 px under the top bar's bottom (52 + 16 margin)
const inSub = { subs: shownSubs(), active: activeTexts() };
const plain = h2s.find((h) => !subsOf(heads, h).length && heads.indexOf(h) > 0);
await scrollPage(300 + heads.indexOf(plain) * 400 - 20);
const inPlain = { subs: shownSubs(), active: activeTexts() };
await scrollPage(300 + heads.indexOf(plain) * 400 - 80); // the heading still 12 px below the spy line: the entry before it stays active
const beforePlain = activeTexts();
expect(h2s.length > 2 && atTop.tops.join('|') === h2s.map((h) => h.textContent.trim()).join('|') && !atTop.tops.includes(main.querySelector('h1').textContent) &&
  !!main.querySelector('ol.toc') && tocLinks().length === heads.length,
  `on «Основы» the entries are the page's ${h2s.length} h2 headings (not its h1 or its inline contents), each with its h3 subsections (${tocLinks().length} in all)`);
expect(atTop.active.join('|') === h2s[0].textContent.trim() && atTop.subs.join('|') === subsOf(heads, h2s[0]).join('|'),
  `at the top of the page the first section is active and only its ${atTop.subs.length} subsections are listed (${atTop.active})`);
expect(inSub.active.join('|') === [withSubs, sub].map((h) => h.textContent.trim()).join('|') && inSub.subs.join('|') === subsOf(heads, withSubs).join('|'),
  `scrolled to a subsection, it and its section are active, and only that section's subsections are listed (${inSub.active.join(' › ')}; ${inSub.subs.length} listed)`);
expect(inPlain.active.join('|') === plain.textContent.trim() && !inPlain.subs.length && beforePlain.join('|') !== plain.textContent.trim(),
  `scrolled to a section without subsections, it alone is active and no subsection is listed; 12 px short of the spy line it is not active yet (${inPlain.active}; before: ${beforePlain.join(' › ')})`);

// Opening the drawer brings the active entry into view.
await scrollPage(300 + heads.indexOf(plain) * 400 - 20);
const activeLink = tocLinks().find((b) => b.textContent === plain.textContent.trim());
const tocListEl = doc.getElementById('toc-list');
Object.defineProperty(activeLink, 'offsetTop', { configurable: true, value: 2000 });
Object.defineProperty(activeLink, 'offsetHeight', { configurable: true, value: 44 });
Object.defineProperty(tocListEl, 'clientHeight', { configurable: true, value: 500 });
tocListEl.scrollTop = 0;
click(tocToggle);
expect(tocOpen() && !tocDrawer.hasAttribute('inert') && tocToggle.getAttribute('aria-expanded') === 'true' && !doc.getElementById('scrim').hidden &&
  tocListEl.scrollTop === 2000 - (500 - 44) / 2 && doc.getElementById('toc-page').textContent === 'Основы' && doc.getElementById('toc-heading').textContent === 'Содержание',
  `the button opens «Содержание» over the scrim, headed by the page title, with its list scrolled to the active entry (scrollTop ${tocListEl.scrollTop})`);

// A tap on an entry scrolls to its heading and closes the drawer, with no history entry and no change of the address.
const scrolledTo = [];
window.Element.prototype.scrollIntoView = function () {
  scrolledTo.push(this);
};
const navEvents = [];
const onNav = (e) => navEvents.push(e.type);
window.addEventListener('hashchange', onNav);
window.addEventListener('popstate', onNav);
const hashBeforeTap = window.location.hash;
const historyBefore = `${window.history.length} ${JSON.stringify(window.history.state)}`;
click(tocLinks().find((b) => b.textContent === sub.textContent.trim()));
await frame();
await new Promise((resolve) => setTimeout(resolve, 20));
expect(scrolledTo.length === 1 && scrolledTo[0] === sub && !tocOpen() && tocDrawer.hasAttribute('inert') && doc.getElementById('scrim').hidden &&
  window.location.hash === hashBeforeTap && `${window.history.length} ${JSON.stringify(window.history.state)}` === historyBefore && !navEvents.length,
  `a tap on an entry closes the drawer and scrolls to its heading, adding no history entry and leaving the address as it was (${window.location.hash}, ${historyBefore}, events: ${navEvents.join() || 'none'})`);
window.removeEventListener('hashchange', onNav);
window.removeEventListener('popstate', onNav);

// One drawer at a time; the scrim, Escape and a route change close it.
click(doc.getElementById('nav-toggle'));
const menuFirst = menuOpen();
click(tocToggle);
const tocOverMenu = `${tocOpen()} ${menuOpen()} ${doc.getElementById('nav-toggle').getAttribute('aria-expanded')} ${doc.getElementById('scrim').hidden}`;
click(doc.getElementById('nav-toggle'));
const menuOverToc = `${menuOpen()} ${tocOpen()} ${tocToggle.getAttribute('aria-expanded')} ${tocDrawer.hasAttribute('inert')} ${doc.getElementById('scrim').hidden}`;
expect(menuFirst && tocOverMenu === 'true false false false' && menuOverToc === 'true false false true false',
  `opening «Содержание» closes the menu and the other way round, the scrim staying (toc over the menu: ${tocOverMenu}; menu over it: ${menuOverToc})`);
click(doc.getElementById('scrim'));
click(tocToggle);
click(doc.getElementById('scrim'));
const scrimClosed = !tocOpen() && !menuOpen() && doc.getElementById('scrim').hidden;
click(tocToggle);
doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
const escClosed = !tocOpen();
click(tocToggle);
const openBeforeRoute = tocOpen();
await visit('#/week/1');
expect(scrimClosed && escClosed && openBeforeRoute && !tocOpen() && !tocToggle.hidden && doc.getElementById('scrim').hidden,
  `a tap on the scrim, Escape and a route change close «Содержание» (scrim ${scrimClosed}, Escape ${escClosed}, route ${!tocOpen()})`);

// The week's menu: the days are the entries, a day's box is what the spy measures.
const days = [...main.querySelectorAll('section.day')];
layOut(days, days.map((d, i) => 400 + i * 300));
await scrollPage(400 + 3 * 300 - 30);
const dayActive = activeTexts();
expect(topTexts().join('|') === days.map((d) => d.querySelector('h3').textContent.trim()).join('|') && !shownSubs().length &&
  dayActive.join('|') === days[3].querySelector('h3').textContent.trim() && doc.getElementById('toc-page').textContent === 'Неделя 1 · Меню',
  `on a week's menu the entries are its ${days.length} days, and the day scrolled to is active (${dayActive})`);

// The drawer stands at the right edge; a swipe right closes it following the finger, mirroring the menu; no swipe opens it.
const tocOwnRule = (css.match(/\n\.toc-drawer \{([^}]*)\}/) || ['', ''])[1];
expect(/left: auto/.test(tocOwnRule) && /right: 0/.test(tocOwnRule) && /transform: translateX\(105%\)/.test(tocOwnRule) &&
  /border-left: 1px solid/.test(tocOwnRule) && /padding: [^;]*env\(safe-area-inset-right\)[^;]* 0 8px;/.test(tocOwnRule) &&
  /transform: translateX\(-105%\)/.test(rule('.sidebar')),
  'styles.css puts «Содержание» at the right edge: right: 0, closed off screen to the right (translateX(105%)), its border on the left, the right safe area in its padding; the menu stays at the left');
const scrimEl = doc.getElementById('scrim');
const tocSidebar = doc.getElementById('sidebar');
/** Everything a touch may not change while it closes «Содержание»: the menu, its drag, the page and its «back» layer. */
const untouched = () => !menuOpen() && tocSidebar.style.transform === '' && !doc.body.classList.contains('drawer-drag') &&
  !doc.body.classList.contains('page-drag') && doc.querySelector('.page-view').style.transform === '' && !doc.querySelector('.page-under');
const tocState = () => `open ${tocOpen()}, drawer «${tocDrawer.style.transform}», menu ${menuOpen()}, sidebar «${tocSidebar.style.transform}», ` +
  `page «${doc.querySelector('.page-view').style.transform}», backs ${tocBacks}`;
const backsAtTocSwipes = tocBacks;
click(tocToggle);
let tocMid = '';
let midQuiet = false;
await drag(scrimEl, dragX(500, 30, 60), 100, () => {
  tocMid = `${tocDrawer.style.transform} ${doc.body.classList.contains('toc-drag')}`;
  midQuiet = untouched();
});
const tocSprang = tocOpen() && tocDrawer.style.transform === '' && !doc.body.classList.contains('toc-drag') && untouched();
let farMid = '';
await drag(scrimEl, dragX(500, 50, 100, 150), 100, () => {
  farMid = `${tocDrawer.style.transform} ${untouched()}`;
});
const tocDragClosed = !tocOpen() && tocDrawer.style.transform === '' && untouched();
click(tocToggle);
swipeOn(scrimEl, [500, 300], [700, 305]);
expect(tocMid === 'translateX(60px) true' && midQuiet && tocSprang && farMid === 'translateX(150px) true' && tocDragClosed &&
  !tocOpen() && untouched() && tocBacks === backsAtTocSwipes,
  `a drag right from the middle moves «Содержание» right with the finger (${tocMid}) and nothing else, springs back open under 35 %, closes past it ` +
  `with the menu closed and untouched during (${farMid}) and after; a quick swipe right closes it too (${tocState()})`);

// From the left 20 px strip a swipe right only closes it: claimed from the system's swipe «back», no history.back, no page drag.
click(tocToggle);
let stripMid = '';
let stripQuiet = false;
await drag(scrimEl, dragX(edge, 40, 120, 200), 100, () => {
  stripMid = tocDrawer.style.transform;
  stripQuiet = untouched();
});
const stripClosed = !tocOpen() && untouched() && tocBacks === backsAtTocSwipes;
click(tocToggle);
swipeOn(scrimEl, [edge, 300], [edge + 150, 305]);
expect(stripMid === 'translateX(200px)' && stripQuiet && stripClosed && !tocOpen() && untouched() && tocBacks === backsAtTocSwipes,
  `a drag right from the left 20 px strip closes «Содержание» (mid-drag «${stripMid}»), going neither back nor to the menu, the page never dragged; so does a quick swipe there (${tocState()})`);

// A fling right closes it, from the middle and from the strip; a touch in the claimed right strip drags it too.
click(tocToggle);
await drag(scrimEl, dragX(500, 15, 35, 50), 16);
const flungMiddle = !tocOpen() && untouched();
click(tocToggle);
await drag(scrimEl, dragX(edge, 15, 35, 50), 16);
const flungStrip = !tocOpen() && untouched();
click(tocToggle);
let rightStripMid = '';
let rightStripClaimed = false;
await drag(scrimEl, [[RIGHT - 20, 300], [RIGHT - 8, 302], [RIGHT - 2, 302]], 100, () => {
  rightStripMid = `${tocDrawer.style.transform} ${untouched()}`;
});
const rightStripBack = tocOpen() && tocDrawer.style.transform === '';
rightStripClaimed = claimedAt(scrimEl, RIGHT - 8);
click(scrimEl);
expect(flungMiddle && flungStrip && rightStripMid === 'translateX(18px) true' && rightStripBack && rightStripClaimed && !tocOpen() && untouched() &&
  tocBacks === backsAtTocSwipes,
  `a 50 px fling right closes «Содержание» short of 35 %, from the middle (${flungMiddle}) and from the left strip (${flungStrip}), the menu staying closed; ` +
  `a touch in the claimed right strip drags it right too (${rightStripMid}) and, short, it springs back (${tocState()})`);

// A swipe left while it is open does nothing at all.
click(tocToggle);
let leftMid = '';
await drag(scrimEl, dragX(700, -40, -120, -200), 100, () => {
  leftMid = `${tocDrawer.style.transform}|${doc.body.classList.contains('toc-drag')}|${untouched()}`;
});
await drag(scrimEl, dragX(700, -15, -35, -50), 16);
swipeOn(scrimEl, [700, 300], [400, 305]);
await drag(scrimEl, dragX(RIGHT - 8, -50, -100, -150), 100);
expect(leftMid === '|false|true' && tocOpen() && tocDrawer.style.transform === '' && untouched() && tocBacks === backsAtTocSwipes,
  `with «Содержание» open a swipe left — a drag, a fling, a quick swipe, a drag from the right strip — neither moves nor closes it and opens nothing (mid-drag «${leftMid}»; ${tocState()})`);

// Closed by a swipe right, the next touch is a gesture of its own again.
swipeOn(scrimEl, [500, 300], [700, 305]);
const closedBySwipe = !tocOpen() && untouched();
const backsBeforeSwipes = tocBacks;
swipeOn(main, [x0 + 10, 300], [x0 + 160, 310]);
const swipeOpensMenu = menuOpen() && !tocOpen();
click(doc.getElementById('scrim'));
swipeOn(main, [edge, 300], [edge + 150, 310]);
expect(closedBySwipe && swipeOpensMenu && tocBacks === backsBeforeSwipes + 1 && !tocOpen() && !menuOpen(),
  `after a swipe right closed «Содержание», the next swipe right opens the menu as usual, and from the 20 px strip goes back; neither opens «Содержание» (${tocBacks - backsBeforeSwipes} back)`);

// On the first page of a visit the left strip is claimed while «Содержание» is open, so no system «back» starts under its closing swipe.
await boot({}, null, { history: { hash: '#/basics', state: null } });
await settle();
const firstStripOpen = (() => {
  click(doc.getElementById('toc-toggle'));
  const claimedOpen = claimedAt(doc.getElementById('scrim'), 8);
  click(doc.getElementById('scrim'));
  return claimedOpen;
})();
const firstStripClosed = claimedAt(main, 8);
expect(firstStripOpen && !firstStripClosed,
  `on the first page of a visit a touch in the left strip is claimed while «Содержание» is open (${firstStripOpen}) and left to the browser while it is closed (${firstStripClosed})`);

// Reduced motion: nothing follows the finger, a quick swipe right closes it at once, a swipe left does nothing.
await boot({}, null, { reducedMotion: true });
let calmBacksToc = 0;
window.history.back = () => {
  calmBacksToc += 1;
};
await visit('#/basics');
click(doc.getElementById('toc-toggle'));
const calmScrim = doc.getElementById('scrim');
let calmMid = '';
await drag(calmScrim, dragX(500, -40, -80, -120), 50);
const calmLeftKept = doc.body.classList.contains('toc-open');
await drag(calmScrim, dragX(edge, 40, 80, 120), 50, () => {
  calmMid = `${doc.getElementById('toc-drawer').style.transform}${doc.body.classList.contains('toc-drag')}`;
});
expect(calmLeftKept && calmMid === 'false' && !doc.body.classList.contains('toc-open') && !menuOpen() && !calmBacksToc &&
  doc.getElementById('sidebar').style.transform === '',
  `reduced motion: a quick swipe left leaves «Содержание» open, a quick swipe right from the left strip closes it at once without following the finger, ` +
  `opening nothing and going nowhere (mid «${calmMid}», ${calmBacksToc} back)`);

// The page copies of the «back» swipe hold no live drawer and no id.
await boot();
window.history.back = () => {};
await visit('#/basics');
click(doc.getElementById('toc-toggle'));
await visit('#/r/lasagna');
let tocCopy = null;
await drag(main, dragX(edge, 100, 200), 100, () => {
  const under = doc.querySelector('.page-under');
  tocCopy = under && {
    title: under.querySelector('.topbar-title').textContent,
    drawers: under.querySelectorAll('.toc-drawer, .toc-list').length,
    ids: under.querySelectorAll('[id]').length,
    live: doc.querySelectorAll('#toc-drawer, #toc-toggle, #toc-list').length,
  };
});
await until(() => !doc.body.classList.contains('page-drag') && !doc.querySelector('.page-under'), 'the page at rest');
expect(tocCopy && tocCopy.title === 'Основы' && tocCopy.drawers === 0 && tocCopy.ids === 0 && tocCopy.live === 3 && !doc.body.classList.contains('toc-open'),
  `the kept copy of a page left with «Содержание» open holds no drawer and no id; the live drawer, its button and list stay single (${JSON.stringify(tocCopy)})`);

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
const swFiles = JSON.parse(/^var FILES = (\{[\s\S]*?\});$/m.exec(sw)[1]);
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
expect(window.CookbookBoot.status === 'ready' && main.querySelectorAll('.list a.row').length === 114 && doc.getElementById('data-status').textContent === 'Данные проверены ✓',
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
   * takes control. registration.update() asks the network for sw.js (so it
   * hangs or fails with it) and, when `next` (a function starting a worker
   * with startWorker) is set, installs that release in the background:
   * updatefound, then «installed» and waiting, or «redundant» when its
   * install failed. A worker's postMessage reaches its sw.js with the ports;
   * when sw.js calls skipWaiting the worker activates and takes control of
   * the page (controllerchange), as in a browser.
   */
  const serviceWorkerContainer = ({ active = null, waiting = null, next = null } = {}) => {
    const events = () => {
      const fns = {};
      return {
        addEventListener: (type, fn) => (fns[type] = fns[type] || []).push(fn),
        fire: (type) => (fns[type] || []).forEach((fn) => fn({})),
      };
    };
    const container = Object.assign(events(), { controller: null, registered: 0, updates: 0, unregistered: 0, sent: [], next });
    const registration = Object.assign(events(), {
      installing: null, waiting: null, active: null,
      update: () => {
        container.updates += 1;
        if (!container.next) return Promise.resolve();
        return network(BASE + 'sw.js').then(() => {
          const start = container.next;
          container.next = null;
          const w = view(null, 'installing');
          registration.installing = w;
          registration.fire('updatefound');
          start().then((sworker) => {
            bind(w, sworker);
            registration.installing = null;
            if (sworker.installed) registration.waiting = w;
            w.state = sworker.installed ? 'installed' : 'redundant';
            w.fire('statechange');
          });
        });
      },
      unregister: () => {
        container.unregistered += 1;
        return Promise.resolve(true);
      },
    });
    /** The worker the page sees; `sworker` (from startWorker) may come later, once its install ran. */
    const view = (sworker, state) => {
      const w = Object.assign(events(), {
        state,
        postMessage: (data, ports) => {
          container.sent.push(data);
          w.sworker.message(data, ports);
        },
      });
      if (sworker) bind(w, sworker);
      return w;
    };
    const bind = (w, sworker) => {
      w.sworker = sworker;
      sworker.onSkip(() => sworker.activate().then(() => {
        if (registration.waiting === w) registration.waiting = null;
        registration.active = w;
        w.state = 'activated';
        w.fire('statechange');
        container.controller = w;
        container.fire('controllerchange');
      }));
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
  const updateScreen = () => doc.querySelector('.update-mode');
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
   * Another release `version` of the site, built from the files on disk:
   * { files, source, FILES }. `files` are the files that differ — boot.js,
   * data/recipes.js and a manifest naming them, and with `breakApp` an app.js
   * that throws while it starts; the page chunks are unchanged. `source` is
   * its sw.js, whose FILES lists them; serve `files` from the network while
   * that worker installs.
   */
  const buildRelease = (version, { breakApp = false } = {}) => {
    const files = {};
    const listed = {};
    const put = (rel, body) => {
      files[rel] = body;
      listed[rel] = { bytes: body.length, sha256: sha256(body) };
    };
    const disk = (rel) => fs.readFileSync(path.join(site, rel), 'utf8');
    const bootFile = disk('boot.js');
    const bootOther = bootFile.replace(`var APP_VERSION = '${manifest.version}';`, `var APP_VERSION = '${version}';`);
    if (bootOther === bootFile) throw new Error('boot.js does not carry the version ' + manifest.version);
    put('boot.js', Buffer.from(bootOther));
    put('data/recipes.js', Buffer.from(disk('data/recipes.js').split(manifest.version).join(version)));
    if (breakApp) put('app.js', Buffer.from(disk('app.js').replace("'use strict';", "'use strict';\n  throw new Error('this release is broken');")));
    put('data/manifest.json', Buffer.from(JSON.stringify({ ...manifest, version, files: { ...manifest.files, 'data/recipes.js': listed['data/recipes.js'] } })));
    const FILES = { ...swFiles, ...listed };
    const source = sw.replace(/^var CACHE = .*;$/m, () => `var CACHE = 'cookbook-${version}';`)
      .replace(/^var FILES = \{[\s\S]*?\};$/m, () => `var FILES = ${JSON.stringify(FILES)};`);
    return { files, source, FILES };
  };
  /** The files of a previous release OLD that a page needs to start. */
  const OLD = '2026-01-01-000000';
  const oldRelease = () => buildRelease(OLD).files;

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
  expect(JSON.stringify(container.sent.filter((m) => m.type === 'SKIP_WAITING')) === '[{"type":"SKIP_WAITING"}]' && release.skipped === 1 && container.controller === fresh &&
    reloads() === 1 && !doc.querySelector('.dialog-scrim') && cacheKeyCalls === 0 && !bannerShown(),
    `«Обновить» sends SKIP_WAITING, sw.js skips waiting, the page reloads once the worker takes control — once, though the controller changed again (${reloads()} reloads), no question, no caches dropped`);
  expect(JSON.stringify(snapshot()) === JSON.stringify(plansBefore), 'the update leaves localStorage, plans and ticks, as it was');
  const tab = tabSnapshot();
  await boot(null, plansBefore, { serviceWorker: serviceWorkerContainer({ active: release }), session: tab });
  await tick();
  expect(window.CookbookBoot.status === 'ready' && !!byName('Сохранённая') && toastText() === `Сайт обновлён до версии ${label(manifest.version)}`,
    `after the reload the plans are there and a toast says «${toastText()}»`);

  // The manifest names another version: the page only asks the browser for the new sw.js; the banner waits for its worker. «Позже».
  resetNet();
  const releaseA = buildRelease('2099-01-01-abcdef');
  const releaseB = buildRelease('2099-02-02-abcdef');
  container = serviceWorkerContainer({ active: sworker });
  await boot(savedWeek, null, { serviceWorker: container });
  await until(() => checks() === 1, 'the start-up check');
  Object.assign(net.replace, releaseA.files);
  let openGate = null;
  container.next = () => new Promise((resolve) => (openGate = resolve)).then(() => startWorker({ waits: true, source: releaseA.source }));
  showAgainLater();
  await until(() => openGate, 'the background install');
  await tick();
  expect(container.updates >= 1 && checks() === 2 && !bannerShown() && !updateScreen(),
    `shown again a while after the last check, the page asks the browser for a new sw.js and the server for its manifest; while the new worker downloads, nothing is shown (${container.updates} update requests)`);
  openGate();
  await until(bannerShown, 'the banner');
  expect(bannerShown() && reloads() === 0, 'the banner appears once the new worker has installed and verified its release');
  click(banner().querySelector('[data-act="update-later"]'));
  expect(!bannerShown(), '«Позже» hides the banner');
  showAgainLater();
  await until(() => checks() === 3, 'the next check');
  await tick();
  expect(!bannerShown(), 'the same version found again stays hidden');
  net.replace = { ...releaseB.files };
  container.next = () => startWorker({ waits: true, source: releaseB.source });
  showAgainLater();
  await until(bannerShown, 'the banner of the next version');
  expect(bannerShown(), 'another version installed later shows the banner again');
  const plansKept = snapshot();
  net.replace = {};

  // Without service workers (the site opened over plain HTTP) a reload is the whole update, once the server answers.
  resetNet();
  await boot(savedWeek);
  await until(() => checks() === 1, 'the start-up check');
  net.replace['data/manifest.json'] = serverManifest('2099-02-02-abcdef');
  showAgainLater();
  await until(bannerShown, 'the banner');
  click(banner().querySelector('[data-act="update-now"]'));
  await until(() => reloads() === 1, 'the reload');
  expect(net.log.filter((p) => p.startsWith('data/manifest.json?latest=')).length === 3 && JSON.stringify(snapshot()) === JSON.stringify(plansKept),
    'without a service worker «Обновить» asks the server once more and reloads; the plans stay');
  const triedTab = tabSnapshot();
  resetNet();
  await boot(null, plansKept, { session: triedTab });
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

  // The same with navigator.onLine true but a server that does not answer: the check of the server refuses it too.
  resetNet();
  net.cut['data/recipes.js'] = { keep: 100, times: Infinity };
  container = serviceWorkerContainer({ active: sworker });
  await boot(savedWeek, null, { serviceWorker: container });
  net.offline = true;
  cacheKeyCalls = 0;
  click(main.querySelector('.load-error [data-act="refresh-site"]'));
  click(doc.querySelector('.dialog-scrim [data-act="ok"]'));
  await until(() => toastText().includes('нужен интернет'), 'the refusal');
  expect(cacheKeyCalls === 0 && container.unregistered === 0 && reloads() === 0,
    'online by navigator.onLine but without an answer from the server, «Обновить» of the failure notice drops no cache and no worker and says the update needs the internet');

  // ------------------------------------------------------------ the new release installs beside the working one, then the update mode
  const UPDATE_STALLED = 'Не удалось обновить за 30 секунд. Работает прежняя версия.';
  const ROLLED_BACK = 'Новая версия не запустилась — работает прежняя версия.';
  const NEW = manifest.version;
  const old = buildRelease(OLD);
  /** The state sw.js keeps in its META cache: { good, failed }. */
  const stateOf = async (caches) => {
    const meta = caches.stores.get('cookbook-meta');
    const hit = meta && (await meta.match('state.json'));
    return hit ? JSON.parse(Buffer.from(await hit.arrayBuffer()).toString('utf8')) : {};
  };
  /** Whether the cache of release `version` holds every file of `files` (a FILES list) with its checksum. */
  const intact = async (caches, version, files) => {
    const cache = caches.stores.get('cookbook-' + version);
    if (!cache) return false;
    for (const rel of Object.keys(files)) {
      const hit = await cache.match(rel);
      if (!hit || sha256(Buffer.from(await hit.arrayBuffer())) !== files[rel].sha256) return false;
    }
    return true;
  };
  const step = () => updateScreen() && updateScreen().querySelector('.update-step').textContent;
  /**
   * An origin where release OLD runs: its worker installed and activated in
   * `caches` (shared by every worker of the origin) controls a page of OLD
   * that started and confirmed it, so OLD is the good release; the page's
   * requests go through that worker. Then the server gets the release on
   * disk; no new worker is installed yet.
   */
  const runningOld = async (clock) => {
    resetNet();
    const caches = memoryCaches();
    Object.assign(net.replace, old.files);
    const oldWorker = await startWorker({ source: old.source, caches, clock });
    const oldContainer = serviceWorkerContainer({ active: oldWorker });
    worker = oldWorker;
    await boot(savedWeek, null, { serviceWorker: oldContainer, clock });
    await until(async () => (await stateOf(caches)).good === 'cookbook-' + OLD, 'the confirmation of OLD');
    net.replace = {};
    return { caches, oldWorker, container: oldContainer };
  };
  /**
   * Show the page of `origin` again later: its check asks the browser for a
   * new sw.js, which installs in the background with `next` (a function
   * starting a worker). Resolves to that worker once its install ran.
   */
  const findNew = async (origin, next) => {
    let found = null;
    origin.container.next = () => next().then((w) => (found = w));
    showAgainLater();
    await until(() => found, 'the background install');
    await tick();
    return found;
  };
  const cacheNames = (caches) => [...caches.stores.keys()].join(', ');
  /** OLD is untouched after a background install that failed: its offline copy complete and good, nothing of the new release cached, nothing shown. */
  const oldIntact = async (origin) => !bannerShown() && !updateScreen() && reloads() === 0 && window.CookbookBoot.version === OLD &&
    await intact(origin.caches, OLD, old.FILES) && (await stateOf(origin.caches)).good === 'cookbook-' + OLD &&
    ![...origin.caches.stores.keys()].some((key) => key.includes(NEW));

  // A page of OLD starts while the server already has the new release: the start-up check finds the newer manifest
  // and asks the browser for the new sw.js; the banner waits until the new worker has installed and verified it.
  resetNet();
  let origin = { caches: memoryCaches() };
  Object.assign(net.replace, old.files);
  origin.oldWorker = await startWorker({ source: old.source, caches: origin.caches });
  net.replace = {};
  origin.container = serviceWorkerContainer({ active: origin.oldWorker });
  openGate = null;
  let installedNew = null;
  origin.container.next = () => new Promise((resolve) => (openGate = resolve))
    .then(() => startWorker({ caches: origin.caches, waits: true })).then((w) => (installedNew = w));
  worker = origin.oldWorker;
  await boot(savedWeek, null, { serviceWorker: origin.container });
  await until(() => openGate, 'the background install');
  await tick();
  expect(window.CookbookBoot.version === OLD && checks() === 1 && origin.container.updates === 1 && !bannerShown() &&
    !origin.caches.stores.has('cookbook-' + NEW),
    'the start-up check of a page of OLD finds a newer manifest: it only asks the browser for the new sw.js, and no banner shows while the new worker downloads');
  openGate();
  await until(bannerShown, 'the banner');
  expect(installedNew.installed && await intact(origin.caches, NEW, swFiles) && await intact(origin.caches, OLD, old.FILES) && reloads() === 0,
    'the banner appears once the new release is downloaded and verified in its own cache beside OLD\'s');

  // «Обновить» with the network already down: the switch takes no network, the new release starts from its cache.
  let plansKeptBefore = snapshot();
  net.offline = true;
  net.log = [];
  click(banner().querySelector('[data-act="update-now"]'));
  await until(() => reloads() === 1, 'the reload');
  expect(step() === 'Включаем новую версию…' && installedNew.skipped === 1 && origin.container.controller.sworker === installedNew &&
    net.log.length === 0,
    `with the network down «Обновить» switches to the downloaded release (SKIP_WAITING) and the page reloads once, asking the network nothing (${net.log.join(', ')})`);
  expect(await intact(origin.caches, OLD, old.FILES) && (await stateOf(origin.caches)).good === 'cookbook-' + OLD,
    'until the new release has started, OLD\'s cache is kept as the release to roll back to');
  worker = installedNew;
  await boot(null, plansKeptBefore, { serviceWorker: serviceWorkerContainer({ active: installedNew }), session: tabSnapshot() });
  await until(async () => (await stateOf(origin.caches)).good === 'cookbook-' + NEW, 'the confirmation of the new release');
  expect(window.CookbookBoot.version === NEW && toastText() === `Сайт обновлён до версии ${label(NEW)}` && !!byName('Сохранённая') &&
    !origin.caches.stores.has('cookbook-' + OLD) && await intact(origin.caches, NEW, swFiles),
    'still offline, the new release starts from its cache and confirms it (BOOT_OK): only then is OLD\'s cache dropped; the plans are there and the toast says the site is updated');

  // The background install fails — a file that does not match, the network lost half-way, a connection that stops
  // answering: nothing is shown and OLD stays as it was; a later check installs the release and shows the banner.
  origin = await runningOld();
  net.flip['data/pages/week-3.json'] = { times: Infinity };
  let attempt = await findNew(origin, () => startWorker({ caches: origin.caches, waits: true }));
  expect(!attempt.installed && await oldIntact(origin),
    `a file of the new release that does not match its checksum fails the background install: no banner, OLD intact (caches: ${cacheNames(origin.caches)})`);
  net.flip = {};
  attempt = await findNew(origin, () => startWorker({ caches: origin.caches, waits: true }));
  await until(bannerShown, 'the banner');
  expect(attempt.installed && await intact(origin.caches, NEW, swFiles), 'the next check installs the release and the banner appears');

  origin = await runningOld();
  net.dropAfter = 6; // the check, sw.js and four files of the new release, then no network
  attempt = await findNew(origin, () => startWorker({ caches: origin.caches, waits: true }));
  expect(!attempt.installed && await oldIntact(origin),
    `the network lost while the new files download fails the background install: the half-filled staging cache goes, no banner, OLD intact (caches: ${cacheNames(origin.caches)})`);
  resetNet();
  attempt = await findNew(origin, () => startWorker({ caches: origin.caches, waits: true }));
  await until(bannerShown, 'the banner');
  expect(attempt.installed, 'back online, the next check installs the release and the banner appears');

  let clock = fakeClock();
  origin = await runningOld(clock);
  net.hang = (file) => file.startsWith('data/pages/');
  attempt = null;
  origin.container.next = () => startWorker({ caches: origin.caches, waits: true, clock }).then((w) => (attempt = w));
  showAgainLater();
  await until(() => net.log.some((p) => p.startsWith('data/pages/')), 'the background download');
  await clock.advance(20000);
  await until(() => attempt, 'the end of the background install');
  await tick();
  expect(!attempt.installed && await oldIntact(origin),
    `files that never arrive fail the background install after the timeouts: no banner, OLD intact (caches: ${cacheNames(origin.caches)})`);
  net.hang = false;
  attempt = await findNew(origin, () => startWorker({ caches: origin.caches, waits: true, clock }));
  await until(bannerShown, 'the banner');
  expect(attempt.installed, 'once the connection answers again, the next check installs the release and the banner appears');

  // The switch does not happen (the new worker never takes over) while the connection is dead too: 30 s, then OLD goes on as it was.
  clock = fakeClock();
  origin = await runningOld(clock);
  const stuck = await findNew(origin, () => startWorker({ caches: origin.caches, waits: true, clock }));
  await until(bannerShown, 'the banner');
  stuck.onSkip(() => {}); // skipWaiting is called, but the worker never activates
  plansKeptBefore = snapshot();
  net.hang = true;
  click(banner().querySelector('[data-act="update-now"]'));
  await tick();
  expect(!!updateScreen() && updateScreen().textContent.includes('Обновляем сайт…') && updateScreen().textContent.includes('не больше 30 секунд') &&
    !updateScreen().querySelector('button') && step() === 'Включаем новую версию…' && stuck.skipped === 1 && !bannerShown(),
    `«Обновить» opens the update mode: «Обновляем сайт…» covers the page with a progress line and nothing to press, and asks the waiting worker to take over (${step()})`);
  await clock.advance(29000);
  expect(!!updateScreen() && reloads() === 0, 'with the takeover not done the update mode still waits after 29 s');
  await clock.advance(1000);
  expect(!updateScreen() && toastText() === UPDATE_STALLED && reloads() === 0 && window.CookbookBoot.version === OLD,
    `after 30 s the update gives up: the screen goes, no reload, the page stays on OLD and the toast says «${toastText()}»`);
  expect(JSON.stringify(snapshot()) === JSON.stringify(plansKeptBefore) && await intact(origin.caches, OLD, old.FILES) &&
    origin.container.unregistered === 0 && (await stateOf(origin.caches)).good === 'cookbook-' + OLD,
    'the plans, the offline copy of OLD and its worker are untouched');
  go('#/recipes');
  expect(main.querySelectorAll('.list a.row').length === 114 && !bannerShown(), 'the page goes on working on OLD, and the banner does not come back at once');
  net.log = [];
  await boot(null, plansKeptBefore, { serviceWorker: serviceWorkerContainer({ active: origin.oldWorker }), clock: fakeClock() });
  expect(window.CookbookBoot.status === 'ready' && window.CookbookBoot.version === OLD && !!byName('Сохранённая') &&
    net.log.every((p) => p.includes('latest=')),
    `with the connection still dead, the app opens at once from the offline copy of OLD: no file waits on the network (${net.log.join(', ')})`);

  // The new release fails to start: the worker serves OLD again, and the next start runs OLD with a toast.
  const BAD = '2026-06-06-bad000';
  const bad = buildRelease(BAD, { breakApp: true });
  origin = await runningOld();
  Object.assign(net.replace, bad.files);
  const broken = await findNew(origin, () => startWorker({ caches: origin.caches, waits: true, source: bad.source }));
  await until(bannerShown, 'the banner');
  plansKeptBefore = snapshot();
  click(banner().querySelector('[data-act="update-now"]'));
  await until(() => reloads() === 1, 'the reload into the new release');
  worker = broken;
  await boot(null, plansKeptBefore, { serviceWorker: serviceWorkerContainer({ active: broken }), session: tabSnapshot() });
  expect(window.CookbookBoot.status === 'failed' && window.CookbookBoot.version === BAD && pageErrors.some((e) => /this release is broken/.test(e)),
    'a release whose app.js throws while it starts fails its start-up');
  await until(() => reloads() === 1, 'the reload into the previous release');
  const rolled = await stateOf(origin.caches);
  expect(rolled.failed === BAD && rolled.good === 'cookbook-' + OLD && await intact(origin.caches, OLD, old.FILES),
    'the failed start reports to the worker, which serves the kept OLD again, and the page reloads');
  await boot(null, plansKeptBefore, { serviceWorker: serviceWorkerContainer({ active: broken }), session: tabSnapshot() });
  await tick();
  await tick();
  expect(window.CookbookBoot.status === 'ready' && window.CookbookBoot.version === OLD && toastText() === ROLLED_BACK &&
    JSON.stringify(snapshot()) === JSON.stringify(plansKeptBefore) && !bannerShown(),
    `the next start runs OLD from its kept cache with «${toastText()}»; the plans are intact and the failed release is not offered again`);
  net.offline = true;
  await boot(null, plansKeptBefore, { serviceWorker: serviceWorkerContainer({ active: broken }) });
  await tick();
  expect(window.CookbookBoot.status === 'ready' && window.CookbookBoot.version === OLD && !bannerShown(),
    'offline the rolled-back app still opens on OLD, and the failed release stays hidden on a new start too');

  // A connection that never answers: what the offline copy lacks, and a start without one, end after the timeouts.
  resetNet();
  clock = fakeClock();
  const ownCaches = memoryCaches();
  const steady = await startWorker({ caches: ownCaches, clock });
  worker = steady;
  net.log = [];
  net.hang = true;
  await boot(savedWeek, null, { serviceWorker: serviceWorkerContainer({ active: steady }), clock });
  expect(window.CookbookBoot.status === 'ready' && net.log.every((p) => p.includes('latest=')),
    `with a connection that never answers, the app opens at once from the verified offline copy (${window.CookbookBoot.status}; asked: ${net.log.join(', ')})`);
  ownCaches.stores.get(steady.CACHE).entries.delete(BASE + 'data/pages/basics.json');
  go('#/basics');
  for (let i = 0; i < 8 && main.querySelector('[data-loading]'); i++) await clock.advance(5000);
  expect(!!main.querySelector('.load-error') && net.log.filter((p) => p.startsWith('data/pages/basics.json')).length === 2,
    `a file the offline copy lost goes to the network, is tried twice and gives up after the timeouts with the failure notice instead of waiting forever (asked: ${net.log.join(', ')})`);
  worker = null;
  resetNet();
  net.hang = (file) => file.startsWith('data/');
  clock = fakeClock();
  await boot(savedWeek, null, { clock, noWait: true });
  await until(() => window.CookbookBoot, 'boot.js');
  await clock.advance(5000);
  const waiting = window.CookbookBoot.status;
  await clock.advance(5000);
  expect(waiting === 'loading' && window.CookbookBoot.status === 'failed' && main.textContent.includes(LOAD_ERROR),
    'without an offline copy a dead connection fails start-up after two waits of 5 s, with the failure notice, instead of hanging');
  resetNet();

  // ------------------------------------------------------------ the menu and the first page do not wait for the checks
  // A cold start of the home-screen app: the menu button works while data/recipes.js is still on its way and app.js has not run.
  net.hang = (file) => file === 'data/recipes.js';
  await boot(null, null, { clock: fakeClock(), noWait: true });
  await until(() => window.CookbookBoot && net.log.some((p) => p.startsWith('data/recipes.js')), 'the request of data/recipes.js');
  const earlyToggle = doc.getElementById('nav-toggle');
  click(earlyToggle);
  const earlyOpen = doc.body.classList.contains('nav-open') && earlyToggle.getAttribute('aria-expanded') === 'true' && !doc.getElementById('scrim').hidden;
  click(doc.getElementById('scrim'));
  expect(window.CookbookBoot.status === 'loading' && !window.CookbookApp && earlyOpen && !doc.body.classList.contains('nav-open'),
    'the menu button opens the menu while data/recipes.js is still loading and app.js has not run, and the scrim closes it');
  resetNet();

  // With the keyboard up on the name field of «Создать», one tap on the menu button opens the menu at once and drops the keyboard.
  await boot();
  go('#/plans');
  const nameField = doc.getElementById('create-form').elements.name;
  nameField.focus();
  const focusedBefore = doc.activeElement === nameField;
  click(doc.getElementById('nav-toggle'));
  expect(focusedBefore && doc.body.classList.contains('nav-open') && doc.activeElement !== nameField,
    'with the name field of «Создать» focused, a click on the menu button opens the menu in the same turn and blurs the field');

  // A page served by its service worker from the verified offline copy: nothing is hashed or checked before the page shows.
  await tick(); // the background check of the previous page goes before the log is cleared
  resetNet();
  const vouchCaches = memoryCaches();
  const vouching = await startWorker({ caches: vouchCaches });
  const vouchContainer = serviceWorkerContainer({ active: vouching });
  worker = vouching;
  digestCalls = 0;
  await boot(savedWeek, null, { serviceWorker: vouchContainer, idle: 'manual' });
  click(doc.getElementById('nav-toggle'));
  const shownAtOnce = window.CookbookBoot.status === 'ready' && !!main.querySelector('h1') && doc.body.classList.contains('nav-open');
  go('#/r/lasagna');
  await settle();
  const chunkSlot = main.querySelector('[data-chunk="reserve"]');
  expect(shownAtOnce && !!chunkSlot && !!chunkSlot.querySelector('table') && digestCalls === 0 && checks() === 0 && vouchContainer.registered === 0 &&
    doc.getElementById('data-status').textContent === 'Данные проверены ✓',
    `from the verified offline copy the page renders, the menu opens and a recipe page fills before any check: ${digestCalls} digests, ${checks()} update checks, ${vouchContainer.registered} registrations`);
  await runIdle();
  await until(() => checks() === 1 && vouchContainer.registered === 1, 'the background checks');
  expect(digestCalls === 2 && !main.querySelector('.load-error') && doc.getElementById('data-status').textContent === 'Данные проверены ✓',
    `once idle, data/recipes.js and the chunk are hashed again and the update check and the registration run (${digestCalls} digests); all is well, nothing shown`);

  /** Change one byte of the cached copy of `rel` in vouchCaches, keeping its length and the worker's header. */
  const spoilCached = (rel, at) => {
    const entry = vouchCaches.stores.get(vouching.CACHE).entries.get(BASE + rel);
    const body = Buffer.from(entry.body);
    const pos = at(body);
    body[pos] = body[pos] === 0x31 ? 0x32 : 0x31; // a digit, or a letter of an HTML attribute: the file still parses
    entry.body = body.buffer.slice(body.byteOffset, body.byteOffset + body.length);
  };
  spoilCached('data/pages/reserve.json', (body) => body.indexOf('class', body.length >> 1));
  await boot(savedWeek, null, { serviceWorker: serviceWorkerContainer({ active: vouching }), idle: 'manual' });
  go('#/r/lasagna');
  await settle();
  const spoiledShown = !!main.querySelector('[data-chunk="reserve"] table');
  await runIdle();
  expect(spoiledShown && !!main.querySelector('.load-error') && !!main.querySelector('[data-act="add-to-plan"]') && window.CookbookBoot.status === 'ready' &&
    doc.getElementById('data-status').textContent === 'Данные повреждены — обновите сайт',
    'a cached chunk spoiled on the device is shown, then the background check replaces only its text with the failure notice and the sidebar says the data is broken');
  go('#/recipes');
  go('#/r/lasagna');
  await until(() => main.querySelector('.load-error'), 'the failure notice');
  expect(!main.querySelector('[data-chunk="reserve"]'), 'opened again, the spoiled chunk is hashed before use and ends with the failure notice');

  spoilCached('data/recipes.js', (body) => body.indexOf('"b": ', body.length >> 1) + 5);
  await boot(savedWeek, null, { serviceWorker: serviceWorkerContainer({ active: vouching }), idle: 'manual' });
  const startedSpoiled = window.CookbookBoot.status === 'ready' && !main.querySelector('.load-error');
  await runIdle();
  expect(startedSpoiled && window.CookbookBoot.status === 'failed' && !!main.querySelector('.load-error') &&
    doc.getElementById('data-status').textContent === 'Данные повреждены — обновите сайт',
    'a spoiled cached data/recipes.js starts the app, and the background check then shows the failure notice in place of the page');
  worker = null;
  resetNet();
}

console.log(failures ? `${failures} FAILED` : 'all UI checks passed');
process.exit(failures ? 1 : 0);
}

run().catch((error) => {
  console.log('FAIL the walk stopped: ' + (error && error.stack || error));
  process.exit(1);
});
