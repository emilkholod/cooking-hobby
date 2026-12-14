/*
 * Start-up of the site, the only script index.html names. It works without
 * the data, so the «Обновить сайт» button, its question and the toasts work
 * even when nothing else arrived.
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
 * The service worker (sw.js) is registered here once start-up has settled.
 */
(function () {
  'use strict';

  var APP_VERSION = '2026-12-14-082049';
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
   * «Обновить сайт»: after a confirmation, drop the offline cache and the
   * service worker and reload, so every file comes from the network again.
   * Offline it only says that the update needs the internet. Plans and ticks
   * stay in localStorage; the new code migrates them on load.
   */
  function askRefresh() {
    if (navigator.onLine === false) {
      toast('Для обновления нужен интернет — сейчас его нет');
      return;
    }
    confirmDialog('Обновить сайт? Файлы и рецепты загрузятся заново, планы и отметки сохранятся.', 'Обновить', 'Отмена', refreshSite);
  }

  function refreshSite() {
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
    Promise.all(jobs).catch(function () { /* reload anyway */ }).then(function () {
      location.reload();
    });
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

  /** Resolve to true when the server already has the manifest of another release than this page. */
  function newerRelease() {
    return fetch('data/manifest.json?r=' + Date.now(), { cache: 'reload' }).then(function (response) {
      return response.json();
    }).then(function (fresh) {
      return fresh.version !== APP_VERSION;
    }, function () {
      return false;
    });
  }

  // ------------------------------------------------------------ start

  function start() {
    var refreshButton = document.getElementById('refresh-site');
    if (refreshButton) refreshButton.addEventListener('click', askRefresh);
    var versionLine = document.getElementById('app-version');
    var cut = APP_VERSION.lastIndexOf('-');
    if (versionLine) versionLine.textContent = 'Версия ' + APP_VERSION.slice(0, cut) + ' · ' + APP_VERSION.slice(cut + 1);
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
      if ('serviceWorker' in navigator && location.protocol !== 'file:') {
        navigator.serviceWorker.register('sw.js').catch(function () {
          /* offline support is optional */
        });
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
