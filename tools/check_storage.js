#!/usr/bin/env node
/*
 * Unit checks of storage-core.js in node, against an in-memory storage: every
 * migration step, the load from each legacy key, a load that finds nothing to
 * do, renamed and unknown recipe ids, a failing migration (data untouched,
 * backup kept), a newer schema, an unreadable value, the backup limit and
 * the schema version of share links.
 * Usage: node tools/check_storage.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const site = path.resolve(__dirname, '..');
const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(site, 'data/recipes.js'), 'utf8'), sandbox);
const data = sandbox.window.COOKBOOK;
const core = require(path.join(site, 'planner-core.js'));
const S = require(path.join(site, 'storage-core.js'));

let failures = 0;
function expect(cond, what) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`);
  if (!cond) failures += 1;
}

/** localStorage stand-in; `refuse` makes setItem throw for keys it matches. */
function memoryStorage(seed, refuse) {
  const map = new Map(Object.entries(seed || {}));
  return {
    map,
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (refuse && refuse(k)) throw new Error('quota');
      map.set(k, String(v));
    },
    removeItem: (k) => map.delete(k),
  };
}

const byId = core.index(data);
let counter = 0;
function ctx(extra) {
  return {
    newId: () => 'id' + (++counter),
    defaultName: core.defaultName,
    appVersion: data.app.version,
    now: () => '2026-12-14T10:00:00.000Z',
    renames: data.renames,
    known: byId,
    ...extra,
  };
}

const weekV1 = core.template(data, core.emptyPlan(new Date(2026, 11, 13)), 1);
delete weekV1.kind;
delete weekV1.name;
weekV1.start = '2026-12-13';
weekV1.checks = { 'main|Лук репчатый': true };
const setPlan = { kind: 'set', id: 'pset', name: 'Новый год', date: '2026-12-31', dishes: [{ r: 'lasagna', p: 8 }], checks: { 'main|Сыр': true } };

// ------------------------------------------------------------ migrations as pure functions
expect(S.SCHEMA_VERSION === S.MIGRATIONS.length, `SCHEMA_VERSION ${S.SCHEMA_VERSION} equals the number of migrations`);
const s0 = { schema: 0, plan: weekV1 };
const s0copy = JSON.stringify(s0);
const s1 = S.migrate(s0, ctx(), S.MIGRATIONS.slice(0, 1));
expect(s1.schema === 1 && s1.plans.length === 1 && s1.current === s1.plans[0].id && JSON.stringify(s0) === s0copy,
  'migration 0 → 1: the single plan becomes the open plan of a list, the input is not changed');
const s2 = S.migrate(s1, ctx());
expect(s2.schema === 2 && s2.plans[0].kind === 'week' && s2.plans[0].name === 'Неделя с 13 дек.' && s2.current === s2.plans[0].id &&
  'app' in s2 && 'savedAt' in s2, 'migration 1 → 2: the envelope, the plan with kind and default name');
const full = S.migrate(s0, ctx());
expect(JSON.stringify(full.plans[0].days) === JSON.stringify(weekV1.days) && full.plans[0].checks['main|Лук репчатый'],
  'v1 plan → envelope keeps dishes and ticks');
expect(S.migrate(S.migrate(s0, ctx()), ctx()).schema === 2, 'an envelope at SCHEMA_VERSION goes through no migration');
const setOnly = S.migrate({ schema: 0, plan: setPlan }, ctx());
expect(setOnly.plans.length === 0, 'migration 0 → 1 takes only a week: the first version had no sets');
const extra = S.MIGRATIONS.concat([(st) => ({ ...st, schema: 3, plans: st.plans.map((p) => ({ ...p, note: '' })) })]);
const s3 = S.migrate(s2, ctx(), extra);
expect(s3.schema === 3 && s3.plans[0].note === '' && JSON.stringify(s3.plans[0].days) === JSON.stringify(s2.plans[0].days),
  'envelope n → n + 1: a next migration runs only its own step on an envelope at n');
let threw = false;
try {
  S.migrate(s2, ctx(), S.MIGRATIONS.concat([(st) => ({ ...st, schema: 5 })]));
} catch (e) {
  threw = true;
}
expect(threw, 'a migration that skips a schema number is rejected');

// ------------------------------------------------------------ load from each stored format
counter = 0;
let st = memoryStorage({ 'cookbook.plan.v1': JSON.stringify(weekV1) });
let res = S.load(st, ctx());
let env = JSON.parse(st.getItem(S.DATA_KEY));
expect(res.status === 'migrated' && env.schema === 2 && env.plans.length === 1 && env.current === env.plans[0].id &&
  JSON.stringify(env.plans[0].days) === JSON.stringify(weekV1.days), 'load: cookbook.plan.v1 → envelope with the same dishes, open');
expect(env.app === data.app.version && env.savedAt === '2026-12-14T10:00:00.000Z', `envelope carries the site version (${env.app}) and savedAt`);
expect(st.getItem('cookbook.backup.0') === JSON.stringify(weekV1) && st.getItem('cookbook.plan.v1') === null,
  'raw v1 value kept as cookbook.backup.0, the legacy key removed');
const afterFirst = JSON.stringify([...st.map]);
res = S.load(st, ctx({ now: () => 'later' }));
expect(res.status === 'ok' && JSON.stringify([...st.map]) === afterFirst, 'second load: nothing migrated, nothing written');

const v2 = { current: 'pset', plans: [{ ...weekV1, kind: 'week', id: 'pweek', name: 'Моя неделя' }, setPlan] };
st = memoryStorage({ 'cookbook.plans.v2': JSON.stringify(v2), 'cookbook.plan.v1': JSON.stringify(weekV1) });
res = S.load(st, ctx());
env = JSON.parse(st.getItem(S.DATA_KEY));
expect(res.status === 'migrated' && env.current === 'pset' && env.plans.map((p) => p.id).join() === 'pweek,pset' &&
  env.plans[0].name === 'Моя неделя' && JSON.stringify(env.plans[1].dishes) === JSON.stringify(setPlan.dishes) &&
  env.plans[1].checks['main|Сыр'], 'load: cookbook.plans.v2 → envelope, ids, names, open plan, dishes and ticks identical');
expect(st.getItem('cookbook.backup.1') === JSON.stringify(v2) && st.getItem('cookbook.backup.0') === JSON.stringify(weekV1) &&
  st.getItem('cookbook.plans.v2') === null && st.getItem('cookbook.plan.v1') === null,
  'the v2 list and the old v1 copy become backups 1 and 0, legacy keys removed');

// ------------------------------------------------------------ renamed and removed recipes
const renamedPlan = core.emptyPlan(new Date(2026, 11, 13));
renamedPlan.id = 'pr';
renamedPlan.name = 'Старые названия';
renamedPlan.days[0].d = { r: 'day14-dinner-chicken-kiev', p: 3 };
renamedPlan.days[1].l = { r: 'day14-lunch-plov-stuffed-peppers' };
renamedPlan.days[2].d = { r: 'no-such-card-any-more' };
renamedPlan.days[3].l = { r: 'left' };
const ren = S.applyRenames(S.validate({ plans: [renamedPlan] }, ctx()), data.renames, byId);
const rd = ren.envelope.plans[0].days;
expect(ren.changed && rd[0].d.r === 'day14-dinner-stuffed-chicken-spinach' && rd[0].d.p === 3 && rd[1].l.r === 'day14-lunch-plov-stuffed-zucchini',
  'renamed ids rewritten to the new cards, portions kept');
expect(rd[2].d.r === 'no-such-card-any-more' && ren.missing.length === 1 && ren.missing[0].r === 'no-such-card-any-more' && rd[3].l.r === 'left',
  'an unknown id is kept and flagged as missing; «left» is not a recipe');
const resolved = core.resolve(data, ren.envelope.plans[0]);
expect(resolved[2].d.missing && resolved[2].d.id === 'no-such-card-any-more', 'planner-core resolves the unknown id to a missing dish');
const withMissing = core.shopping(data, ren.envelope.plans[0]);
const withoutPlan = JSON.parse(JSON.stringify(ren.envelope.plans[0]));
withoutPlan.days[2].d = null;
const without = core.shopping(data, withoutPlan);
const keys = (r) => r.shops.flatMap((s) => s.sections.flatMap((x) => x.lines.map((l) => l.key + '=' + l.qty))).join();
expect(keys(withMissing) === keys(without), 'the missing dish adds nothing to the shopping list');
const setMissing = core.resolve(data, { ...setPlan, dishes: [{ r: 'gone' }, { r: 'lasagna' }] });
expect(setMissing[0].missing && setMissing[1].recipe.id === 'lasagna', 'a set dish with an unknown id resolves to a missing dish');
expect(!S.applyRenames(S.validate({ plans: [setPlan] }, ctx()), data.renames, byId).changed, 'a plan with current ids is not changed');

st = memoryStorage({ [S.DATA_KEY]: JSON.stringify({ schema: 2, app: 'old', savedAt: 'x', current: 'pr', plans: [renamedPlan] }) });
res = S.load(st, ctx());
env = JSON.parse(st.getItem(S.DATA_KEY));
expect(env.plans[0].days[0].d.r === 'day14-dinner-stuffed-chicken-spinach' && res.missing.length === 1 && st.getItem('cookbook.backup.2') === null,
  'load rewrites renamed ids in a current envelope and saves it without a schema backup');

// ------------------------------------------------------------ failing migration, newer schema, unreadable value
// A site of schema 3 whose migration 2 → 3 throws, loading the envelope of today's site.
const boom = S.MIGRATIONS.concat([() => {
  throw new Error('broken step');
}]);
const stored = JSON.stringify({ schema: 2, app: 'old', savedAt: 'x', current: 'pset', plans: [setPlan] });
st = memoryStorage({ [S.DATA_KEY]: stored });
res = S.load(st, ctx(), boom);
expect(res.status === 'failed' && res.locked, 'a migration that throws: status «failed», the app may not write');
expect(st.getItem(S.DATA_KEY) === stored && st.getItem('cookbook.backup.2') === stored,
  'after a failed migration the stored envelope is untouched and its backup is kept');
expect(res.envelope.plans.length === 1 && res.envelope.plans[0].dishes[0].r === 'lasagna', 'the app goes on with the old plans read in memory');
st = memoryStorage({ 'cookbook.plans.v2': JSON.stringify(v2) });
res = S.load(st, ctx(), [S.MIGRATIONS[0], () => {
  throw new Error('broken step');
}]);
expect(res.status === 'failed' && st.getItem('cookbook.plans.v2') === JSON.stringify(v2) && st.getItem(S.DATA_KEY) === null &&
  st.getItem('cookbook.backup.1') === JSON.stringify(v2), 'a failing step from a legacy key leaves that key untouched, with its backup');

st = memoryStorage({ 'cookbook.plans.v2': JSON.stringify(v2) }, (k) => k.startsWith(S.BACKUP_PREFIX));
res = S.load(st, ctx());
expect(res.locked && st.getItem(S.DATA_KEY) === null && st.getItem('cookbook.plans.v2') === JSON.stringify(v2),
  'no migrated envelope is written when the backup cannot be stored');

const newer = JSON.stringify({ schema: 9, app: 'future', savedAt: 'x', current: 'pset', plans: [setPlan], extra: 1 });
st = memoryStorage({ [S.DATA_KEY]: newer });
res = S.load(st, ctx());
expect(res.status === 'newer' && res.locked && st.getItem(S.DATA_KEY) === newer && res.envelope.plans.length === 1,
  'data of a newer schema is read in memory and never overwritten');

st = memoryStorage({ [S.DATA_KEY]: '{not json' });
res = S.load(st, ctx());
expect(res.status === 'failed' && !res.locked && st.getItem('cookbook.backup.unreadable') === '{not json' &&
  JSON.parse(st.getItem(S.DATA_KEY)).plans.length === 0, 'an unreadable value moves to cookbook.backup.unreadable, the list starts empty');

st = memoryStorage();
res = S.load(st, ctx());
expect(res.status === 'empty' && JSON.parse(st.getItem(S.DATA_KEY)).schema === S.SCHEMA_VERSION, 'first visit writes an empty envelope');

// ------------------------------------------------------------ backup limit
st = memoryStorage({ 'cookbook.backup.0': 'a', 'cookbook.backup.1': 'b', [S.DATA_KEY]: stored });
res = S.load(st, ctx(), S.MIGRATIONS.concat([(x) => ({ ...x, schema: 3 })]));
const backups = [...st.map.keys()].filter((k) => k.startsWith(S.BACKUP_PREFIX)).sort();
expect(backups.join() === 'cookbook.backup.1,cookbook.backup.2' && st.getItem('cookbook.backup.2') === stored &&
  JSON.parse(st.getItem(S.DATA_KEY)).schema === 3, `migration 2 → 3 backs up the envelope; only the last ${S.BACKUPS_KEPT} backups are kept (${backups.join(', ')})`);

// ------------------------------------------------------------ share links
const body = core.encode(data, { ...renamedPlan, name: 'Ссылка' });
expect(S.linkCode(body) === S.SCHEMA_VERSION + '~' + body, `link code starts with the schema version (${S.linkCode(body).slice(0, 8)}…)`);
const parsed = S.readLink(S.linkCode(body));
expect(parsed.schema === S.SCHEMA_VERSION && parsed.body === body, 'readLink splits the version off');
expect(S.readLink(body).schema === 1 && S.readLink('2026-12-13~b~3~...').schema === 0, 'unversioned links read as schema 1 (W/S) and 0 (four-part)');
const oldReserve = { ...setPlan, dishes: [{ r: 'lasagna' }] };
const oldCode = core.encode(data, oldReserve).replace('~lasagna', '~some-old-reserve-id');
const imported = S.importPlan(core.decode(data, oldCode), 1, ctx({ renames: { ...data.renames, 'some-old-reserve-id': 'lasagna' } }));
expect(imported && imported.dishes[0].r === 'lasagna' && imported.kind === 'set', 'an old link with a renamed reserve code imports under the new id');
const legacyWeek = core.encode(data, { ...weekV1, kind: 'week', name: '' }).split('~').slice(2).join('~');
const fromV1 = S.importPlan(core.decode(data, legacyWeek), S.readLink(legacyWeek).schema, ctx());
expect(fromV1 && fromV1.kind === 'week' && fromV1.name === 'Неделя с 13 дек.' && JSON.stringify(fromV1.days) === JSON.stringify(weekV1.days),
  'a four-part link of the first version runs migrations 0 → 1 → 2');
expect(S.importPlan(core.decode(data, body), 99, ctx()) === null, 'a link of a newer schema is not imported');

console.log(failures ? `${failures} FAILED` : 'all storage checks passed');
process.exit(failures ? 1 : 0);
