#!/usr/bin/env python3
"""Build the cooking site data from the Markdown notes.

Reads the recipe cards (recipes/, reserve/), the menus, the weekly prep
plans, basics.md and reserve.md (only the group, level and time of the
reserve cards) from the folder above site/, and writes
site/data/recipes.js (recipe metadata with the dish types assigned in
tools/dish_types.json, normalised ingredient rows, the renamed card ids of
tools/renames.json and the site version), the pre-rendered HTML of every
page in a few chunks under site/data/pages/, and site/data/manifest.json
with the byte length and SHA-256 of each data file. It stamps the version
into boot.js and sw.js, gives sw.js the list of files to precache with
their checksums, and keeps tools/published_ids.json up to date. Standard
library only; the output depends only on the inputs, so re-running it on
unchanged notes changes nothing.

Usage:
    python3 tools/build.py                 # build and print the report
    python3 tools/build.py --dump-names F  # write raw ingredient names to F
"""

import argparse
import datetime
import hashlib
import json
import math
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import mdlite  # noqa: E402

TOOLS = Path(__file__).resolve().parent
SITE = TOOLS.parent
SRC = SITE.parent
OUT = SITE / 'data' / 'recipes.js'

MEALS = {
    'Завтрак': 'breakfast',
    'Обед': 'lunch',
    'Ужин': 'dinner',
    'Запасной ужин': 'dinner',
    'Запасной завтрак': 'breakfast',
    'Запасной гарнир': 'dinner',
    'Запас': 'extra',
    'Десерт': 'extra',
}

# Dish types, in the order of the chips on «Все рецепты» and in the picker:
# id used by the site → label used in tools/dish_types.json and on screen.
# A type describes the dish, not the meal it is eaten at.
DISH_TYPES = [
    ('porridge', 'Каши'),
    ('eggs', 'Блюда из яиц'),
    ('pancakes', 'Блины, оладьи, сырники'),
    ('soup', 'Супы'),
    ('main', 'Горячее'),
    ('side', 'Гарниры'),
    ('salad', 'Салаты'),
    ('sandwich', 'Сэндвичи и роллы'),
    ('baking', 'Выпечка и тесто'),
    ('snack', 'Закуски и соусы'),
    ('dessert', 'Десерты'),
]
DISH_TYPES_FILE = TOOLS / 'dish_types.json'

# A recipe id is its file name, and saved plans store ids. Renaming or
# removing a card is recorded in tools/renames.json (old id → new id, null
# for a removed card) and published as `renames`, so the site rewrites the
# old id in saved plans. tools/published_ids.json lists every id ever
# published; the build keeps it up to date and refuses to drop an id from it
# that renames.json does not account for.
RENAMES_FILE = TOOLS / 'renames.json'
PUBLISHED_IDS_FILE = TOOLS / 'published_ids.json'

# The site version is the date the published files last changed plus a short
# hash of them (the data and the app files below); sw.js gets the cache name
# cookbook-<version>, so every release installs a new service worker, and
# boot.js gets the version it asks the data files for. The version line of
# boot.js is blanked before hashing, since the build itself rewrites it.
APP_FILES = ['index.html', 'styles.css', 'boot.js', 'app.js', 'planner-core.js', 'storage-core.js', 'manifest.webmanifest']
ICON_FILES = ['icons/icon.svg', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png']
SW_FILE = SITE / 'sw.js'
SW_CACHE_LINE = re.compile(r"^var CACHE = '[^']*';$", re.MULTILINE)
SW_FILES_LINE = re.compile(r'^var FILES = \{.*?\};$', re.MULTILINE | re.DOTALL)  # one entry per line
BOOT_FILE = SITE / 'boot.js'
BOOT_VERSION_LINE = re.compile(r"^  var APP_VERSION = '[^']*';$", re.MULTILINE)

# The data is split so that no response is large: a tunnel or a flaky
# connection that cuts a long response cuts a 2 MB file far more often than a
# 300 KB one. data/recipes.js holds what lists, search and the planner need;
# the pre-rendered HTML of the pages sits in a few JSON chunks under
# data/pages/, fetched when a page is opened: one per menu week (its recipe
# pages and its prep plan), two for the pages of the reserve cards (dinners;
# everything else), one for «Основы». data/manifest.json lists the byte
# length and SHA-256 of every
# data file; boot.js and sw.js check each file against it before using or
# caching it.
PAGES_DIR = SITE / 'data' / 'pages'
MANIFEST_FILE = SITE / 'data' / 'manifest.json'

# Personal wording is removed by tools/private/redactions.json: per-file
# exact replacements plus a 'forbidden' pattern the output is checked
# against. The file is kept out of git because it quotes what it removes.
PRIVATE = TOOLS / 'private' / 'redactions.json'

FRACTIONS = {'½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125}
_NUM = r'(?:\d+(?:[.,]\d+)?\s?[½¼¾⅓⅔⅛]?|[½¼¾⅓⅔⅛])'
_RANGE = re.compile(rf'^({_NUM})(?:\s*(?:–|-|—|или)\s*({_NUM}))?')
UNIT_PATTERNS = [
    (r'кг\b', 'кг'),
    (r'г\b', 'г'),
    (r'мл\b', 'мл'),
    (r'л\b', 'л'),
    (r'шт\b\.?', 'шт.'),
    (r'ст\.\s*л\b\.?', 'ст. л.'),
    (r'ч\.\s*л\b\.?', 'ч. л.'),
    (r'зубч\w*', 'зубчик'),
    (r'пуч\w*', 'пучок'),
    (r'банк\w*', 'банка'),
    (r'горст\w*', 'горсть'),
    (r'ломт\w*', 'ломтик'),
    (r'веточ\w*', 'веточка'),
    (r'лист\w*', 'лист'),
    (r'(?:перо|пера|перьев)\b', 'перо'),
    (r'стеб\w*', 'стебель'),
    (r'кус\w*', 'кусок'),
    (r'дол\w*', 'долька'),
    (r'головк\w*', 'головка'),
    (r'кочан\w*', 'кочан'),
    (r'стакан\w*', 'стакан'),
    (r'cups?\b', 'cup'),
    (r'упаковк\w*|пачк\w*', 'упаковка'),
    (r'лаваш\w*|лепёш\w*|тортиль\w*|тушк\w*|багет\w*|лимон\w*|лайм\w*', 'шт.'),
    (r'(?:крупн|средн|небольш|маленьк|больш)\w*', 'шт.'),
    (r'(?:луковиц|картофелин|морковк|помидор|огур|яйц|желт|бел(?:ок|ка))\w*', 'шт.'),
]
UNQUANTIFIED = [
    ('по вкусу', 'по вкусу'),
    ('щепот', 'щепотка'),
    ('к подаче', 'к подаче'),
    ('для подачи', 'к подаче'),
    ('немного', 'немного'),
    ('несколько', 'немного'),
    ('по желанию', 'по желанию'),
    ('для смазывания', 'немного'),
    ('для жарки', 'немного'),
    ('для подпыла', 'немного'),
    ('щедр', 'по вкусу'),
]
_PREFIX = re.compile(
    r'^(?:~|≈|около|примерно|начните со?|до|не меньше|сок|цедра|ещё|по желанию,?'
    r'|с(?=\s*[\d½¼¾⅓⅔⅛])|по(?=\s*[\d½¼¾⅓⅔⅛]))\s*'
)
LEFTOVER_QTY = re.compile(r'^(весь|вся|всё|все|половина вчерашн|отложенн)', re.IGNORECASE)
# «~200 г из оставшейся середины кочана»: taken from another dish's remainder.
LEFTOVER_ANYWHERE = re.compile(r'\bиз оставш', re.IGNORECASE)
# «Не кладём (адаптация)», «здесь не кладём»: listed for reference, not used.
NOT_USED_QTY = re.compile(r'(?:^|[.;]\s*|здесь\s+)не кладём', re.IGNORECASE)
# A «К подаче» / «Для подачи» row naming several products is a list of
# serving suggestions to choose from, not a purchase.
SERVING_CHOICE = re.compile(r'^(?:к|для) подач')

# Citrus is bought by the fruit. Juice is converted by the catalog (ml per
# fruit: lemon ~40, lime ~25, orange ~80); zest takes a whole fruit unless the
# same recipe also juices it; wedges count 8 to a fruit. CITRUS_ZEST_TSP is
# the zest one fruit gives, in teaspoons.
CITRUS_ZEST_TSP = {'Лимон': 3, 'Лайм': 2, 'Апельсин': 4.5}
CITRUS_FRUIT = re.compile(rf'({_NUM})\s*(?:лимон|лайм|апельсин)\w*')
# A row with no number still costs fruit: wedges «к подаче» one per portion of
# the card, juice «по вкусу» or «несколько капель» a quarter of a fruit.
CITRUS_UNQ_JUICE = 0.25


# ---------------------------------------------------------------- helpers


def load_json(name: str) -> Any:
    path = TOOLS / name
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding='utf-8'))


def load_dish_types(recipe_ids: set[str]) -> dict[str, list[str]]:
    """Map every recipe id to its type ids from tools/dish_types.json.

    Fails the build when a card has no type, a type is unknown or listed
    twice, or the file names a card that does not exist, so a new card is
    never published without a type.
    """
    assigned = json.loads(DISH_TYPES_FILE.read_text(encoding='utf-8'))
    by_label = {label: type_id for type_id, label in DISH_TYPES}
    errors: list[str] = []
    result: dict[str, list[str]] = {}
    for card_id in sorted(recipe_ids):
        labels = assigned.get(card_id)
        if not labels:
            errors.append(f'no dish type for {card_id}')
            continue
        unknown = [label for label in labels if label not in by_label]
        if unknown:
            errors.append(f'unknown dish type for {card_id}: {unknown}')
        elif len(set(labels)) != len(labels):
            errors.append(f'dish type listed twice for {card_id}: {labels}')
        else:
            result[card_id] = [by_label[label] for label in labels]
    errors += [f'dish type for a missing card: {card_id}' for card_id in sorted(set(assigned) - recipe_ids)]
    if errors:
        for error in errors:
            print('  ! ' + error)
        known = ', '.join(label for _, label in DISH_TYPES)
        raise SystemExit(f'{DISH_TYPES_FILE.name}: {len(errors)} problem(s); known types: {known}')
    return result


def load_renames(recipe_ids: set[str]) -> dict[str, str | None]:
    """Map every old recipe id of tools/renames.json to the id it ends at.

    Follows chains (a → b, b → c gives a → c); null marks a removed card.
    Fails the build when an old id is still a card, a chain loops, or a chain
    ends at an id that is not a card.
    """
    raw: dict[str, str | None] = json.loads(RENAMES_FILE.read_text(encoding='utf-8')) if RENAMES_FILE.exists() else {}
    errors: list[str] = []
    result: dict[str, str | None] = {}
    for old in sorted(raw):
        if old in recipe_ids:
            errors.append(f'renamed card still exists: {old}')
            continue
        target = raw[old]
        seen = {old}
        while target is not None and target not in recipe_ids and target in raw and target not in seen:
            seen.add(target)
            target = raw[target]
        if target is not None and target in seen:
            errors.append(f'rename chain loops: {old}')
        elif target is not None and target not in recipe_ids:
            errors.append(f'rename target is not a card: {old} → {target}')
        else:
            result[old] = target
    if errors:
        for error in errors:
            print('  ! ' + error)
        raise SystemExit(f'{RENAMES_FILE.name}: {len(errors)} problem(s)')
    return result


def check_published_ids(recipe_ids: set[str], renames: dict[str, str | None]) -> list[str]:
    """Return the updated list of every id ever published.

    Fails the build when an id published before is neither a card nor in
    tools/renames.json: saved plans may hold it, and without the record the
    site could not tell a rename from a removal.
    """
    published = set(json.loads(PUBLISHED_IDS_FILE.read_text(encoding='utf-8'))) if PUBLISHED_IDS_FILE.exists() else set()
    gone = sorted(published - recipe_ids - set(renames))
    if gone:
        for card_id in gone:
            print(f'  ! card id published before is gone: {card_id}')
        raise SystemExit(
            f'{len(gone)} card id(s) disappeared: record each in {RENAMES_FILE.name} '
            '("old-id": "new-id", or null for a removed card)'
        )
    return sorted(published | recipe_ids | set(renames))


def app_version(payload: str) -> dict[str, str]:
    """Return the site version: {date, hash, version}.

    The hash covers the data and the app files; the date is the day that hash
    first appeared, kept from the previous data/recipes.js while the hash
    stays the same, so rebuilding unchanged notes rewrites nothing.
    """
    digest = hashlib.sha256(payload.encode('utf-8'))
    for name in APP_FILES:
        content = (SITE / name).read_bytes()
        if name == BOOT_FILE.name:
            content = BOOT_VERSION_LINE.sub("  var APP_VERSION = '';", content.decode('utf-8')).encode('utf-8')
        digest.update(content)
    short = digest.hexdigest()[:6]
    previous = re.search(r'"app":\{"date":"(\d{4}-\d\d-\d\d)","hash":"([0-9a-f]+)"', OUT.read_text(encoding='utf-8')) if OUT.exists() else None
    day = previous.group(1) if previous and previous.group(2) == short else datetime.date.today().isoformat()
    return {'date': day, 'hash': short, 'version': f'{day}-{short}'}


def replace_line(path: Path, pattern: re.Pattern[str], line: str) -> None:
    """Replace the one line of `path` that matches `pattern`; fails when there is not exactly one."""
    text = path.read_text(encoding='utf-8')
    if len(pattern.findall(text)) != 1:
        raise SystemExit(f'{path.name}: expected exactly one line matching {pattern.pattern}')
    write_if_changed(path, pattern.sub(lambda _: line, text))


def file_entry(rel: str) -> dict[str, Any]:
    """Byte length and SHA-256 (hex) of a published file, as the manifest lists it."""
    content = (SITE / rel).read_bytes()
    return {'bytes': len(content), 'sha256': hashlib.sha256(content).hexdigest()}


def write_if_changed(path: Path, text: str) -> None:
    """Write `text` unless the file already holds it; through a temp file, so a server never hands out half a file."""
    if path.exists() and path.read_text(encoding='utf-8') == text:
        return
    tmp = path.with_name(path.name + '.tmp')
    tmp.write_text(text, encoding='utf-8')
    tmp.replace(path)


def split_pages(data: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Move the pre-rendered HTML out of `data` into page chunks; return them by chunk name.

    Each recipe gets `page`, the chunk holding its {head, html, sources,
    leftoverHtml}; `docs` maps every other page (prep-<n>, basics) to its
    chunk. A menu card goes with its week (days 0–6, 7–13, 14–20, 21–27);
    a reserve dinner goes to `reserve`, any other reserve card (breakfasts,
    desserts, batch items) to `reserve-other`, so neither chunk grows large.
    """
    chunks: dict[str, dict[str, Any]] = {}

    def chunk(name: str) -> dict[str, Any]:
        return chunks.setdefault(name, {'recipes': {}, 'docs': {}})

    for recipe in data['recipes']:
        if recipe['kind'] == 'reserve':
            name = 'reserve' if recipe['meal'] == 'dinner' else 'reserve-other'
        else:
            name = f'week-{min(4, recipe["day"] // 7 + 1)}'
        page = {key: recipe.pop(key) for key in ('head', 'html', 'sources', 'leftoverHtml') if key in recipe}
        chunk(name)['recipes'][recipe['id']] = page
        recipe['page'] = name
    docs: dict[str, str] = {}
    for n, week in data['weeks'].items():
        chunk(f'week-{n}')['docs'][f'prep-{n}'] = {'html': week.pop('prep'), 'toc': week.pop('prepToc')}
        docs[f'prep-{n}'] = f'week-{n}'
    for name, page in data.pop('pages').items():
        chunk(name)['docs'][name] = page
        docs[name] = name
    data['docs'] = docs
    return chunks


def read_source(rel: str, redactions: dict[str, list[list[str]]]) -> str:
    """Read a note and apply its redactions; a redaction that no longer matches fails."""
    text = (SRC / rel).read_text(encoding='utf-8')
    for find, replace in redactions.get(rel, []):
        if find not in text:
            raise SystemExit(f'Redaction not found in {rel}: {find!r}')
        text = text.replace(find, replace)
    return text


def number(token: str) -> float:
    token = token.replace(' ', '').replace(',', '.')
    value = 0.0
    if token and token[-1] in FRACTIONS:
        value += FRACTIONS[token[-1]]
        token = token[:-1]
    if token:
        value += float(token)
    return value


def name_key(name: str) -> str:
    key = name.replace('**', '').strip().lower()
    key = re.sub(r'\s+', ' ', key)
    return key.rstrip(':. ')


# ---------------------------------------------------------------- links


class Links:
    """Turn note-to-note links into in-app hash routes."""

    def __init__(self, recipe_ids: set[str]) -> None:
        self.recipe_ids = recipe_ids

    def resolve(self, target: str) -> str | None:
        if target.startswith(('http://', 'https://')):
            return target
        path, _, anchor = target.partition('#')
        base = path.rsplit('/', 1)[-1]
        stem = base[:-3] if base.endswith('.md') else base
        if stem in self.recipe_ids:
            return f'#/r/{stem}'
        if stem == 'basics':
            # Through slugify, so an anchor written with a fraction glyph matches the heading id.
            return f'#/basics/{mdlite.slugify(anchor)}' if anchor else '#/basics'
        if stem == 'menu':
            return '#/week/1'
        if stem == 'menu-weeks-3-4':
            return '#/week/3'
        match = re.fullmatch(r'week-(\d)-prep', stem)
        if match:
            return f'#/week/{match.group(1)}/prep'
        if stem == 'reserve':
            return '#/recipes'  # reserve.md is not published; its dishes are listed with every other card
        return None  # README, ideas, authoring notes are not published


# ---------------------------------------------------------------- quantities


def parse_qty(text: str) -> dict[str, Any]:
    """Parse a free-text quantity cell.

    Returns status 'ok' with q/unit (upper bound of a range), alt (weights
    or volumes found in parentheses) and per (the amount is given per portion,
    «по 2 ст. л. на порцию», and is multiplied by the card's portions by the
    caller), 'unq' with a note for amounts that are
    not numbers («по вкусу», «щепотка»), 'leftover' for «весь контейнер» or
    «~200 г из оставшейся середины кочана»,
    or 'fail' when nothing could be read.
    """
    raw = text.strip()
    low = raw.lower()
    alt: list[tuple[float, str]] = []
    for paren in re.findall(r'\(([^)]*)\)', low):
        if re.search(r'оригинал|источник|у автора|автор', paren):
            continue
        for q, unit in re.findall(rf'~?\s*({_NUM})\s*(кг|г|мл|л|ст\. л\.|ч\. л\.)(?!\w)', paren):
            alt.append((number(q), unit))
    body = re.sub(r'\([^)]*\)', ' ', low)
    body = re.sub(r'\s+', ' ', body).strip()
    while True:
        stripped = _PREFIX.sub('', body, count=1).lstrip('~ ')
        if stripped == body:
            break
        body = stripped
    if LEFTOVER_QTY.match(body) or LEFTOVER_ANYWHERE.search(body):
        return {'status': 'leftover'}
    match = _RANGE.match(body)
    if match and re.match(r'\s*щепот', body[match.end():]):
        return {'status': 'unq', 'note': 'щепотка'}
    if not match:
        if body.startswith(('половин', 'пол ')):
            rest = re.sub(r'^\S+\s*', '', body)
            unit = _unit(rest)
            if unit:
                return {'status': 'ok', 'q': 0.5, 'unit': unit, 'alt': alt}
        for marker, note in UNQUANTIFIED:
            if marker in body:
                return {'status': 'unq', 'note': note}
        if body.startswith('горст'):
            return {'status': 'ok', 'q': 1.0, 'unit': 'горсть', 'alt': alt}
        if body.startswith('пучок'):
            return {'status': 'ok', 'q': 1.0, 'unit': 'пучок', 'alt': alt}
        if body.startswith(('зубчик', 'ломтик', 'веточк')):
            return {'status': 'ok', 'q': 1.0, 'unit': _unit(body), 'alt': alt}
        if alt:
            q, unit = alt[0]
            return {'status': 'ok', 'q': q, 'unit': unit, 'alt': []}
        if not re.search(r'[\d½¼¾⅓⅔⅛]', body):
            # No number at all: a serving suggestion or «рубленые» — listed without amount.
            return {'status': 'unq', 'note': 'по вкусу'}
        return {'status': 'fail'}
    q = number(match.group(2) or match.group(1))
    rest = body[match.end():].strip()
    unit = _unit(rest)
    if unit is None:
        # Skip one descriptive word: «1 плотная горсть», «4–5 верхних листиков».
        rest = re.sub(r'^[^\s,;]+\s*', '', rest)
        unit = _unit(rest)
    if unit is None:
        if re.match(r'^[,;]|^$', rest):
            unit = 'шт.'
        else:
            return {'status': 'fail'}
    per = bool(re.match(r'^[^,;]*?\bна (?:порцию|тарелку|человека)\b', rest))
    return {'status': 'ok', 'q': round(q, 4), 'unit': unit, 'alt': alt, 'per': per}


def _unit(rest: str) -> str | None:
    for pattern, unit in UNIT_PATTERNS:
        if re.match(pattern, rest):
            return unit
    return None


def to_base(item: dict[str, Any], q: float, unit: str) -> float | None:
    """Convert q of unit into the catalog item's base unit, or None."""
    base = item['unit']
    conv = item.get('conv', {})
    if unit == 'кг':
        q, unit = q * 1000, 'г'
    elif unit == 'л':
        q, unit = q * 1000, 'мл'
    elif unit == 'cup':
        q, unit = q * 240, 'мл'
    if unit == base:
        return q
    if unit in conv:
        return q * conv[unit]
    if base == 'мл' and unit in ('ст. л.', 'ч. л.', 'стакан'):
        return q * {'ст. л.': 15, 'ч. л.': 5, 'стакан': 200}[unit]
    if base == 'ч. л.' and unit == 'ст. л.':
        return q * 3
    if base == 'ст. л.' and unit == 'ч. л.':
        return q / 3
    if unit in ('ст. л.', 'ч. л.', 'стакан') and 'мл' in conv:
        ml = q * {'ст. л.': 15, 'ч. л.': 5, 'стакан': 200}[unit]
        return ml * conv['мл']
    if unit == 'мл' and base == 'г' and 'мл' in conv:
        return q * conv['мл']
    if unit == 'г' and base == 'мл' and 'г' in conv:
        return q * conv['г']
    return None


# ---------------------------------------------------------------- cards


def card_paths() -> list[tuple[str, Path]]:
    paths = [('calendar', p) for p in sorted((SRC / 'recipes').glob('*.md'))]
    paths += [('reserve', p) for p in sorted((SRC / 'reserve').glob('*.md'))]
    return paths


def first_header(lines: list[str]) -> tuple[str, str]:
    title = next(line[2:].strip() for line in lines if line.startswith('# '))
    header = next(line.strip() for line in lines if line.startswith('**'))
    return title, header


def extract_rows(lines: list[str]) -> list[dict[str, Any]]:
    """Return the raw rows of every «Продукт | Количество» table with its context."""
    rows: list[dict[str, Any]] = []
    heading = ''
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.startswith('#'):
            heading = line.lstrip('#').strip()
            i += 1
            continue
        if mdlite.is_table_start(lines, i) and mdlite.split_row(line)[0] == 'Продукт':
            label = ''
            j = i - 1
            while j >= 0 and not lines[j].strip():
                j -= 1
            if j >= 0 and not lines[j].startswith(('#', '|')) and not re.match(r'^\s*\d+\.', lines[j]):
                label = lines[j].strip()
            alternative = heading.startswith('Мультиварка')
            group = ''
            i += 2
            while i < len(lines) and lines[i].lstrip().startswith('|'):
                cells = mdlite.split_row(lines[i]) + ['', '', '']
                name, qty = cells[0], cells[1]
                i += 1
                if name.startswith('**') and not qty:
                    group = name.replace('**', '')
                    continue
                if alternative:
                    continue
                context = ' / '.join(x for x in (heading, label, group) if x)
                rows.append({'name': name, 'qty': qty, 'context': context})
            continue
        i += 1
    return rows


def citrus_kind(ing: dict[str, Any]) -> str:
    """Classify a citrus row as 'zest', 'wedge' or 'juice' by its name and quantity text."""
    text = f'{ing["raw"]} {ing["qty"]}'.lower()
    if 'цедр' in text and 'сок' not in text:
        return 'zest'
    if re.search(r'дол[ьеи]', text) or 'к подаче' in text:
        return 'wedge'
    return 'juice'


def apply_citrus(ingredients: list[dict[str, Any]], portions: int) -> None:
    """Set the fruit count of every lemon, lime and orange row of one recipe.

    Juice rows keep the catalog conversion. A row the parser left without an
    amount gets one: a number of fruits named anywhere in the text («сок ½
    лимона»), a whole fruit for «из второго лимона», one wedge per portion of
    the card, a quarter of a fruit for juice to taste. Zest rows of a fruit
    together round up to whole fruits, minus the fruit the same recipe juices,
    since that fruit is zested before it is squeezed.
    """
    for fruit, tsp_per_fruit in CITRUS_ZEST_TSP.items():
        rows = [ing for ing in ingredients if ing['c'] == fruit]
        if not rows:
            continue
        zest_rows: list[tuple[dict[str, Any], float]] = []
        juiced = 0.0
        for ing in rows:
            kind = citrus_kind(ing)
            if kind == 'zest':
                parsed = parse_qty(ing['qty'])
                if parsed['status'] == 'ok' and parsed['unit'] in ('ч. л.', 'ст. л.'):
                    tsp = parsed['q'] * (3 if parsed['unit'] == 'ст. л.' else 1)
                    zest_rows.append((ing, tsp / tsp_per_fruit))
                else:
                    zest_rows.append((ing, ing.get('b', 1.0)))
                continue
            if 'b' not in ing:
                low = ing['qty'].lower()
                named = CITRUS_FRUIT.search(low)
                if named:
                    ing['b'] = number(named.group(1))
                elif 'втор' in low:
                    ing['b'] = 1.0
                elif kind == 'wedge':
                    ing['b'] = portions / 8
                else:
                    ing['b'] = CITRUS_UNQ_JUICE
                ing.pop('note', None)
            if kind == 'juice':
                juiced += ing['b']
        zest = sum(share for _, share in zest_rows)
        if not zest:
            continue
        extra = max(0.0, math.ceil(zest - 1e-9) - juiced)
        for ing, share in zest_rows:
            ing['b'] = round(extra * share / zest, 3)
            ing.pop('note', None)


def parse_portions(card_id: str, meal: str, header: str, overrides: dict[str, Any]) -> int:
    if card_id in overrides.get('portions', {}):
        return overrides['portions'][card_id]
    if meal == 'dinner':
        return 4
    match = re.search(r'(\d+)(?:–\d+)?\s+(?:сытные\s+)?порц', header)
    return int(match.group(1)) if match else 2


def section_html(lines: list[str], title: str, links: Links) -> str:
    """Render the body of one ## section of a card, or '' when absent."""
    buf: list[str] = []
    inside = False
    for line in lines:
        if line.startswith('## '):
            if inside:
                break
            inside = line[3:].strip() == title
            continue
        if inside:
            buf.append(line)
    return mdlite.render('\n'.join(buf), links.resolve) if buf else ''


def parse_sources(lines: list[str]) -> list[dict[str, str]]:
    sources: list[dict[str, str]] = []
    seen: set[str] = set()
    capture = False
    for line in lines:
        if line.startswith('Источник'):
            capture = True
        elif capture and not re.match(r'^\s*\d+\.', line):
            capture = False
        if capture:
            for label, url in re.findall(r'\[([^\]]+)\]\((https?://[^)]+)\)', line):
                if url not in seen:
                    seen.add(url)
                    sources.append({'title': label, 'url': url})
    return sources


# ---------------------------------------------------------------- menus


def parse_menu(text: str, links: Links) -> tuple[dict[int, dict[str, Any]], str]:
    """Return the weeks of one menu note and the HTML of its preface sections."""
    weeks: dict[int, dict[str, Any]] = {}
    lines = text.split('\n')
    preface: list[str] = []
    current: dict[str, Any] | None = None
    i = 0
    while i < len(lines):
        line = lines[i]
        match = re.match(r'^## Неделя (\d)\s*—\s*(.*)$', line)
        if match:
            current = {'title': f'Неделя {match.group(1)}', 'subtitle': match.group(2), 'intro': '', 'rows': []}
            weeks[int(match.group(1))] = current
            i += 1
            continue
        if current is None:
            if not line.startswith('# '):
                preface.append(line)
            i += 1
            continue
        if mdlite.is_table_start(lines, i):
            i += 2
            while i < len(lines) and lines[i].startswith('|'):
                cells = mdlite.split_row(lines[i])
                day_match = re.match(r'(\d+),\s*(\S+)', cells[0])
                row = {'day': int(day_match.group(1)), 'wd': day_match.group(2), 'cells': []}
                for cell in cells[1:4]:
                    row['cells'].append(menu_cell(cell, links))
                current['rows'].append(row)
                i += 1
            continue
        if line.strip():
            current['intro'] += mdlite.inline(line.strip(), links.resolve)
        i += 1
    return weeks, mdlite.render('\n'.join(preface), links.resolve, heading_offset=1)


def menu_cell(cell: str, links: Links) -> dict[str, Any]:
    ids = [m for m in re.findall(r'\]\(([^)]+)\.md\)', cell)]
    ids = [x.rsplit('/', 1)[-1] for x in ids]
    main, sep, meta = cell.partition(' · ур.')
    return {
        'html': mdlite.inline(main.strip(), links.resolve),
        'meta': ('ур.' + meta).strip() if sep else '',
        'ids': ids,
    }


def parse_reserve_index(text: str) -> dict[str, dict[str, str]]:
    """Map reserve card id → group, level and time from the tables of reserve.md."""
    result: dict[str, dict[str, str]] = {}
    group = ''
    for line in text.split('\n'):
        if line.startswith('## '):
            group = line[3:].strip()
        if line.startswith('| [') and 'reserve/' in line:
            cells = mdlite.split_row(line)
            card = re.search(r'reserve/([\w-]+)\.md', cells[0]).group(1)
            result[card] = {'group': group, 'level': cells[1], 'time': cells[2]}
    return result


# ---------------------------------------------------------------- main build


def build(dump_names: str | None = None) -> int:
    if not PRIVATE.exists():
        raise SystemExit(f'{PRIVATE} is missing: without it personal wording would be published.')
    private = json.loads(PRIVATE.read_text(encoding='utf-8'))
    redactions = private['files']
    forbidden = re.compile(private['forbidden'], re.IGNORECASE)
    overrides = load_json('overrides.json')
    catalog = load_json('ingredients.json')
    items: dict[str, dict[str, Any]] = catalog.get('items', {})
    names: dict[str, Any] = catalog.get('names', {})

    paths = card_paths()
    recipe_ids = {p.stem for _, p in paths}
    dish_types = load_dish_types(recipe_ids)
    renames = load_renames(recipe_ids)
    published_ids = check_published_ids(recipe_ids, renames)
    links = Links(recipe_ids)

    menu1, preface1 = parse_menu(read_source('menu.md', redactions), links)
    menu2, preface2 = parse_menu(read_source('menu-weeks-3-4.md', redactions), links)
    weeks = {**menu1, **menu2}
    menu_meta: dict[str, str] = {}
    for week in weeks.values():
        for row in week['rows']:
            for cell in row['cells']:
                if cell['ids'] and cell['ids'][0] not in menu_meta and cell['meta']:
                    menu_meta[cell['ids'][0]] = cell['meta']
    reserve_text = read_source('reserve.md', redactions)
    reserve_index = parse_reserve_index(reserve_text)

    recipes: list[dict[str, Any]] = []
    stats = {'rows': 0, 'ok': 0, 'unq': 0, 'leftover': 0, 'skip': 0, 'fail': 0,
             'unmapped': 0, 'unconvertible': 0}
    problems: list[str] = []
    dump: dict[str, dict[str, Any]] = {}
    used_overrides: set[str] = set()

    for kind, path in paths:
        rel = f'{path.parent.name}/{path.name}'
        text = read_source(rel, redactions)
        lines = text.split('\n')
        title, header = first_header(lines)
        card_id = path.stem
        meal_word = re.match(r'\*\*([^,·]+?)(?:,|\s·)', header).group(1).strip()
        meal = MEALS[meal_word]
        day_match = re.search(r'день (\d+)', header)
        day = int(day_match.group(1)) if kind == 'calendar' and day_match else None
        level_match = re.search(r'уровень ([\d–]+)', header)
        recipe: dict[str, Any] = {
            'id': card_id,
            'title': title,
            'meal': meal,
            'kind': kind,
            'day': day,
            'level': level_match.group(1) if level_match else '',
            'portions': parse_portions(card_id, meal, header, overrides),
            'types': dish_types[card_id],
        }
        if kind == 'calendar':
            recipe['code'] = f'{day}{meal[0]}'
            meta = menu_meta.get(card_id, '')
            recipe['time'] = re.sub(r'^ур\.\s*[\d–]+\s*·\s*', '', meta)
        else:
            recipe['code'] = card_id
            info = reserve_index.get(card_id, {})
            recipe['time'] = info.get('time', '')
            recipe['group'] = info.get('group', '')
        if meal == 'lunch' and day is not None:
            dinner = re.search(rf'(day{day - 1:02d}-dinner-[\w-]+)\.md', text)
            if dinner:
                recipe['remakeOf'] = dinner.group(1)
        if meal == 'dinner':
            if kind == 'reserve':
                recipe['leftovers'] = '## Как использовать запас' in text
            else:
                recipe['leftovers'] = recipe['portions'] > 2
        if card_id in overrides.get('evening', {}):
            recipe['evening'] = overrides['evening'][card_id]
        recipe['sources'] = parse_sources(lines)

        body_lines = [line for line in lines if not line.startswith('# ')]
        header_index = body_lines.index(header)
        recipe['head'] = mdlite.inline(header.strip('*'), links.resolve)
        del body_lines[header_index]
        recipe['html'] = mdlite.render('\n'.join(body_lines), links.resolve)
        if kind == 'reserve' and recipe.get('leftovers'):
            recipe['leftoverHtml'] = section_html(lines, 'Как использовать запас', links)

        raw_rows = extract_rows(lines)
        for extra in overrides.get('extras', {}).get(card_id, []):
            raw_rows.append(dict(extra))
        ingredients: list[dict[str, Any]] = []
        for row in raw_rows:
            stats['rows'] += 1
            key = name_key(row['name'])
            okey = f'{card_id}|{row["name"]}'
            qty_text = row['qty']
            if okey in overrides.get('qty', {}):
                qty_text = overrides['qty'][okey]
                used_overrides.add(okey)
            parsed = parse_qty(qty_text)
            entry = dump.setdefault(key, {'names': [], 'samples': [], 'units': []})
            if row['name'] not in entry['names']:
                entry['names'].append(row['name'])
            if len(entry['samples']) < 4:
                entry['samples'].append(f'{card_id}: {row["qty"][:90]}')
            if parsed.get('unit') and parsed['unit'] not in entry['units']:
                entry['units'].append(parsed['unit'])
            # «Картофель (гарнир на двоих)» maps like «Картофель» unless named itself.
            target = row.get('c') or names.get(key) or names.get(
                re.sub(r'\s*\([^)]*\)', '', key).strip()
            )
            if parsed['status'] == 'leftover' or target == '-leftover':
                stats['leftover'] += 1
                continue
            serving_choice = (
                isinstance(target, list) and len(target) > 1
                and SERVING_CHOICE.match(key) and parsed['status'] != 'ok'
            )
            if target in ('-water', '-skip') or serving_choice or NOT_USED_QTY.search(qty_text):
                stats['skip'] += 1
                continue
            if target is None:
                stats['unmapped'] += 1
                if items:
                    problems.append(f'unmapped name: {card_id}: {row["name"]!r}')
                continue
            if parsed['status'] == 'fail':
                stats['fail'] += 1
                problems.append(f'unparsed qty: {okey} = {row["qty"]!r}')
                continue
            optional = 'по желанию' in (row['qty'] + row['context']).lower()
            two = recipe['meal'] == 'dinner' and bool(
                row.get('forTwo')
                or re.search(
                    r'на двоих|\(на ужин\)|на ужин\)', f'{row["context"]} {row["name"]}', re.IGNORECASE
                )
            )
            targets = target if isinstance(target, list) else [target]
            for canon in targets:
                if canon not in items:
                    problems.append(f'name {key!r} maps to unknown item {canon!r}')
                    continue
                ing: dict[str, Any] = {'c': canon, 'raw': row['name'], 'qty': row['qty']}
                if two:
                    ing['two'] = 1
                if optional:
                    ing['opt'] = 1
                if parsed['status'] == 'ok' and len(targets) == 1:
                    base = to_base(items[canon], parsed['q'], parsed['unit'])
                    if base is None:
                        for q, unit in parsed['alt']:
                            base = to_base(items[canon], q, unit)
                            if base is not None:
                                break
                    if base is None:
                        stats['unconvertible'] += 1
                        problems.append(
                            f'unconvertible: {okey} {parsed["q"]} {parsed["unit"]} → '
                            f'{canon} [{items[canon]["unit"]}]'
                        )
                        ing['note'] = row['qty'][:40]
                    else:
                        if parsed.get('per'):
                            base *= recipe['portions']
                        ing['b'] = round(base, 3)
                        stats['ok'] += 1
                else:
                    ing['note'] = parsed.get('note') or 'по вкусу'
                    if canon == targets[0]:
                        stats['unq'] += 1  # counted per table row, not per product named in it
                ingredients.append(ing)
        apply_citrus(ingredients, recipe['portions'])
        recipe['ing'] = ingredients
        recipes.append(recipe)

    if dump_names:
        Path(dump_names).write_text(json.dumps(dump, ensure_ascii=False, indent=1), encoding='utf-8')
        print(f'wrote {len(dump)} names to {dump_names}')

    for okey in overrides.get('qty', {}):
        if okey not in used_overrides:
            problems.append(f'stale qty override: {okey}')

    by_id = {r['id']: r for r in recipes}
    for recipe in recipes:
        if recipe.get('remakeOf'):
            dinner = by_id[recipe['remakeOf']]
            dinner['pairedLunch'] = recipe['id']

    pages = {
        'basics': render_doc('basics.md', redactions, links),
    }
    for n in range(1, 5):
        weeks[n]['prep'] = render_doc(f'week-{n}-prep.md', redactions, links)['html']
        weeks[n]['prepToc'] = render_doc(f'week-{n}-prep.md', redactions, links)['toc']
    weeks[1]['preface'] = preface1
    weeks[2]['preface'] = preface1
    weeks[3]['preface'] = preface2
    weeks[4]['preface'] = preface2

    recipes.sort(key=lambda r: r['title'].lower().replace('«', '').replace('ё', 'е'))
    used_items = sorted({ing['c'] for r in recipes for ing in r['ing']})
    data = {
        'recipes': recipes,
        'dishTypes': [{'id': type_id, 'label': label} for type_id, label in DISH_TYPES],
        'items': {name: public_item(items[name]) for name in used_items},
        'weeks': {str(k): v for k, v in sorted(weeks.items())},
        'pages': pages,
        'renames': renames,
    }
    check_forbidden(data, forbidden)

    version = None
    data_files: dict[str, dict[str, Any]] = {}
    if items:
        version = app_version(compact(data))
        data['app'] = version
        write_data(data, version['version'])
        data_files = json.loads(MANIFEST_FILE.read_text(encoding='utf-8'))['files']
        write_if_changed(PUBLISHED_IDS_FILE, json.dumps(published_ids, ensure_ascii=False, indent=1) + '\n')

    print(f'cards: {len(recipes)} (calendar {sum(r["kind"] == "calendar" for r in recipes)}, '
          f'reserve {sum(r["kind"] == "reserve" for r in recipes)})')
    print('dish types: ' + ', '.join(
        f'{label} {sum(type_id in r["types"] for r in recipes)}' for type_id, label in DISH_TYPES
    ))
    print('ingredient rows: ' + ', '.join(f'{k} {v}' for k, v in stats.items()))
    print(f'catalog items used: {len(used_items)}; data files: ' + ', '.join(
        f'{rel} {entry["bytes"] // 1024} KB' for rel, entry in data_files.items()
    ))
    print(f'renamed or removed card ids: {len(renames)}; site version: {version["version"] if version else "-"}')
    for problem in problems:
        print('  ! ' + problem)
    return 1 if problems else 0


def compact(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), sort_keys=True)


def write_data(data: dict[str, Any], version: str) -> None:
    """Write data/recipes.js, the page chunks and data/manifest.json, then stamp boot.js and sw.js.

    A chunk file left from an earlier build under a name no longer produced
    is removed. sw.js gets the cache name and the byte length and SHA-256 of
    every file it precaches; boot.js gets the version it requests the data
    files with.
    """
    chunks = split_pages(data)
    PAGES_DIR.mkdir(parents=True, exist_ok=True)
    # Indented so that a rebuild shows up in git as a readable diff; GitHub Pages compresses it anyway.
    write_if_changed(OUT, 'window.COOKBOOK = ' + json.dumps(data, ensure_ascii=False, indent=1, sort_keys=True) + ';\n')
    for name, chunk in chunks.items():
        write_if_changed(PAGES_DIR / f'{name}.json', compact(chunk))
    for stale in PAGES_DIR.glob('*.json'):
        if stale.stem not in chunks:
            stale.unlink()
    data_rels = ['data/recipes.js'] + [f'data/pages/{name}.json' for name in sorted(chunks)]
    manifest = {'version': version, 'files': {rel: file_entry(rel) for rel in data_rels}}
    write_if_changed(MANIFEST_FILE, json.dumps(manifest, ensure_ascii=False, indent=1) + '\n')
    replace_line(BOOT_FILE, BOOT_VERSION_LINE, f"  var APP_VERSION = '{version}';")
    precached = {'./': file_entry('index.html')}
    precached.update({rel: file_entry(rel) for rel in APP_FILES + ICON_FILES + ['data/manifest.json'] + data_rels})
    replace_line(SW_FILE, SW_CACHE_LINE, f"var CACHE = 'cookbook-{version}';")
    entries = ',\n'.join(f'  {json.dumps(rel)}: {json.dumps(precached[rel], sort_keys=True)}' for rel in sorted(precached))
    replace_line(SW_FILE, SW_FILES_LINE, 'var FILES = {\n' + entries + '\n};')


def public_item(item: dict[str, Any]) -> dict[str, Any]:
    keep = ('section', 'unit', 'fridge', 'freeze', 'frozen', 'pantry', 'whole')
    return {k: item[k] for k in keep if k in item}


def render_doc(rel: str, redactions: dict[str, list[list[str]]], links: Links) -> dict[str, Any]:
    text = read_source(rel, redactions)
    lines = [line for line in text.split('\n') if not line.startswith('# ')]
    toc = [
        {'id': mdlite.slugify(line[3:].strip()), 'title': re.sub(r'^\d+\.\s*', '', line[3:].strip())}
        for line in lines
        if line.startswith('## ')
    ]
    return {'html': mdlite.render('\n'.join(lines), links.resolve), 'toc': toc}


def check_forbidden(data: dict[str, Any], forbidden: re.Pattern[str]) -> None:
    """Fail the build when personal wording survived the redactions."""
    blob = json.dumps(data, ensure_ascii=False)
    hits = sorted({m.group(0) for m in forbidden.finditer(blob)})
    if hits:
        for m in list(forbidden.finditer(blob))[:20]:
            print('  forbidden:', blob[max(0, m.start() - 80):m.end() + 40].replace('\n', ' '))
        raise SystemExit(f'Personal wording left in the output: {hits}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--dump-names')
    args = parser.parse_args()
    sys.exit(build(args.dump_names))
