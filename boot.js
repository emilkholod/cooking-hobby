/*
 * Start-up of the site, the only script index.html names. It works without
 * the data, so the menu button, the failure notice with its «Обновить сайт»
 * button, the update banner and the toasts work even when nothing else
 * arrived.
 *
 * 0. The menu button, the scrim and the collapsed state of the wide-screen
 *    menu are wired at once (see «menu»), before any request.
 * 1. data/manifest.json (requested with the version below, written by
 *    tools/build.py) lists the byte length and SHA-256 of every data file.
 * 2. data/recipes.js is fetched alongside it, checked against the manifest
 *    and run; then planner-core.js, storage-core.js and app.js are loaded in
 *    that order, each checked by the global it defines (app.js renders the
 *    site as soon as it runs).
 * 3. Page chunks (data/pages/<name>.json: the HTML of recipe pages, prep
 *    plans, «Основы») are fetched on demand by loadChunk, checked the same
 *    way and parsed.
 * A file that fails its check is fetched once more past every cache; if it
 * fails again the page says «Данные сайта загрузились не полностью» with an
 * «Обновить сайт» button. SHA-256 needs crypto.subtle, which browsers give
 * only to secure pages (https, localhost); elsewhere the byte length alone
 * is checked and the sidebar says so. A request the server leaves without an
 * answer for NETWORK_TIMEOUT fails like a broken file, so a dead connection
 * never keeps the page waiting.
 * A file the controlling service worker answers from its verified offline
 * copy carries VERIFIED_HEADER with its release (sw.js); such a file of this
 * release is used after its length check alone, and its SHA-256 is checked
 * again in the background (see «checked loading»), so start-up never waits
 * for hashing. Everything else is hashed before it is used.
 * The service worker (sw.js) is registered in the background once start-up
 * has settled, and hears how the start went: BOOT_OK lets it drop the
 * previous release, BOOT_FAILED makes it serve the previous release again
 * (see «start»). From then on boot.js watches for a new release and offers it
 * in the «Доступна новая версия сайта» banner (see «new release» below).
 */
(function () {
  'use strict';

  var APP_VERSION = '2026-12-16-d223fb';
  var MESSAGE = 'Данные сайта загрузились не полностью. Нажмите «Обновить сайт».';
  var NEWER_MESSAGE = 'Вышла новая версия сайта. Нажмите «Обновить сайт».';
  var STATUS_TEXT = {
    checking: 'Проверка данных…',
    sha256: 'Данные проверены ✓',
    length: 'Данные проверены по размеру ✓ (SHA-256 — только по HTTPS)',
    broken: 'Данные повреждены — обновите сайт',
    newer: 'Вышла новая версия — обновите сайт',
  };
  var SCRIPTS = [['planner-core.js', 'PlannerCore'], ['storage-core.js', 'StorageCore'], ['app.js', 'CookbookApp']];
  var NETWORK_TIMEOUT = 5000; // no byte from the server for this long counts as no network
  var SCRIPT_TIMEOUT = 3 * NETWORK_TIMEOUT; // a script tag shows no progress, so it gets the whole file's time
  var NO_NETWORK = 'Для обновления нужен интернет — сейчас его нет';
  var VERIFIED_HEADER = 'X-Cookbook-Verified'; // set by sw.js on a file of its verified offline copy: the release it matched
  var BACKGROUND_DELAY = 1500; // without requestIdleCallback, background work waits this long after it is asked for
  var UI_KEY = 'cookbook.ui.v1'; // localStorage: per-viewer settings, shared with app.js through Boot.ui

  var manifest = null;
  var manifestReady = null; // promise of the manifest, asked for at the start of start-up
  var chunks = {}; // chunk name → promise of the parsed chunk
  var distrusted = {}; // path → true once a background check found the offline copy broken: hashed before use from then on
  var dialogState = null;
  var subtle = window.crypto && window.crypto.subtle;

  var Boot = {
    /** 'loading' until start-up settles, then 'ready' (app.js runs) or 'failed' (the message is shown). */
    status: 'loading',
    version: APP_VERSION,
    /** Per-viewer settings stored under UI_KEY: navCollapsed here, the recipe search and filter in app.js. */
    ui: readUi(),
    setDrawer: setDrawer,
    setToc: setToc,
    toast: toast,
    showDialog: showDialog,
    closeDialog: closeDialog,
    confirmDialog: confirmDialog,
    askRefresh: askRefresh,
    suggestUpdate: suggestUpdate,
    loadChunk: loadChunk,
    showLoadError: showLoadError,
  };
  window.CookbookBoot = Boot;

  // ------------------------------------------------------------ toast and dialogs

  /**
   * Show a short message; `link` ({ href, label }) adds a link after it and
   * keeps the message up longer, `long` keeps a message without a link up
   * as long.
   */
  function toast(text, link, long) {
    var el = document.getElementById('toast');
    el.textContent = text;
    if (link) {
      var a = document.createElement('a');
      a.href = link.href;
      a.textContent = link.label;
      a.addEventListener('click', function () {
        el.hidden = true;
      });
      el.appendChild(document.createTextNode(' '));
      el.appendChild(a);
    }
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () {
      el.hidden = true;
    }, link || long ? 6000 : 2600);
  }

  /** Put the dialog element `el` (a .dialog-scrim) on screen in place of any open one. */
  function showDialog(el) {
    closeDialog();
    dialogState = { el: el, focus: document.activeElement };
    document.body.appendChild(el);
  }

  function closeDialog() {
    if (!dialogState) return;
    dialogState.el.parentNode.removeChild(dialogState.el);
    if (dialogState.focus && dialogState.focus.focus) dialogState.focus.focus();
    dialogState = null;
  }

  /**
   * A modal question with two buttons: `ok` runs onOk, `cancel`, Escape or a
   * tap outside the box only close it.
   */
  function confirmDialog(text, ok, cancel, onOk) {
    var el = document.createElement('div');
    el.className = 'dialog-scrim';
    el.innerHTML = '<div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dialog-text">' +
      '<p id="dialog-text">' + esc(text) + '</p><div class="btn-row">' +
      '<button class="btn" type="button" data-act="cancel">' + esc(cancel) + '</button>' +
      '<button class="btn primary" type="button" data-act="ok">' + esc(ok) + '</button></div></div>';
    showDialog(el);
    el.addEventListener('click', function (e) {
      if (e.target === el || e.target.closest('[data-act="cancel"]')) closeDialog();
      else if (e.target.closest('[data-act="ok"]')) {
        closeDialog();
        onOk();
      }
    });
    el.querySelector('[data-act="ok"]').focus();
  }

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  // ------------------------------------------------------------ menu

  /*
   * The menu works before the data: a cold start of the home-screen app
   * (iOS drops it from memory after a while unused) runs start-up again, and
   * the menu button must not wait for the data files and app.js. The button
   * opens and closes the drawer on narrow screens and collapses the menu on
   * wide ones; a tap on the scrim and any change of the address close the
   * drawer — and «Содержание», which shares the scrim. app.js drives both
   * drawers through Boot.setDrawer and Boot.setToc.
   */
  function readUi() {
    try {
      var stored = JSON.parse(localStorage.getItem(UI_KEY));
      return stored && typeof stored === 'object' ? stored : {};
    } catch (e) {
      return {};
    }
  }

  function saveUi() {
    try {
      localStorage.setItem(UI_KEY, JSON.stringify(Boot.ui));
    } catch (e) {
      /* private mode or blocked storage: the setting holds for this visit */
    }
  }

  /*
   * The drawers, by element id: the menu of narrow screens and «Содержание»
   * of a text page (app.js fills and opens it). Each has the body class that
   * opens it, the body class of a drag of app.js and its toggle button.
   */
  var DRAWERS = {
    sidebar: { open: 'nav-open', drag: 'drawer-drag', toggle: 'nav-toggle' },
    'toc-drawer': { open: 'toc-open', drag: 'toc-drag', toggle: 'toc-toggle' },
  };

  /** Put drawer `id` open or closed; a drag of app.js leaves its position inline, the class places it now. */
  function placeDrawer(id, open) {
    var drawer = DRAWERS[id];
    document.body.classList.remove(drawer.drag);
    document.getElementById(id).style.transform = '';
    document.body.classList.toggle(drawer.open, open);
    document.getElementById(drawer.toggle).setAttribute('aria-expanded', String(open));
    if (id === 'toc-drawer') document.getElementById(id).toggleAttribute('inert', !open); // closed, its entries take no focus
  }

  /** Open or close drawer `id`. One drawer at a time: opening one closes the other; the scrim stands while either is open. */
  function showDrawer(id, open) {
    var anyOpen = open;
    Object.keys(DRAWERS).forEach(function (other) {
      if (other === id || !document.body.classList.contains(DRAWERS[other].open)) return;
      if (open) placeDrawer(other, false);
      else anyOpen = true;
    });
    placeDrawer(id, open);
    document.getElementById('scrim').hidden = !anyOpen;
  }

  /** Open or close the menu drawer of narrow screens. */
  function setDrawer(open) {
    showDrawer('sidebar', open);
  }

  /** Open or close «Содержание». */
  function setToc(open) {
    showDrawer('toc-drawer', open);
  }

  function bindMenu() {
    var toggle = document.getElementById('nav-toggle');
    var wide = window.matchMedia('(min-width: 900px)');
    if (Boot.ui.navCollapsed) document.body.classList.add('nav-collapsed');
    toggle.addEventListener('click', function () {
      // A field still focused keeps the iPhone keyboard up; the menu opens now and does not wait for it to go.
      var field = document.activeElement;
      if (field && field.matches && field.matches('input, select, textarea') && field.blur) field.blur();
      if (wide.matches) {
        Boot.ui.navCollapsed = !document.body.classList.contains('nav-collapsed');
        document.body.classList.toggle('nav-collapsed', Boot.ui.navCollapsed);
        toggle.setAttribute('aria-expanded', String(!Boot.ui.navCollapsed));
        saveUi();
      } else {
        setDrawer(!document.body.classList.contains('nav-open'));
      }
    });
    document.getElementById('scrim').addEventListener('click', function () {
      setDrawer(false);
      setToc(false);
    });
    window.addEventListener('hashchange', function () {
      setDrawer(false);
      setToc(false);
    });
  }

  // ------------------------------------------------------------ «Обновить сайт»

  /**
   * «Обновить сайт» of the failure notice, the last resort: after a
   * confirmation, and only once the server has answered, drop the offline
   * cache and the service worker and reload, so every file comes from the
   * network again. Without the network it only says that the update needs
   * the internet: dropping the offline copy then would leave nothing to
   * start from. Plans and ticks stay in localStorage; the new code migrates
   * them on load.
   */
  function askRefresh() {
    if (navigator.onLine === false) {
      toast(NO_NETWORK);
      return;
    }
    confirmDialog('Обновить сайт? Файлы и рецепты загрузятся заново, планы и отметки сохранятся.', 'Обновить', 'Отмена', function () {
      latestVersion().then(function (version) {
        if (version) refreshSite();
        else toast(NO_NETWORK);
      });
    });
  }

  /** Drop every cache and the service worker and reload; only askRefresh calls it, once the server answered. */
  function refreshSite() {
    noteUpdate();
    var jobs = [];
    if (window.caches) {
      jobs.push(caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (key) { return caches.delete(key); }));
      }));
    }
    if (navigator.serviceWorker) {
      jobs.push(navigator.serviceWorker.getRegistrations().then(function (regs) {
        return Promise.all(regs.map(function (reg) { return reg.unregister(); }));
      }));
    }
    Promise.all(jobs).catch(function () { /* reload anyway */ }).then(reload);
  }

  /** Reload the page once, however many times it is asked. */
  function reload() {
    if (reloading) return;
    reloading = true;
    location.reload();
  }

  /**
   * Put the failure notice with its own «Обновить сайт» button into
   * `container`; `error` from loadChunk tells a newer release on the server
   * from a broken file.
   */
  function showLoadError(container, error) {
    container.removeAttribute('data-loading');
    container.innerHTML = '<div class="load-error" role="alert"><p>' + esc(error && error.newer ? NEWER_MESSAGE : MESSAGE) + '</p>' +
      '<p><button class="btn primary" type="button" data-act="refresh-site">Обновить сайт</button></p></div>';
    container.querySelector('[data-act="refresh-site"]').addEventListener('click', askRefresh);
  }

  function setStatus(state) {
    var el = document.getElementById('data-status');
    if (!el) return;
    el.textContent = STATUS_TEXT[state];
    el.classList.toggle('bad', state === 'broken' || state === 'newer');
  }

  // ------------------------------------------------------------ checked loading

  function hex(buffer) {
    return Array.prototype.map.call(new Uint8Array(buffer), function (b) {
      return (b < 16 ? '0' : '') + b.toString(16);
    }).join('');
  }

  /**
   * Run `job` once the page is idle — after the first paint, when nothing is
   * waiting for the main thread — or after BACKGROUND_DELAY where the browser
   * has no requestIdleCallback (Safari).
   */
  function inBackground(job) {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(function () {
        job();
      }, { timeout: 2 * BACKGROUND_DELAY });
    } else {
      setTimeout(job, BACKGROUND_DELAY);
    }
  }

  /** Resolve to whether `body` has the SHA-256 `sha256`; the browser hashes off the page's thread and answers with a promise. */
  function sameDigest(body, sha256) {
    return subtle.digest('SHA-256', body).then(function (digest) {
      return hex(digest) === sha256;
    });
  }

  /**
   * True when the service worker in control vouches for `got` as the file
   * `path` of this release, taken from its verified offline copy: only a
   * controlled page trusts the header, since sw.js strips it from anything it
   * did not verify itself, and never for a path a background check found broken.
   */
  function vouched(path, got) {
    var container = navigator.serviceWorker;
    return !!(container && container.controller) && got.verified === APP_VERSION && !distrusted[path];
  }

  /**
   * Resolve to whether `got` ({ body: ArrayBuffer, verified }) is the file
   * `path` of the manifest: its length, and its SHA-256 when crypto.subtle
   * exists. A file the service worker vouches for passes on its length; its
   * SHA-256 is checked again in the background (dataBroken on a mismatch).
   */
  function matches(path, got) {
    var want = manifest.files[path];
    var body = got.body;
    if (!want || body.byteLength !== want.bytes) return Promise.resolve(false);
    if (!subtle) return Promise.resolve(true);
    if (!vouched(path, got)) return sameDigest(body, want.sha256);
    inBackground(function () {
      sameDigest(body, want.sha256).then(function (ok) {
        if (!ok) dataBroken(path);
      }, function () { /* no verdict, nothing to report */ });
    });
    return Promise.resolve(true);
  }

  /**
   * A background check found the offline copy of `path` broken, after the
   * page had used it: the sidebar says so, the file is hashed before any
   * later use (which then ends with the failure notice), and what shows it
   * now is replaced by the failure notice — the page for data/recipes.js,
   * which everything uses, the parts filled from it for a page chunk (app.js
   * marks them with data-chunk). Nothing else on screen is interrupted.
   */
  function dataBroken(path) {
    distrusted[path] = true;
    setStatus('broken');
    var chunk = /^data\/pages\/(.+)\.json$/.exec(path);
    if (!chunk) {
      Boot.status = 'failed';
      renderUpdate();
      showLoadError(document.getElementById('main'));
      return;
    }
    delete chunks[chunk[1]];
    Array.prototype.forEach.call(document.querySelectorAll('[data-chunk="' + chunk[1] + '"]'), function (slot) {
      showLoadError(slot);
    });
  }

  /**
   * Fetch `url` and read its whole body: { body: ArrayBuffer, verified: the
   * VERIFIED_HEADER of the response or null }; rejects on an HTTP error and
   * when the server sends nothing for NETWORK_TIMEOUT — before the headers or
   * between two parts of the body — so a slow but living connection still
   * finishes and a dead one fails in seconds.
   */
  function fetchBody(url, init) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var options = {};
    Object.keys(init || {}).forEach(function (key) {
      options[key] = init[key];
    });
    if (controller) options.signal = controller.signal;
    return new Promise(function (resolve, reject) {
      var timer = null;
      var verified = null;
      function stalled() {
        clearTimeout(timer);
        timer = setTimeout(function () {
          if (controller) controller.abort();
          reject(new Error(url + ': no answer for ' + NETWORK_TIMEOUT + ' ms'));
        }, NETWORK_TIMEOUT);
      }
      stalled();
      fetch(url, options).then(function (response) {
        if (!response.ok) throw new Error(url + ': HTTP ' + response.status);
        verified = response.headers.get(VERIFIED_HEADER);
        stalled();
        var reader = response.body && response.body.getReader ? response.body.getReader() : null;
        if (!reader) return response.arrayBuffer();
        var parts = [];
        var size = 0;
        function pump() {
          return reader.read().then(function (step) {
            if (step.done) return;
            stalled();
            parts.push(step.value);
            size += step.value.byteLength;
            return pump();
          });
        }
        return pump().then(function () {
          var body = new Uint8Array(size);
          var at = 0;
          parts.forEach(function (part) {
            body.set(part, at);
            at += part.byteLength;
          });
          return body.buffer;
        });
      }).then(function (body) {
        clearTimeout(timer);
        resolve({ body: body, verified: verified });
      }, function (error) {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  /**
   * Fetch `path` with the site version in the query; `accept(got)` (see
   * fetchBody) resolves to the value to keep, or throws when the body is not
   * acceptable. One failure is retried with a cache-busting query past the
   * HTTP cache.
   */
  function fetchChecked(path, accept) {
    var url = path + '?v=' + encodeURIComponent(APP_VERSION);
    function attempt(target, init) {
      return fetchBody(target, init).then(accept);
    }
    return attempt(url).catch(function () {
      return attempt(url + '&r=' + Date.now(), { cache: 'reload' });
    });
  }

  function decode(body) {
    return new TextDecoder('utf-8').decode(body);
  }

  /** Fetch a data file listed in the manifest, check it once the manifest is in and return its text. */
  function fetchData(path) {
    return fetchChecked(path, function (got) {
      return manifestReady.then(function () {
        return matches(path, got);
      }).then(function (ok) {
        if (!ok) throw new Error(path + ' does not match the manifest');
        return decode(got.body);
      });
    });
  }

  function loadManifest() {
    return fetchChecked('data/manifest.json', function (got) {
      var parsed = JSON.parse(decode(got.body));
      if (parsed.version !== APP_VERSION) throw new Error('data/manifest.json is of version ' + parsed.version);
      return parsed;
    }).then(function (parsed) {
      manifest = parsed;
    });
  }

  /** Run the checked text of data/recipes.js; it must define window.COOKBOOK of this version. */
  function loadRecipes() {
    return fetchData('data/recipes.js').then(function (text) {
      var script = document.createElement('script');
      script.textContent = text + '\n//# sourceURL=data/recipes.js';
      document.head.appendChild(script);
      document.head.removeChild(script);
      var data = window.COOKBOOK;
      if (!data || !data.app || data.app.version !== APP_VERSION) throw new Error('data/recipes.js did not define this version');
    });
  }

  /**
   * Load the script `src`; it has arrived whole when it defined window[global]
   * (a cut file never runs), and it started well when it threw nothing while
   * running. A script that threw or did not arrive within SCRIPT_TIMEOUT is
   * not tried again: it would run twice, or still arrive later.
   */
  function loadScript(src, global) {
    function attempt(url) {
      return new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        var thrown = null;
        function onError(e) {
          if (String(e.filename || '').split('?')[0].slice(-src.length - 1) === '/' + src) thrown = e.error || new Error(e.message);
        }
        var timer = setTimeout(function () {
          done();
          reject(final(new Error(src + ': no answer for ' + SCRIPT_TIMEOUT + ' ms')));
        }, SCRIPT_TIMEOUT);
        function done() {
          clearTimeout(timer);
          window.removeEventListener('error', onError);
          script.onload = script.onerror = null;
        }
        window.addEventListener('error', onError);
        script.src = url;
        script.onload = function () {
          done();
          if (thrown) reject(final(new Error(src + ' failed while starting: ' + (thrown.message || thrown))));
          else if (window[global]) resolve();
          else reject(new Error(src + ' did not define ' + global));
        };
        script.onerror = function () {
          done();
          reject(new Error(src + ' did not load'));
        };
        document.body.appendChild(script);
      });
    }
    function final(error) {
      error.final = true;
      return error;
    }
    var url = src + '?v=' + encodeURIComponent(APP_VERSION);
    return attempt(url).catch(function (error) {
      if (error.final) throw error;
      return attempt(url + '&r=' + Date.now());
    });
  }

  /**
   * Resolve to the page chunk `name` ({ recipes: {id: page}, docs: {id: page} }),
   * checked against the manifest. A failure leaves the chunk unloaded, so the
   * next request tries again, and marks the data in the sidebar.
   */
  function loadChunk(name) {
    if (!chunks[name]) {
      chunks[name] = fetchData('data/pages/' + name + '.json').then(JSON.parse).catch(function (error) {
        delete chunks[name];
        return newerRelease().then(function (newer) {
          setStatus(newer ? 'newer' : 'broken');
          error.newer = newer;
          throw error;
        });
      });
    }
    return chunks[name];
  }

  // ------------------------------------------------------------ new release

  /*
   * A new release is offered only once it can be switched to without the
   * network. The browser installs the new sw.js in the background, and the
   * worker downloads and verifies every file into a cache of its own, then
   * waits (registration «updatefound», the new worker «installed» while this
   * page has a controller): only then does the banner offer «Обновить» /
   * «Позже». The page asks for that install: the browser is asked for a new
   * sw.js, and data/manifest.json on the server is read past every cache — in
   * the background after start-up and after the page is shown again (see
   * inBackground), and every CHECK_EVERY; a manifest of
   * another version asks the browser once more (fetchInBackground), and shows
   * nothing by itself. An install that fails shows nothing either; the next
   * check tries again. Nothing reloads on its own. «Обновить» opens the
   * update mode (applyUpdate): the waiting worker takes over and the page
   * reloads from its cache; a switch not done within UPDATE_TIMEOUT leaves
   * the working release as it was. A page without a service worker has no
   * background install: the manifest alone offers the release, and
   * «Обновить» reloads once the server answers.
   */
  var CHECK_EVERY = 30 * 60 * 1000;
  var CHECK_GAP = 60 * 1000; // a page shown again this soon after a check does not check again
  var UPDATE_TIMEOUT = 30000; // an update not in place by then is given up and the working release stays
  var UPDATE_NOTE = 'cookbook.update'; // sessionStorage: { from, to, failed } versions of the reload of an update or a rollback
  var UNKNOWN_RELEASE = 'unknown'; // a newer release whose version is not known yet
  var UPDATE_FAILED = {
    offline: 'Не удалось обновить: нет сети. Работает прежняя версия.',
    timeout: 'Не удалось обновить за 30 секунд. Работает прежняя версия.',
    missing: 'Новая версия пока не готова — попробуйте позже. Работает прежняя версия.',
  };
  var ROLLED_BACK = 'Новая версия не запустилась — работает прежняя версия.';

  var registration = null; // of sw.js, once registered
  var settleRegistration = null;
  // Resolves to the registration of sw.js, or to null without one, once watchForUpdates knows; app.js may ask before that.
  var registered = new Promise(function (resolve) {
    settleRegistration = resolve;
  });
  var serverVersion = null; // the version data/manifest.json had on the server at the last check
  var offered = null; // { version, worker } of the update the banner offers
  var dismissed = null; // { version, worker } of the update «Позже» or a failed update hid
  var updating = null; // { timer } of the update under way since «Обновить», else null
  var switching = false; // SKIP_WAITING was sent: the next controller change reloads
  var gaveUp = false; // an update failed: a worker that installs later is offered again, of the same version too
  var reloading = false;
  var lastCheck = 0;
  var updateScreen = null;

  /** Resolve to the version data/manifest.json has on the server now, or null when it does not answer within NETWORK_TIMEOUT. */
  function latestVersion() {
    // «latest» sends the request past the HTTP cache and past sw.js, which would answer with its own release.
    return fetchBody('data/manifest.json?latest=' + Date.now(), { cache: 'no-store' }).then(function (got) {
      return JSON.parse(decode(got.body));
    }).then(function (fresh) {
      serverVersion = fresh.version || null;
      return serverVersion;
    }, function () {
      return null;
    });
  }

  /**
   * Resolve to true when the server already has the manifest of another
   * release than this page. With a service worker that release is then
   * installed in the background and offered once it waits; without one the
   * manifest alone offers it.
   */
  function newerRelease() {
    return latestVersion().then(function (version) {
      if (!version || version === APP_VERSION) return false;
      registered.then(function (reg) {
        if (reg) fetchInBackground(reg);
        else offerUpdate({ version: version });
      });
      return true;
    });
  }

  /** Ask the browser for the new sw.js unless a worker is already installing; no UI, a failure waits for the next check. */
  function fetchInBackground(reg) {
    if (reg.installing) return;
    reg.update().catch(function () { /* the next check tries again */ });
  }

  /** The version the server had at the last check when it is not this page's, else null. */
  function newerServerVersion() {
    return serverVersion && serverVersion !== APP_VERSION ? serverVersion : null;
  }

  /** Ask the browser for a new sw.js and the server for its manifest; offline nothing is asked. */
  function checkForUpdate() {
    if (navigator.onLine === false) return;
    lastCheck = Date.now();
    if (registration) registration.update().catch(function () { /* the next check tries again */ });
    newerRelease();
  }

  function checkIfDue() {
    if (Date.now() - lastCheck >= CHECK_GAP) checkForUpdate();
  }

  /**
   * Offer the update `found`: { version } read from the manifest, { worker }
   * that waits, or both. What is already known of the offered update is kept,
   * so a worker found after the manifest still carries the version.
   */
  function offerUpdate(found) {
    offered = {
      version: found.version || (offered && offered.version) || null,
      worker: found.worker || (offered && offered.worker) || null,
    };
    renderUpdate();
  }

  /**
   * Whether «Позже» hid the offered update: the same version when both are
   * known, else the same waiting worker — so a worker of the version already
   * hidden stays hidden, and another version shows the banner again.
   */
  function isDismissed() {
    if (!offered || !dismissed) return false;
    if (offered.version && dismissed.version) return offered.version === dismissed.version;
    return !!offered.worker && offered.worker === dismissed.worker;
  }

  /**
   * app.js met plans or a link written by a newer release: check for it now.
   * With a service worker the banner waits until the release is installed;
   * without one it is offered at once.
   */
  function suggestUpdate() {
    registered.then(function (reg) {
      if (!reg) offerUpdate({ version: newerServerVersion() || (offered && offered.version) || UNKNOWN_RELEASE });
    });
    checkForUpdate();
  }

  /**
   * Show the banner while an update is offered and «Позже» has not hidden
   * it — but not offline, not over the failure notice (it has its own
   * button) and not once «Обновить» is under way.
   */
  function renderUpdate() {
    var banner = document.getElementById('update-banner');
    if (!banner) return;
    banner.hidden = !offered || isDismissed() || navigator.onLine === false || Boot.status === 'failed' || !!updating;
  }

  /**
   * «Обновить»: the update mode. A screen «Обновляем сайт…» covers the page
   * while the release the banner offers takes over: its worker has already
   * downloaded and verified every file into a cache of its own, so the
   * switch needs no network, and the page reloads once that worker controls
   * it. Without a service worker there is no offline copy to protect, and a
   * reload is the whole update once the server answers. Whatever stops it —
   * no answer from the server without a service worker, a waiting worker
   * that is gone, or UPDATE_TIMEOUT — ends the update mode with a toast, and
   * the page goes on with the release it has, offline copy included. The
   * user has already chosen to update, so nothing asks again; plans stay in
   * localStorage.
   */
  function applyUpdate() {
    if (updating) return;
    var run = {};
    updating = run;
    renderUpdate();
    showUpdateScreen();
    run.timer = setTimeout(function () {
      giveUp(run, 'timeout');
    }, UPDATE_TIMEOUT);
    registered.then(readyRelease).then(function (worker) {
      if (updating !== run) return;
      stepUpdate('Включаем новую версию…');
      noteUpdate();
      if (!worker || navigator.serviceWorker.controller === worker) {
        reload();
        return;
      }
      // From here the swap is local — the files are verified in the cache — so a late takeover still reloads.
      switching = true;
      worker.postMessage({ type: 'SKIP_WAITING' });
    }).catch(function (error) {
      giveUp(run, (error && error.reason) || 'offline');
    });
  }

  /**
   * Resolve to the worker of the offered release, installed and verified —
   * the waiting one, or the one already in control when another tab of the
   * site switched to it — or to null without a service worker once the
   * server answers; reject with { reason } (a key of UPDATE_FAILED) otherwise.
   */
  function readyRelease(reg) {
    if (!reg) {
      stepUpdate('Проверяем связь с сервером…');
      return reachServer().then(function () {
        return null;
      });
    }
    if (reg.waiting) return Promise.resolve(reg.waiting);
    var worker = offered && offered.worker;
    if (worker && worker === navigator.serviceWorker.controller) return Promise.resolve(worker);
    // The browser dropped the downloaded release; the next check installs it again.
    return Promise.reject(failure('missing'));
  }

  /** Resolve once the server answers within NETWORK_TIMEOUT, else reject with the reason «offline». */
  function reachServer() {
    return latestVersion().then(function (version) {
      if (!version) throw failure('offline');
    });
  }

  function failure(reason) {
    var error = new Error('update: ' + reason);
    error.reason = reason;
    return error;
  }

  /** End the update `run` without a reload: the page keeps its release, the toast says why. */
  function giveUp(run, reason) {
    if (updating !== run || reloading) return;
    clearTimeout(run.timer);
    updating = null;
    gaveUp = true;
    dismissed = offered;
    hideUpdateScreen();
    renderUpdate();
    toast(UPDATE_FAILED[reason] || UPDATE_FAILED.offline, null, true);
  }

  /** The screen of the update mode: it covers the page and offers nothing to press until the update ends. */
  function showUpdateScreen() {
    hideUpdateScreen();
    updateScreen = document.createElement('div');
    updateScreen.className = 'update-mode';
    updateScreen.innerHTML = '<div class="dialog" role="alertdialog" aria-modal="true" aria-busy="true" aria-labelledby="update-title" aria-describedby="update-step">' +
      '<p class="update-title" id="update-title">Обновляем сайт…</p>' +
      '<p class="update-step" id="update-step">Проверяем новую версию…</p>' +
      '<p class="update-note">Это займёт не больше 30 секунд. Планы и отметки сохранятся.</p></div>';
    document.body.appendChild(updateScreen);
  }

  function stepUpdate(text) {
    if (updateScreen) updateScreen.querySelector('.update-step').textContent = text;
  }

  function hideUpdateScreen() {
    if (updateScreen && updateScreen.parentNode) updateScreen.parentNode.removeChild(updateScreen);
    updateScreen = null;
  }

  /** Remember in this tab which update the reload is for, so the next page can say whether it arrived. */
  function noteUpdate() {
    writeNote({ from: APP_VERSION, to: offered && offered.version });
  }

  function writeNote(note) {
    try {
      sessionStorage.setItem(UPDATE_NOTE, JSON.stringify(note));
    } catch (e) {
      /* the toast after the reload is only a courtesy */
    }
  }

  /** The note noteUpdate left before the reload that opened this page, or null; it is read once. */
  function takeUpdateNote() {
    try {
      var note = JSON.parse(sessionStorage.getItem(UPDATE_NOTE));
      sessionStorage.removeItem(UPDATE_NOTE);
      return note && typeof note === 'object' ? note : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * After the reload of an update: «Сайт обновлён до версии …», or that the
   * new release has not arrived yet; after a rollback, that the new release
   * did not start and the previous one runs.
   */
  function reportUpdate(note) {
    if (!note) return;
    if (note.failed && note.failed !== APP_VERSION) toast(ROLLED_BACK, null, true);
    else if (note.from !== APP_VERSION) toast('Сайт обновлён до версии ' + versionLabel(APP_VERSION));
    else if (note.to) toast('Новая версия ещё не загрузилась — попробуйте обновить позже');
  }

  /**
   * Ask the service worker that controls the page; resolves to its reply, or
   * to null without a worker or a reply within NETWORK_TIMEOUT.
   */
  function askWorker(message) {
    var controller = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (!controller || typeof MessageChannel !== 'function') return Promise.resolve(null);
    return new Promise(function (resolve) {
      var channel = new MessageChannel();
      var timer = setTimeout(function () {
        resolve(null);
      }, NETWORK_TIMEOUT);
      channel.port1.onmessage = function (e) {
        clearTimeout(timer);
        resolve(e.data);
      };
      controller.postMessage(message, [channel.port2]);
    });
  }

  /**
   * Tell the worker this release started, so it drops the release kept for a
   * rollback; a release the worker rolled back from is not offered again.
   */
  function confirmStart() {
    askWorker({ type: 'BOOT_OK', version: APP_VERSION }).then(function (reply) {
      if (!reply || !reply.failed || reply.failed === APP_VERSION) return;
      if (!dismissed) dismissed = { version: reply.failed, worker: null };
      renderUpdate();
    });
  }

  /**
   * This release failed to start: when the worker still keeps the release
   * that ran before, it serves that one again and the page reloads into it
   * once (the note stops a second round). Otherwise the failure notice stays.
   */
  function rollBack(note) {
    if (note && note.failed === APP_VERSION) return;
    askWorker({ type: 'BOOT_FAILED', version: APP_VERSION }).then(function (reply) {
      if (!reply || !reply.rolledBack) return;
      writeNote({ from: APP_VERSION, failed: APP_VERSION });
      reload();
    });
  }

  /**
   * Register sw.js, offer the release a new worker has installed and
   * verified, and check for one now, on return and every CHECK_EVERY. Start-up
   * calls it in the background, and the check on return waits for the
   * background too, so a tap right after the app is opened is never queued
   * behind them.
   */
  function watchForUpdates() {
    var container = 'serviceWorker' in navigator && location.protocol !== 'file:' ? navigator.serviceWorker : null;
    if (container) {
      container.addEventListener('controllerchange', function () {
        // The first install also takes control of the page; only «Обновить» reloads.
        if (switching) reload();
      });
      container.register('sw.js').then(function (reg) {
        registration = reg;
        // A worker that already waits installed a release before this page opened.
        if (reg.waiting && container.controller) offerUpdate({ worker: reg.waiting, version: newerServerVersion() });
        reg.addEventListener('updatefound', function () {
          var fresh = reg.installing;
          if (!fresh) return;
          fresh.addEventListener('statechange', function () {
            // «redundant» is a failed install: nothing is shown. Without a controller this is the first install,
            // which activates at once, and there is nothing to offer either.
            if (fresh.state !== 'installed' || !container.controller) return;
            if (gaveUp) dismissed = null;
            offerUpdate({ worker: fresh, version: newerServerVersion() });
          });
        });
        return reg;
      }).catch(function () {
        return null; // offline support is optional
      }).then(settleRegistration);
    } else {
      settleRegistration(null);
    }
    checkForUpdate();
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') inBackground(checkIfDue);
    });
    setInterval(checkForUpdate, CHECK_EVERY);
    window.addEventListener('online', function () {
      renderUpdate();
      checkIfDue();
    });
    window.addEventListener('offline', renderUpdate);
  }

  // ------------------------------------------------------------ start

  /** «2026-12-14 · 2a4011» for the version «2026-12-14-2a4011». */
  function versionLabel(version) {
    var cut = version.lastIndexOf('-');
    return version.slice(0, cut) + ' · ' + version.slice(cut + 1);
  }

  function start() {
    bindMenu();
    var versionLine = document.getElementById('app-version');
    if (versionLine) versionLine.textContent = 'Версия ' + versionLabel(APP_VERSION);
    var note = takeUpdateNote();
    // The update this tab reloaded for has not arrived: do not offer the same one again at once.
    if (note && note.from === APP_VERSION && note.to) dismissed = { version: note.to, worker: null };
    // The release this tab rolled back from is not offered again at once either.
    if (note && note.failed && note.failed !== APP_VERSION) dismissed = { version: note.failed, worker: null };
    var banner = document.getElementById('update-banner');
    if (banner) {
      banner.addEventListener('click', function (e) {
        if (e.target.closest('[data-act="update-now"]')) applyUpdate();
        else if (e.target.closest('[data-act="update-later"]')) {
          dismissed = offered;
          renderUpdate();
        }
      });
    }
    // Until app.js takes over Escape, it closes the refresh question and the menu.
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || Boot.status === 'ready') return;
      closeDialog();
      setDrawer(false);
    });
    setStatus('checking');

    // The manifest and data/recipes.js are asked for together; the data is checked once the manifest is in.
    manifestReady = loadManifest();
    var steps = Promise.all([manifestReady, loadRecipes()]);
    SCRIPTS.forEach(function (pair) {
      steps = steps.then(function () {
        return loadScript(pair[0], pair[1]);
      });
    });
    steps.then(function () {
      setStatus(subtle ? 'sha256' : 'length');
      Boot.status = 'ready';
    }).catch(function (error) {
      if (window.console) console.error('Cookbook start-up failed:', error);
      Boot.status = 'failed';
      setStatus('broken');
      document.getElementById('topbar-title').textContent = 'Готовим дома';
      showLoadError(document.getElementById('main'));
    }).then(function () {
      renderUpdate();
      inBackground(watchForUpdates);
      if (Boot.status === 'ready') {
        reportUpdate(note);
        confirmStart();
      } else {
        rollBack(note);
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
