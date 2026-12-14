/*
 * Start-up of the site, the only script index.html names. It works without
 * the data, so the failure notice with its «Обновить сайт» button, the
 * update banner and the toasts work even when nothing else arrived.
 *
 * 1. data/manifest.json (requested with the version below, written by
 *    tools/build.py) lists the byte length and SHA-256 of every data file.
 * 2. data/recipes.js is fetched, checked against the manifest and run; then
 *    planner-core.js, storage-core.js and app.js are loaded in that order,
 *    each checked by the global it defines (app.js renders the site as soon
 *    as it runs).
 * 3. Page chunks (data/pages/<name>.json: the HTML of recipe pages, prep
 *    plans, «Основы», «Запасной план») are fetched on demand by loadChunk,
 *    checked the same way and parsed.
 * A file that fails its check is fetched once more past every cache; if it
 * fails again the page says «Данные сайта загрузились не полностью» with an
 * «Обновить сайт» button. SHA-256 needs crypto.subtle, which browsers give
 * only to secure pages (https, localhost); elsewhere the byte length alone
 * is checked and the sidebar says so.
 * The service worker (sw.js) is registered here once start-up has settled;
 * from then on boot.js watches for a new release and offers it in the
 * «Доступна новая версия сайта» banner (see «new release» below).
 */
(function () {
  'use strict';

  var APP_VERSION = '2026-12-14-599fe6';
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

  var manifest = null;
  var chunks = {}; // chunk name → promise of the parsed chunk
  var dialogState = null;
  var subtle = window.crypto && window.crypto.subtle;

  var Boot = {
    /** 'loading' until start-up settles, then 'ready' (app.js runs) or 'failed' (the message is shown). */
    status: 'loading',
    version: APP_VERSION,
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

  /** Show a short message; `link` ({ href, label }) adds a link after it and keeps the message up longer. */
  function toast(text, link) {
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
    }, link ? 6000 : 2600);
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

  // ------------------------------------------------------------ «Обновить сайт»

  /**
   * «Обновить сайт» of the failure notice: after a confirmation, drop the
   * offline cache and the service worker and reload, so every file comes
   * from the network again. Offline it only says that the update needs the
   * internet. Plans and ticks stay in localStorage; the new code migrates
   * them on load.
   */
  function askRefresh() {
    if (navigator.onLine === false) {
      toast('Для обновления нужен интернет — сейчас его нет');
      return;
    }
    confirmDialog('Обновить сайт? Файлы и рецепты загрузятся заново, планы и отметки сохранятся.', 'Обновить', 'Отмена', refreshSite);
  }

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

  /** Resolve to whether `body` (an ArrayBuffer) is the file `path` of the manifest: its length, and its SHA-256 when crypto.subtle exists. */
  function matches(path, body) {
    var want = manifest.files[path];
    if (!want || body.byteLength !== want.bytes) return Promise.resolve(false);
    if (!subtle) return Promise.resolve(true);
    return subtle.digest('SHA-256', body).then(function (digest) {
      return hex(digest) === want.sha256;
    });
  }

  /**
   * Fetch `path` with the site version in the query; `accept(body)` resolves
   * to the value to keep, or throws when the body is not acceptable. One
   * failure is retried with a cache-busting query past the HTTP cache.
   */
  function fetchChecked(path, accept) {
    var url = path + '?v=' + encodeURIComponent(APP_VERSION);
    function attempt(target, init) {
      return fetch(target, init).then(function (response) {
        if (!response.ok) throw new Error(path + ': HTTP ' + response.status);
        return response.arrayBuffer();
      }).then(accept);
    }
    return attempt(url).catch(function () {
      return attempt(url + '&r=' + Date.now(), { cache: 'reload' });
    });
  }

  function decode(body) {
    return new TextDecoder('utf-8').decode(body);
  }

  /** Fetch a data file listed in the manifest, check it and return its text. */
  function fetchData(path) {
    return fetchChecked(path, function (body) {
      return matches(path, body).then(function (ok) {
        if (!ok) throw new Error(path + ' does not match the manifest');
        return decode(body);
      });
    });
  }

  function loadManifest() {
    return fetchChecked('data/manifest.json', function (body) {
      var parsed = JSON.parse(decode(body));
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

  /** Load the script `src`; it has arrived whole when it defined window[global] (a cut file never runs). */
  function loadScript(src, global) {
    function attempt(url) {
      return new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        script.src = url;
        script.onload = function () {
          if (window[global]) resolve();
          else reject(new Error(src + ' did not define ' + global));
        };
        script.onerror = function () {
          reject(new Error(src + ' did not load'));
        };
        document.body.appendChild(script);
      });
    }
    var url = src + '?v=' + encodeURIComponent(APP_VERSION);
    return attempt(url).catch(function () {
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
   * A new release reaches a running page in two ways. The main one: the
   * browser installs the new sw.js, which verifies every file and then waits
   * (registration «updatefound», the new worker «installed» while this page
   * has a controller). The other: data/manifest.json on the server names
   * another version — asked on start, when the page is shown again and every
   * CHECK_EVERY, together with a request to the browser to look for a new
   * sw.js. Either way the banner offers «Обновить» / «Позже»; nothing reloads
   * on its own. «Обновить» asks the waiting worker to take over and reloads
   * once it controls the page; without a waiting worker refreshSite drops
   * the caches and reloads.
   */
  var CHECK_EVERY = 30 * 60 * 1000;
  var CHECK_GAP = 60 * 1000; // a page shown again this soon after a check does not check again
  var TAKEOVER_WAIT = 10000; // a waiting worker that has not taken over by then gives way to refreshSite
  var UPDATE_NOTE = 'cookbook.update'; // sessionStorage: { from, to } versions of the reload that applies an update
  var UNKNOWN_RELEASE = 'unknown'; // a newer release whose version is not known yet

  var registration = null; // of sw.js, once registered
  var serverVersion = null; // the version data/manifest.json had on the server at the last check
  var offered = null; // { version, worker } of the update the banner offers
  var dismissed = null; // { version, worker } of the update «Позже» hid
  var updating = false; // «Обновить» was pressed: the next controller change reloads
  var reloading = false;
  var lastCheck = 0;

  /** Resolve to the version data/manifest.json has on the server now, or null when it cannot be asked. */
  function latestVersion() {
    // «latest» sends the request past the HTTP cache and past sw.js, which would answer with its own release.
    return fetch('data/manifest.json?latest=' + Date.now(), { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('data/manifest.json: HTTP ' + response.status);
      return response.json();
    }).then(function (fresh) {
      serverVersion = fresh.version || null;
      return serverVersion;
    }, function () {
      return null;
    });
  }

  /** Resolve to true when the server already has the manifest of another release than this page, which is then offered. */
  function newerRelease() {
    return latestVersion().then(function (version) {
      if (!version || version === APP_VERSION) return false;
      offerUpdate({ version: version });
      return true;
    });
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
   * Offer an update because app.js met plans or a link written by a newer
   * release, and ask the server which release it has.
   */
  function suggestUpdate() {
    offerUpdate({ version: newerServerVersion() || (offered && offered.version) || UNKNOWN_RELEASE });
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
    banner.hidden = !offered || isDismissed() || navigator.onLine === false || Boot.status === 'failed' || updating;
  }

  /**
   * «Обновить»: the waiting worker (already verified) takes over and the page
   * reloads once it controls the page; without a waiting worker, or when it
   * does not take over in time, refreshSite. The user has already chosen to
   * update, so nothing asks again. Plans stay in localStorage.
   */
  function applyUpdate() {
    var waiting = registration && registration.waiting;
    updating = true;
    renderUpdate();
    if (!waiting) {
      refreshSite();
      return;
    }
    noteUpdate();
    waiting.postMessage({ type: 'SKIP_WAITING' });
    setTimeout(function () {
      if (!reloading) refreshSite();
    }, TAKEOVER_WAIT);
  }

  /** Remember in this tab which update the reload is for, so the next page can say whether it arrived. */
  function noteUpdate() {
    try {
      sessionStorage.setItem(UPDATE_NOTE, JSON.stringify({ from: APP_VERSION, to: offered && offered.version }));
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

  /** After the reload of an update: «Сайт обновлён до версии …», or that the new release has not arrived yet. */
  function reportUpdate(note) {
    if (!note) return;
    if (note.from !== APP_VERSION) toast('Сайт обновлён до версии ' + versionLabel(APP_VERSION));
    else if (note.to) toast('Новая версия ещё не загрузилась — попробуйте обновить позже');
  }

  /** Register sw.js, offer the release a new worker installs, and check for one on start, on return and every CHECK_EVERY. */
  function watchForUpdates() {
    var container = 'serviceWorker' in navigator && location.protocol !== 'file:' ? navigator.serviceWorker : null;
    if (container) {
      container.addEventListener('controllerchange', function () {
        // The first install also takes control of the page; only «Обновить» reloads.
        if (updating) reload();
      });
      container.register('sw.js').then(function (reg) {
        registration = reg;
        // A worker that already waits installed a release before this page opened.
        if (reg.waiting && container.controller) offerUpdate({ worker: reg.waiting, version: newerServerVersion() });
        reg.addEventListener('updatefound', function () {
          var fresh = reg.installing;
          if (!fresh) return;
          fresh.addEventListener('statechange', function () {
            // Without a controller this is the first install: it activates at once and there is nothing to offer.
            if (fresh.state === 'installed' && container.controller) offerUpdate({ worker: fresh, version: newerServerVersion() });
          });
        });
      }).catch(function () {
        /* offline support is optional */
      });
    }
    checkForUpdate();
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') checkIfDue();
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
    var versionLine = document.getElementById('app-version');
    if (versionLine) versionLine.textContent = 'Версия ' + versionLabel(APP_VERSION);
    var note = takeUpdateNote();
    // The update this tab reloaded for has not arrived: do not offer the same one again at once.
    if (note && note.from === APP_VERSION && note.to) dismissed = { version: note.to, worker: null };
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
    // Until app.js takes over Escape, it closes the refresh question.
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && Boot.status !== 'ready') closeDialog();
    });
    setStatus('checking');

    var steps = loadManifest().then(loadRecipes);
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
      reportUpdate(note);
      watchForUpdates();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
