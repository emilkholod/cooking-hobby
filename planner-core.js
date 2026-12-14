/*
 * Planner engine: portions per slot, the weekly shopping list split into
 * shop trips, and the evening reminders. Pure functions over the data built
 * by tools/build.py (window.COOKBOOK) and a plan object; no DOM access, so
 * the same file runs in the browser and under node (tools/check_planner.js).
 *
 * Two kinds of plan, both with an optional display name and the shopping
 * ticks in `checks`:
 *   Week («Неделя»):
 *   { kind: 'week', start: 'YYYY-MM-DD', mainShop: 'before' | 'first', midDow: 0..6 | null,
 *     days: [ { b: Slot|null, l: Slot|null, d: Slot|null } × 7 ], checks: {} }
 *   Slot = { r: recipe id | 'left', p?: manual portions }
 *   'left' in a lunch slot means «разогреть запас» of the previous day's dinner.
 *   A plan without `kind` is a week (the shape saved before sets existed).
 *   Set of dishes («Набор блюд», a holiday or a weekend):
 *   { kind: 'set', date: 'YYYY-MM-DD', dishes: [ { r: recipe id, p?: manual portions } ], checks: {} }
 *   Every dish is cooked on `date` and bought at one shop the day before.
 * Day indexes count from `start` (week) or `date` (set), so −1 is the day before.
 */
(function (root) {
  'use strict';

  var SLOTS = ['b', 'l', 'd'];
  var SLOT_MEAL = { b: 'breakfast', l: 'lunch', d: 'dinner' };
  var SLOT_LABEL = { b: 'Завтрак', l: 'Обед', d: 'Ужин' };
  // Portions counted for a slot unless the user changes them; amounts are
  // scaled from the card's own portion count to these.
  var DEFAULT_PORTIONS = { b: 2, l: 2, d: 4 };
  var SET_PORTIONS = 2; // a set dish, any card: for two people
  var KIND_LABEL = { week: 'Неделя', set: 'Набор блюд' };
  var SECTIONS = [
    ['meat', 'Мясо и птица'],
    ['fish', 'Рыба'],
    ['dairy', 'Молочное и яйца'],
    ['veg', 'Овощи и фрукты'],
    ['greens', 'Зелень'],
    ['grocery', 'Бакалея и крупы'],
    ['canned', 'Консервы и соусы'],
    ['bread', 'Хлеб'],
    ['spices', 'Специи'],
    ['other', 'Прочее'],
  ];
  var WD = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
  var WD_FULL = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
  var MONTHS = ['янв.', 'февр.', 'марта', 'апр.', 'мая', 'июня', 'июля', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];

  function index(data) {
    if (!data._byId) {
      data._byId = {};
      data._byCode = {};
      data.recipes.forEach(function (r) {
        data._byId[r.id] = r;
        data._byCode[r.code] = r;
      });
    }
    return data._byId;
  }

  // ------------------------------------------------------------ dates

  function parseDate(iso) {
    var p = iso.split('-');
    return new Date(+p[0], +p[1] - 1, +p[2]);
  }

  function isoDate(date) {
    var m = date.getMonth() + 1;
    var d = date.getDate();
    return date.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d;
  }

  function isSet(plan) {
    return !!plan && plan.kind === 'set';
  }

  function dayDate(plan, i) {
    var date = parseDate(isSet(plan) ? plan.date : plan.start);
    date.setDate(date.getDate() + i);
    return date;
  }

  function dayLabel(plan, i) {
    var date = dayDate(plan, i);
    return WD[date.getDay()] + ', ' + date.getDate() + ' ' + MONTHS[date.getMonth()];
  }

  function nextMonday(today) {
    var date = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    var add = (8 - date.getDay()) % 7;
    date.setDate(date.getDate() + (add === 0 ? 7 : add));
    return isoDate(date);
  }

  /** The first Saturday after today: the default cooking day of a set. */
  function nextSaturday(today) {
    var date = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    date.setDate(date.getDate() + ((6 - date.getDay() + 7) % 7 || 7));
    return isoDate(date);
  }

  function emptyPlan(today) {
    var days = [];
    for (var i = 0; i < 7; i++) days.push({ b: null, l: null, d: null });
    return { kind: 'week', start: nextMonday(today || new Date()), mainShop: 'before', midDow: 3, days: days, checks: {} };
  }

  function emptySet(today) {
    return { kind: 'set', date: nextSaturday(today || new Date()), dishes: [], checks: {} };
  }

  function isEmpty(plan) {
    if (!plan) return true;
    if (isSet(plan)) return !plan.dishes.length;
    return plan.days.every(function (day) {
      return !day.b && !day.l && !day.d;
    });
  }

  /** «Неделя с 14 дек.», «Набор блюд на 31 дек.»: the name a plan gets when the user gives none. */
  function defaultName(plan) {
    var date = dayDate(plan, 0);
    var day = date.getDate() + ' ' + MONTHS[date.getMonth()];
    return isSet(plan) ? 'Набор блюд на ' + day : 'Неделя с ' + day;
  }

  /** Index (1..6) of the mid-week shop in the plan, or null for one shop a week. */
  function midIndex(plan) {
    if (plan.midDow === null || plan.midDow === undefined) return null;
    for (var i = 1; i < 7; i++) {
      if (dayDate(plan, i).getDay() === plan.midDow) return i;
    }
    return null;
  }

  function mainIndex(plan) {
    return plan.mainShop === 'first' ? 0 : -1;
  }

  // ------------------------------------------------------------ portions

  /**
   * Resolve every slot of the plan: the recipe, the portions counted, the
   * factors applied to the card's amounts and any warning to show; a slot
   * whose recipe left the collection resolves to { missing: true, id }.
   * mainFactor scales the amounts written for the card's base portions;
   * twoFactor scales the rows written «на двоих» (garnish for the people
   * eating the dinner tonight, not for the leftovers).
   */
  function resolve(data, plan) {
    var byId = index(data);
    if (isSet(plan)) {
      return plan.dishes.map(function (value) {
        return resolveDish(value, byId);
      });
    }
    var out = [];
    for (var i = 0; i < 7; i++) {
      var day = plan.days[i] || {};
      var row = {};
      SLOTS.forEach(function (slot) {
        row[slot] = resolveSlot(data, plan, i, slot, day[slot], byId);
      });
      out.push(row);
    }
    return out;
  }

  function prevDinner(plan, i, byId) {
    if (i === 0) return null;
    var slot = plan.days[i - 1] && plan.days[i - 1].d;
    return slot && byId[slot.r] ? byId[slot.r] : null;
  }

  function leftoversUsed(plan, i, dinner) {
    if (i >= 6) return false;
    var lunch = plan.days[i + 1] && plan.days[i + 1].l;
    if (!lunch) return false;
    if (lunch.r === 'left') return true;
    return lunch.r === dinner.pairedLunch;
  }

  function resolveSlot(data, plan, i, slot, value, byId) {
    if (!value) return null;
    if (value.r === 'left') {
      var source = prevDinner(plan, i, byId);
      return {
        left: true,
        source: source,
        portions: 2,
        mainFactor: 0,
        twoFactor: 0,
        auto: '',
        warn: source && source.meal === 'dinner' ? '' : 'Вчера нет ужина с запасом — разогревать нечего.',
      };
    }
    var r = byId[value.r];
    if (!r) return missingDish(value, DEFAULT_PORTIONS[slot]);
    var base = r.portions || 2;
    var portions = value.p || DEFAULT_PORTIONS[slot];
    var auto = '';
    var warn = '';
    var hint = '';
    var keep = 0; // portions put aside for tomorrow's lunch
    if (slot === 'd' && r.meal === 'dinner') {
      if (leftoversUsed(plan, i, r)) {
        keep = 2;
        auto = '2 сейчас и 2 в запас на обед';
      } else if (portions > 2) {
        hint = 'Запас на обед не используется — уменьшить до 2?';
      }
    } else if (slot === 'l' && r.meal === 'dinner') {
      auto = 'приготовить с нуля';
    } else if (r.remakeOf) {
      var yesterday = prevDinner(plan, i, byId);
      auto = 'только свои продукты, основа — вчерашний запас';
      if (slot !== 'l' || !yesterday || yesterday.id !== r.remakeOf) {
        var dinner = byId[r.remakeOf];
        warn = 'Нет запаса: приготовьте ужин «' + (dinner ? dinner.title : r.remakeOf) +
          '» накануне или выберите другое блюдо.';
      }
    }
    var eaters = Math.max(portions - keep, 0);
    return {
      recipe: r,
      portions: portions,
      manual: !!value.p,
      mainFactor: portions / base,
      twoFactor: r.meal === 'dinner' ? eaters / 2 : portions / base,
      auto: auto,
      warn: warn,
      hint: hint,
    };
  }

  /**
   * A slot whose recipe is no longer in the collection (removed with no
   * rename recorded): kept in the plan so the user sees it and picks another
   * dish, counted for nothing in the shopping list.
   */
  function missingDish(value, portions) {
    return {
      missing: true,
      id: value.r,
      portions: value.p || portions,
      manual: !!value.p,
      mainFactor: 0,
      twoFactor: 0,
      auto: '',
      warn: '',
      hint: '',
    };
  }

  /**
   * Resolve one dish of a set (a missing-dish marker for an unknown recipe). A dish counts
   * SET_PORTIONS (two people) unless the user changes it, whatever the card's
   * own portions: the card's amounts are scaled to that. Everyone eats on the
   * cooking day, so the «на двоих» rows of a dinner are scaled to all its
   * portions (once at the default 2). A lunch remake has no dinner the day
   * before to start from.
   */
  function resolveDish(value, byId) {
    if (!value) return null;
    var r = byId[value.r];
    if (!r) return missingDish(value, SET_PORTIONS);
    var portions = value.p || SET_PORTIONS;
    var remakeOf = r.remakeOf && byId[r.remakeOf];
    return {
      recipe: r,
      portions: portions,
      manual: !!value.p,
      mainFactor: portions / (r.portions || 2),
      twoFactor: r.meal === 'dinner' ? portions / 2 : portions / (r.portions || 2),
      auto: '',
      warn: r.remakeOf ? 'Это переделка: нужен запас ужина «' + (remakeOf ? remakeOf.title : r.remakeOf) +
        '», приготовленного накануне. Его продукты в список не попадут.' : '',
      hint: '',
    };
  }

  // ------------------------------------------------------------ shopping

  /** Call fn(resolvedSlot, dayIndex, slot) for every filled slot; a set's dishes are all on day 0. */
  function eachDish(plan, resolved, fn) {
    if (isSet(plan)) {
      resolved.forEach(function (s) {
        if (s) fn(s, 0, 'set');
      });
      return;
    }
    resolved.forEach(function (row, i) {
      SLOTS.forEach(function (slot) {
        if (row[slot]) fn(row[slot], i, slot);
      });
    });
  }

  /**
   * Build the shopping list of the plan.
   * Returns { shops: [ {key, label, dayIndex, sections: [ {key, label, lines} ]} ],
   *           pantry: [line], reminders: [ {day, when, text} ], resolved }.
   * Each line: { key, c, item, qty (base units, 0 when only «по вкусу»),
   *              notes, uses: [ {day, slot, title, qty, note} ], freeze, thawDay, late }.
   * A set has one shop, the day before its date; nothing is frozen for one
   * night, so an item that does not keep that long is flagged `late`
   * (buy it on the cooking day).
   */
  function shopping(data, plan) {
    index(data);
    var resolved = resolve(data, plan);
    var main = mainIndex(plan);
    var mid = isSet(plan) ? null : midIndex(plan);
    if (mid !== null && mid <= main) mid = null;
    var lines = {};
    var pantry = {};
    var reminders = [];

    eachDish(plan, resolved, function (s, i, slot) {
      if (s.left || s.missing) return;
      var r = s.recipe;
      (r.evening || []).forEach(function (task) {
        reminders.push({
          day: task.when === 'morning' ? i : i - 1,
          when: task.when,
          text: task.text,
          recipe: r.id,
        });
      });
      r.ing.forEach(function (ing) {
        var item = data.items[ing.c];
        var qty = ing.b === undefined ? 0 : ing.b * (ing.two ? s.twoFactor : s.mainFactor);
        if (ing.b !== undefined && qty <= 0) return;
        var use = {
          day: i,
          slot: slot,
          recipe: r.id,
          title: r.title,
          qty: qty,
          note: ing.b === undefined ? ing.note : '',
          opt: !!ing.opt,
        };
        if (item.pantry) {
          addUse(pantry, 'pantry|' + ing.c, ing.c, item, use, {});
          return;
        }
        var place = assign(item, i, main, mid);
        if (place.freeze && isSet(plan)) place = { shop: 'main', late: true };
        var key = place.shop + '|' + ing.c + (place.freeze ? '|f' : '');
        addUse(lines, key, ing.c, item, use, place);
      });
    });

    Object.keys(lines).forEach(function (key) {
      var line = lines[key];
      if (line.freeze) {
        var thaw = {};
        line.uses.forEach(function (u) {
          thaw[u.day] = true;
        });
        line.thawDays = Object.keys(thaw).map(Number).sort();
        line.thawDays.forEach(function (d) {
          reminders.push({
            day: d - 1,
            when: 'evening',
            text: 'переложить из морозилки в холодильник: ' + line.c.toLowerCase(),
            thaw: true,
          });
        });
      }
    });
    reminders.sort(function (a, b) {
      return a.day - b.day || (a.when === 'morning' ? -1 : 1) - (b.when === 'morning' ? -1 : 1);
    });

    var shops = [{ key: 'main', dayIndex: main, label: shopLabel(plan, main, true) }];
    if (mid !== null) shops.push({ key: 'mid', dayIndex: mid, label: shopLabel(plan, mid, false) });
    shops.forEach(function (shop) {
      shop.sections = SECTIONS.map(function (sec) {
        var secLines = Object.keys(lines)
          .filter(function (key) {
            return lines[key].shop === shop.key && lines[key].item.section === sec[0];
          })
          .map(function (key) {
            return lines[key];
          })
          .sort(byName);
        return { key: sec[0], label: sec[1], lines: secLines };
      }).filter(function (sec) {
        return sec.lines.length;
      });
    });
    var pantryLines = Object.keys(pantry).map(function (k) {
      return pantry[k];
    }).sort(byName);
    return { shops: shops, pantry: pantryLines, reminders: reminders, resolved: resolved };
  }

  function byName(a, b) {
    return a.c.localeCompare(b.c, 'ru');
  }

  function shopLabel(plan, i, isMain) {
    var date = dayDate(plan, i);
    var when = WD_FULL[date.getDay()] + ', ' + date.getDate() + ' ' + MONTHS[date.getMonth()];
    if (isSet(plan)) return 'Закупка накануне — ' + when;
    return (isMain ? 'Основная закупка' : 'Закупка в середине недели') + ' — ' + when;
  }

  /**
   * Decide at which shop an ingredient needed on day d is bought.
   * Fresh at the main shop when it keeps that long; otherwise fresh at the
   * mid-week shop; otherwise bought at the main shop and frozen when it
   * freezes; otherwise the latest shop with a «late» flag.
   */
  function assign(item, d, main, mid) {
    var keeps = item.fridge === undefined ? 999 : item.fridge;
    if (item.frozen || keeps >= 999 || d - main <= keeps) return { shop: 'main' };
    if (mid !== null && mid <= d && d - mid <= keeps) return { shop: 'mid' };
    if (item.freeze) return { shop: 'main', freeze: true };
    if (mid !== null && mid <= d) return { shop: 'mid', late: true };
    return { shop: 'main', late: true };
  }

  function addUse(map, key, c, item, use, place) {
    var line = map[key];
    if (!line) {
      line = map[key] = {
        key: key,
        c: c,
        item: item,
        qty: 0,
        notes: [],
        uses: [],
        shop: place.shop || 'pantry',
        freeze: !!place.freeze,
        late: !!place.late,
      };
    }
    line.qty += use.qty;
    if (use.note && line.notes.indexOf(use.note) < 0) line.notes.push(use.note);
    line.uses.push(use);
  }

  // ------------------------------------------------------------ formatting

  /**
   * A number the way the site writes it, never as a fraction glyph: a comma
   * before the decimals, trailing zeros dropped. Quarters keep two decimals
   * (0,25, 1,75); anything else is rounded to one (⅓ → 0,3, ⅔ → 0,7); a
   * positive amount too small to show reads as 0,1.
   */
  function fmtNum(x) {
    var hundredths = Math.round(x * 100);
    var value = hundredths % 25 === 0 ? hundredths / 100 : Math.round(x * 10) / 10;
    if (x > 0 && value === 0) value = 0.1;
    return String(value).replace('.', ',');
  }

  function roundTo(x, step) {
    return Math.max(step, Math.round(x / step) * step);
  }

  function decimal(x) {
    return String(Math.round(x * 10) / 10).replace('.', ',');
  }

  /** Format a quantity in base units the way it is bought: «1,1 кг», «450 г», «3 шт.». */
  function fmtQty(qty, unit) {
    if (!qty) return '';
    switch (unit) {
      case 'г':
        if (qty >= 1000) return decimal(qty / 1000) + ' кг';
        return (qty < 50 ? roundTo(qty, 5) : roundTo(qty, 10)) + ' г';
      case 'мл':
        if (qty >= 1000) return decimal(qty / 1000) + ' л';
        return (qty < 50 ? roundTo(qty, 5) : roundTo(qty, 10)) + ' мл';
      case 'ч. л.':
        if (qty >= 3) return fmtNum(qty / 3) + ' ст. л.';
        return fmtNum(qty) + ' ч. л.';
      case 'зубчик':
        return Math.ceil(qty - 1e-9) + ' ' + plural(Math.ceil(qty - 1e-9), 'зубчик', 'зубчика', 'зубчиков');
      case 'шт.':
        return (qty >= 3 ? Math.ceil(qty - 0.15) : fmtNum(qty)) + ' шт.';
      default:
        return fmtNum(qty) + ' ' + unit;
    }
  }

  function plural(n, one, few, many) {
    var m10 = n % 10;
    var m100 = n % 100;
    if (m10 === 1 && m100 !== 11) return one;
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
    return many;
  }

  /**
   * Text of a line's amount, just what is needed: «1,1 кг», «3 шт.», «по
   * вкусу». Items counted by the piece (item.whole: eggs, lemons, buns,
   * tortillas…) are rounded up to whole pieces for the line's shop.
   */
  function lineAmount(line) {
    var item = line.item;
    var text = fmtQty(item.whole && line.qty ? Math.ceil(line.qty - 1e-6) : line.qty, item.unit);
    if (!text) text = line.notes.join(', ') || 'по вкусу';
    else if (line.notes.length) text += ' + ' + line.notes.join(', ');
    return text;
  }

  function useLabel(plan, use) {
    if (isSet(plan)) return use.title;
    var date = dayDate(plan, use.day);
    return WD[date.getDay()] + ' · ' + use.title;
  }

  // ------------------------------------------------------------ share codes

  var ISO_DATE = /^\d{4}-\d\d-\d\d$/;

  /**
   * Escape the characters of a plan name that the share code or the URL hash
   * use as separators; everything else stays readable in the link.
   */
  function escapeName(name) {
    return String(name || '').replace(/[%~&#+?]/g, function (ch) {
      return '%' + ch.charCodeAt(0).toString(16).toUpperCase();
    });
  }

  function unescapeName(text) {
    try {
      return decodeURIComponent(text);
    } catch (e) {
      return text;
    }
  }

  function dishCode(v, byId) {
    if (!v) return '';
    var code = v.r === 'left' ? 'L' : byId[v.r] ? byId[v.r].code : '';
    return code && code + (v.p ? '*' + v.p : '');
  }

  /**
   * Read one dish code. A code no card carries is kept as the recipe id:
   * a reserve card's code is its id, so the import rewrites a renamed one
   * through the published renames and shows the rest as removed dishes.
   */
  function dishFromCode(data, code, allowLeft) {
    var pieces = code.split('*');
    var r = allowLeft && pieces[0] === 'L' ? 'left' : data._byCode[pieces[0]] ? data._byCode[pieces[0]].id : pieces[0];
    if (!r) return null;
    var dish = { r: r };
    var p = Math.round(+pieces[1]);
    if (p >= 1 && p <= 99) dish.p = p;
    return dish;
  }

  /**
   * Encode a plan compactly for the URL hash:
   *   week  W~name~start~b|f~midDow|n~days (days by «.», slots by «,»)
   *   set   S~name~date~dishes (dishes by «.»)
   * A dish is the card code with «*portions» when changed by hand; a dish
   * whose card is gone is left out. The schema version in front of the code
   * («2~W~…») is added and read by storage-core.js (linkCode, readLink).
   */
  function encode(data, plan) {
    var byId = index(data);
    if (isSet(plan)) {
      var dishes = plan.dishes.map(function (v) {
        return dishCode(v, byId);
      }).filter(Boolean).join('.');
      return ['S', escapeName(plan.name), plan.date, dishes].join('~');
    }
    var days = plan.days.map(function (day) {
      return SLOTS.map(function (slot) {
        return dishCode(day[slot], byId);
      }).join(',');
    }).join('.');
    var mid = plan.midDow === null || plan.midDow === undefined ? 'n' : plan.midDow;
    return ['W', escapeName(plan.name), plan.start, plan.mainShop === 'first' ? 'f' : 'b', mid, days].join('~');
  }

  /**
   * Read a share code back into a plan (without id; `name` is '' when the link
   * carries none). Also reads the four-part week code of the first version
   * of the site, start~b|f~mid~days. Returns null for an unreadable code.
   */
  function decode(data, text) {
    index(data);
    var parts = text.split('~');
    if (parts[0] === 'S' && parts.length === 4 && ISO_DATE.test(parts[2])) {
      var set = emptySet();
      set.name = unescapeName(parts[1]);
      set.date = parts[2];
      parts[3].split('.').forEach(function (code) {
        var dish = code && dishFromCode(data, code, false);
        if (dish) set.dishes.push(dish);
      });
      return set;
    }
    var name = '';
    if (parts[0] === 'W' && parts.length === 6) {
      name = unescapeName(parts[1]);
      parts = parts.slice(2);
    }
    if (parts.length !== 4 || !ISO_DATE.test(parts[0])) return null;
    var plan = emptyPlan();
    plan.name = name;
    plan.start = parts[0];
    plan.mainShop = parts[1] === 'f' ? 'first' : 'before';
    plan.midDow = /^[0-6]$/.test(parts[2]) ? +parts[2] : null;
    parts[3].split('.').slice(0, 7).forEach(function (dayText, i) {
      dayText.split(',').forEach(function (code, j) {
        if (!code || j > 2) return;
        var slot = dishFromCode(data, code, true);
        if (slot) plan.days[i][SLOTS[j]] = slot;
      });
    });
    return plan;
  }

  /**
   * Fill the plan with the menu days 7(n−1) … 7(n−1)+6 of the four-week menu:
   * each slot gets the card its menu card is for, or the card the menu table
   * links in that cell (a reserve dish, as on day 0) when no menu card is.
   */
  function template(data, plan, week) {
    var first = 7 * (week - 1);
    var byDay = {};
    var byId = index(data);
    Object.keys(data.weeks || {}).forEach(function (n) {
      data.weeks[n].rows.forEach(function (row) {
        row.cells.forEach(function (cell, j) {
          var id = cell.ids[0];
          if (id && byId[id] && j < SLOTS.length) byDay[row.day + SLOT_MEAL[SLOTS[j]][0]] = id;
        });
      });
    });
    data.recipes.forEach(function (r) {
      if (r.kind === 'calendar') byDay[r.day + r.meal[0]] = r.id;
    });
    for (var i = 0; i < 7; i++) {
      var n = first + i;
      plan.days[i] = {
        b: byDay[n + 'b'] ? { r: byDay[n + 'b'] } : null,
        l: byDay[n + 'l'] ? { r: byDay[n + 'l'] } : null,
        d: byDay[n + 'd'] ? { r: byDay[n + 'd'] } : null,
      };
    }
    return plan;
  }

  var api = {
    SLOTS: SLOTS,
    SLOT_MEAL: SLOT_MEAL,
    SLOT_LABEL: SLOT_LABEL,
    SECTIONS: SECTIONS,
    KIND_LABEL: KIND_LABEL,
    WD: WD,
    WD_FULL: WD_FULL,
    index: index,
    parseDate: parseDate,
    isoDate: isoDate,
    isSet: isSet,
    dayDate: dayDate,
    dayLabel: dayLabel,
    emptyPlan: emptyPlan,
    emptySet: emptySet,
    isEmpty: isEmpty,
    defaultName: defaultName,
    SET_PORTIONS: SET_PORTIONS,
    midIndex: midIndex,
    mainIndex: mainIndex,
    resolve: resolve,
    shopping: shopping,
    fmtQty: fmtQty,
    lineAmount: lineAmount,
    useLabel: useLabel,
    encode: encode,
    decode: decode,
    template: template,
  };
  root.PlannerCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
