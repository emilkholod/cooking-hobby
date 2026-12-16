/*
 * Cooking site UI: hash router, pages (my plans, one plan, planner, shopping
 * list, recipes, the shopping list of one recipe, weeks, basics),
 * the dish picker, the «Добавить в план» dialog of a recipe page and the
 * drawer.
 * boot.js loads this file last, once the data has passed its checks: the
 * metadata comes from data/recipes.js (window.COOKBOOK, built by
 * tools/build.py), the HTML of the recipe pages, prep plans and documents
 * from the page chunks (Boot.loadChunk); boot.js also owns the toasts, the
 * dialogs and the update banner. The planner arithmetic lives in
 * planner-core.js (window.PlannerCore), the storage format of the plans and
 * its migrations in storage-core.js (window.StorageCore).
 * The plan, planner and shopping list pages work on the open plan — the one
 * the user worked with last (store.current).
 */
// Tells boot.js that the file arrived whole: a file cut in transit never runs.
window.CookbookApp = true;

(function () {
  'use strict';

  var Boot = window.CookbookBoot;
  var DATA = window.COOKBOOK;
  var Core = window.PlannerCore;
  var Store = window.StorageCore;
  var byId = Core.index(DATA);
  var toast = Boot.toast;
  var closeDialog = Boot.closeDialog;
  var main = document.getElementById('main');
  var UI_KEY = 'cookbook.ui.v1';
  var MAX_SET_PORTIONS = 40;
  var MEAL_LABEL = { breakfast: 'Завтрак', lunch: 'Обед', dinner: 'Ужин', extra: 'Запас' };
  // Dish types from tools/dish_types.json, in chip order; a type describes the dish, not the meal.
  var TYPE_LABEL = {};
  DATA.dishTypes.forEach(function (t) {
    TYPE_LABEL[t.id] = t.label;
  });
  var REMAKE_BADGE = 'переделка — нужен вчерашний ужин';

  // ------------------------------------------------------------ storage

  function load(key, fallback) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function save(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      /* private mode or blocked storage: the page still works for this visit */
    }
  }

  var ui = Boot.ui; // shared with boot.js, which keeps navCollapsed in it: saving it whole keeps both

  /*
   * Plans live in the envelope of storage-core.js under Store.DATA_KEY:
   * { schema, app, savedAt, current: plan id | null, plans: [plan] }, each
   * plan a planner-core plan plus { id, name }. The ticks of the shopping
   * list are the plan's own `checks`. The first loadStore of a visit runs
   * Store.load: legacy keys and older schemas are backed up and migrated,
   * renamed recipe ids rewritten. When that load is locked (a migration
   * failed, or a newer site version saved the data) the plans live in memory
   * only and the stored value stays as it was.
   */
  var memoryStore = null; // the envelope of this visit; the only copy when storage is locked or unavailable
  var storeLocked = false;

  function newId() {
    return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function storeContext() {
    return {
      newId: newId,
      defaultName: Core.defaultName,
      appVersion: DATA.app.version,
      renames: DATA.renames,
      known: byId,
    };
  }

  function openStore() {
    var storage;
    try {
      storage = window.localStorage;
    } catch (e) {
      storage = null;
    }
    var result = storage ? Store.load(storage, storeContext()) : { envelope: Store.validate({}, storeContext()), status: 'ok', locked: true };
    memoryStore = result.envelope;
    storeLocked = result.locked;
    if (result.status === 'failed') toast('Не удалось обновить данные планов, сохранена копия');
    if (result.status === 'newer') {
      toast('Планы сохранены более новой версией сайта — обновите сайт');
      Boot.suggestUpdate();
    }
  }

  function loadStore() {
    if (!memoryStore) {
      openStore();
      return memoryStore;
    }
    if (storeLocked) return memoryStore;
    var stored = load(Store.DATA_KEY, null);
    if (!stored || stored.schema !== Store.SCHEMA_VERSION) {
      if (stored) openStore(); // another tab wrote a different schema: load it the full way
      return memoryStore;
    }
    memoryStore = Store.validate(stored, storeContext());
    return memoryStore;
  }

  function saveStore(store) {
    memoryStore = store;
    if (storeLocked) return;
    try {
      Store.writeEnvelope(window.localStorage, store, storeContext());
    } catch (e) {
      /* private mode or blocked storage: the page still works for this visit */
    }
  }

  function findPlan(store, id) {
    return store.plans.filter(function (p) {
      return p.id === id;
    })[0] || null;
  }

  /** The open plan: the one worked with last, else the first one, else null. */
  function activePlan(store) {
    store = store || loadStore();
    return findPlan(store, store.current) || store.plans[0] || null;
  }

  /** Store the plan (replacing the stored copy with the same id) and make it the open one. */
  function savePlan(plan) {
    var store = loadStore();
    var found = false;
    store.plans = store.plans.map(function (p) {
      if (p.id !== plan.id) return p;
      found = true;
      return plan;
    });
    if (!found) store.plans.push(plan);
    store.current = plan.id;
    saveStore(store);
  }

  /** «Новый год», «Новый год (2)»: a name no other plan has. */
  function uniqueName(store, name) {
    var taken = {};
    store.plans.forEach(function (p) {
      taken[p.name] = true;
    });
    if (!taken[name]) return name;
    for (var n = 2; ; n++) {
      if (!taken[name + ' (' + n + ')']) return name + ' (' + n + ')';
    }
  }

  /** Add a new plan under a fresh id and an unused name, and open it. */
  function addPlan(plan) {
    var store = loadStore();
    plan.id = newId();
    plan.name = uniqueName(store, String(plan.name || '').trim() || Core.defaultName(plan));
    plan.checks = plan.checks || {};
    savePlan(plan);
    return plan;
  }

  function setCurrent(id) {
    var store = loadStore();
    if (!findPlan(store, id)) return;
    store.current = id;
    saveStore(store);
  }

  // ------------------------------------------------------------ helpers

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function norm(text) {
    return String(text).toLowerCase().replace(/ё/g, 'е');
  }

  function copyText(text, done) {
    function fallback() {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try {
        ok = document.execCommand('copy');
      } catch (e) {
        ok = false;
      }
      document.body.removeChild(area);
      toast(ok ? done : 'Не удалось скопировать');
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast(done);
      }, fallback);
    } else {
      fallback();
    }
  }

  function share(payload, copyValue, done) {
    if (navigator.share) {
      navigator.share(payload).catch(function (err) {
        if (!err || err.name !== 'AbortError') copyText(copyValue, done);
      });
    } else {
      copyText(copyValue, done);
    }
  }

  function typeLabels(r) {
    return r.types.map(function (t) {
      return TYPE_LABEL[t];
    }).join(' / ');
  }

  /** «Горячее · ур. 2 · 40 мин»: the dish types, level and time. */
  function recipeSub(r) {
    var parts = [typeLabels(r)];
    if (r.level) parts.push('ур. ' + r.level);
    if (r.time) parts.push(r.time);
    return parts.join(' · ');
  }

  function weekOfDay(day) {
    if (day <= 6) return 1;
    if (day <= 13) return 2;
    if (day <= 20) return 3;
    return 4;
  }

  // Search text: title plus every product of the card (catalog and raw names).
  DATA.recipes.forEach(function (r) {
    var words = [r.title];
    r.ing.forEach(function (ing) {
      words.push(ing.c, ing.raw);
    });
    r._search = norm(words.join(' | '));
    r._title = norm(r.title);
  });

  function matches(r, query) {
    if (!query) return { ok: true };
    if (r._title.indexOf(query) >= 0) return { ok: true };
    if (r._search.indexOf(query) >= 0) {
      var hit = r.ing.filter(function (ing) {
        return norm(ing.c + ' ' + ing.raw).indexOf(query) >= 0;
      })[0];
      return { ok: true, via: hit ? hit.c : '' };
    }
    return { ok: false };
  }

  // Dish-type chips shared by «Все рецепты» and the dish pickers; the count of each is filled by setChipCounts.
  var TYPE_CHIPS = [['all', 'Все']].concat(DATA.dishTypes.map(function (t) {
    return [t.id, t.label];
  }));

  function chipsHtml(filter) {
    return '<div class="chips" role="group" aria-label="Тип блюда">' + TYPE_CHIPS.map(function (chip) {
      return '<button type="button" data-filter="' + chip[0] + '" class="' + (filter === chip[0] ? 'active' : '') + '" aria-pressed="' + (filter === chip[0]) + '">' +
        '<span class="chip-label">' + esc(chip[1]) + '</span><span class="chip-count"></span></button>';
    }).join('') + '</div>';
  }

  /** Write the number of cards each chip would show (`counts` by chip filter) next to its label. */
  function setChipCounts(container, counts) {
    Array.prototype.forEach.call(container.querySelectorAll('[data-filter]'), function (btn) {
      btn.querySelector('.chip-count').textContent = String(counts[btn.getAttribute('data-filter')] || 0);
    });
  }

  /** Make the chips inside `container` a single choice; onChange gets the chosen filter. */
  function bindChips(container, onChange) {
    var chips = container.querySelectorAll('[data-filter]');
    Array.prototype.forEach.call(chips, function (btn) {
      btn.addEventListener('click', function () {
        Array.prototype.forEach.call(chips, function (b) {
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        });
        onChange(btn.getAttribute('data-filter'));
      });
    });
  }

  /** A search field with the «×» that clears it; `attrs` go on the input. */
  function searchHtml(attrs) {
    return '<div class="search-field"><input type="search" ' + attrs + '>' +
      '<button type="button" class="search-clear" aria-label="Очистить поиск" hidden>×</button></div>';
  }

  /**
   * Show the «×» of a searchHtml field while it holds text. A tap on it
   * empties the field, fires its input event so its list filters again, and
   * leaves the focus (and the phone keyboard) in the field.
   */
  function bindSearchClear(input) {
    var clear = input.parentNode.querySelector('.search-clear');
    function sync() {
      clear.hidden = !input.value;
    }
    input.addEventListener('input', sync);
    clear.addEventListener('mousedown', function (e) {
      e.preventDefault(); // the field keeps the focus
    });
    clear.addEventListener('click', function () {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    });
    sync();
  }

  function letterOf(r) {
    return r.title.replace(/^[«"]/, '').charAt(0).toUpperCase();
  }

  /**
   * Recipes of the dish type `filter` ('all' for every type) that match the
   * search query, sorted by title and grouped by first letter:
   * { count, counts, groups: [ { title: letter, hits: [ {r, via} ] } ] }.
   * `via` names the product the query matched when it missed the title;
   * `counts` holds, per chip filter, how many of `recipes` match the query.
   */
  function findRecipes(recipes, filter, query) {
    var counts = { all: 0 };
    var found = [];
    recipes.forEach(function (r) {
      var hit = matches(r, query);
      if (!hit.ok) return;
      counts.all += 1;
      r.types.forEach(function (t) {
        counts[t] = (counts[t] || 0) + 1;
      });
      if (filter === 'all' || r.types.indexOf(filter) >= 0) found.push({ r: r, via: hit.via });
    });
    found.sort(function (a, b) {
      return a.r.title.replace(/^[«"]/, '').localeCompare(b.r.title.replace(/^[«"]/, ''), 'ru');
    });
    var groups = [];
    found.forEach(function (x) {
      var last = groups[groups.length - 1];
      if (!last || last.title !== letterOf(x.r)) groups.push(last = { title: letterOf(x.r), hits: [] });
      last.hits.push(x);
    });
    return { count: found.length, counts: counts, groups: groups };
  }

  // ------------------------------------------------------------ drawer

  // The menu button and the scrim are wired by boot.js, so they work before this file has arrived.
  var wide = window.matchMedia('(min-width: 900px)');
  var sidebar = document.getElementById('sidebar');
  var tocDrawer = document.getElementById('toc-drawer'); // «Содержание», see its section below
  var setDrawer = Boot.setDrawer;
  var setToc = Boot.setToc;

  /** Open or close drawer `panel`: the menu (sidebar) or «Содержание» (tocDrawer). */
  function showPanel(panel, open) {
    if (panel === tocDrawer) setToc(open);
    else setDrawer(open);
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (document.querySelector('.dialog-scrim')) closeDialog();
      else if (document.querySelector('.picker')) closePicker();
      else {
        setDrawer(false);
        setToc(false);
      }
    }
  });

  /*
   * Horizontal swipes on a touch screen. A swipe right that starts within
   * BACK_EDGE_PX of the left edge (past the safe area of a notch) goes back
   * to the previous page of the app; one that starts further right opens the
   * menu (narrow screens, where it is a drawer), and a swipe left closes it.
   * «Содержание», the other drawer, stands at the right edge, no swipe opens
   * it, and while it is open a touch anywhere can only close it: a swipe
   * right closes it — from the «back» strip too, which it claims then even
   * on the first page of a visit — and a swipe left does nothing; it goes
   * neither back nor to the menu, and the next touch is a gesture of its
   * own. A swipe left with both drawers closed does nothing: the site never
   * goes forward. Touches on fields, inside something that scrolls sideways, or
   * while the picker, a dialog or the update screen is up are left to the
   * page.
   *
   * iOS has edge swipes of its own, in a Safari tab and in the home-screen
   * app alike, and no manifest setting turns them off. The one from the left
   * edge goes back: it slides the whole page away over its snapshot of the
   * previous one — taken when that page was left, often with the menu still
   * open. The one from the right edge goes forward over a snapshot taken at
   * the site's history.back(), when the site's own «back» slide had already
   * uncovered the page under it, and WebKit may keep that stale picture on
   * screen for up to 3 s. A touch whose touchstart is cancelled starts
   * neither, so claimEdge claims a touch in the «back» strip while a page of
   * the site stands behind or «Содержание» is open, and a touch in the strip
   * of the same width along the right edge always (the site cannot tell whether a forward entry
   * exists): the site has no «forward» swipe, the system's included. That
   * also cancels the touch's click and its scroll, and a claimed touch that
   * ends where it started is clicked by hand (clickClaimed). A touch in the
   * right strip starts no gesture of the site but the closing of an open
   * drawer.
   *
   * The menu follows the finger: once a touch has moved LOCK_PX and mostly
   * sideways in the gesture's direction (`dir`), it is a drag — the sidebar
   * moves with the finger (one transform per animation frame, no transition)
   * and on release slides on to open or closed — «Содержание» is closed the
   * same way, mirrored: done past MENU_SHARE of its width
   * or after a fling (FLING_PX_MS), else back. A touch that moves mostly
   * vertically first is a scroll and stays one. With reduced motion nothing
   * follows the finger: a quick, mostly horizontal swipe (SWIPE_MIN_PX
   * within SWIPE_MAX_MS) opens or closes the menu at once, as does a swipe
   * whose moves never reached the page.
   *
   * The «back» swipe drags the page the way iOS does, over two layers. The
   * current page — .page-view: its top bar, menu column and content — follows
   * the finger, one transform on that one element, with a shadow on its left
   * edge; the closed drawer is hidden meanwhile by styles.css. Under it the
   * page one level down shows (openUnder): the copy of it the page stack
   * kept when it was left, scrolled as it was, starting PARALLAX of the
   * screen width to the left and reaching its place with the finger, under a
   * dim that fades out the same way (placePages). Released past BACK_SHARE of
   * the screen width or after a fling, the current page slides out at the
   * finger's speed and history.back() runs; the router renders the previous
   * page into .page-view, still off screen, and in the next frame land()
   * puts it in place at the copy's scroll position and drops the copy — one
   * frame, so the swap shows nothing. Released short, both layers slide back
   * and the copy goes. With no copy (a reload forgot the stack) the layer
   * under is an empty page. On the first page of a visit the page only gives
   * a little (RUBBER_PX) and returns, with nothing under it.
   *
   * Which gesture a touch is gets decided once, at touchstart, by where it
   * starts; a «back» touch never moves or opens the menu. One gesture goes
   * back at most once (goBack): not while an earlier history.back() waits for
   * its page, and not when a navigation came in while the finger was down —
   * the browser's own «back», say — since that one already went back.
   */
  var BACK_EDGE_PX = 20; // a swipe right starting this close to the left edge goes back, any other opens the menu
  var FORWARD_EDGE_PX = 20; // a touch starting this close to the right edge is kept from the system's swipe «forward»
  var SWIPE_MIN_PX = 60;
  var SWIPE_MAX_MS = 600;
  var LOCK_PX = 10;
  var FLING_PX_MS = 0.5; // 500 px/s in the gesture's direction finishes it whatever the distance
  var FLING_MIN_PX = 24; // …once the finger has moved this far, so a tap never counts
  var MENU_SHARE = 0.35;
  var BACK_SHARE = 0.3;
  var RUBBER_PX = 40; // the furthest the first page of a visit gives
  var PARALLAX = 0.3; // the page under a «back» drag starts this share of the screen width to the left
  var SETTLE_MIN_MS = 120; // a released page slides the rest of its way at the finger's speed, within these bounds…
  var SETTLE_MAX_MS = 320;
  var SETTLE_MIN_SPEED = 1; // …and no slower than 1000 px/s
  var SETTLE_EASING = 'cubic-bezier(0.25, 0.8, 0.25, 1)';
  var BACK_WAIT_MS = 1000; // a history.back() whose page has not come by then no longer blocks the next one
  var pageView = document.querySelector('.page-view'); // what the «back» swipe moves: the whole current page
  var under = null; // the layer under a «back» drag: { el, dim } (openUnder)
  var landing = false; // a «back» drag has gone back and waits for the router to render the page under it
  var pageTimer = 0; // the end of the page animation under way
  var navCount = 0; // navigations so far (routes and popstate): a gesture that saw one does not go back itself
  var backPending = false; // a swipe called history.back() and its page has not come yet
  var backTimer = 0;
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  /*
   * The current one-finger touch: where and when it started, the gesture it
   * can become (`mode`: 'menu' opens, 'close' closes, 'back' goes back),
   * the drawer it opens or closes (`panel`: the open one, else the menu),
   * the direction the finger moves in for it (`dir`: 1 right, -1 left),
   * whether it is a drag yet (`locked`), or a scroll (`dropped`), the latest
   * sideways move `dx`, recent positions for the release speed, the
   * pending animation frame and navCount when it began.
   */
  var swipe = null;
  var claimed = null; // the target and start of the current touch when claimEdge cancelled its touchstart
  var FIELDS = 'input, textarea, select, [contenteditable="true"]';

  /** True when a touch in `mode` can be dragged: the drags exist only with motion. */
  function draggable(mode) {
    return !!mode && !reduceMotion.matches;
  }

  /**
   * Open the layer under a «back» drag: the page stack's copy of the page
   * one level down in a box of the screen's size, scrolled as that page was
   * left, and the dim over it; an empty page when the stack has no copy.
   */
  function openUnder() {
    var el = document.createElement('div');
    el.className = 'page-under';
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('inert', '');
    var scroller = document.createElement('div');
    scroller.className = 'page-under-scroll';
    var dim = document.createElement('div');
    dim.className = 'page-under-dim';
    var kept = pageStack[navDepth - 1];
    if (kept) scroller.appendChild(kept.view);
    el.appendChild(scroller);
    el.appendChild(dim);
    document.body.appendChild(el);
    if (kept) scroller.scrollTop = kept.scrollY;
    under = { el: el, dim: dim, scrollY: kept ? kept.scrollY : 0 };
  }

  /**
   * Put the dragged page `x` px to the right and the layer under it (if
   * open) where that progress puts it: PARALLAX of the screen width to the
   * left at 0, in place once the page has gone, the dim fading out alike.
   * At once (`ms` 0, a drag) or as a transition of `ms`, after which `done`
   * runs.
   */
  function placePages(x, ms, done) {
    var w = window.innerWidth;
    var transition = ms ? 'transform ' + ms + 'ms ' + SETTLE_EASING : 'none';
    window.clearTimeout(pageTimer);
    document.body.classList.add('page-drag');
    pageView.style.transition = transition;
    pageView.style.transform = x ? 'translateX(' + x + 'px)' : '';
    if (under) {
      var rest = 1 - Math.min(1, Math.max(0, x / w));
      under.el.style.transition = transition;
      under.el.style.transform = 'translateX(' + Math.round(-PARALLAX * w * rest * 100) / 100 + 'px)';
      under.dim.style.transition = ms ? 'opacity ' + ms + 'ms ' + SETTLE_EASING : 'none';
      under.dim.style.opacity = String(Math.round(rest * 1000) / 1000);
    }
    if (done) pageTimer = window.setTimeout(done, ms + 30); // not transitionend: it never comes for a transform left unchanged
  }

  /** Duration of the slide over the `px` a released page has left, at the finger's `speed` (px/ms). */
  function settleMs(px, speed) {
    return Math.round(Math.min(SETTLE_MAX_MS, Math.max(SETTLE_MIN_MS, px / Math.max(Math.abs(speed), SETTLE_MIN_SPEED))));
  }

  /** The page where it belongs and the layer under it gone, with no animation pending. */
  function restPage() {
    window.clearTimeout(pageTimer);
    landing = false;
    pageView.style.transition = '';
    pageView.style.transform = '';
    if (under) under.el.parentNode.removeChild(under.el);
    under = null;
    document.body.classList.remove('page-drag');
  }

  /**
   * The router has rendered the page a «back» drag went to into the page
   * view, which still stands off screen over the copy of that page: in the
   * next frame — after the parts of it that wait for a loaded page chunk
   * have filled in — scroll it to where the copy shows it and put it in
   * place of the copy, so both change in one frame.
   */
  function land() {
    var scrollY = under ? under.scrollY : 0;
    landing = false;
    window.clearTimeout(pageTimer);
    window.requestAnimationFrame(function () {
      window.scrollTo(0, scrollY);
      restPage();
    });
  }

  /**
   * history.back() for the «back» gesture `s`, unless an earlier one still
   * waits for its page (backPending, released by the next route or popstate,
   * or after BACK_WAIT_MS) or a navigation came in since `s` began. Returns
   * whether it went back.
   */
  function goBack(s) {
    if (backPending || s.navCount !== navCount || navDepth <= 0) return false;
    backPending = true;
    window.clearTimeout(backTimer);
    backTimer = window.setTimeout(endBackWait, BACK_WAIT_MS);
    history.back();
    return true;
  }

  /** A navigation came, or the wait for one is over: the next «back» may go. */
  function endBackWait() {
    window.clearTimeout(backTimer);
    backPending = false;
  }

  /** Width of drawer `panel`, also when the page has not laid it out (a test page). */
  function drawerWidth(panel) {
    return panel.getBoundingClientRect().width || Math.min(window.innerWidth * 0.8, 300);
  }

  /** Put the dragged panel — a drawer, or the page for «back» — where the finger is now. */
  function paintDrag(s) {
    if (s.mode === 'back') {
      var dx = Math.max(0, s.dx);
      if (navDepth <= 0) {
        placePages(RUBBER_PX * dx / (dx + 3 * RUBBER_PX), 0);
        return;
      }
      if (!under) openUnder();
      placePages(Math.min(dx, window.innerWidth), 0);
      return;
    }
    var w = drawerWidth(s.panel);
    if (s.panel === tocDrawer) { // at the right edge: closing moves it right, off screen
      s.panel.style.transform = 'translateX(' + Math.max(0, Math.min(w, s.dx)) + 'px)';
      return;
    }
    var pos = Math.max(0, Math.min(w, (s.mode === 'close' ? w : 0) + s.dx));
    s.panel.style.transform = 'translateX(' + (pos - w) + 'px)';
  }

  /** Speed (px/ms, positive to the right) of the last 100 ms before the finger left at `x`, `t`. */
  function releaseSpeed(s, x, t) {
    var base = s.samples[s.samples.length - 1];
    for (var i = s.samples.length - 1; i >= 0 && t - s.samples[i].t <= 100; i--) base = s.samples[i];
    return (x - base.x) / Math.max(t - base.t, 16);
  }

  /*
   * Moves of a touch that may become a drag. The listener is not passive
   * because a horizontal drag has to stop the page from scrolling vertically
   * under the moving panel, and only a cancelable touchmove can; it is
   * attached at touchstart for such a touch only (not with reduced motion)
   * and removed as soon as the touch turns out to be a scroll or ends, and
   * it cancels nothing before the drag is recognised — vertical scrolling
   * stays the browser's.
   */
  function onDragMove(e) {
    var s = swipe;
    if (!s || e.touches.length !== 1) return;
    var x = e.touches[0].clientX;
    var dx = x - s.x;
    var dy = e.touches[0].clientY - s.y;
    if (!s.locked) {
      if (Math.abs(dx) < LOCK_PX && Math.abs(dy) < LOCK_PX) return;
      if (Math.abs(dx) <= 2 * Math.abs(dy) || (dx > 0) !== (s.dir > 0)) {
        s.dropped = true;
        stopDragMoves();
        return;
      }
      s.locked = true;
      if (s.mode !== 'back') document.body.classList.add(s.panel === tocDrawer ? 'toc-drag' : 'drawer-drag');
    }
    if (e.cancelable) e.preventDefault();
    s.dx = dx;
    s.samples.push({ x: x, t: e.timeStamp });
    if (s.samples.length > 12) s.samples.shift();
    if (!s.frame) {
      s.frame = window.requestAnimationFrame(function () {
        s.frame = 0;
        if (swipe === s) paintDrag(s);
      });
    }
  }

  function stopDragMoves() {
    document.removeEventListener('touchmove', onDragMove, { passive: false });
  }

  /** Release of a drag: the panel slides on to the end the finger was heading for, or back. */
  function finishDrag(s, dx, speed) {
    if (s.frame) window.cancelAnimationFrame(s.frame);
    var sign = s.dir;
    var span = s.mode === 'back' ? BACK_SHARE * window.innerWidth : MENU_SHARE * drawerWidth(s.panel);
    var done = Math.abs(speed) >= FLING_PX_MS ? sign * speed > 0 && sign * dx >= FLING_MIN_PX : sign * dx >= span;
    if (s.mode !== 'back') {
      showPanel(s.panel, s.mode === 'close' ? !done : done); // drops the inline position: the transition runs from there
    } else if (done && navDepth > 0 && !backPending && s.navCount === navCount) {
      var w = window.innerWidth;
      if (!under) openUnder();
      placePages(w, settleMs(w - Math.max(0, dx), speed), function () {
        landing = true;
        pageTimer = window.setTimeout(restPage, BACK_WAIT_MS); // no page came: show the current one again
        if (!goBack(s)) restPage(); // a navigation came while the page slid out: its page is on screen already
      });
    } else {
      placePages(0, settleMs(Math.max(0, dx), speed), restPage);
    }
  }

  /** The quick swipe of a touch that did not drag: reduced motion, or no moves reached the page. */
  function quickSwipe(s, dx, dy, ms) {
    if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) <= 2 * Math.abs(dy) || ms > SWIPE_MAX_MS) return;
    if (s.mode === 'close') {
      if (dx * s.dir > 0) showPanel(s.panel, false);
    } else if (s.mode === 'back') {
      if (dx > 0) goBack(s);
    } else if (dx > 0) {
      setDrawer(true);
    }
  }

  /** A safe-area inset in px (a notch in landscape), read from `prop` of styles.css (--safe-left, --safe-right); 0 without one. */
  function safeInset(prop) {
    var inset = parseFloat(window.getComputedStyle(document.documentElement).getPropertyValue(prop));
    return inset > 0 ? inset : 0;
  }

  /** True when a touch at `x` starts in the «back» strip along the left edge. */
  function inBackStrip(x) {
    return x < BACK_EDGE_PX + safeInset('--safe-left');
  }

  /** True when a touch at `x` starts in the strip along the right edge, where iOS would start its swipe «forward». */
  function inForwardStrip(x) {
    return x >= window.innerWidth - FORWARD_EDGE_PX - safeInset('--safe-right');
  }

  /** True when `el` or an ancestor can scroll sideways: a wide table, a row of chips. */
  function scrollsSideways(el) {
    for (; el && el.nodeType === 1 && el !== document.body; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1) {
        var overflow = window.getComputedStyle(el).overflowX;
        if (overflow === 'auto' || overflow === 'scroll') return true;
      }
    }
    return false;
  }

  /**
   * Forget the current touch; a drag still under way returns to where it
   * started — the page at once, with no slide: a «back» drag is abandoned
   * when the system took the touch over (touchcancel), and its own animation
   * must not run beside the system's.
   */
  function abandonSwipe() {
    var s = swipe;
    swipe = null;
    stopDragMoves();
    if (s && s.locked) {
      if (s.frame) window.cancelAnimationFrame(s.frame);
      if (s.mode === 'back') restPage();
      else showPanel(s.panel, s.mode === 'close');
    }
  }

  /**
   * Cancel the touchstart `e` of a touch in the «back» strip while a page of
   * the site stands behind or «Содержание» is open, so that iOS does not
   * start its own swipe «back» as well — a swipe right there only closes
   * «Содержание» — and of a touch in the right strip always, so that it
   * starts no swipe «forward». Touches on a field or in something that
   * scrolls sideways are left to the browser, as is a touch in the «back»
   * strip on the first page of a visit with «Содержание» closed, where the
   * system has no page of the site to go back to. Returns whether the touch
   * was claimed.
   */
  function claimEdge(e) {
    if (e.touches.length !== 1 || !e.cancelable) return false;
    var x = e.touches[0].clientX;
    var behind = navDepth > 0 || document.body.classList.contains('toc-open');
    if (!(inBackStrip(x) && behind) && !inForwardStrip(x)) return false;
    var target = e.target;
    if ((target.closest && target.closest(FIELDS)) || scrollsSideways(target)) return false;
    e.preventDefault();
    return true;
  }

  /** Click `target` of a claimed tap, which the cancelled touchstart kept from the browser: an icon inside a button clicks the button. */
  function clickClaimed(target) {
    var el = target;
    while (el && typeof el.click !== 'function') el = el.parentNode;
    if (el) el.click();
  }

  document.addEventListener('touchstart', function (e) {
    claimed = claimEdge(e) ? { target: e.target, x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    if (document.body.classList.contains('page-drag') && !(swipe && swipe.locked)) return; // the page is still sliding
    if (backPending) return; // the page a «back» went to has not come yet
    abandonSwipe();
    if (e.touches.length !== 1 || document.querySelector('.picker, .dialog-scrim, .update-mode')) return;
    var target = e.target;
    if (target.closest && target.closest(FIELDS)) return;
    if (scrollsSideways(target)) return;
    var x = e.touches[0].clientX;
    var open = document.body.classList.contains('nav-open') ? sidebar : document.body.classList.contains('toc-open') ? tocDrawer : null;
    var mode = open ? 'close' : inBackStrip(x) ? 'back' : wide.matches || inForwardStrip(x) ? null : 'menu';
    if (!mode) return;
    var dir = open === sidebar ? -1 : 1; // the menu closes to the left; «Содержание», at the right edge, to the right
    swipe = { x: x, y: e.touches[0].clientY, at: e.timeStamp, mode: mode, panel: open || sidebar, dir: dir, locked: false, dropped: false, dx: 0, samples: [{ x: x, t: e.timeStamp }], frame: 0, navCount: navCount };
    if (draggable(mode)) document.addEventListener('touchmove', onDragMove, { passive: false });
  }, { passive: false }); // claimEdge cancels it

  document.addEventListener('touchend', function (e) {
    var s = swipe;
    var tap = claimed;
    swipe = null;
    claimed = null;
    stopDragMoves();
    if (tap && e.changedTouches.length && Math.abs(e.changedTouches[0].clientX - tap.x) < LOCK_PX &&
        Math.abs(e.changedTouches[0].clientY - tap.y) < LOCK_PX) clickClaimed(tap.target);
    if (!s || s.dropped || !e.changedTouches.length) return;
    var x = e.changedTouches[0].clientX;
    if (s.locked) finishDrag(s, x - s.x, releaseSpeed(s, x, e.timeStamp));
    else quickSwipe(s, x - s.x, e.changedTouches[0].clientY - s.y, e.timeStamp - s.at);
  }, { passive: true });

  document.addEventListener('touchcancel', function () {
    claimed = null;
    abandonSwipe();
  }, { passive: true });

  // ------------------------------------------------------------ router

  /*
   * How many pages of the app stand behind the current one in the tab's
   * history: the swipe «back» does nothing on the first page of a visit. Each
   * history entry carries its depth in history.state, so «back», «forward»
   * and a reload read it back; an entry without one is a new page, one
   * deeper — unless the app replaced the previous entry (replaceHash).
   */
  var navDepth = -1;
  var replacing = false;

  function trackDepth() {
    var state = history.state;
    if (state && typeof state.depth === 'number') {
      navDepth = state.depth;
    } else {
      navDepth = replacing ? Math.max(navDepth, 0) : navDepth + 1;
      history.replaceState({ depth: navDepth }, '');
    }
    replacing = false;
  }

  /** Go to `hash` in place of the current history entry. */
  function replaceHash(hash) {
    replacing = true;
    location.replace(hash);
  }

  /*
   * The page stack under the «back» swipe: a still copy of each page of the
   * site behind the current one, by depth, with how far it was scrolled —
   * its .page-view as it looked when a new page took its place. The copy
   * keeps no ids and no field names, so it neither answers getElementById
   * nor joins a radio group of the live page. Only the last STACK_MAX levels
   * are kept; going back to a page drops the copies from its depth on, as
   * those pages are no longer behind it.
   */
  var STACK_MAX = 5;
  var pageStack = [];

  /** Keep a copy of the page on screen, about to be left for a deeper one, as the page of `depth`. */
  function keepPage(depth) {
    var view = pageView.cloneNode(true);
    view.removeAttribute('style'); // a navigation that came during a drag
    view.querySelector('.sidebar').removeAttribute('style');
    Array.prototype.forEach.call(view.querySelectorAll('[id], [name]'), function (el) {
      el.removeAttribute('id');
      el.removeAttribute('name');
    });
    pageStack[depth] = { view: view, scrollY: window.scrollY };
    pageStack.length = depth + 1;
    if (depth >= STACK_MAX) pageStack[depth - STACK_MAX] = undefined;
  }

  function route() {
    navCount += 1;
    endBackWait();
    var leftDepth = navDepth;
    trackDepth();
    if (navDepth > leftDepth && leftDepth >= 0) keepPage(leftDepth);
    else pageStack.length = Math.max(navDepth, 0);
    var hash = decodeURIComponent(location.hash.replace(/^#/, '')) || '/';
    var query = '';
    var q = hash.indexOf('?');
    if (q >= 0) {
      query = hash.slice(q + 1);
      hash = hash.slice(0, q);
    }
    var parts = hash.split('/').filter(Boolean);
    var page = parts[0] || '';
    var nav = 'plans';
    var title = 'Мои планы';
    var anchor = null;
    closePicker();
    setDrawer(false);
    setToc(false);
    tocKind = null;

    if (page === '' || page === 'plan') {
      title = renderPlan(parts[1]) || title;
    } else if (page === 'plans') {
      renderPlans();
    } else if (page === 'planner') {
      nav = 'planner';
      title = 'Планировщик';
      renderPlanner(query);
    } else if (page === 'shop') {
      title = 'Список покупок';
      renderShop();
    } else if (page === 'recipes') {
      nav = 'recipes';
      title = 'Все рецепты';
      renderRecipes();
    } else if (page === 'r' && !byId[parts[1]] && DATA.renames[parts[1]]) {
      replaceHash('#/r/' + DATA.renames[parts[1]] + (parts[2] === 'shop' ? '/shop' : '')); // a link to a renamed card
      return;
    } else if (page === 'r' && byId[parts[1]]) {
      var r = byId[parts[1]];
      nav = 'recipes';
      if (parts[2] === 'shop') {
        title = 'Список покупок';
        renderRecipeShop(r);
      } else {
        title = r.title;
        tocKind = 'doc';
        renderRecipe(r);
      }
    } else if (page === 'week' && DATA.weeks[parts[1]]) {
      nav = 'week' + parts[1];
      title = 'Неделя ' + parts[1];
      tocKind = parts[2] === 'prep' ? 'doc' : 'days';
      renderWeek(parts[1], parts[2] === 'prep');
    } else if (page === 'reserve') {
      replaceHash('#/recipes'); // bookmarks and history entries of an early release point here
      return;
    } else if (page === 'basics') {
      nav = 'basics';
      title = 'Основы';
      anchor = parts[1] || null;
      tocKind = 'doc';
      renderDoc('Основы', 'basics', true, anchor);
    } else {
      title = 'Не найдено';
      main.innerHTML = '<h1>Страница не найдена</h1><p><a href="#/">На главную</a></p>';
    }
    document.getElementById('topbar-title').textContent = title;
    document.title = page === '' ? 'Готовим дома' : title + ' — Готовим дома';
    Array.prototype.forEach.call(document.querySelectorAll('[data-nav]'), function (a) {
      a.classList.toggle('active', a.getAttribute('data-nav') === nav);
    });
    var target = anchor && document.getElementById(anchor);
    if (target) {
      target.scrollIntoView();
    } else if (!main.querySelector('.day.today')) {
      window.scrollTo(0, 0);
    }
    buildToc(); // a page that waits for its chunk has no headings yet: fillWhenLoaded builds it again
    if (landing) land();
  }

  window.addEventListener('hashchange', route);
  // A «back» that lands on an entry of the same address routes nothing, but it is a navigation all the same.
  window.addEventListener('popstate', function (e) {
    navCount += 1;
    endBackWait();
    if (e.hasUAVisualTransition) {
      // The system's own swipe went back and animated it (Safari 18+ tells): nothing of the site's may slide over it.
      abandonSwipe();
      restPage();
    }
  });

  // ------------------------------------------------------------ my plans

  /** «14–20 дек.» for a week, «чт, 31 дек.» for a set. */
  function planDates(plan) {
    if (Core.isSet(plan)) return Core.dayLabel(plan, 0);
    return 'с ' + Core.dayLabel(plan, 0) + ' по ' + Core.dayLabel(plan, 6);
  }

  function dishCount(plan) {
    var n = 0;
    if (Core.isSet(plan)) {
      n = plan.dishes.length;
    } else {
      plan.days.forEach(function (day) {
        Core.SLOTS.forEach(function (slot) {
          if (day[slot]) n += 1;
        });
      });
    }
    return n + ' ' + (n % 10 === 1 && n % 100 !== 11 ? 'блюдо' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'блюда' : 'блюд');
  }

  /** Plan switcher at the top of the plan, planner and shopping list pages. */
  function switcherHtml(plan) {
    var store = loadStore();
    var options = store.plans.map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === plan.id ? ' selected' : '') + '>' +
        esc(p.name) + ' · ' + esc(Core.KIND_LABEL[p.kind].toLowerCase()) + '</option>';
    });
    return '<div class="plan-switch no-print"><label class="field">План' +
      '<select id="plan-switch">' + options.join('') + '</select></label>' +
      '<a class="btn small" href="#/plans">Все планы</a></div>';
  }

  function bindSwitcher() {
    var select = document.getElementById('plan-switch');
    if (!select) return;
    select.addEventListener('change', function () {
      setCurrent(select.value);
      route();
    });
  }

  /** Form that creates a plan: name, kind (a set unless the user picks the week), cooking day / first day. */
  function createFormHtml(open) {
    var set = Core.emptySet(new Date());
    return '<form class="create-form" id="create-form"' + (open ? '' : ' hidden') + '>' +
      '<h2>Новый план</h2>' +
      '<div class="fields"><label class="field">Название<input type="text" name="name" maxlength="60" autocomplete="off" placeholder="' + esc(Core.defaultName(set)) + '"></label></div>' +
      '<fieldset class="kinds"><legend class="muted">Что планируем</legend>' +
      '<label class="kind"><input type="radio" name="kind" value="set" checked>' +
      '<span><span class="row-title">Набор блюд</span><span class="row-sub">праздник или выходные: блюда на один день, закупка накануне</span></span></label>' +
      '<label class="kind"><input type="radio" name="kind" value="week">' +
      '<span><span class="row-title">Неделя</span><span class="row-sub">семь дней: завтрак, обед и ужин, закупки по неделе</span></span></label>' +
      '</fieldset><div class="fields">' +
      '<label class="field"><span id="cf-date-label">День готовки</span><input type="date" name="date" value="' + esc(set.date) + '"></label>' +
      '</div><div class="btn-row"><button class="btn primary" type="submit">Создать план</button>' +
      (open ? '' : '<button class="btn" type="button" data-act="cancel-create">Отмена</button>') + '</div></form>';
  }

  /** Wire the create form; a created plan becomes the open one and the planner opens. */
  function bindCreateForm() {
    var form = document.getElementById('create-form');
    if (!form) return;
    function draft() {
      var kind = form.querySelector('input[name="kind"]:checked').value;
      var plan = kind === 'set' ? Core.emptySet(new Date()) : Core.emptyPlan(new Date());
      var date = form.elements.date.value;
      if (/^\d{4}-\d\d-\d\d$/.test(date)) {
        if (kind === 'set') plan.date = date;
        else plan.start = date;
      }
      return plan;
    }
    Array.prototype.forEach.call(form.querySelectorAll('input[name="kind"]'), function (radio) {
      radio.addEventListener('change', function () {
        var kind = form.querySelector('input[name="kind"]:checked').value;
        var fresh = kind === 'set' ? Core.emptySet(new Date()) : Core.emptyPlan(new Date());
        form.elements.date.value = kind === 'set' ? fresh.date : fresh.start;
        document.getElementById('cf-date-label').textContent = kind === 'set' ? 'День готовки' : 'Первый день недели';
        form.elements.name.placeholder = Core.defaultName(fresh);
      });
    });
    form.elements.date.addEventListener('change', function () {
      form.elements.name.placeholder = Core.defaultName(draft());
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var plan = draft();
      plan.name = form.elements.name.value;
      addPlan(plan);
      toast('План «' + plan.name + '» создан');
      if (location.hash === '#/planner') route();
      else location.hash = '#/planner';
    });
    var cancel = form.querySelector('[data-act="cancel-create"]');
    if (cancel) {
      cancel.addEventListener('click', function () {
        form.hidden = true;
      });
    }
  }

  function renderPlans() {
    var store = loadStore();
    var current = activePlan(store);
    var html = ['<h1>Мои планы</h1>'];
    html.push('<p class="muted">Неделя — семь дней по завтраку, обеду и ужину. Набор блюд — праздник или выходные: ' +
      'блюда на один день без расписания, одна закупка накануне. У каждого плана свой список покупок и свои отметки.</p>');
    if (!store.plans.length) {
      html.push('<div class="empty"><p>Планов пока нет.</p></div>');
    } else {
      html.push('<div class="btn-row"><button class="btn primary" type="button" data-act="new-plan">Создать</button></div>');
    }
    html.push(createFormHtml(!store.plans.length));
    if (store.plans.length) {
      html.push('<ul class="list plans">');
      store.plans.forEach(function (p) {
        var isCurrent = current && p.id === current.id;
        html.push('<li class="plan-item' + (isCurrent ? ' current' : '') + '">' +
          '<a class="row" href="#/plan/' + esc(p.id) + '"><span class="row-title">' + esc(p.name) +
          (isCurrent ? '<span class="badge">открыт</span>' : '') + '</span>' +
          '<span class="row-sub">' + esc(Core.KIND_LABEL[p.kind]) + ' · ' + esc(planDates(p)) + ' · ' + esc(dishCount(p)) + '</span></a>' +
          '<div class="plan-actions">' +
          '<button class="btn small" type="button" data-act="rename" data-id="' + esc(p.id) + '">Переименовать</button>' +
          '<button class="btn small" type="button" data-act="copy" data-id="' + esc(p.id) + '">Сделать копию</button>' +
          '<button class="btn small" type="button" data-act="delete" data-id="' + esc(p.id) + '">Удалить</button>' +
          '</div></li>');
      });
      html.push('</ul>');
    }
    main.innerHTML = html.join('');
    bindCreateForm();
    var newBtn = main.querySelector('[data-act="new-plan"]');
    if (newBtn) {
      newBtn.addEventListener('click', function () {
        var form = document.getElementById('create-form');
        form.hidden = false;
        form.elements.name.focus();
      });
    }
    Array.prototype.forEach.call(main.querySelectorAll('.plan-actions [data-id]'), function (btn) {
      btn.addEventListener('click', function () {
        planAction(btn.getAttribute('data-act'), btn.getAttribute('data-id'));
      });
    });
  }

  /** Rename, copy or delete a plan from the list; the open plan changes only when it is deleted. */
  function planAction(act, id) {
    var store = loadStore();
    var plan = findPlan(store, id);
    if (!plan) return;
    if (act === 'rename') {
      var name = window.prompt('Новое название плана', plan.name);
      name = name === null ? '' : name.trim();
      if (!name || name === plan.name) return;
      plan.name = name;
      saveStore(store);
    } else if (act === 'copy') {
      var copy = JSON.parse(JSON.stringify(plan));
      copy.id = newId();
      copy.name = uniqueName(store, plan.name + ' — копия');
      copy.checks = {};
      store.plans.splice(store.plans.indexOf(plan) + 1, 0, copy);
      saveStore(store);
      toast('Создана копия «' + copy.name + '» — без отметок покупок');
    } else if (act === 'delete') {
      if (!window.confirm('Удалить план «' + plan.name + '»? Его список покупок и отметки тоже удалятся.')) return;
      store.plans = store.plans.filter(function (p) {
        return p.id !== id;
      });
      if (store.current === id) store.current = store.plans.length ? store.plans[0].id : null;
      saveStore(store);
      toast('План «' + plan.name + '» удалён');
    }
    renderPlans();
  }

  // ------------------------------------------------------------ one plan

  function todayIndex(plan) {
    var today = new Date();
    today = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    return Math.round((today - Core.dayDate(plan, 0)) / 86400000);
  }

  /** Render the open plan (or the plan `id`, which then becomes the open one); returns its name. */
  function renderPlan(id) {
    if (id) setCurrent(id);
    var plan = activePlan();
    if (!plan) {
      renderPlans();
      return '';
    }
    var html = [switcherHtml(plan), '<h1>' + esc(plan.name) + '</h1>'];
    var set = Core.isSet(plan);
    html.push('<p class="muted">' + (set ? 'Набор блюд · готовим ' + esc(planDates(plan)) : 'Неделя ' + esc(planDates(plan))) + '</p>');
    if (Core.isEmpty(plan)) {
      html.push('<div class="empty"><p>В плане пока нет блюд.</p>' +
        '<p class="muted">' + (set ? 'Выберите блюда на праздник или выходные' : 'Выберите блюда на семь дней') +
        ' — сайт сложит список покупок и подскажет, что сделать с вечера.</p>' +
        '<p><a class="btn primary" href="#/planner">Выбрать блюда</a></p></div>');
      main.innerHTML = html.join('');
      bindSwitcher();
      return plan.name;
    }
    var result = Core.shopping(DATA, plan);
    var t = todayIndex(plan);
    html.push('<div class="btn-row"><a class="btn primary" href="#/shop">Список покупок</a><a class="btn" href="#/planner">Изменить план</a></div>');
    if (set) {
      html.push('<div class="note-box">Закупка: ' + esc(Core.dayLabel(plan, -1)) + ', накануне.</div>');
      html.push(setRemindersBlock(plan, result.reminders));
      html.push('<section class="day' + (t === 0 ? ' today' : '') + '" id="day-0">');
      html.push('<h3>' + esc(Core.dayLabel(plan, 0)) + (t === 0 ? ' · сегодня' : '') + '</h3>');
      result.resolved.forEach(function (s) {
        if (!s) return;
        html.push('<div class="meal"><span class="meal-label">' + (s.missing ? '—' : s.portions + ' порц.') + '</span><span>' + slotText(s, true) +
          (s.warn ? '<span class="meal-sub warn">' + esc(s.warn) + '</span>' : '') + '</span></div>');
      });
      html.push('</section>');
    } else {
      html.push(remindersBlock(plan, result.reminders, t));
      result.resolved.forEach(function (row, i) {
        html.push('<section class="day' + (i === t ? ' today' : '') + '" id="day-' + i + '">');
        html.push('<h3>' + esc(Core.dayLabel(plan, i)) + (i === t ? ' · сегодня' : '') + '</h3>');
        Core.SLOTS.forEach(function (slot) {
          html.push('<div class="meal"><span class="meal-label">' + Core.SLOT_LABEL[slot] + '</span><span>' + slotText(row[slot], true) + '</span></div>');
        });
        html.push('</section>');
      });
    }
    main.innerHTML = html.join('');
    bindSwitcher();
    var today = !set && document.getElementById('day-' + t);
    if (today) today.scrollIntoView({ block: 'center' });
    return plan.name;
  }

  /** Every reminder of a set: they all fall on the evening before or the cooking morning. */
  function setRemindersBlock(plan, reminders) {
    if (!reminders.length) return '';
    var html = ['<div class="note-box"><strong>Что сделать заранее</strong><ul class="reminders">'];
    reminders.forEach(function (r) {
      html.push('<li><strong>' + esc(reminderWhen(plan, r)) + ':</strong> ' + esc(r.text) + '</li>');
    });
    html.push('</ul></div>');
    return html.join('');
  }

  var MISSING_TITLE = 'Блюдо удалено из сборника';
  var MISSING_SUB = 'его нет в этой версии сборника и в списке покупок — выберите другое';

  function slotText(s, linked) {
    if (!s) return '<span class="muted">—</span>';
    if (s.missing) return '<span class="missing">' + MISSING_TITLE + '</span>';
    if (s.left) {
      var src = s.source;
      var text = 'Разогреть запас' + (src ? ': ' + esc(src.title) : '');
      return linked && src ? '<a href="#/r/' + src.id + '">' + text + '</a>' : text;
    }
    var title = esc(s.recipe.title);
    return linked ? '<a href="#/r/' + s.recipe.id + '">' + title + '</a>' : title;
  }

  function reminderWhen(plan, r) {
    var before = Core.isSet(plan) ? 'накануне, ' : 'накануне недели, ';
    var label = r.day < 0 ? before + Core.dayLabel(plan, r.day) : Core.dayLabel(plan, r.day);
    return label + (r.when === 'morning' ? ', утром' : ', вечером');
  }

  function remindersBlock(plan, reminders, t) {
    var today = reminders.filter(function (r) {
      return r.day === t;
    });
    var tomorrow = reminders.filter(function (r) {
      return r.day === t + 1;
    });
    if (!today.length && !tomorrow.length) {
      if (t < -1) return '<div class="note-box">Неделя начнётся ' + esc(Core.dayLabel(plan, 0)) + '.</div>';
      return '';
    }
    var html = ['<div class="note-box"><strong>Напоминания</strong><ul class="reminders">'];
    today.forEach(function (r) {
      html.push('<li>Сегодня ' + (r.when === 'morning' ? 'утром' : 'вечером') + ': ' + esc(r.text) + '</li>');
    });
    tomorrow.forEach(function (r) {
      html.push('<li>Завтра ' + (r.when === 'morning' ? 'утром' : 'вечером') + ': ' + esc(r.text) + '</li>');
    });
    html.push('</ul></div>');
    return html.join('');
  }

  // ------------------------------------------------------------ planner

  /**
   * A plan from a shared link is added as a new plan after a confirmation;
   * existing plans stay as they are. A link of an older schema goes through
   * the same migrations as the stored plans.
   */
  function importShared(code) {
    var link = Store.readLink(code);
    if (link.schema > Store.SCHEMA_VERSION) {
      toast('Ссылку сделала более новая версия сайта — обновите сайт');
      Boot.suggestUpdate();
      return;
    }
    var incoming = Store.importPlan(Core.decode(DATA, link.body), link.schema, storeContext());
    if (!incoming) {
      toast('Ссылка на план не читается');
      return;
    }
    var name = String(incoming.name || '').trim() || Core.defaultName(incoming);
    var what = Core.KIND_LABEL[incoming.kind].toLowerCase() + ', ' + planDates(incoming);
    if (!window.confirm('Добавить план «' + name + '» (' + what + ') из ссылки? Ваши планы останутся как есть.')) return;
    incoming.name = name;
    incoming.checks = {};
    var added = addPlan(incoming);
    toast('План «' + added.name + '» добавлен');
  }

  function shareUrl(plan) {
    return location.href.split('#')[0] + '#/planner?p=' + encodeURIComponent(Store.linkCode(Core.encode(DATA, plan)));
  }

  function renderPlanner(query) {
    var shared = /(?:^|&)p=([^&]+)/.exec(query || '');
    if (shared) {
      importShared(shared[1]);
      replaceHash('#/planner');
      return;
    }
    var plan = activePlan();
    if (!plan) {
      main.innerHTML = '<h1>Планировщик</h1><div class="empty"><p>Плана пока нет.</p>' +
        '<p class="muted">Создайте набор блюд или неделю — планировщик откроет план.</p></div>' + createFormHtml(true);
      bindCreateForm();
      return;
    }
    if (Core.isSet(plan)) {
      renderSetPlanner(plan);
      return;
    }
    var resolved = Core.resolve(DATA, plan);
    var html = [switcherHtml(plan), '<h1>Планировщик</h1>'];
    html.push('<p class="muted">«' + esc(plan.name) + '»: выберите блюда на семь дней. Обед пустой, пока его не выберете: если вчера был ужин с запасом, его переделка стоит в списке первой.</p>');
    html.push('<div class="fields">');
    html.push('<label class="field">Первый день недели<input type="date" id="pl-start" value="' + esc(plan.start) + '"></label>');
    html.push('<label class="field">Основная закупка<select id="pl-main">' +
      '<option value="before"' + (plan.mainShop !== 'first' ? ' selected' : '') + '>накануне — ' + esc(Core.dayLabel(plan, -1)) + '</option>' +
      '<option value="first"' + (plan.mainShop === 'first' ? ' selected' : '') + '>в первый день — ' + esc(Core.dayLabel(plan, 0)) + '</option>' +
      '</select></label>');
    var midOptions = ['<option value="none"' + (plan.midDow === null ? ' selected' : '') + '>не нужна — одна закупка</option>'];
    for (var i = 1; i < 7; i++) {
      var dow = Core.dayDate(plan, i).getDay();
      midOptions.push('<option value="' + dow + '"' + (plan.midDow === dow ? ' selected' : '') + '>' + esc(Core.dayLabel(plan, i)) + '</option>');
    }
    html.push('<label class="field">Закупка в середине недели<select id="pl-mid">' + midOptions.join('') + '</select></label>');
    html.push('</div>');
    html.push('<div class="btn-row"><label class="field" style="flex:1 1 220px">Заполнить по меню<select id="pl-template">' +
      '<option value="">выберите неделю…</option><option value="1">Неделя 1 (дни 0–6)</option><option value="2">Неделя 2 (дни 7–13)</option>' +
      '<option value="3">Неделя 3 (дни 14–20)</option><option value="4">Неделя 4 (дни 21–27)</option></select></label></div>');

    resolved.forEach(function (row, d) {
      html.push('<section class="day"><h3>' + esc(Core.dayLabel(plan, d)) + '</h3>');
      Core.SLOTS.forEach(function (slot) {
        html.push(slotEditor(plan, row[slot], d, slot));
      });
      html.push('</section>');
    });
    html.push('<div class="btn-row"><a class="btn primary" href="#/shop">Список покупок</a>' +
      '<button class="btn" type="button" data-act="share-plan">Поделиться планом</button>' +
      '<button class="btn" type="button" data-act="clear">Очистить неделю</button></div>');
    main.innerHTML = html.join('');
    bindSwitcher();
    var update = updatePlan;

    document.getElementById('pl-start').addEventListener('change', function (e) {
      if (!/^\d{4}-\d\d-\d\d$/.test(e.target.value)) return;
      update(function (p) {
        renameWithDate(p, function () {
          p.start = e.target.value;
        });
      });
    });
    document.getElementById('pl-main').addEventListener('change', function (e) {
      update(function (p) {
        p.mainShop = e.target.value;
      });
    });
    document.getElementById('pl-mid').addEventListener('change', function (e) {
      update(function (p) {
        p.midDow = e.target.value === 'none' ? null : +e.target.value;
      });
    });
    document.getElementById('pl-template').addEventListener('change', function (e) {
      var week = +e.target.value;
      if (!week) return;
      var p = activePlan();
      if (!Core.isEmpty(p) && !window.confirm('Заменить блюда недели меню ' + week + '-й недели?')) {
        e.target.value = '';
        return;
      }
      update(function (plan2) {
        Core.template(DATA, plan2, week);
      });
    });
    main.querySelector('[data-act="share-plan"]').addEventListener('click', function () {
      var p = activePlan();
      var url = shareUrl(p);
      share({ title: 'План «' + p.name + '»', url: url }, url, 'Ссылка на план скопирована');
    });
    main.querySelector('[data-act="clear"]').addEventListener('click', function () {
      if (!window.confirm('Убрать все блюда из плана?')) return;
      update(function (p) {
        p.days = Core.emptyPlan().days;
        p.checks = {};
      });
    });
    Array.prototype.forEach.call(main.querySelectorAll('[data-slot]'), function (el) {
      var d = +el.getAttribute('data-day');
      var slot = el.getAttribute('data-slot');
      var act = el.getAttribute('data-act');
      el.addEventListener('click', function () {
        if (act === 'pick') {
          openPicker(d, slot, function (value) {
            update(function (p) {
              p.days[d][slot] = value;
            });
          });
        } else if (act === 'remove') {
          update(function (p) {
            p.days[d][slot] = null;
          });
        } else if (act === 'set2') {
          update(function (p) {
            if (p.days[d][slot]) p.days[d][slot].p = 2;
          });
        } else if (act === 'plus' || act === 'minus' || act === 'auto') {
          var shown = +el.getAttribute('data-portions');
          update(function (p) {
            var value = p.days[d][slot];
            if (!value) return;
            if (act === 'auto') delete value.p;
            else value.p = Math.max(1, Math.min(16, shown + (act === 'plus' ? 1 : -1)));
          });
        }
      });
    });
  }

  /** Apply mutate to the open plan, store it and redraw the planner at the same scroll position. */
  function updatePlan(mutate) {
    var p = activePlan();
    mutate(p);
    savePlan(p);
    var y = window.scrollY;
    renderPlanner('');
    window.scrollTo(0, y);
  }

  /** Run the date change; a plan still carrying its default name gets the name of the new date. */
  function renameWithDate(p, change) {
    var auto = p.name === Core.defaultName(p);
    change();
    if (auto) p.name = Core.defaultName(p);
  }

  /** Planner of a set: the cooking day and a flat list of dishes with portions. */
  function renderSetPlanner(plan) {
    var resolved = Core.resolve(DATA, plan);
    var html = [switcherHtml(plan), '<h1>Планировщик</h1>'];
    html.push('<p class="muted">«' + esc(plan.name) + '» — набор блюд на один день, без расписания по дням. ' +
      'Каждое блюдо по умолчанию на ' + Core.SET_PORTIONS + ' порции, количества пересчитываются от порций карточки. Закупка одна, накануне.</p>');
    html.push('<div class="fields">');
    html.push('<label class="field">День готовки<input type="date" id="pl-date" value="' + esc(plan.date) + '"></label>');
    html.push('<div class="field">Закупка<span class="set-shop">' + esc(Core.dayLabel(plan, -1)) + ', накануне</span></div>');
    html.push('</div>');
    html.push('<section class="day"><h3>' + esc(Core.dayLabel(plan, 0)) + '</h3>');
    resolved.forEach(function (s, i) {
      if (s) html.push(dishEditor(s, i));
    });
    html.push('<div class="slot"><button class="slot-pick" type="button" data-act="add-dish"><span class="muted">Добавить блюдо…</span></button></div>');
    html.push('</section>');
    html.push('<div class="btn-row"><a class="btn primary" href="#/shop">Список покупок</a>' +
      '<button class="btn" type="button" data-act="share-plan">Поделиться планом</button>' +
      '<button class="btn" type="button" data-act="clear">Очистить набор</button></div>');
    main.innerHTML = html.join('');
    bindSwitcher();

    document.getElementById('pl-date').addEventListener('change', function (e) {
      if (!/^\d{4}-\d\d-\d\d$/.test(e.target.value)) return;
      updatePlan(function (p) {
        renameWithDate(p, function () {
          p.date = e.target.value;
        });
      });
    });
    main.querySelector('[data-act="add-dish"]').addEventListener('click', function () {
      showPicker('Блюдо · ' + Core.dayLabel(plan, 0), [], DATA.recipes, function (value) {
        updatePlan(function (p) {
          p.dishes.push(value);
        });
      });
    });
    main.querySelector('[data-act="share-plan"]').addEventListener('click', function () {
      var p = activePlan();
      var url = shareUrl(p);
      share({ title: 'План «' + p.name + '»', url: url }, url, 'Ссылка на план скопирована');
    });
    main.querySelector('[data-act="clear"]').addEventListener('click', function () {
      if (!window.confirm('Убрать все блюда из набора?')) return;
      updatePlan(function (p) {
        p.dishes = [];
        p.checks = {};
      });
    });
    Array.prototype.forEach.call(main.querySelectorAll('[data-dish]'), function (el) {
      var i = +el.getAttribute('data-dish');
      var act = el.getAttribute('data-act');
      el.addEventListener('click', function () {
        if (act === 'pick') {
          showPicker('Блюдо · ' + Core.dayLabel(plan, 0), [], DATA.recipes, function (value) {
            updatePlan(function (p) {
              p.dishes[i] = value;
            });
          });
        } else if (act === 'remove') {
          updatePlan(function (p) {
            p.dishes.splice(i, 1);
          });
        } else if (act === 'plus' || act === 'minus' || act === 'auto') {
          var shown = +el.getAttribute('data-portions');
          updatePlan(function (p) {
            var value = p.dishes[i];
            if (!value) return;
            if (act === 'auto') delete value.p;
            else value.p = Math.max(1, Math.min(MAX_SET_PORTIONS, shown + (act === 'plus' ? 1 : -1)));
          });
        }
      });
    });
  }

  /** The body of a slot whose recipe left the collection: the notice and «Выбрать другое». */
  function missingEditor(attrs) {
    return '<div class="slot-missing"><span class="row-title">' + MISSING_TITLE + '</span>' +
      '<span class="row-sub">' + MISSING_SUB + '</span>' +
      '<button class="btn small" type="button" data-act="pick"' + attrs + '>Выбрать другое</button></div>';
  }

  function dishEditor(s, i) {
    var attrs = ' data-dish="' + i + '"';
    var head = '<div class="slot"><div class="slot-head"><span class="slot-label">Блюдо ' + (i + 1) + '</span>' +
      '<button class="btn small" type="button" data-act="remove"' + attrs + ' aria-label="Убрать блюдо">Убрать</button></div>';
    if (s.missing) return head + missingEditor(attrs) + '</div>';
    return head +
      '<button class="slot-pick filled" type="button" data-act="pick"' + attrs + '>' + esc(s.recipe.title) +
      '<span class="row-sub">' + esc(recipeSub(s.recipe)) + '</span></button>' +
      (s.warn ? '<div class="warn-box small">' + esc(s.warn) + '</div>' : '') +
      '<div class="slot-head" style="margin-top:6px"><span class="stepper">' +
      '<button type="button" data-act="minus" data-portions="' + s.portions + '"' + attrs + ' aria-label="Меньше порций">−</button>' +
      '<output>' + s.portions + ' порц.</output>' +
      '<button type="button" data-act="plus" data-portions="' + s.portions + '"' + attrs + ' aria-label="Больше порций">+</button></span>' +
      (s.manual ? '<button class="btn small" type="button" data-act="auto"' + attrs + '>как по умолчанию</button>' : '<a class="small" href="#/r/' + s.recipe.id + '">рецепт</a>') +
      '</div></div>';
  }

  function slotEditor(plan, s, d, slot) {
    var attrs = ' data-day="' + d + '" data-slot="' + slot + '"';
    var html = ['<div class="slot"><div class="slot-head"><span class="slot-label">' + Core.SLOT_LABEL[slot] + '</span>'];
    if (s) {
      html.push('<button class="btn small" type="button" data-act="remove"' + attrs + ' aria-label="Убрать блюдо">Убрать</button>');
    }
    html.push('</div>');
    if (!s) {
      html.push('<button class="slot-pick" type="button" data-act="pick"' + attrs + '><span class="muted">Выбрать блюдо…</span></button></div>');
      return html.join('');
    }
    if (s.missing) {
      html.push(missingEditor(attrs) + '</div>');
      return html.join('');
    }
    var sub = s.left ? 'без покупок' : s.auto;
    html.push('<button class="slot-pick filled" type="button" data-act="pick"' + attrs + '>' + slotText(s, false) +
      (sub ? '<span class="row-sub">' + esc(sub) + '</span>' : '') + '</button>');
    if (s.warn) html.push('<div class="warn-box small">' + esc(s.warn) + '</div>');
    if (s.hint) {
      html.push('<div class="note-box small slot-hint">' + esc(s.hint) +
        ' <button class="btn small" type="button" data-act="set2"' + attrs + '>Уменьшить до 2</button></div>');
    }
    if (!s.left) {
      html.push('<div class="slot-head" style="margin-top:6px"><span class="stepper">' +
        '<button type="button" data-act="minus" data-portions="' + s.portions + '"' + attrs + ' aria-label="Меньше порций">−</button>' +
        '<output>' + s.portions + ' порц.</output>' +
        '<button type="button" data-act="plus" data-portions="' + s.portions + '"' + attrs + ' aria-label="Больше порций">+</button></span>' +
        (s.manual ? '<button class="btn small" type="button" data-act="auto"' + attrs + '>как по плану</button>' : '<a class="small" href="#/r/' + s.recipe.id + '">рецепт</a>') +
        '</div>');
    }
    html.push('</div>');
    return html.join('');
  }

  // ------------------------------------------------------------ picker

  var pickerState = null;

  function closePicker() {
    var el = document.querySelector('.picker');
    if (el) el.parentNode.removeChild(el);
    document.body.classList.remove('picker-open');
    if (pickerState && pickerState.focus) pickerState.focus.focus();
    pickerState = null;
  }

  /** Picker of a week slot: the lunch slot offers yesterday's dinner remake and reheat first. */
  function openPicker(d, slot, onPick) {
    var plan = activePlan();
    var prev = d > 0 && plan.days[d - 1].d ? byId[plan.days[d - 1].d.r] : null;
    var specials = [];
    if (slot === 'l' && prev && prev.meal === 'dinner') {
      var paired = prev.pairedLunch && byId[prev.pairedLunch];
      var reheat = { value: { r: 'left' }, title: 'Разогреть запас: ' + prev.title, sub: 'без покупок', badge: 'из вчерашнего ужина' };
      var remake = paired ? { value: { r: paired.id }, title: paired.title, sub: recipeSub(paired), badge: 'из вчерашнего ужина' } : null;
      if (prev.kind === 'reserve') {
        specials.push(reheat);
        if (remake) specials.push(remake);
      } else {
        if (remake) specials.push(remake);
        specials.push(reheat);
      }
    }
    var offered = {};
    specials.forEach(function (o) {
      offered[o.value.r] = true;
    });
    var recipes = DATA.recipes.filter(function (r) {
      return !offered[r.id];
    });
    showPicker(Core.SLOT_LABEL[slot] + ' · ' + Core.dayLabel(plan, d), specials, recipes, onPick);
  }

  /**
   * Full-screen dish picker: the cards of `recipes` as on «Все рецепты» —
   * alphabetical, dish-type chips opening on «Все», search by name or
   * product. `specials` are suggestions shown first whatever the chip.
   * A lunch-remake card starts from the leftovers of one particular dinner,
   * so it stays in its type but greyed, with that dinner named; picked
   * anyway, the planner shows its «нет запаса» warning.
   */
  function showPicker(heading, specials, recipes, onPick) {
    var filter = 'all';
    pickerState = { focus: document.activeElement };
    var el = document.createElement('div');
    el.className = 'picker';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', 'Выбор блюда');
    el.innerHTML =
      '<div class="picker-head"><h2>' + esc(heading) + '</h2>' +
      '<button class="btn" type="button" data-act="close">Закрыть</button></div>' +
      '<div class="picker-search">' + searchHtml('placeholder="Название или продукт" aria-label="Поиск по названию или продукту" autocomplete="off"') +
      chipsHtml(filter) + '</div>' +
      '<div class="picker-list"></div>';
    document.body.appendChild(el);
    document.body.classList.add('picker-open');
    var input = el.querySelector('input');
    var list = el.querySelector('.picker-list');

    function draw() {
      var query = norm(input.value.trim());
      var html = [];
      var options = [];
      function add(option) {
        options.push(option);
        html.push('<button class="row' + (option.badge ? ' special' : '') + (option.dim ? ' dim' : '') + '" type="button" data-i="' + (options.length - 1) + '">' +
          '<span class="row-title">' + esc(option.title) + (option.badge ? '<span class="badge">' + esc(option.badge) + '</span>' : '') + '</span>' +
          '<span class="row-sub">' + esc(option.sub) + '</span></button>');
      }
      specials.forEach(function (o) {
        if (!query || norm(o.title).indexOf(query) >= 0) add(o);
      });
      var found = findRecipes(recipes, filter, query);
      setChipCounts(el, found.counts);
      found.groups.forEach(function (group) {
        html.push('<div class="letter">' + esc(group.title) + '</div>');
        group.hits.forEach(function (x) {
          var dinner = x.r.remakeOf && byId[x.r.remakeOf];
          add({
            value: { r: x.r.id },
            title: x.r.title,
            sub: (x.r.remakeOf ? typeLabels(x.r) + ' · нужен запас ужина «' + (dinner ? dinner.title : x.r.remakeOf) + '»' : recipeSub(x.r)) +
              (x.via ? ' · есть: ' + x.via.toLowerCase() : ''),
            dim: !!x.r.remakeOf,
          });
        });
      });
      list.innerHTML = html.length ? html.join('') : '<p class="muted">Ничего не нашлось.</p>';
      list.onclick = function (e) {
        var btn = e.target.closest('button[data-i]');
        if (!btn) return;
        var option = options[+btn.getAttribute('data-i')];
        closePicker();
        onPick(option.value);
      };
    }

    input.addEventListener('input', draw);
    bindSearchClear(input);
    el.querySelector('[data-act="close"]').addEventListener('click', closePicker);
    bindChips(el, function (chosen) {
      filter = chosen;
      draw();
    });
    draw();
    input.focus();
  }

  // ------------------------------------------------------------ shopping list

  /** Shopping list of the open plan; its ticks are stored in that plan. */
  function renderShop() {
    var plan = activePlan();
    if (!plan) {
      main.innerHTML = '<h1>Список покупок</h1><div class="empty"><p>Плана пока нет.</p>' +
        '<p><a class="btn primary" href="#/plans">Создать план</a></p></div>';
      return;
    }
    if (Core.isEmpty(plan)) {
      main.innerHTML = switcherHtml(plan) + '<h1>Список покупок — ' + esc(plan.name) + '</h1>' +
        '<div class="empty"><p>Сначала выберите блюда в план.</p>' +
        '<p><a class="btn primary" href="#/planner">Выбрать блюда</a></p></div>';
      bindSwitcher();
      return;
    }
    renderShopList(plan, { ticks: true });
  }

  /**
   * Render the shopping list of `plan` into the page: the one aggregation
   * (Core.shopping) and the one renderer behind both lists of the site — the
   * open plan (renderShop) and the one-dish set of a recipe
   * (renderRecipeShop), so the same dish at the same portions reads the
   * same on both. `opts.ticks`: the lines carry the ticks stored in the open
   * plan, with the plan switcher, «Сбросить отметки» and «Изменить план»;
   * without it the list has no ticks and stores nothing. `opts.heading`
   * stands in the title instead of the plan name, `opts.intro` and
   * `opts.controls` are HTML under the title and above the buttons.
   */
  function renderShopList(plan, opts) {
    var result = Core.shopping(DATA, plan);
    var checks = opts.ticks ? plan.checks || {} : null;
    var html = [opts.ticks ? switcherHtml(plan) : '', '<div class="shop">'];
    html.push('<h1>Список покупок — ' + esc(opts.heading || plan.name) + '</h1>');
    html.push('<p class="muted">' + (Core.isSet(plan) ? 'Набор блюд · готовим ' : 'Неделя ') + esc(planDates(plan)) + '</p>');
    html.push(opts.intro || '');
    html.push('<div class="no-print">' + (opts.controls || '') + '<div class="btn-row">' +
      '<button class="btn primary" type="button" data-act="share">Поделиться списком</button>' +
      '<button class="btn" type="button" data-act="print">Печать</button>' +
      (checks ? '<button class="btn" type="button" data-act="reset">Сбросить отметки</button>' +
        '<a class="btn" href="#/planner">Изменить план</a>' : '') + '</div>' +
      '<p class="small muted">«Поделиться» отправляет ' + (checks ? 'то, что ещё не отмечено, —' : 'весь список —') + ' по строке на продукт. ' +
      'В «Напоминаниях» вставьте текст в новый список: каждая строка станет отдельным напоминанием. ' +
      'В «Заметках» выделите строки и нажмите кнопку списка с галочками.</p></div>');

    html.push('<div class="shop-lists">');
    result.shops.forEach(function (shop) {
      html.push('<h2>' + esc(shop.label) + '</h2>');
      if (!shop.sections.length) html.push('<p class="muted">Ничего не нужно.</p>');
      shop.sections.forEach(function (sec) {
        html.push('<h3>' + esc(sec.label) + '</h3>');
        html.push(itemsList(plan, sec.lines, checks));
      });
    });
    if (result.pantry.length) {
      html.push('<h2>Проверить, что есть дома</h2>');
      html.push(itemsList(plan, result.pantry, checks));
    }
    if (result.reminders.length) {
      html.push('<div class="no-print"><h2>' + (Core.isSet(plan) ? 'Что сделать заранее' : 'Что сделать с вечера') + '</h2><ul class="reminders">');
      result.reminders.forEach(function (r) {
        html.push('<li><strong>' + esc(reminderWhen(plan, r)) + ':</strong> ' + esc(r.text) + '</li>');
      });
      html.push('</ul></div>');
    }
    html.push('</div></div>');
    main.innerHTML = html.join('');

    main.querySelector('[data-act="print"]').addEventListener('click', function () {
      window.print();
    });
    main.querySelector('[data-act="share"]').addEventListener('click', function () {
      var text = shareText(plan, result, checks ? activePlan().checks || {} : {});
      share({ title: 'Список покупок — ' + plan.name, text: text }, text, 'Список скопирован');
    });
    if (!checks) return;
    bindSwitcher();
    main.querySelector('[data-act="reset"]').addEventListener('click', function () {
      var p = activePlan();
      p.checks = {};
      savePlan(p);
      renderShop();
    });
    Array.prototype.forEach.call(main.querySelectorAll('.items input[type="checkbox"]'), function (box) {
      box.addEventListener('change', function () {
        var p = activePlan();
        p.checks = p.checks || {};
        if (box.checked) p.checks[box.value] = true;
        else delete p.checks[box.value];
        savePlan(p);
        var y = window.scrollY;
        renderShop();
        window.scrollTo(0, y);
      });
    });
  }

  /**
   * The lines of one section: product, amount, the dishes it is for and its
   * flag (freeze, buy late). With `checks` each line has its tick and the
   * ticked ones go last; with null the lines have no ticks.
   */
  function itemsList(plan, lines, checks) {
    var sorted = !checks ? lines : lines.slice().sort(function (a, b) {
      return (checks[a.key] ? 1 : 0) - (checks[b.key] ? 1 : 0);
    });
    var html = ['<ul class="items' + (checks ? '' : ' plain') + '">'];
    sorted.forEach(function (line) {
      var done = !!checks && !!checks[line.key];
      var uses = [];
      line.uses.forEach(function (u) {
        var label = Core.useLabel(plan, u);
        if (uses.indexOf(label) < 0) uses.push(label);
      });
      var flag = '';
      if (line.freeze) {
        var thaw = line.thawDays.map(function (d) {
          return Core.dayLabel(plan, d - 1);
        });
        flag = 'заморозить; переложить в холодильник вечером ' + thaw.join(' и ');
      } else if (line.late) {
        flag = 'хранится ~' + line.item.fridge + ' дн. — ' +
          (Core.isSet(plan) ? 'купить в день готовки, ' + Core.dayLabel(plan, 0) : 'лучше купить ближе к дню');
      }
      var text = '<span class="item-text"><span class="item-name">' + esc(line.c) + '</span> — ' + esc(Core.lineAmount(line)) +
        '<span class="item-uses">' + esc(uses.join('; ')) + '</span>' +
        (flag ? '<span class="item-flag">' + esc(flag) + '</span>' : '') + '</span>';
      html.push(!checks ? '<li>' + text + '</li>' : '<li' + (done ? ' class="done"' : '') + '><label>' +
        '<input type="checkbox" value="' + esc(line.key) + '"' + (done ? ' checked' : '') + '>' + text + '</label></li>');
    });
    html.push('</ul>');
    return html.join('');
  }

  /** Plain text for Notes/Reminders: the plan name, headers per shop and section, one product per line. */
  function shareText(plan, result, checks) {
    var out = [];
    function block(title, sections) {
      var body = [];
      sections.forEach(function (sec) {
        var lines = sec.lines.filter(function (line) {
          return !checks[line.key];
        });
        if (!lines.length) return;
        if (sec.label) body.push(sec.label);
        lines.forEach(function (line) {
          var flag = line.freeze ? ' (заморозить)' : line.late && Core.isSet(plan) ? ' (купить в день готовки)' : '';
          body.push(line.c + ' — ' + Core.lineAmount(line) + flag);
        });
      });
      if (body.length) {
        if (out.length) out.push('');
        out.push(title);
        out.push.apply(out, body);
      }
    }
    result.shops.forEach(function (shop) {
      block(shop.label, shop.sections);
    });
    block('Проверить, что есть дома', [{ label: '', lines: result.pantry }]);
    return ['Список покупок — ' + plan.name, ''].concat(out.length ? out : ['Всё куплено']).join('\n');
  }

  // ------------------------------------------------------------ recipes list

  /** «Все рецепты»: every card, menu and reserve alike, with dish-type chips and search by name or product. */
  function renderRecipes() {
    var filter = TYPE_LABEL[ui.filter] ? ui.filter : 'all'; // a meal filter saved by an older version reads as «Все»
    var html = ['<h1>Все рецепты</h1>'];
    html.push(searchHtml('id="rc-search" placeholder="Название или продукт" aria-label="Поиск по названию или продукту" autocomplete="off" value="' + esc(ui.query || '') + '"'));
    html.push(chipsHtml(filter));
    html.push('<p class="muted small" id="rc-count"></p><div id="rc-list"></div>');
    main.innerHTML = html.join('');
    var input = document.getElementById('rc-search');

    function draw() {
      var found = findRecipes(DATA.recipes, filter, norm(input.value.trim()));
      var count = found.count;
      var out = [];
      setChipCounts(main, found.counts);
      found.groups.forEach(function (group) {
        out.push('<div class="letter">' + esc(group.title) + '</div><ul class="list">');
        group.hits.forEach(function (hit) {
          out.push('<li><a class="row" href="#/r/' + hit.r.id + '"><span class="row-title">' + esc(hit.r.title) +
            (hit.r.remakeOf ? '<span class="badge">' + REMAKE_BADGE + '</span>' : '') + '</span>' +
            '<span class="row-sub">' + esc(recipeSub(hit.r)) + (hit.via ? ' · есть: ' + esc(hit.via.toLowerCase()) : '') + '</span></a></li>');
        });
        out.push('</ul>');
      });
      document.getElementById('rc-list').innerHTML = count ? out.join('') : '<p class="muted">Ничего не нашлось.</p>';
      document.getElementById('rc-count').textContent = count + ' ' + (count % 10 === 1 && count % 100 !== 11 ? 'рецепт' : count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 10 || count % 100 >= 20) ? 'рецепта' : 'рецептов');
    }

    input.addEventListener('input', function () {
      ui.query = input.value;
      save(UI_KEY, ui);
      draw();
    });
    bindSearchClear(input);
    bindChips(main, function (chosen) {
      filter = ui.filter = chosen;
      save(UI_KEY, ui);
      draw();
    });
    draw();
  }

  // ------------------------------------------------------------ recipe page

  function renderRecipe(r) {
    var html = ['<article class="doc">'];
    html.push('<h1>' + esc(r.title) + '</h1><div class="meta">');
    r.types.forEach(function (t) {
      html.push('<span class="tag">' + esc(TYPE_LABEL[t]) + '</span>');
    });
    if (r.kind === 'calendar') html.push('<span class="tag">в меню: ' + MEAL_LABEL[r.meal].toLowerCase() + ' дня ' + r.day + '</span>');
    if (r.remakeOf) html.push('<span class="tag">' + REMAKE_BADGE + '</span>');
    if (r.level) html.push('<span class="tag">уровень ' + esc(r.level) + '</span>');
    if (r.time) html.push('<span class="tag">' + esc(r.time) + '</span>');
    html.push('<span class="tag">' + r.portions + ' порц.</span></div>');
    html.push('<div class="btn-row recipe-actions no-print"><button class="btn primary" type="button" data-act="add-to-plan">Добавить в план</button>' +
      '<a class="btn" href="#/r/' + r.id + '/shop" data-act="recipe-shop">Список покупок</a></div>');
    var links = [];
    if (r.kind === 'calendar') {
      var week = weekOfDay(r.day);
      if (r.meal === 'lunch' && r.day === 15) week = 3;
      links.push('<a href="#/week/' + week + '">Неделя ' + week + '</a>');
    }
    if (r.remakeOf && byId[r.remakeOf]) links.push('из ужина: <a href="#/r/' + r.remakeOf + '">' + esc(byId[r.remakeOf].title) + '</a>');
    if (r.pairedLunch && byId[r.pairedLunch]) links.push('запас пойдёт на: <a href="#/r/' + r.pairedLunch + '">' + esc(byId[r.pairedLunch].title) + '</a>');
    if (links.length) html.push('<p class="small">' + links.join(' · ') + '</p>');
    html.push(LOADING_HTML);
    html.push('</article>');
    main.innerHTML = html.join('');
    main.querySelector('[data-act="add-to-plan"]').addEventListener('click', function () {
      openAddToPlan(r);
    });
    fillWhenLoaded(main.querySelector('[data-loading]'), chunkEntry(r.page, 'recipes', r.id), function (page) {
      return '<p class="card-head">' + page.head + '</p>' + page.html;
    });
  }

  // ------------------------------------------------------------ shopping list of one recipe

  // Portions chosen on the shopping list of a recipe, by recipe id; kept for this visit only.
  var recipeShopPortions = {};

  /**
   * «Список покупок» of one recipe (#/r/<id>/shop): the list a set holding
   * only this dish would have, rendered by the plan's own renderShopList
   * without ticks; the set lives on this page only — nothing is added to the
   * plans. Portions start at a set dish's 2, the cooking day is a new set's.
   * A lunch remake lists its own products only: its base is yesterday's
   * dinner, which the set's warning names.
   */
  function renderRecipeShop(r) {
    var portions = recipeShopPortions[r.id] || Core.SET_PORTIONS;
    var plan = Core.emptySet(new Date());
    plan.name = r.title + ', ' + portions + ' порц.';
    plan.dishes.push(portions === Core.SET_PORTIONS ? { r: r.id } : { r: r.id, p: portions });
    var warn = Core.resolve(DATA, plan)[0].warn;
    renderShopList(plan, {
      heading: r.title,
      intro: '<p class="muted no-print">Только для этого рецепта, в планы ничего не добавляется.</p>' +
        '<p class="only-print">На ' + portions + ' порц.</p>' +
        (warn ? '<div class="warn-box">' + esc(warn) + '</div>' : ''),
      controls: '<div class="field shop-portions">Порции<span class="stepper">' +
        '<button type="button" id="rs-minus" data-act="minus" aria-label="Меньше порций"' + (portions <= 1 ? ' disabled' : '') + '>−</button>' +
        '<output>' + portions + ' порц.</output>' +
        '<button type="button" id="rs-plus" data-act="plus" aria-label="Больше порций"' + (portions >= MAX_SET_PORTIONS ? ' disabled' : '') + '>+</button></span></div>',
    });
    Array.prototype.forEach.call(main.querySelectorAll('.stepper button'), function (btn) {
      btn.addEventListener('click', function () {
        var delta = btn.getAttribute('data-act') === 'plus' ? 1 : -1;
        recipeShopPortions[r.id] = Math.max(1, Math.min(MAX_SET_PORTIONS, portions + delta));
        var y = window.scrollY;
        renderRecipeShop(r);
        window.scrollTo(0, y);
        var again = document.getElementById(btn.id);
        if (again && !again.disabled) again.focus();
      });
    });
  }

  // ------------------------------------------------------------ page chunks

  // The part of a page that waits for its chunk; fillWhenLoaded replaces it.
  var LOADING_HTML = '<div class="page-body" data-loading><p class="muted">Загрузка…</p></div>';

  /**
   * Resolve to entry `id` of the `part` ('recipes' or 'docs') of chunk `name`;
   * a chunk without it counts as broken. The promise carries the chunk's name
   * as `chunk`, for fillWhenLoaded.
   */
  function chunkEntry(name, part, id) {
    var promise = Boot.loadChunk(name).then(function (chunk) {
      var entry = chunk[part] && chunk[part][id];
      if (!entry) throw new Error('data/pages/' + name + '.json has no ' + part + ' entry ' + id);
      return entry;
    });
    promise.chunk = name;
    return promise;
  }

  /**
   * Fill `slot` with render(entry) once `promise` resolves, or with the
   * failure notice and its «Обновить сайт» button; `after` runs once the
   * content is in, then «Содержание» reads the page's headings. Nothing
   * happens when the user has left the page meanwhile. A filled slot is
   * marked with data-chunk, so boot.js can replace it with the failure
   * notice when a background check finds that chunk broken.
   */
  function fillWhenLoaded(slot, promise, render, after) {
    promise.then(function (entry) {
      if (!slot.isConnected) return;
      slot.innerHTML = render(entry);
      slot.removeAttribute('data-loading');
      if (promise.chunk) slot.setAttribute('data-chunk', promise.chunk);
      if (after) after();
      buildToc();
    }, function (error) {
      if (slot.isConnected) Boot.showLoadError(slot, error);
    });
  }

  // ------------------------------------------------------------ «Добавить в план»

  var NEW_SET = 'new-set';
  var NEW_WEEK = 'new-week';

  /** The day of a week the dialog counts from: today when the week is under way, else its first day. */
  function firstDay(plan) {
    var t = todayIndex(plan);
    return t >= 0 && t <= 6 ? t : 0;
  }

  /**
   * The slot of a week the dialog starts on: the first empty one in time —
   * завтрак, обед, ужин of a day, then the next day — counting from
   * firstDay; when all of them are taken, завтрак of that day.
   */
  function firstFreeSlot(plan) {
    var from = firstDay(plan);
    for (var i = from; i < 7; i++) {
      for (var j = 0; j < Core.SLOTS.length; j++) {
        if (!plan.days[i][Core.SLOTS[j]]) return { day: i, slot: Core.SLOTS[j] };
      }
    }
    return { day: from, slot: Core.SLOTS[0] };
  }

  /**
   * The day the dialog moves to when the user picks the meal `slot`: the
   * first day from firstDay with that slot empty; when every such day is
   * taken, firstDay.
   */
  function defaultDay(plan, slot) {
    var from = firstDay(plan);
    for (var i = from; i < 7; i++) {
      if (!plan.days[i][slot]) return i;
    }
    return from;
  }

  /** Index of the set dish cooked from recipe `id`, or −1. */
  function dishIndex(plan, id) {
    for (var i = 0; i < plan.dishes.length; i++) {
      if (plan.dishes[i] && plan.dishes[i].r === id) return i;
    }
    return -1;
  }

  /**
   * «Добавить в план» of a recipe page: a dialog choosing a saved plan (the
   * open one first) or a new set / new week with the default date and name;
   * without plans the new set is chosen.
   * A week takes a day and a meal slot, starting on its first empty slot in
   * time (firstFreeSlot), and an occupied slot is replaced; a set
   * takes portions, and a dish already in it gets the portions added instead
   * of a second line. Remakes show the planner's warning but can be added.
   * The target plan becomes the open one; a toast links to it.
   */
  function openAddToPlan(r) {
    closeDialog();
    var drafts = {};
    drafts[NEW_SET] = Core.emptySet(new Date());
    drafts[NEW_WEEK] = Core.emptyPlan(new Date());
    var open = activePlan();
    var state = { key: open ? open.id : NEW_SET, slot: Core.SLOTS[0], day: 0, dayTouched: false, portions: Core.SET_PORTIONS };

    function target() {
      return drafts[state.key] || findPlan(loadStore(), state.key);
    }

    /** Put the day and the slot on the first empty slot of the chosen week. */
    function startSlot() {
      var plan = target();
      if (!plan || Core.isSet(plan)) return;
      var free = firstFreeSlot(plan);
      state.day = free.day;
      state.slot = free.slot;
    }

    function startDay() {
      var plan = target();
      if (plan && !Core.isSet(plan)) state.day = defaultDay(plan, state.slot);
    }

    var options = loadStore().plans.map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === state.key ? ' selected' : '') + '>' +
        esc(p.name) + ' · ' + esc(Core.KIND_LABEL[p.kind].toLowerCase()) + '</option>';
    });
    options.push('<option value="' + NEW_SET + '"' + (state.key === NEW_SET ? ' selected' : '') + '>＋ Новый набор блюд</option>');
    options.push('<option value="' + NEW_WEEK + '"' + (state.key === NEW_WEEK ? ' selected' : '') + '>＋ Новая неделя</option>');

    var el = document.createElement('div');
    el.className = 'dialog-scrim';
    el.innerHTML = '<form class="dialog dialog-form" role="dialog" aria-modal="true" aria-labelledby="atp-title">' +
      '<h2 id="atp-title">Добавить в план</h2><p class="muted">' + esc(r.title) + '</p>' +
      '<label class="field">План<select id="atp-plan">' + options.join('') + '</select></label>' +
      '<div id="atp-body"></div>' +
      '<div class="btn-row"><button class="btn" type="button" data-act="cancel">Отмена</button>' +
      '<button class="btn primary" type="submit" id="atp-ok">Добавить</button></div></form>';
    var form = el.querySelector('form');
    var body = el.querySelector('#atp-body');
    var ok = el.querySelector('#atp-ok');

    function weekHtml(plan) {
      var filled = Core.resolve(DATA, plan);
      var days = [];
      for (var i = 0; i < 7; i++) {
        days.push('<option value="' + i + '"' + (i === state.day ? ' selected' : '') + '>' + esc(Core.dayLabel(plan, i)) +
          (plan.days[i][state.slot] ? ' — занят' : '') + '</option>');
      }
      var html = ['<label class="field">День<select id="atp-day">' + days.join('') + '</select></label>'];
      html.push('<div class="field">Приём пищи<div class="chips" role="group" aria-label="Приём пищи">' + Core.SLOTS.map(function (slot) {
        var on = slot === state.slot;
        return '<button type="button" id="atp-slot-' + slot + '" data-slot="' + slot + '" class="' + (on ? 'active' : '') + '" aria-pressed="' + on + '">' +
          Core.SLOT_LABEL[slot] + '</button>';
      }).join('') + '</div></div>');
      var taken = filled[state.day][state.slot];
      if (taken) html.push('<div class="note-box small atp-taken">Сейчас здесь: ' + slotText(taken, false) + '</div>');
      var draft = JSON.parse(JSON.stringify(plan));
      draft.days[state.day][state.slot] = { r: r.id };
      var warn = Core.resolve(DATA, draft)[state.day][state.slot].warn;
      if (warn) html.push('<div class="warn-box small">' + esc(warn) + '</div>');
      return { html: html.join(''), ok: taken ? 'Заменить' : 'Добавить' };
    }

    function setHtml(plan) {
      var at = dishIndex(plan, r.id);
      var have = at >= 0 ? plan.dishes[at].p || Core.SET_PORTIONS : 0;
      var html = ['<div class="field">' + (at >= 0 ? 'Добавить порций' : 'Порции') + '<span class="stepper">' +
        '<button type="button" id="atp-minus" data-act="minus" aria-label="Меньше порций"' + (state.portions <= 1 ? ' disabled' : '') + '>−</button>' +
        '<output>' + state.portions + ' порц.</output>' +
        '<button type="button" id="atp-plus" data-act="plus" aria-label="Больше порций">+</button></span></div>'];
      if (at >= 0) html.push('<div class="note-box small atp-taken">Это блюдо уже в наборе: ' + have + ' порц. Порции прибавятся к нему, второй строки не будет.</div>');
      var warn = Core.resolve(DATA, { kind: 'set', date: plan.date, dishes: [{ r: r.id }] })[0].warn;
      if (warn) html.push('<div class="warn-box small">' + esc(warn) + '</div>');
      return { html: html.join(''), ok: at >= 0 ? 'Увеличить до ' + Math.min(MAX_SET_PORTIONS, have + state.portions) + ' порц.' : 'Добавить' };
    }

    function draw() {
      var focused = document.activeElement && el.contains(document.activeElement) ? document.activeElement.id : '';
      var plan = target();
      var html = [];
      if (drafts[state.key]) {
        html.push('<p class="small muted">Будет создан план «' + esc(uniqueName(loadStore(), Core.defaultName(plan))) + '», ' +
          esc(Core.isSet(plan) ? 'готовим ' + planDates(plan) : planDates(plan)) + '.</p>');
      }
      var part = Core.isSet(plan) ? setHtml(plan) : weekHtml(plan);
      body.innerHTML = html.join('') + part.html;
      ok.textContent = part.ok;
      var again = focused && el.querySelector('#' + focused);
      if (again && !again.disabled) again.focus();
    }

    function submit() {
      var plan = drafts[state.key] || findPlan(loadStore(), state.key);
      if (!plan) {
        closeDialog();
        return;
      }
      if (Core.isSet(plan)) {
        var at = dishIndex(plan, r.id);
        if (at >= 0) {
          plan.dishes[at].p = Math.min(MAX_SET_PORTIONS, (plan.dishes[at].p || Core.SET_PORTIONS) + state.portions);
        } else {
          plan.dishes.push(state.portions === Core.SET_PORTIONS ? { r: r.id } : { r: r.id, p: state.portions });
        }
      } else {
        plan.days[state.day][state.slot] = { r: r.id };
      }
      if (drafts[state.key]) addPlan(plan);
      else savePlan(plan);
      closeDialog();
      toast('Добавлено в «' + plan.name + '»', { href: '#/plan/' + plan.id, label: 'Открыть план' });
    }

    form.addEventListener('change', function (e) {
      if (e.target.id === 'atp-plan') {
        state.key = e.target.value;
        state.dayTouched = false;
        startSlot();
      } else if (e.target.id === 'atp-day') {
        state.day = +e.target.value;
        state.dayTouched = true;
      }
      draw();
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      submit();
    });
    el.addEventListener('click', function (e) {
      var slotBtn = e.target.closest('[data-slot]');
      var step = e.target.closest('[data-act="minus"], [data-act="plus"]');
      if (e.target === el || e.target.closest('[data-act="cancel"]')) {
        closeDialog();
      } else if (slotBtn) {
        state.slot = slotBtn.getAttribute('data-slot');
        if (!state.dayTouched) startDay();
        draw();
      } else if (step) {
        var delta = step.getAttribute('data-act') === 'plus' ? 1 : -1;
        state.portions = Math.max(1, Math.min(MAX_SET_PORTIONS, state.portions + delta));
        draw();
      }
    });

    Boot.showDialog(el);
    startSlot();
    draw();
    ok.focus();
  }

  // ------------------------------------------------------------ weeks

  function renderWeek(n, prep) {
    var week = DATA.weeks[n];
    var html = ['<h1>Неделя ' + n + '</h1><p class="muted">' + esc(week.subtitle) + '</p>'];
    html.push('<nav class="tabs" aria-label="Разделы недели">' +
      '<a href="#/week/' + n + '"' + (prep ? '' : ' class="active" aria-current="page"') + '>Меню</a>' +
      '<a href="#/week/' + n + '/prep"' + (prep ? ' class="active" aria-current="page"' : '') + '>Покупки и заготовки</a></nav>');
    if (prep) {
      html.push('<div class="doc">' + LOADING_HTML + '</div>');
      main.innerHTML = html.join('');
      fillWhenLoaded(main.querySelector('[data-loading]'), chunkEntry(DATA.docs['prep-' + n], 'docs', 'prep-' + n), function (doc) {
        var toc = doc.toc.length ? '<ol class="toc">' + doc.toc.map(function (t) {
          return '<li><a href="#/week/' + n + '/prep" data-jump="' + esc(t.id) + '">' + esc(t.title) + '</a></li>';
        }).join('') + '</ol>' : '';
        return toc + doc.html;
      }, bindJumps);
      return;
    } else {
      if (week.intro) html.push('<p>' + week.intro + '</p>');
      var labels = ['Завтрак', 'Обед', 'Ужин'];
      week.rows.forEach(function (row) {
        html.push('<section class="day"><h3>День ' + row.day + ' · ' + esc(row.wd) + '</h3>');
        row.cells.forEach(function (cell, i) {
          html.push('<div class="meal"><span class="meal-label">' + labels[i] + '</span><span>' + cell.html +
            (cell.meta ? '<span class="meal-sub">' + esc(cell.meta) + '</span>' : '') + '</span></div>');
        });
        html.push('</section>');
      });
      if (week.preface) html.push('<details class="note-box"><summary>Как устроено меню</summary><div class="doc">' + week.preface + '</div></details>');
    }
    main.innerHTML = html.join('');
    bindJumps();
  }

  /** A document page (`id` of DATA.docs) with its table of contents when `withToc`; scrolls to `anchor` once loaded. */
  function renderDoc(title, id, withToc, anchor) {
    main.innerHTML = '<div class="doc"><h1>' + esc(title) + '</h1>' + LOADING_HTML + '</div>';
    fillWhenLoaded(main.querySelector('[data-loading]'), chunkEntry(DATA.docs[id], 'docs', id), function (page) {
      var toc = withToc && page.toc.length ? '<ol class="toc">' + page.toc.map(function (t) {
        return '<li><a href="#/basics/' + esc(t.id) + '">' + esc(t.title) + '</a></li>';
      }).join('') + '</ol>' : '';
      return toc + page.html;
    }, function () {
      var target = anchor && document.getElementById(anchor);
      if (target) target.scrollIntoView();
    });
  }

  function bindJumps() {
    Array.prototype.forEach.call(main.querySelectorAll('[data-jump]'), function (a) {
      a.addEventListener('click', function (e) {
        var target = document.getElementById(a.getAttribute('data-jump'));
        if (target) {
          e.preventDefault();
          target.scrollIntoView();
        }
      });
    });
  }

  // Same-page anchor links inside documents (#/basics/<id> while on Основы).
  main.addEventListener('click', function (e) {
    var a = e.target.closest('a[href^="#/basics/"]');
    if (!a || location.hash.indexOf('#/basics') !== 0) return;
    var id = decodeURIComponent(a.getAttribute('href').slice('#/basics/'.length));
    var target = document.getElementById(id);
    if (target) {
      e.preventDefault();
      history.replaceState(history.state, '', a.getAttribute('href')); // keeps the depth of the swipe «back»
      target.scrollIntoView();
    }
  });

  // ------------------------------------------------------------ «Содержание»

  /*
   * «Содержание», the drawer with the sections of a text page: «Основы», a
   * week's «Меню» (its days) and «Покупки и заготовки», a recipe. route()
   * names the kind of page (tocKind) and buildToc reads the entries from the
   * rendered headings — once more after a page chunk has filled the page
   * (fillWhenLoaded). The top-level entries are the h2 headings, or the
   * days' h3 on a week's menu; the h3 under an h2 are listed indented under
   * it, shown under the active h2 only. A page with fewer than two
   * top-level entries has no button.
   *
   * The active entry is the last one whose heading has reached the bottom
   * of the sticky top bar plus SPY_MARGIN_PX, the first one at the top of
   * the page. It is recomputed once per frame while the page scrolls, and
   * the scroll listener is there only while a page with entries is shown.
   * A tap on an entry closes the drawer and scrolls to the heading
   * (styles.css stops it below the top bar) without touching the address or
   * the history: the «back» swipe and its page copies count history
   * entries. The drawer stands outside .page-view, so those copies never
   * hold it.
   */
  var SPY_MARGIN_PX = 16;
  var tocKind = null; // set by route(): 'doc' (h2 and h3), 'days' (a week's menu) or null (no contents)
  var tocToggle = document.getElementById('toc-toggle');
  var tocList = document.getElementById('toc-list');
  var topbar = pageView.querySelector('.topbar');
  /*
   * The entries of the page shown, in page order: the heading, the element
   * a tap scrolls to and the spy measures (`target`: the day's box on a
   * week's menu), whether it is an h3 under an h2 (`sub`), the index of its
   * top-level entry (`top`, its own for a top-level one) and its button.
   */
  var tocEntries = [];
  var tocActive = -1; // index of the active entry
  var spyFrame = 0;

  /** Read the entries of the page shown from its headings and list them; the button shows with two top-level entries or more. */
  function buildToc() {
    var heads = tocKind ? main.querySelectorAll(tocKind === 'days' ? 'section.day > h3' : 'h2, h3') : [];
    var top = -1;
    var tops = 0;
    tocEntries = [];
    tocActive = -1;
    Array.prototype.forEach.call(heads, function (h) {
      var sub = tocKind === 'doc' && h.tagName === 'H3' && top >= 0;
      if (!sub) {
        top = tocEntries.length;
        tops += 1;
      }
      tocEntries.push({ heading: h, target: tocKind === 'days' ? h.parentNode : h, sub: sub, top: top, link: null });
    });
    if (tops < 2) tocEntries = [];
    var html = [];
    tocEntries.forEach(function (e, i) {
      var opensSub = !e.sub && tocEntries[i + 1] && tocEntries[i + 1].sub;
      var closesSub = e.sub && !(tocEntries[i + 1] && tocEntries[i + 1].sub);
      html.push('<li><button class="toc-link" type="button" data-entry="' + i + '">' + esc(e.heading.textContent.trim()) + '</button>' +
        (opensSub ? '<ol class="toc-sub" hidden>' : '</li>') + (closesSub ? '</ol></li>' : ''));
    });
    tocList.innerHTML = html.join('');
    Array.prototype.forEach.call(tocList.querySelectorAll('.toc-link'), function (link, i) {
      tocEntries[i].link = link;
    });
    var tab = main.querySelector('.tabs .active');
    document.getElementById('toc-page').textContent = document.getElementById('topbar-title').textContent + (tab ? ' · ' + tab.textContent : '');
    tocToggle.hidden = !tocEntries.length;
    if (tocEntries.length) {
      window.addEventListener('scroll', onSpyScroll, { passive: true });
      spyNow();
    } else {
      window.removeEventListener('scroll', onSpyScroll, { passive: true });
      setToc(false);
    }
  }

  function onSpyScroll() {
    if (!spyFrame) spyFrame = window.requestAnimationFrame(spyNow);
  }

  /** Mark the entry the page is scrolled to as active. */
  function spyNow() {
    spyFrame = 0;
    if (!tocEntries.length) return;
    if (!tocEntries[0].target.isConnected) {
      buildToc(); // the failure notice of a broken chunk took the page text's place
      return;
    }
    var line = topbar.getBoundingClientRect().bottom + SPY_MARGIN_PX;
    var at = 0;
    tocEntries.forEach(function (e, i) {
      if (e.target.getBoundingClientRect().top <= line) at = i;
    });
    markActive(at);
  }

  /** Make entry `i` the active one: it and its top-level entry are marked, only that entry's subsections are listed. */
  function markActive(i) {
    if (i === tocActive) return;
    tocActive = i;
    var top = tocEntries[i].top;
    tocEntries.forEach(function (e, k) {
      var on = k === i || k === top;
      e.link.classList.toggle('active', on);
      if (on) e.link.setAttribute('aria-current', 'location');
      else e.link.removeAttribute('aria-current');
    });
    Array.prototype.forEach.call(tocList.querySelectorAll('.toc-sub'), function (list) {
      list.hidden = list.parentNode !== tocEntries[top].link.parentNode;
    });
  }

  /** Scroll the list of «Содержание» so that the active entry shows. */
  function revealActive() {
    var e = tocEntries[tocActive];
    if (!e) return;
    var top = e.link.offsetTop; // the list is the offset parent (styles.css)
    var height = e.link.offsetHeight;
    if (top < tocList.scrollTop || top + height > tocList.scrollTop + tocList.clientHeight) {
      tocList.scrollTop = Math.max(0, top - (tocList.clientHeight - height) / 2);
    }
  }

  tocToggle.addEventListener('click', function () {
    if (document.body.classList.contains('toc-open')) {
      setToc(false);
      return;
    }
    spyNow();
    if (!tocEntries.length) return;
    setToc(true);
    revealActive();
  });

  tocList.addEventListener('click', function (e) {
    var link = e.target.closest('[data-entry]');
    if (!link) return;
    var entry = tocEntries[+link.getAttribute('data-entry')];
    setToc(false);
    if (entry && entry.target.isConnected) entry.target.scrollIntoView();
  });

  // ------------------------------------------------------------ start

  route();
})();
