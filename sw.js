/*
 * Offline support: the app files come from the network first and the cached
 * copy answers when the network fails. Nothing is cached or served
 * unchecked: FILES, written by tools/build.py, holds the byte length and
 * SHA-256 of every file of this version. A network response that matches is
 * cached and served; one that does not (cut in transit, changed, or already
 * a file of a newer release) is never cached, and the verified cached copy
 * answers in its place when there is one — otherwise the response goes to
 * the page, which checks it against its own manifest (boot.js). So a page
 * is served from one release as a whole: after a release the first open
 * still shows the cached version while the browser installs the new worker,
 * and the next open shows the new one.
 * All paths are relative to the service worker, so the site works under a
 * GitHub Pages sub-path.
 * CACHE is written by tools/build.py as cookbook-<site version>: any change
 * of the data or the app files changes this file, so the browser installs
 * the new worker and its activate step drops the caches of older versions.
 */
var CACHE = 'cookbook-2026-12-14-082049';
var FILES = {"./": {"bytes": 3161, "sha256": "0249727548e33382c5c1f2ef10099a3f860470a64a2ce3209f62a42cb320ae35"}, "app.js": {"bytes": 76001, "sha256": "2b841f1dac466e18c681f75b170e25223353d9fd3263fd07272b3e7eab178a50"}, "boot.js": {"bytes": 13559, "sha256": "e2c673094a83f73120111eb5d6804727efd31a7802da832942491b3f288b71fa"}, "data/manifest.json": {"bytes": 990, "sha256": "fc050bc2773fb6c7527bc2a42aae4013f56529824e7618c7fdb70eae330e39a9"}, "data/pages/basics.json": {"bytes": 166463, "sha256": "20706d76b432d9b5fd103e2db52d416fb00d9e4f7feb69b236f81427798d5e1e"}, "data/pages/reserve.json": {"bytes": 385916, "sha256": "165d1e286f2a36520af34c533cfccb80dcdc4127912fb69da22911feda376a63"}, "data/pages/week-1.json": {"bytes": 264187, "sha256": "681bc414590c2282450ccec0f55c93a45574008881b55de608695f62263368bd"}, "data/pages/week-2.json": {"bytes": 291150, "sha256": "fc999dcf0ba0263342c2b9053427fb0822c2fd22eded58a2cd48720b592f9190"}, "data/pages/week-3.json": {"bytes": 333779, "sha256": "b63039b61900003501b971d1240676dc2fb66a9cb9c7added7b81c6194ade398"}, "data/pages/week-4.json": {"bytes": 402881, "sha256": "5815d3ceb789fb8ebd3ec7c2708a9d2c7f632581a229e01a69f401b7abec2efe"}, "data/recipes.js": {"bytes": 302294, "sha256": "4bab7c0aeb9f92128ebe65aed45cec5ba62d3f9b14c3f5c134ba07f800400f67"}, "icons/apple-touch-icon.png": {"bytes": 1032, "sha256": "62731eb8ba501cb2fc8a0abde8cf3ac5115371152892a3643f40e789ee87abe2"}, "icons/icon-192.png": {"bytes": 1100, "sha256": "057a1c6a3b18bd8c44e02df20022ed5484764d663bc6bd35ed7f28df993d9246"}, "icons/icon-512.png": {"bytes": 3637, "sha256": "ac609b2be4a8a7b0c4ebff62c967dd96fa7239a65029dee7e5b00b0c0806c20c"}, "icons/icon.svg": {"bytes": 253, "sha256": "14f925910acdb8387a3ccb3faf00840e0ed08390ea53e9d2abaddddfdb404828"}, "index.html": {"bytes": 3161, "sha256": "0249727548e33382c5c1f2ef10099a3f860470a64a2ce3209f62a42cb320ae35"}, "manifest.webmanifest": {"bytes": 607, "sha256": "c5821749b95c2251182ddc5a87faf3e480fc15860dac41f8172c06922f13cb99"}, "planner-core.js": {"bytes": 24130, "sha256": "94c3356b1f073ac1a330a321939884d96657c8128ae48447bd16889f464caeda"}, "storage-core.js": {"bytes": 15814, "sha256": "0264507cd61daa2a6a452b1c2352fd1f8715e550ca8ffd5698558201e11461e8"}, "styles.css": {"bytes": 16100, "sha256": "7ce1b257c91223fdf6eda4a4c6299300205ab9b9fa75a540e31a566a250683ca"}};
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
    }).then(function () {
      return self.skipWaiting();
    })
  );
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
