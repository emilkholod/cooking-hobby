/*
 * Offline support: the app files come from the network first and the cached
 * copy answers when the network fails. Nothing is cached or served
 * unchecked: FILES, written by tools/build.py, holds the byte length and
 * SHA-256 of every file of this version. A network response that matches is
 * cached and served; one that does not (cut in transit, changed, or already
 * a file of a newer release) is never cached, and the verified cached copy
 * answers in its place when there is one — otherwise the response goes to
 * the page, which checks it against its own manifest (boot.js). So a page
 * is served from one release as a whole.
 * A worker that installs while an older one controls open pages waits: the
 * pages keep their release and boot.js offers «Доступна новая версия сайта».
 * Its «Обновить» sends SKIP_WAITING, the waiting worker takes over and the
 * page reloads; otherwise the new worker takes over once every page of the
 * site is closed. The first install, with no older worker, activates at once.
 * All paths are relative to the service worker, so the site works under a
 * GitHub Pages sub-path.
 * CACHE is written by tools/build.py as cookbook-<site version>: any change
 * of the data or the app files changes this file, so the browser installs
 * the new worker and its activate step drops the caches of older versions.
 */
var CACHE = 'cookbook-2026-12-14-bbc333';
var FILES = {"./": {"bytes": 3411, "sha256": "299e9668572cd835fbdd7dc4199b94f56f3ec1037aa319e8081014820dfed409"}, "app.js": {"bytes": 76021, "sha256": "8ce212d32fe7d969699f71f4cb71771881ef4b85272fcceecd1ef7316a52e19f"}, "boot.js": {"bytes": 22588, "sha256": "844616858c3e39f2417208ce9e2d28961e7638cfad4cedecbd9b66151cbac001"}, "data/manifest.json": {"bytes": 990, "sha256": "5193857553f48d85b4ea8d48dccbf91fe7829e4a8f10b666b30eb0f1df463090"}, "data/pages/basics.json": {"bytes": 191231, "sha256": "c504b24edc49d3f6ab82ba1bfb9c6d2bce63992a82393c302e1dd0e465404d07"}, "data/pages/reserve.json": {"bytes": 418813, "sha256": "1bd0df526195fe7485300c8bb4baf2a573f7721f4644fe03145dcb224c2879bd"}, "data/pages/week-1.json": {"bytes": 269566, "sha256": "8424dd0310fcf78d1a0cef89129e4a0ee0468ba2c8053ffc3164a396b57d260a"}, "data/pages/week-2.json": {"bytes": 291150, "sha256": "fc999dcf0ba0263342c2b9053427fb0822c2fd22eded58a2cd48720b592f9190"}, "data/pages/week-3.json": {"bytes": 333779, "sha256": "b63039b61900003501b971d1240676dc2fb66a9cb9c7added7b81c6194ade398"}, "data/pages/week-4.json": {"bytes": 402881, "sha256": "5815d3ceb789fb8ebd3ec7c2708a9d2c7f632581a229e01a69f401b7abec2efe"}, "data/recipes.js": {"bytes": 305951, "sha256": "190ed1c59f355867e6ed80d476c5edd1ed5d5b6342fcb8d6cc8acf6ca73ab861"}, "icons/apple-touch-icon.png": {"bytes": 960, "sha256": "008b38ad10d325a7c7050658480fc3fb3314c00dfb75d8c7da357131efc0938f"}, "icons/icon-192.png": {"bytes": 1054, "sha256": "faec388444026120c9c4d298ba00cfb60c3b7d0e637d22c78e307f4f6f9b571d"}, "icons/icon-512.png": {"bytes": 3815, "sha256": "363a2fc947a938820a7832f3f6b7045eea9243927d4301a255430ea7676d4807"}, "icons/icon.svg": {"bytes": 565, "sha256": "dd2a5818896d993e37933aebdef46bc3801f8ad2e65964e484001a3354c2ffc6"}, "index.html": {"bytes": 3411, "sha256": "299e9668572cd835fbdd7dc4199b94f56f3ec1037aa319e8081014820dfed409"}, "manifest.webmanifest": {"bytes": 607, "sha256": "c5821749b95c2251182ddc5a87faf3e480fc15860dac41f8172c06922f13cb99"}, "planner-core.js": {"bytes": 24632, "sha256": "1374bc977b9bcafa7f05d7b93152c22fc8ad8c80232c384b6a0cb5b4ae7e7151"}, "storage-core.js": {"bytes": 15814, "sha256": "0264507cd61daa2a6a452b1c2352fd1f8715e550ca8ffd5698558201e11461e8"}, "styles.css": {"bytes": 16939, "sha256": "d269da829831098016652e64072396ac64b6e7e406403454fc56c27c2ac27dfa"}};
var BASE = new URL('./', self.location.href);
var INSTALL_PARALLEL = 4;

/** The path of `url` relative to the worker ('./' for the site root), or null for another origin or folder. */
function relPath(url) {
  var u = new URL(url);
  if (u.origin !== BASE.origin || u.pathname.indexOf(BASE.pathname) !== 0) return null;
  return u.pathname.slice(BASE.pathname.length) || './';
}

function hex(buffer) {
  return Array.prototype.map.call(new Uint8Array(buffer), function (b) {
    return (b < 16 ? '0' : '') + b.toString(16);
  }).join('');
}

/**
 * Read the body of `response` for the file `path`: { body, whole, verified }.
 * `whole` is false when the body is shorter or longer than Content-Length
 * (only comparable without Content-Encoding); `verified` is true when the
 * body matches the length and SHA-256 listed in FILES. A path FILES does not
 * list counts as verified once it is whole.
 */
function inspect(path, response) {
  return response.arrayBuffer().then(function (body) {
    var length = response.headers.get('Content-Length');
    var whole = length === null || !!response.headers.get('Content-Encoding') || +length === body.byteLength;
    var want = FILES[path];
    if (!want) return { body: body, whole: whole, verified: whole };
    if (!whole || body.byteLength !== want.bytes) return { body: body, whole: whole, verified: false };
    return crypto.subtle.digest('SHA-256', body).then(function (digest) {
      return { body: body, whole: whole, verified: hex(digest) === want.sha256 };
    });
  });
}

/** A fresh response with the body already read; the length and encoding headers of the original no longer apply. */
function rebuild(response, body) {
  var headers = new Headers();
  response.headers.forEach(function (value, name) {
    if (name !== 'content-length' && name !== 'content-encoding') headers.set(name, value);
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: headers });
}

/** Fetch `path` past the HTTP cache and return it verified; one retry with a cache-busting query, then a rejection. */
function fetchVerified(path) {
  function attempt(url) {
    return fetch(url, { cache: 'reload' }).then(function (response) {
      if (!response.ok) return null;
      return inspect(path, response).then(function (got) {
        return got.verified ? rebuild(response, got.body) : null;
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

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return pool(Object.keys(FILES), INSTALL_PARALLEL, function (path) {
        return fetchVerified(path).then(function (response) {
          return cache.put(path, response);
        });
      });
    }).catch(function (error) {
      // A half-filled cache must not outlive the failed install.
      return caches.delete(CACHE).then(function () {
        throw error;
      });
    })
  );
});

// «Обновить» in the banner of boot.js: this worker, installed and verified, takes over the open pages.
self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (key) {
        return key !== CACHE;
      }).map(function (key) {
        return caches.delete(key);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  var path = relPath(request.url);
  if (request.method !== 'GET' || path === null) return;
  // boot.js asks which release the server has with «?latest=»: answering it from this release would hide a new one.
  if (new URL(request.url).searchParams.has('latest')) return;
  // Precached files are stored without the query, so «?v=…» and «?r=…» find them.
  var key = FILES[path] ? path : request;
  event.respondWith(
    caches.open(CACHE).then(function (cache) {
      return fetch(request).then(function (response) {
        if (!response.ok) return response;
        return inspect(path, response).then(function (got) {
          var fresh = rebuild(response, got.body);
          if (got.verified) {
            return cache.put(key, fresh.clone()).then(function () {
              return fresh;
            });
          }
          return cache.match(key, { ignoreSearch: true }).then(function (cached) {
            return cached || fresh;
          });
        });
      }, function () {
        return cache.match(key, { ignoreSearch: true });
      });
    })
  );
});
