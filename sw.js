/*
 * Offline support. FILES, written by tools/build.py, holds the byte length
 * and SHA-256 of every file of this version, so nothing is cached or served
 * unchecked, and a verified cached copy is byte for byte the file the network
 * would give: precached files are answered from the cache at once and never
 * wait for the network, so a dead connection cannot hang the site. A path the
 * cache lacks goes to the network with NETWORK_TIMEOUT; a matching response
 * is cached, one that does not match (cut in transit, changed, or a file of a
 * newer release) is never cached and goes to the page, which checks it
 * against its own manifest (boot.js). A verified file carries VERIFIED_HEADER
 * with its release, so the page need not hash it again before using it.
 *
 * Releases live side by side, and the working one is never dropped before
 * its successor has proved itself:
 * 1. install downloads and verifies every file into STAGING; only when all
 *    of them matched are they copied into CACHE, and a failed install drops
 *    STAGING and leaves every other cache alone;
 * 2. a worker that installs while an older one controls open pages waits;
 *    «Обновить» of boot.js sends SKIP_WAITING and the page reloads once this
 *    worker controls it, otherwise it takes over once every page is closed;
 * 3. activate keeps the cache of the release that ran before (state.good in
 *    META) next to CACHE;
 * 4. a page of this release that started sends BOOT_OK: CACHE becomes the
 *    good one and the previous cache is dropped; a page that failed to start
 *    sends BOOT_FAILED, and the worker serves the previous cache from then on
 *    (rollback) until the next release replaces it.
 * Requests with «?latest=» are left to the network: boot.js asks the server
 * which release it has. All paths are relative to the service worker, so the
 * site works under a GitHub Pages sub-path. CACHE is written by build.py as
 * cookbook-<site version>, so any change of the site changes this file.
 */
var CACHE = 'cookbook-2026-12-15-69cfb7';
var FILES = {
  "./": {"bytes": 3390, "sha256": "8804f7b389d7c6373b24770706c8843711b265e3e2bca49bef9b9f857c43820b"},
  "app.js": {"bytes": 103971, "sha256": "86ad32aaba030a34066d66aa82031285e12ba803f54f0db51a0c18abf9d20bc5"},
  "boot.js": {"bytes": 41978, "sha256": "2053d5e0c85c0b380f47ed5f1fc27bd5bb892209b2028801883f8dde9be90928"},
  "data/manifest.json": {"bytes": 1132, "sha256": "aa738ae227d2cbb4f520668a710c0ac8656552ca81fff6b42be15222379b407f"},
  "data/pages/basics.json": {"bytes": 407478, "sha256": "9f63a14a631c2757906577f3c0c085af6875230f623ad6cd0102e7070148f5f3"},
  "data/pages/reserve-other.json": {"bytes": 150804, "sha256": "2cdf0af1709b7cd4258417790a51e6760e16006bb4f176c5f47b69d492c9e33c"},
  "data/pages/reserve.json": {"bytes": 287481, "sha256": "6e5bb65eba94544164bbe115a3cc2853e9472391433fa07f7b60e2d2a535149b"},
  "data/pages/week-1.json": {"bytes": 269566, "sha256": "8424dd0310fcf78d1a0cef89129e4a0ee0468ba2c8053ffc3164a396b57d260a"},
  "data/pages/week-2.json": {"bytes": 291150, "sha256": "fc999dcf0ba0263342c2b9053427fb0822c2fd22eded58a2cd48720b592f9190"},
  "data/pages/week-3.json": {"bytes": 333779, "sha256": "b63039b61900003501b971d1240676dc2fb66a9cb9c7added7b81c6194ade398"},
  "data/pages/week-4.json": {"bytes": 402881, "sha256": "5815d3ceb789fb8ebd3ec7c2708a9d2c7f632581a229e01a69f401b7abec2efe"},
  "data/recipes.js": {"bytes": 395796, "sha256": "982791ea690a44d5f7487165edbfd77989500c61cae10005f44780a0974971cb"},
  "icons/apple-touch-icon.png": {"bytes": 960, "sha256": "008b38ad10d325a7c7050658480fc3fb3314c00dfb75d8c7da357131efc0938f"},
  "icons/icon-192.png": {"bytes": 1054, "sha256": "faec388444026120c9c4d298ba00cfb60c3b7d0e637d22c78e307f4f6f9b571d"},
  "icons/icon-512.png": {"bytes": 3815, "sha256": "363a2fc947a938820a7832f3f6b7045eea9243927d4301a255430ea7676d4807"},
  "icons/icon.svg": {"bytes": 565, "sha256": "dd2a5818896d993e37933aebdef46bc3801f8ad2e65964e484001a3354c2ffc6"},
  "index.html": {"bytes": 3390, "sha256": "8804f7b389d7c6373b24770706c8843711b265e3e2bca49bef9b9f857c43820b"},
  "manifest.webmanifest": {"bytes": 607, "sha256": "c5821749b95c2251182ddc5a87faf3e480fc15860dac41f8172c06922f13cb99"},
  "planner-core.js": {"bytes": 24632, "sha256": "1374bc977b9bcafa7f05d7b93152c22fc8ad8c80232c384b6a0cb5b4ae7e7151"},
  "storage-core.js": {"bytes": 15814, "sha256": "0264507cd61daa2a6a452b1c2352fd1f8715e550ca8ffd5698558201e11461e8"},
  "styles.css": {"bytes": 21136, "sha256": "c60e19b68431f27b6a426bb1e58ce5d519caadf6f334d0ee0fa17031ef2a840c"}
};
var VERSION = CACHE.slice('cookbook-'.length);
var STAGING = CACHE + ':staging'; // files of this release while install verifies them
var META = 'cookbook-meta'; // holds STATE_KEY: { good: cache of the release that last started, failed: version that did not }
var STATE_KEY = 'state.json';
var BASE = new URL('./', self.location.href);
var INSTALL_PARALLEL = 4;
var NETWORK_TIMEOUT = 5000; // no byte from the server for this long counts as no network
var VERIFIED_HEADER = 'X-Cookbook-Verified'; // on a cached file of FILES: the release it was verified for (see rebuild)

/** The path of `url` relative to the worker ('./' for the site root), or null for another origin or folder. */
function relPath(url) {
  var u = new URL(url);
  if (u.origin !== BASE.origin || u.pathname.indexOf(BASE.pathname) !== 0) return null;
  return u.pathname.slice(BASE.pathname.length) || './';
}

/** Whether `name` is the complete cache of some release (not META, not a staging cache). */
function isRelease(name) {
  return name.indexOf('cookbook-') === 0 && name !== META && !/:staging$/.test(name);
}

function hex(buffer) {
  return Array.prototype.map.call(new Uint8Array(buffer), function (b) {
    return (b < 16 ? '0' : '') + b.toString(16);
  }).join('');
}

/**
 * Fetch `input` and read its whole body: { response, body }. Rejects when the
 * server sends nothing for NETWORK_TIMEOUT — before the headers or between
 * two parts of the body — so a slow but living connection still finishes.
 */
function fetchBody(input, init) {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var options = {};
  Object.keys(init || {}).forEach(function (key) {
    options[key] = init[key];
  });
  if (controller) options.signal = controller.signal;
  return new Promise(function (resolve, reject) {
    var timer = null;
    function stalled() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        if (controller) controller.abort();
        reject(new Error('sw: no answer for ' + NETWORK_TIMEOUT + ' ms'));
      }, NETWORK_TIMEOUT);
    }
    stalled();
    fetch(input, options).then(function (response) {
      stalled();
      var reader = response.body && response.body.getReader ? response.body.getReader() : null;
      if (!reader) {
        return response.arrayBuffer().then(function (body) {
          return { response: response, body: body };
        });
      }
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
        return { response: response, body: body.buffer };
      });
    }).then(function (got) {
      clearTimeout(timer);
      resolve(got);
    }, function (error) {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * Judge the `body` of `response` for the file `path`: { whole, verified }.
 * `whole` is false when the body is shorter or longer than Content-Length
 * (only comparable without Content-Encoding); `verified` is true when the
 * body matches the length and SHA-256 listed in FILES. A path FILES does not
 * list counts as verified once it is whole.
 */
function inspect(path, response, body) {
  var length = response.headers.get('Content-Length');
  var whole = length === null || !!response.headers.get('Content-Encoding') || +length === body.byteLength;
  var want = FILES[path];
  if (!want) return Promise.resolve({ whole: whole, verified: whole });
  if (!whole || body.byteLength !== want.bytes) return Promise.resolve({ whole: whole, verified: false });
  return crypto.subtle.digest('SHA-256', body).then(function (digest) {
    return { whole: whole, verified: hex(digest) === want.sha256 };
  });
}

/**
 * A fresh response with the body already read; the length and encoding
 * headers of the original no longer apply. VERIFIED_HEADER is never taken
 * from the network: it is set to `verified`, the release whose FILES the body
 * matched, and only then — boot.js uses such a file without hashing it.
 */
function rebuild(response, body, verified) {
  var headers = new Headers();
  response.headers.forEach(function (value, name) {
    if (name !== 'content-length' && name !== 'content-encoding' && name !== VERIFIED_HEADER.toLowerCase()) headers.set(name, value);
  });
  if (verified) headers.set(VERIFIED_HEADER, verified);
  return new Response(body, { status: response.status, statusText: response.statusText, headers: headers });
}

/** Fetch `path` past the HTTP cache and return it verified; one retry with a cache-busting query, then a rejection. */
function fetchVerified(path) {
  function attempt(url) {
    return fetchBody(url, { cache: 'reload' }).then(function (got) {
      if (!got.response.ok) return null;
      return inspect(path, got.response, got.body).then(function (judged) {
        return judged.verified ? rebuild(got.response, got.body, VERSION) : null;
      });
    });
  }
  return attempt(path).then(function (response) {
    return response || attempt(path + '?r=' + Date.now());
  }).then(function (response) {
    if (!response) throw new Error('sw: ' + path + ' does not match its checksum');
    return response;
  });
}

/** Run `job` over `items`, at most `parallel` at a time. */
function pool(items, parallel, job) {
  var next = 0;
  function worker() {
    if (next >= items.length) return Promise.resolve();
    var item = items[next++];
    return job(item).then(worker);
  }
  var workers = [];
  for (var i = 0; i < parallel; i++) workers.push(worker());
  return Promise.all(workers);
}

// ------------------------------------------------------------ state: which release is good

var stateRead = null; // promise of the state, read once per worker start

function readState() {
  if (!stateRead) {
    stateRead = caches.open(META).then(function (meta) {
      return meta.match(STATE_KEY);
    }).then(function (hit) {
      return hit ? hit.json() : {};
    }).catch(function () {
      return {};
    }).then(function (state) {
      return { good: state.good || null, failed: state.failed || null };
    });
  }
  return stateRead;
}

function writeState(state) {
  stateRead = Promise.resolve(state);
  return caches.open(META).then(function (meta) {
    return meta.put(STATE_KEY, new Response(JSON.stringify(state), { headers: { 'Content-Type': 'application/json' } }));
  });
}

/**
 * The cache to answer from: { cache, own }. `own` is false while this
 * release is rolled back, and the cache is then the good one of the
 * previous release.
 */
function servingCache() {
  return readState().then(function (state) {
    var rolledBack = state.failed === VERSION && state.good && state.good !== CACHE;
    return (rolledBack ? caches.has(state.good) : Promise.resolve(false)).then(function (kept) {
      return caches.open(kept ? state.good : CACHE).then(function (cache) {
        return { cache: cache, own: !kept };
      });
    });
  });
}

// ------------------------------------------------------------ install and activate

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(STAGING).then(function (staging) {
      return pool(Object.keys(FILES), INSTALL_PARALLEL, function (path) {
        return fetchVerified(path).then(function (response) {
          return staging.put(path, response);
        });
      }).then(function () {
        return caches.open(CACHE).then(function (cache) {
          return Promise.all(Object.keys(FILES).map(function (path) {
            return staging.match(path).then(function (response) {
              if (!response) throw new Error('sw: ' + path + ' left the staging cache');
              return cache.put(path, response);
            });
          }));
        });
      });
    }).then(function () {
      return caches.delete(STAGING);
    }, function (error) {
      // Nothing of a failed install may stay behind; the caches of other releases are not touched.
      return Promise.all([caches.delete(STAGING), caches.delete(CACHE)]).then(function () {
        throw error;
      });
    })
  );
});

/**
 * Keep CACHE and the cache of the release that ran before; drop every other
 * release and leftovers of interrupted installs. Without a recorded good
 * release (the worker before this one kept no state) the newest other
 * release cache is the one that ran.
 */
self.addEventListener('activate', function (event) {
  event.waitUntil(
    Promise.all([readState(), caches.keys()]).then(function (got) {
      var state = got[0];
      var keys = got[1];
      var others = keys.filter(function (key) {
        return isRelease(key) && key !== CACHE;
      }).sort();
      var good = state.good && keys.indexOf(state.good) !== -1 ? state.good : others[others.length - 1] || null;
      var drop = keys.filter(function (key) {
        return key !== CACHE && key !== META && key !== good;
      });
      return Promise.all(drop.map(function (key) {
        return caches.delete(key);
      })).then(function () {
        return writeState({ good: good, failed: null });
      });
    }).then(function () {
      return self.clients.claim();
    })
  );
});

// ------------------------------------------------------------ messages of the pages

/** BOOT_OK of a page of this release: CACHE is good and the previous release goes. Replies { failed }. */
function confirmBoot(version) {
  return readState().then(function (state) {
    if (version !== VERSION || (state.good === CACHE && !state.failed)) return { failed: state.failed };
    var previous = state.good && state.good !== CACHE ? state.good : null;
    return writeState({ good: CACHE, failed: null }).then(function () {
      return previous ? caches.delete(previous) : null;
    }).then(function () {
      return { failed: null };
    });
  });
}

/** BOOT_FAILED of a page of this release: serve the previous release when its cache is kept. Replies { rolledBack }. */
function rollBack(version) {
  return readState().then(function (state) {
    if (version !== VERSION || !state.good || state.good === CACHE) return { rolledBack: false };
    return caches.has(state.good).then(function (kept) {
      if (!kept) return { rolledBack: false };
      return writeState({ good: state.good, failed: VERSION }).then(function () {
        return { rolledBack: true };
      });
    });
  });
}

self.addEventListener('message', function (event) {
  var data = event.data || {};
  // «Обновить» in the banner of boot.js: this worker, installed and verified, takes over the open pages.
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  var job = data.type === 'BOOT_OK' ? confirmBoot(data.version) : data.type === 'BOOT_FAILED' ? rollBack(data.version) : null;
  if (!job) return;
  var port = event.ports && event.ports[0];
  job = job.catch(function () {
    return null;
  }).then(function (reply) {
    if (port) port.postMessage(reply);
  });
  if (event.waitUntil) event.waitUntil(job);
});

// ------------------------------------------------------------ requests

/**
 * Answer a request of the site: a precached file from the serving cache,
 * anything else, or a file the cache lacks, from the network within
 * NETWORK_TIMEOUT. While rolled back nothing of the network is cached: FILES
 * describes this release, not the one served.
 */
function answer(request, path) {
  // Precached files are stored without the query, so «?v=…» and «?r=…» find them.
  var key = FILES[path] ? path : request;
  return servingCache().then(function (serving) {
    var cache = serving.cache;
    var cachedFirst = FILES[path] || !serving.own ? cache.match(key, { ignoreSearch: true }) : Promise.resolve(null);
    return cachedFirst.then(function (cached) {
      if (cached) return cached;
      return fetchBody(request).then(function (got) {
        var fresh = rebuild(got.response, got.body);
        if (!got.response.ok || !serving.own) return fresh;
        return inspect(path, got.response, got.body).then(function (judged) {
          if (!judged.verified) return fresh;
          var checked = FILES[path] ? rebuild(got.response, got.body, VERSION) : fresh;
          return cache.put(key, checked.clone()).then(function () {
            return checked;
          });
        });
      }, function () {
        return cache.match(key, { ignoreSearch: true }).then(function (stale) {
          return stale || Response.error();
        });
      });
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  var path = relPath(request.url);
  if (request.method !== 'GET' || path === null) return;
  // boot.js asks which release the server has with «?latest=»: answering it from this release would hide a new one.
  if (new URL(request.url).searchParams.has('latest')) return;
  event.respondWith(answer(request, path));
});
