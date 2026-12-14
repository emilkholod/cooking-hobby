#!/usr/bin/env node
/*
 * Smoke test of the planner engine: loads data/recipes.js, fills the plan
 * with a week of the menu and prints the shopping list per shop, the pantry
 * list and the reminders, and checks how amounts are written (comma
 * decimals, whole pieces, no pack hints); then does the same for a «Набор блюд» (a holiday
 * set cooked on 31 Dec) and checks the share codes of both kinds.
 * Usage: node tools/check_planner.js [week] [start]
 * (week 1–4, default 1; start date YYYY-MM-DD, default a Sunday like the menu).
 * Exits non-zero on the first failed expectation.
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

const week = +(process.argv[2] || 1);
const plan = core.emptyPlan(new Date(2026, 11, 13));
plan.start = process.argv[3] || '2026-12-13'; // a Sunday, as day 0 of the menu
core.template(data, plan, week);

const result = core.shopping(data, plan);
console.log(`Week ${week}, start ${plan.start}, mid-week shop day index ${core.midIndex(plan)}`);
result.resolved.forEach((row, i) => {
  const parts = core.SLOTS.map((s) => {
    const x = row[s];
    if (!x) return '—';
    if (x.left) return 'разогреть запас';
    return `${x.recipe.title.slice(0, 28)} [${x.portions}]${x.warn ? ' !' : ''}`;
  });
  console.log(`  ${core.dayLabel(plan, i)}: ${parts.join(' | ')}`);
});
let lineCount = 0;
for (const shop of result.shops) {
  console.log(`\n== ${shop.label}`);
  for (const sec of shop.sections) {
    console.log(`  -- ${sec.label}`);
    for (const line of sec.lines) {
      lineCount += 1;
      const days = [...new Set(line.uses.map((u) => core.WD[core.dayDate(plan, u.day).getDay()]))].join(',');
      const flags = (line.freeze ? ' [заморозить]' : '') + (line.late ? ' [купить ближе к дню]' : '');
      console.log(`     ${line.c} — ${core.lineAmount(line)} (${days})${flags}`);
    }
  }
}
console.log('\n== Проверить, что есть дома');
for (const line of result.pantry) console.log(`     ${line.c} — ${core.lineAmount(line)}`);
console.log('\n== Напоминания');
for (const r of result.reminders) {
  console.log(`     ${r.day < 0 ? 'накануне' : core.dayLabel(plan, r.day)} ${r.when === 'morning' ? 'утром' : 'вечером'}: ${r.text}`);
}
let failures = 0;
function expect(cond, what) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`);
  if (!cond) failures += 1;
}

// ------------------------------------------------------------ amounts: decimals, whole pieces, no pack hints
const FRACTION = /[½¼¾⅓⅔⅛⅙⅕⅜⅝⅞]/;
const DOT_DECIMAL = /\d\.\d/;
const PACK_HINT = /≈|купить|упаков|десят|банк|головк|пучк|пучок/;
const weekLines = [...result.shops.flatMap((s) => s.sections.flatMap((sec) => sec.lines)), ...result.pantry];
const amounts = weekLines.map((line) => `${line.c} — ${core.lineAmount(line)}`);
const badAmounts = weekLines.filter((line) => {
  const amount = core.lineAmount(line); // the product name may say «в банке»; only the amount is checked for hints
  return FRACTION.test(amount) || DOT_DECIMAL.test(amount) || PACK_HINT.test(amount);
}).map((line) => `${line.c} — ${core.lineAmount(line)}`);
expect(badAmounts.length === 0, `week ${week} amounts carry no fraction glyphs, no dot decimals and no pack hints (${amounts.length} lines${badAmounts.length ? '; bad: ' + badAmounts.slice(0, 5).join('; ') : ''})`);
const eggLines = weekLines.filter((line) => line.c === 'Яйца');
expect(eggLines.length > 0 && eggLines.every((line) => /^\d+ шт\.$/.test(core.lineAmount(line)) && Math.ceil(line.qty - 1e-6) >= line.qty - 1e-6),
  `eggs are whole pieces per shop, rounded up (${eggLines.map((l) => `${+l.qty.toFixed(2)} → ${core.lineAmount(l)}`).join(', ')})`);
const half = core.lineAmount({ item: data.items['Яйца'], qty: 2.5, notes: [] });
expect(half === '3 шт.', `2,5 eggs are bought as 3 (${half})`);
const formats = [[0.25, 'ч. л.', '0,25 ч. л.'], [1 / 3, 'ч. л.', '0,3 ч. л.'], [2 / 3, 'ч. л.', '0,7 ч. л.'], [1.5, 'ч. л.', '1,5 ч. л.'],
  [4.5, 'ч. л.', '1,5 ст. л.'], [1500, 'г', '1,5 кг'], [450, 'г', '450 г'], [0.75, 'стакан', '0,75 стакан'], [2, 'стакан', '2 стакан']];
const wrong = formats.filter(([q, unit, want]) => core.fmtQty(q, unit) !== want).map(([q, unit, want]) => `${q} ${unit} → ${core.fmtQty(q, unit)}, want ${want}`);
expect(wrong.length === 0, `amounts are comma decimals, at most two places, trailing zeros dropped${wrong.length ? ': ' + wrong.join('; ') : ''}`);

plan.name = 'Неделя ~ 1 & 100% #дом';
const code = core.encode(data, plan);
const back = core.decode(data, code);
const same = JSON.stringify(back.days) === JSON.stringify(plan.days);
console.log(`\nlines: ${lineCount}; share code ${code.length} chars`);
expect(same && back.start === plan.start && back.kind === 'week', 'week share code round trip');
expect(back.name === plan.name, `plan name with separators survives the code (${JSON.stringify(back.name)})`);
const legacy = [plan.start, 'b', plan.midDow, code.split('~')[5]].join('~');
const old = core.decode(data, legacy);
expect(old && old.kind === 'week' && old.name === '' && JSON.stringify(old.days) === JSON.stringify(plan.days),
  'four-part code of the first site version still decodes, without a name');

// ------------------------------------------------------------ «Набор блюд»
const set = core.emptySet(new Date(2026, 11, 13));
set.name = 'Новый год';
set.date = '2026-12-31';
set.dishes = [{ r: 'lasagna', p: 8 }, { r: 'day28-breakfast-adjarian-khachapuri' }, { r: 'tefteli' }, { r: 'gratin-dauphinois' }];
const sres = core.shopping(data, set);
console.log(`\nSet «${set.name}», cooking day ${core.dayLabel(set, 0)}`);
sres.resolved.forEach((s) => console.log(`  ${s.recipe.title} [${s.portions}]${s.warn ? ' ! ' + s.warn : ''}`));
for (const shop of sres.shops) {
  console.log(`\n== ${shop.label}`);
  for (const sec of shop.sections) {
    console.log(`  -- ${sec.label}`);
    for (const line of sec.lines) {
      console.log(`     ${line.c} — ${core.lineAmount(line)}${line.late ? ' [купить в день готовки]' : ''}`);
    }
  }
}
console.log('\n== Проверить, что есть дома');
for (const line of sres.pantry) console.log(`     ${line.c} — ${core.lineAmount(line)}`);
console.log('\n== Напоминания');
for (const r of sres.reminders) console.log(`     ${core.dayLabel(set, r.day)} ${r.when === 'morning' ? 'утром' : 'вечером'}: ${r.text}`);
console.log('');

const [lasagna, khachapuri, tefteli, gratin] = sres.resolved;
expect(lasagna.portions === 8 && lasagna.mainFactor === 2, `lasagna for 8 doubles the card's 4 portions (${lasagna.portions}, ×${lasagna.mainFactor})`);
expect(core.SET_PORTIONS === 2, 'set dishes default to 2 portions');
expect(khachapuri.portions === 2 && !khachapuri.manual && khachapuri.mainFactor === 2 / khachapuri.recipe.portions,
  `2-portion breakfast card counted ×1 (${khachapuri.portions} of ${khachapuri.recipe.portions}, ×${khachapuri.mainFactor})`);
expect(tefteli.portions === 2 && gratin.portions === 2 && tefteli.mainFactor === 0.5 && gratin.mainFactor === 0.5,
  '4-portion dinner cards default to 2 portions, ×½');
expect(tefteli.twoFactor === 1, 'dinner rows «на двоих» count once at the default 2 portions');
const ricePerCard = tefteli.recipe.ing.find((i) => i.c === 'Рис круглозёрный' && !i.two).b;
const riceLine = sres.shops[0].sections.flatMap((sec) => sec.lines).find((l) => l.c === 'Рис круглозёрный');
const riceUse = riceLine && riceLine.uses.find((u) => u.recipe === 'tefteli');
expect(riceUse && riceUse.qty === ricePerCard / 2, `tefteli rice scaled to half the card (${riceUse && riceUse.qty} of ${ricePerCard} g)`);
const borscht = core.resolve(data, { ...set, dishes: [{ r: 'day15-lunch-borscht' }] })[0];
expect(borscht.portions === 2 && Math.abs(borscht.mainFactor - 1 / 3) < 1e-9, `6-portion borscht defaults to 2 portions, ×⅓ (×${borscht.mainFactor.toFixed(3)})`);
const tefteli3 = core.resolve(data, { ...set, dishes: [{ r: 'tefteli', p: 3 }] })[0];
expect(tefteli3.manual && tefteli3.mainFactor === 0.75 && tefteli3.twoFactor === 1.5, 'the ± override still scales the card (3 portions: ×¾, «на двоих» ×1½)');
expect(sres.shops.length === 1 && sres.shops[0].dayIndex === -1, 'one shop, the day before');
expect(sres.shops[0].label === 'Закупка накануне — среда, 30 дек.', `shop label: ${sres.shops[0].label}`);
const allLines = sres.shops[0].sections.flatMap((sec) => sec.lines);
expect(allLines.length > 10 && allLines.every((l) => !l.freeze), `set lines are bought fresh, nothing frozen (${allLines.length} lines)`);
expect(allLines.some((l) => l.c === 'Фарш говяжий' && l.uses.length >= 2), 'beef mince of lasagna and tefteli is one line');
expect(sres.reminders.length > 0 && sres.reminders.every((r) => (r.day === -1 && r.when === 'evening') || (r.day === 0 && r.when === 'morning')),
  'reminders fall on the evening before or the cooking morning');
expect(sres.reminders.some((r) => r.text.includes('тесто')), 'khachapuri dough reminder is on the evening before');
const lateSet = core.shopping({ ...data, items: { ...data.items, 'Фарш говяжий': { ...data.items['Фарш говяжий'], fridge: 0, freeze: true } } }, set);
const mince = lateSet.shops[0].sections.flatMap((sec) => sec.lines).find((l) => l.c === 'Фарш говяжий');
expect(mince && mince.late && !mince.freeze, 'an item that does not keep one night is flagged for the cooking day, not frozen');
const remake = core.resolve(data, { ...set, dishes: [{ r: 'day02-lunch-paprikash-soup' }] })[0];
expect(!!remake.warn && remake.warn.includes('накануне'), 'a lunch remake in a set warns that it needs the dinner of the day before');

const scode = core.encode(data, set);
const sback = core.decode(data, scode);
expect(sback.kind === 'set' && sback.name === 'Новый год' && sback.date === '2026-12-31' &&
  JSON.stringify(sback.dishes) === JSON.stringify(set.dishes), `set share code round trip (${scode})`);
expect(core.decode(data, 'S~x~not-a-date~') === null && core.decode(data, 'garbage') === null, 'unreadable codes decode to null');
expect(core.defaultName(set) === 'Набор блюд на 31 дек.' && core.defaultName(plan) === 'Неделя с 13 дек.', 'default names');

console.log(failures ? `${failures} FAILED` : 'all planner checks passed');
process.exit(failures ? 1 : 0);
