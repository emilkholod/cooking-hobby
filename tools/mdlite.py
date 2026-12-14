"""Convert the Markdown subset used by the cooking notes into HTML.

The notes use only: ATX headings (#, ##, ###), paragraphs, **bold**,
[links](target), pipe tables and ordered lists nested by four spaces.
Links are passed through a resolver callback so that links between the
notes can be turned into in-app routes. Fraction glyphs of the notes are
written as comma decimals («1½» → «1,5»), the way the site shows numbers.
"""

import html
import re
from collections.abc import Callable

LinkResolver = Callable[[str], str | None]

_TABLE_SEP = re.compile(r'^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$')
_LIST_ITEM = re.compile(r'^( *)(\d+)\.\s+(.*)$')
_HEADING = re.compile(r'^(#{1,6})\s+(.*?)\s*#*\s*$')
_LINK = re.compile(r'\[([^\]]+)\]\(([^)\s]+)\)')
_BOLD = re.compile(r'\*\*(.+?)\*\*')
# The site shows no fraction glyphs: each becomes the decimals after a comma (thirds rounded).
FRACTION_DECIMALS = {'½': '5', '¼': '25', '¾': '75', '⅓': '3', '⅔': '7', '⅛': '1', '⅙': '17'}
_FRACTION = re.compile('(\\d*)([' + ''.join(FRACTION_DECIMALS) + '])')


def decimals(text: str) -> str:
    """Write the fraction glyphs of a text as comma decimals: «1½» → «1,5», «½–¾» → «0,5–0,75»."""
    return _FRACTION.sub(lambda m: f'{m.group(1) or "0"},{FRACTION_DECIMALS[m.group(2)]}', text)


def slugify(text: str) -> str:
    """Return the GitHub-style anchor of a heading text, fractions as decimals without the comma (½ → 05)."""
    text = decimals(re.sub(r'\[([^\]]+)\]\([^)]*\)', r'\1', text))
    text = text.replace('**', '').lower().strip()
    text = re.sub(r'[^\w\- ]', '', text)
    return text.replace(' ', '-')


def inline(text: str, resolve: LinkResolver) -> str:
    """Render bold text and links of one line; everything else is escaped, fractions become decimals."""
    text = decimals(text)
    links: list[str] = []

    def stash(match: re.Match[str]) -> str:
        label = _bold(html.escape(match.group(1), quote=False))
        href = resolve(match.group(2))
        if href is None:
            rendered = label
        elif href.startswith('http'):
            rendered = (
                f'<a href="{html.escape(href)}" target="_blank" rel="noopener">{label}</a>'
            )
        else:
            rendered = f'<a href="{html.escape(href)}">{label}</a>'
        links.append(rendered)
        return f'\x00{len(links) - 1}\x00'

    body = _bold(html.escape(_LINK.sub(stash, text), quote=False))
    return re.sub('\x00(\\d+)\x00', lambda m: links[int(m.group(1))], body)


def _bold(escaped: str) -> str:
    return _BOLD.sub(r'<strong>\1</strong>', escaped)


def split_row(line: str) -> list[str]:
    """Split a pipe-table row into stripped cells."""
    line = line.strip()
    if line.startswith('|'):
        line = line[1:]
    if line.endswith('|'):
        line = line[:-1]
    return [cell.strip() for cell in line.split('|')]


def is_table_start(lines: list[str], i: int) -> bool:
    return (
        lines[i].lstrip().startswith('|')
        and i + 1 < len(lines)
        and bool(_TABLE_SEP.match(lines[i + 1].strip()))
    )


def render(md: str, resolve: LinkResolver, heading_offset: int = 0) -> str:
    """Render a whole Markdown document.

    heading_offset shifts heading levels down (1 turns # into <h2>), so a
    note can be embedded under the page's own title.
    """
    lines = md.replace('\r\n', '\n').split('\n')
    out: list[str] = []
    i = 0
    para: list[str] = []

    def flush_para() -> None:
        if para:
            out.append('<p>' + inline(' '.join(para), resolve) + '</p>')
            para.clear()

    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if not stripped:
            flush_para()
            i += 1
            continue
        heading = _HEADING.match(line)
        if heading:
            flush_para()
            level = min(6, len(heading.group(1)) + heading_offset)
            text = heading.group(2)
            out.append(
                f'<h{level} id="{html.escape(slugify(text))}">{inline(text, resolve)}</h{level}>'
            )
            i += 1
            continue
        if is_table_start(lines, i):
            flush_para()
            i = _render_table(lines, i, out, resolve)
            continue
        if _LIST_ITEM.match(line):
            flush_para()
            i = _render_list(lines, i, out, resolve)
            continue
        para.append(stripped)
        i += 1
    flush_para()
    return '\n'.join(out)


def _render_table(lines: list[str], i: int, out: list[str], resolve: LinkResolver) -> int:
    header = split_row(lines[i])
    i += 2
    rows: list[list[str]] = []
    while i < len(lines) and lines[i].lstrip().startswith('|'):
        rows.append(split_row(lines[i]))
        i += 1
    buf = ['<div class="table-wrap"><table><thead><tr>']
    buf += [f'<th>{inline(cell, resolve)}</th>' for cell in header]
    buf.append('</tr></thead><tbody>')
    for row in rows:
        cells = row + [''] * (len(header) - len(row))
        is_group = len(cells) > 1 and cells[0].startswith('**') and not any(cells[1:])
        if is_group:
            buf.append(
                f'<tr class="group"><td colspan="{len(header)}">{inline(cells[0], resolve)}</td></tr>'
            )
            continue
        buf.append('<tr>')
        for cell in cells[: len(header)]:
            buf.append(f'<td>{inline(cell, resolve)}</td>')
        buf.append('</tr>')
    buf.append('</tbody></table></div>')
    out.append(''.join(buf))
    return i


def _render_list(lines: list[str], i: int, out: list[str], resolve: LinkResolver) -> int:
    """Render consecutive ordered-list lines, nesting by indentation."""
    items: list[tuple[int, int, str]] = []
    while i < len(lines):
        match = _LIST_ITEM.match(lines[i])
        if match:
            items.append((len(match.group(1)), int(match.group(2)), match.group(3)))
            i += 1
            continue
        # A continuation line indented under the last item belongs to it.
        if lines[i].startswith('    ') and lines[i].strip() and items:
            indent, num, text = items[-1]
            items[-1] = (indent, num, text + ' ' + lines[i].strip())
            i += 1
            continue
        break
    pos = 0

    def build(level_indent: int) -> str:
        nonlocal pos
        first_num = items[pos][1]
        start = f' start="{first_num}"' if first_num != 1 else ''
        buf = [f'<ol{start}>']
        while pos < len(items) and items[pos][0] >= level_indent:
            indent, _num, text = items[pos]
            if indent > level_indent:
                buf.append(build(indent))
                continue
            pos += 1
            buf.append('<li>' + inline(text, resolve))
            if pos < len(items) and items[pos][0] > level_indent:
                buf.append(build(items[pos][0]))
            buf.append('</li>')
        buf.append('</ol>')
        return ''.join(buf)

    while pos < len(items):
        out.append(build(items[pos][0]))
    return i
