/*
 * Versioned storage of the user's plans: the envelope format, the ordered
 * migrations between its schema versions, validation, the rewrite of renamed
 * recipe ids and the load sequence with its backups. Everything is a pure
 * function or takes the storage as an argument (anything with getItem,
 * setItem, removeItem, key and length, such as localStorage), so the same
 * file runs in the browser (window.StorageCore) and under node
 * (tools/check_storage.js).
 *
 * Envelope under DATA_KEY:
 *   { schema: SCHEMA_VERSION, app: version of the site that saved it,
 *     savedAt: ISO time, current: id of the open plan | null, plans: [plan] }
 *   plan = a planner-core plan (see planner-core.js) plus { id, name, checks }.
 *
 * Schema history — each step is migrations[n], turning schema n into n + 1:
 *   0  cookbook.plan.v1    the single week plan of the first site version
 *   1  cookbook.plans.v2   { current, plans } without an envelope
 *   2  cookbook.data       the envelope above
 * The site README («Данные планов») explains how to add the next step.
 */
(function (root) {
  'use strict';

  var SCHEMA_VERSION = 2;
  var DATA_KEY = 'cookbook.data';
  // Keys of the formats that came before the envelope, by their schema number.
  var LEGACY_KEYS = { 1: 'cookbook.plans.v2', 0: 'cookbook.plan.v1' };
  var BACKUP_PREFIX = 'cookbook.backup.';
  var BACKUPS_KEPT = 2;
  var UNREADABLE_KEY = BACKUP_PREFIX + 'unreadable'; // a stored value that is not JSON of any schema
  var ISO_DATE = /^\d{4}-\d\d-\d\d$/;

  function copy(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function validPlan(plan) {
    if (!plan || typeof plan !== 'object') return false;
    if (plan.kind === 'set') return Array.isArray(plan.dishes) && ISO_DATE.test(plan.date);
    return Array.isArray(plan.days) && plan.days.length === 7 && ISO_DATE.test(plan.start);
  }

  /**
   * Fill in what a stored plan may lack: kind (weeks saved before sets
   * existed), id, name and ticks. Changes the plan in place; ctx.newId and
   * ctx.defaultName hand out the missing id and name.
   */
  function normalizePlan(plan, ctx) {
    plan.kind = plan.kind === 'set' ? 'set' : 'week';
    plan.id = plan.id || ctx.newId();
    plan.name = String(plan.name || '').trim() || ctx.defaultName(plan);
    plan.checks = plan.checks && typeof plan.checks === 'object' ? plan.checks : {};
    return plan;
  }

  // ------------------------------------------------------------ migrations

  /**
   * migrations[n] turns a state of schema n into schema n + 1. Each one gets
   * its own copy of the state and ctx ({ newId, defaultName }), returns the
   * new state and may throw: the load then keeps the stored data untouched.
   */
  var MIGRATIONS = [
    // 0 → 1: the single plan of the first version becomes the open plan of a list.
    function (state, ctx) {
      var plan = state.plan;
      var next = { schema: 1, current: null, plans: [] };
      if (validPlan(plan) && plan.kind !== 'set') {
        plan.id = plan.id || ctx.newId();
        next.plans.push(plan);
        next.current = plan.id;
      }
      return next;
    },
    // 1 → 2: the list goes into the envelope, every plan with its kind, id, name and ticks.
    function (state, ctx) {
      return {
        schema: 2,
        app: '',
        savedAt: '',
        current: typeof state.current === 'string' ? state.current : null,
        plans: (state.plans || []).filter(validPlan).map(function (plan) {
          return normalizePlan(plan, ctx);
        }),
      };
    },
  ];

  /**
   * Run migrations[state.schema] … up to the last one on a copy of `state`;
   * the argument itself is never changed. `migrations` defaults to the
   * site's list (the checks pass their own). Throws what a migration throws.
   */
  function migrate(state, ctx, migrations) {
    var list = migrations || MIGRATIONS;
    var next = copy(state);
    while (next.schema < list.length) {
      var from = next.schema;
      next = list[from](next, ctx);
      if (!next || next.schema !== from + 1) throw new Error('migration ' + from + ' did not produce schema ' + (from + 1));
    }
    return next;
  }

  /** A stored slot: null, or { r: recipe id | 'left', p?: portions }. Anything else reads as an empty slot. */
  function cleanSlot(value) {
    if (!value || typeof value !== 'object' || typeof value.r !== 'string' || !value.r) return null;
    var slot = { r: value.r };
    if (typeof value.p === 'number' && value.p >= 1) slot.p = value.p;
    return slot;
  }

  /**
   * Return a copy of the envelope fit for the app: plans that are not a week
   * or a set are left out (they stay in the backups), the others normalized,
   * slots cleaned. Never throws.
   */
  function validate(envelope, ctx, schema) {
    var plans = [];
    ((envelope && envelope.plans) || []).forEach(function (raw) {
      try {
        if (!validPlan(raw)) return;
        var plan = normalizePlan(copy(raw), ctx);
        if (plan.kind === 'set') {
          plan.dishes = plan.dishes.map(cleanSlot).filter(Boolean);
        } else {
          plan.days = plan.days.map(function (day) {
            day = day || {};
            return { b: cleanSlot(day.b), l: cleanSlot(day.l), d: cleanSlot(day.d) };
          });
        }
        plans.push(plan);
      } catch (e) {
        /* a plan that cannot be read is skipped, never fatal */
      }
    });
    return {
      schema: schema === undefined ? SCHEMA_VERSION : schema,
      app: String((envelope && envelope.app) || ''),
      savedAt: String((envelope && envelope.savedAt) || ''),
      current: envelope && typeof envelope.current === 'string' ? envelope.current : null,
      plans: plans,
    };
  }

  /** Call fn(slot) for every filled slot of every plan of the envelope. */
  function eachSlot(envelope, fn) {
    envelope.plans.forEach(function (plan) {
      if (plan.kind === 'set') {
        plan.dishes.forEach(function (slot) {
          if (slot) fn(slot, plan);
        });
        return;
      }
      plan.days.forEach(function (day) {
        ['b', 'l', 'd'].forEach(function (key) {
          if (day[key]) fn(day[key], plan);
        });
      });
    });
  }

  /**
   * Point the slots that name a renamed recipe at its new id. `renames` maps
   * an old id to the new one (null: the card was removed), already resolved
   * through chains by tools/build.py; `known` maps the current recipe ids.
   * Returns { envelope (a copy), changed, missing: [ {plan, r} ] }: `missing`
   * lists the slots whose recipe is not in the collection any more — they are
   * kept, and the planner shows them as removed.
   */
  function applyRenames(envelope, renames, known) {
    var next = copy(envelope);
    var changed = false;
    var missing = [];
    eachSlot(next, function (slot, plan) {
      if (slot.r === 'left') return;
      if (!known[slot.r] && renames && Object.prototype.hasOwnProperty.call(renames, slot.r) && renames[slot.r]) {
        slot.r = renames[slot.r];
        changed = true;
      }
      if (!known[slot.r]) missing.push({ plan: plan.id, r: slot.r });
    });
    return { envelope: next, changed: changed, missing: missing };
  }

  // ------------------------------------------------------------ storage

  function storageKeys(storage) {
    var keys = [];
    try {
      for (var i = 0; i < storage.length; i++) keys.push(storage.key(i));
    } catch (e) {
      /* blocked storage lists nothing */
    }
    return keys;
  }

  function getItem(storage, key) {
    try {
      return storage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  /**
   * Find the stored plans: the envelope first, else the newest legacy key.
   * Returns null when nothing is stored, else { key, raw, state } where state
   * carries its schema number, or state null when the value is unreadable.
   */
  function readStored(storage) {
    var raw = getItem(storage, DATA_KEY);
    if (raw !== null) {
      var parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        parsed = null;
      }
      var ok = parsed && typeof parsed === 'object' && typeof parsed.schema === 'number';
      return { key: DATA_KEY, raw: raw, state: ok ? parsed : null };
    }
    var list = getItem(storage, LEGACY_KEYS[1]);
    if (list !== null) {
      try {
        var store = JSON.parse(list);
        if (store && Array.isArray(store.plans)) {
          return { key: LEGACY_KEYS[1], raw: list, state: { schema: 1, current: store.current, plans: store.plans } };
        }
      } catch (e) {
        /* an unreadable list falls back to the first-version plan, as it always did */
      }
    }
    var single = getItem(storage, LEGACY_KEYS[0]);
    if (single !== null) {
      try {
        return { key: LEGACY_KEYS[0], raw: single, state: { schema: 0, plan: JSON.parse(single) } };
      } catch (e) {
        return { key: LEGACY_KEYS[0], raw: single, state: { schema: 0, plan: null } };
      }
    }
    return null;
  }

  /** Keep `raw` under cookbook.backup.<schema> and drop all but the BACKUPS_KEPT newest backups. Throws when storage refuses. */
  function writeBackup(storage, schema, raw) {
    storage.setItem(BACKUP_PREFIX + schema, raw);
    var numbers = storageKeys(storage).filter(function (key) {
      return key.indexOf(BACKUP_PREFIX) === 0 && /^\d+$/.test(key.slice(BACKUP_PREFIX.length));
    }).map(function (key) {
      return +key.slice(BACKUP_PREFIX.length);
    }).sort(function (a, b) {
      return b - a;
    });
    numbers.slice(BACKUPS_KEPT).forEach(function (n) {
      storage.removeItem(BACKUP_PREFIX + n);
    });
  }

  function emptyEnvelope() {
    return { schema: SCHEMA_VERSION, app: '', savedAt: '', current: null, plans: [] };
  }

  /** Stamp the envelope with the site version and time, and write it. Throws when storage refuses. */
  function writeEnvelope(storage, envelope, ctx) {
    envelope.schema = envelope.schema || SCHEMA_VERSION;
    envelope.app = ctx.appVersion || '';
    envelope.savedAt = ctx.now ? ctx.now() : new Date().toISOString();
    storage.setItem(DATA_KEY, JSON.stringify(envelope));
    return envelope;
  }

  /** Best effort for data this code cannot migrate: whatever plans it holds, in memory only. */
  function salvage(state, ctx) {
    try {
      if (state && Array.isArray(state.plans)) return validate(state, ctx);
    } catch (e) {
      /* fall through to an empty list */
    }
    return emptyEnvelope();
  }

  /**
   * Load the plans for this visit: read the envelope or a legacy key, back
   * the stored value up and migrate it when its schema is older, validate,
   * rewrite renamed recipe ids, and write the result when it differs from
   * what is stored. ctx: { newId, defaultName, appVersion, now, renames, known }.
   * `migrations` defaults to the site's list, whose length is the schema to
   * reach; the checks pass their own.
   * Returns { envelope, status, locked, missing }:
   *   status 'empty' | 'ok' | 'migrated' | 'failed' (a migration threw or
   *   storage refused the backup; an unreadable value is moved to
   *   cookbook.backup.unreadable and the list starts empty) | 'newer' (saved
   *   by a newer site version);
   *   locked — the app must not write: the stored value stays as it is for a
   *   version that can read it, and the envelope lives in memory only.
   */
  function load(storage, ctx, migrations) {
    var target = (migrations || MIGRATIONS).length; // SCHEMA_VERSION for the site's own list
    var found = readStored(storage);
    if (!found) {
      var fresh = emptyEnvelope();
      try {
        writeEnvelope(storage, fresh, ctx);
      } catch (e) {
        /* blocked storage: the page still works for this visit */
      }
      return { envelope: fresh, status: 'empty', locked: false, missing: [] };
    }
    var state = found.state;
    var status = 'ok';
    var locked = false;
    var migrated = state;
    if (!state) {
      // No version can read this value: it moves aside and the list starts empty.
      var empty = emptyEnvelope();
      try {
        storage.setItem(UNREADABLE_KEY, found.raw);
        writeEnvelope(storage, empty, ctx);
        if (found.key !== DATA_KEY) storage.removeItem(found.key);
      } catch (e) {
        return { envelope: empty, status: 'failed', locked: true, missing: [] };
      }
      return { envelope: empty, status: 'failed', locked: false, missing: [] };
    }
    if (state.schema > target) {
      status = 'newer';
      locked = true;
      migrated = salvage(state, ctx);
    } else if (state.schema < target) {
      try {
        writeBackup(storage, state.schema, found.raw);
        // The first-version plan stayed behind as a backup when the list replaced it; keep it with the others.
        var single = found.key !== LEGACY_KEYS[0] && getItem(storage, LEGACY_KEYS[0]);
        if (single) writeBackup(storage, 0, single);
        migrated = migrate(state, ctx, migrations);
        status = 'migrated';
      } catch (e) {
        status = 'failed';
        locked = true;
        migrated = salvage(state, ctx);
      }
    }
    var renamed = applyRenames(validate(migrated, ctx, target), ctx.renames, ctx.known || {});
    var envelope = renamed.envelope;
    if (!locked && JSON.stringify(envelope) !== JSON.stringify(state)) {
      try {
        writeEnvelope(storage, envelope, ctx);
        if (found.key !== DATA_KEY) {
          storage.removeItem(LEGACY_KEYS[1]);
          storage.removeItem(LEGACY_KEYS[0]);
        }
      } catch (e) {
        /* blocked storage: the page still works for this visit */
      }
    }
    return { envelope: envelope, status: status, locked: locked, missing: renamed.missing };
  }

  // ------------------------------------------------------------ share links

  /** Prefix a planner-core share code with the schema version: «2~W~…». */
  function linkCode(body) {
    return SCHEMA_VERSION + '~' + body;
  }

  /**
   * Split a share code into { schema, body }. Codes without a version are
   * older: «W~name~…» and «S~name~…» come from schema 1, the four-part
   * «start~b|f~mid~days» from the first site version (schema 0).
   */
  function readLink(text) {
    var m = /^(\d+)~(.*)$/.exec(text);
    if (m) return { schema: +m[1], body: m[2] };
    return { schema: /^[WS]~/.test(text) ? 1 : 0, body: text };
  }

  /**
   * Bring a plan decoded from a link of schema `schema` to the current
   * format through the same migrations as the stored data, then rewrite
   * renamed recipe ids. Returns null for a link of a newer schema or one the
   * migrations reject.
   */
  function importPlan(plan, schema, ctx) {
    if (!plan || schema > SCHEMA_VERSION) return null;
    var state;
    if (schema === 0) state = { schema: 0, plan: plan };
    else if (schema === 1) state = { schema: 1, current: null, plans: [plan] };
    else state = { schema: schema, current: null, plans: [plan] };
    try {
      var envelope = validate(migrate(state, ctx), ctx);
      return applyRenames(envelope, ctx.renames, ctx.known || {}).envelope.plans[0] || null;
    } catch (e) {
      return null;
    }
  }

  var api = {
    SCHEMA_VERSION: SCHEMA_VERSION,
    DATA_KEY: DATA_KEY,
    LEGACY_KEYS: LEGACY_KEYS,
    BACKUP_PREFIX: BACKUP_PREFIX,
    BACKUPS_KEPT: BACKUPS_KEPT,
    MIGRATIONS: MIGRATIONS,
    validPlan: validPlan,
    migrate: migrate,
    validate: validate,
    applyRenames: applyRenames,
    readStored: readStored,
    writeEnvelope: writeEnvelope,
    load: load,
    linkCode: linkCode,
    readLink: readLink,
    importPlan: importPlan,
  };
  root.StorageCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
