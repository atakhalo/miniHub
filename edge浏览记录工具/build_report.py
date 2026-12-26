#!/usr/bin/env python3
"""Build the offline Edge history report from a read-only snapshot."""
from __future__ import annotations

import argparse
import base64
import html
import ipaddress
import json
import re
import sqlite3
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
WORKSPACE = ROOT.parents[1]
DEFAULT_SNAPSHOT = ROOT / 'snapshot'
SNAPSHOT = DEFAULT_SNAPSHOT
SRC = ROOT / 'src'
TZ = timezone(timedelta(hours=8))
UTC = timezone.utc
CHROME_EPOCH = datetime(1601, 1, 1, tzinfo=UTC)
UNIX_NAIVE = datetime(1970, 1, 1)
DEFAULT_CUTOFF = 240  # minutes: 04:00
DEFAULT_GAP_MINUTES = 30
PNG_MAGIC = b'\x89PNG\r\n\x1a\n'
INVISIBLE_TITLE_CHARS = re.compile(r'[\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]')

NOW = datetime.now(TZ)
YEAR, MONTH = NOW.year, NOW.month
MONTH_START = datetime(YEAR, MONTH, 1, tzinfo=TZ)
if MONTH == 12:
    NEXT_MONTH = datetime(YEAR + 1, 1, 1, tzinfo=TZ)
else:
    NEXT_MONTH = datetime(YEAR, MONTH + 1, 1, tzinfo=TZ)
MONTH_ID = f'{YEAR}-{MONTH:02d}'
MONTH_LABEL = f'{YEAR}年{MONTH}月'
CN_MONTHS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二']
CHINESE_MONTH = f'{CN_MONTHS[MONTH - 1]}月'
ENGLISH_MONTH = NOW.strftime('%B').upper()

# Friendly names are intentionally conservative. Unknown sites use their domain.
KNOWN_NAMES = {
    'bilibili.com': '哔哩哔哩',
    'xiaohongshu.com': '小红书',
    'github.com': 'GitHub',
    'google.com': 'Google',
    'deepseek.com': 'DeepSeek',
    'baidu.com': '百度',
    'doubao.com': '豆包',
    'x.com': 'X',
    'youtube.com': 'YouTube',
    'jd.com': '京东',
    'weibo.com': '微博',
    '127.0.0.1': '本机服务',
    'localhost': '本机服务',
    'file://local': '本地文件',
}

# A third-party checkout badge is not an identity of the merchant page that embeds it.
# Stripe itself may still use this URL as its own icon, just not to absorb other domains.
NON_BRAND_LOGO_URLS = {
    'https://js.stripe.com/v3/favicon.ico',
}


def to_chrome_us(dt: datetime) -> int:
    delta = dt.astimezone(UTC) - CHROME_EPOCH
    return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds


def chrome_us_to_local_dt(value: int) -> datetime:
    return (CHROME_EPOCH + timedelta(microseconds=int(value))).astimezone(TZ)


def local_dt_to_ms(dt: datetime) -> int:
    local_naive = dt.astimezone(TZ).replace(tzinfo=None)
    delta = local_naive - UNIX_NAIVE
    return (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000


def local_ms_to_dt(local_ms: int) -> datetime:
    return UNIX_NAIVE + timedelta(milliseconds=local_ms)


def fmt_ms(local_ms: int, pattern: str) -> str:
    return local_ms_to_dt(local_ms).strftime(pattern)


def idna_label(label: str) -> str:
    try:
        return label.encode('idna').decode('ascii').lower()
    except (UnicodeError, ValueError):
        return label.lower()


def load_psl(path: Path):
    rules, wildcards, exceptions = set(), set(), set()
    for raw in path.read_text(encoding='utf-8').splitlines():
        line = raw.strip()
        if not line or line.startswith('//'):
            continue
        rule = '.'.join(idna_label(piece) for piece in line.split('.'))
        if rule.startswith('!'):
            exceptions.add(rule[1:])
        elif rule.startswith('*.'):
            wildcards.add(rule[2:])
        else:
            rules.add(rule)
    return rules, wildcards, exceptions


PSL = load_psl(ROOT / 'public_suffix_list.dat')


@lru_cache(maxsize=4096)
def registrable_domain(host: str) -> str:
    host = (host or '').rstrip('.').lower()
    if not host:
        return ''
    try:
        ipaddress.ip_address(host)
        return host
    except ValueError:
        pass
    labels = [idna_label(label) for label in host.split('.')]
    rules, wildcards, exceptions = PSL
    for i in range(len(labels)):
        candidate = '.'.join(labels[i:])
        if candidate in exceptions:
            return candidate
    for i in range(len(labels)):
        candidate = '.'.join(labels[i:])
        parent = '.'.join(labels[i + 1:]) if i + 1 < len(labels) else ''
        if candidate in rules or (parent and parent in wildcards):
            return '.'.join(labels[max(0, i - 1):])
    if len(labels) == 1:
        return labels[0]
    return '.'.join(labels[-2:])


def site_key_for_url(url: str) -> str:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return '(无法解析)'
    scheme = (parsed.scheme or '').lower()
    host = (parsed.hostname or '').lower()
    if scheme in ('http', 'https'):
        return registrable_domain(host) or host or '(未知网站)'
    if scheme == 'file':
        return 'file://local'
    if scheme == 'chrome-extension':
        return 'chrome-extension://' + host
    return f'{scheme or "unknown"}://{host}'


def profile_sort_key(name: str):
    if name == 'Default':
        return (0, 0, '')
    match = re.fullmatch(r'Profile (\d+)', name)
    if match:
        return (1, int(match.group(1)), '')
    return (2, 0, name)


def stable_hash(text: str) -> int:
    value = 2166136261
    for char in text:
        value ^= ord(char)
        value = (value * 16777619) & 0xFFFFFFFF
    return value


def make_monogram(name: str) -> str:
    for char in name:
        if char.isalnum():
            return char.upper() if char.isascii() else char
    return '·'


def snapshot_profile_dirs():
    """Profiles listed in the snapshot manifest, or every profile directory for older snapshots."""
    manifest = SNAPSHOT / 'manifest.json'
    if manifest.is_file():
        try:
            names = json.loads(manifest.read_text(encoding='utf-8')).get('profiles', [])
        except (OSError, json.JSONDecodeError, AttributeError):
            names = None
        if isinstance(names, list):
            directories = []
            for name in names:
                if isinstance(name, str) and Path(name).name == name and name not in ('', '.', '..'):
                    directory = SNAPSHOT / name
                    if directory.is_dir() and (directory / 'History').is_file():
                        directories.append(directory)
            return sorted(directories, key=lambda path: profile_sort_key(path.name))
    return sorted(
        (path for path in SNAPSHOT.iterdir() if path.is_dir() and (path / 'History').is_file()),
        key=lambda path: profile_sort_key(path.name),
    )


def read_history_rows():
    start_us = to_chrome_us(MONTH_START)
    end_us = to_chrome_us(NEXT_MONTH)
    profile_dirs = snapshot_profile_dirs()
    rows = []
    zero_profiles = []
    for directory in profile_dirs:
        db_path = (directory / 'History').resolve()
        con = sqlite3.connect(db_path.as_uri() + '?mode=ro', uri=True)
        try:
            cursor = con.execute(
                'SELECT v.id, v.visit_time, u.url, u.title '
                'FROM visits v JOIN urls u ON u.id = v.url '
                'WHERE v.visit_time >= ? AND v.visit_time < ? '
                'ORDER BY v.visit_time, v.id',
                (start_us, end_us),
            )
            count_here = 0
            for visit_id, visit_time, url, title in cursor:
                count_here += 1
                local_ms = local_dt_to_ms(chrome_us_to_local_dt(visit_time))
                rows.append({
                    'profile': directory.name,
                    'visit_us': int(visit_time),
                    'visit_id': int(visit_id),
                    'ms': local_ms,
                    'url': url or '',
                    'title': (title or '').strip(),
                    'site_key': site_key_for_url(url or ''),
                })
            if count_here == 0:
                zero_profiles.append(directory.name)
        finally:
            con.close()
    return rows, zero_profiles, [directory.name for directory in profile_dirs]


def load_favicon_banks(profile_names):
    banks = {}
    for profile in profile_names:
        db_path = SNAPSHOT / profile / 'Favicons'
        if not db_path.is_file():
            continue
        con = sqlite3.connect(db_path.resolve().as_uri() + '?mode=ro', uri=True)
        try:
            bitmaps = {}
            favicon_urls = {}
            for icon_id, url, icon_type in con.execute('SELECT id, url, icon_type FROM favicons'):
                if icon_type == 1:
                    favicon_urls[icon_id] = url or ''
            for icon_id, width, height, data in con.execute(
                'SELECT b.icon_id, b.width, b.height, b.image_data '
                'FROM favicon_bitmaps b JOIN favicons f ON f.id = b.icon_id '
                'WHERE f.icon_type = 1'
            ):
                if not data:
                    continue
                blob = bytes(data)
                if not blob.startswith(PNG_MAGIC) or not width or not height:
                    continue
                if width == 32 and height == 32:
                    rank = 3
                elif width == 16 and height == 16:
                    rank = 2
                elif min(width, height) >= 16:
                    rank = 1
                else:
                    rank = 0
                score = (rank, min(width, height), -len(blob))
                current = bitmaps.get(icon_id)
                if current is None or score > current[0]:
                    bitmaps[icon_id] = (score, blob)
            mapping = {}
            for page_url, icon_id in con.execute(
                'SELECT m.page_url, m.icon_id FROM icon_mapping m '
                'JOIN favicons f ON f.id = m.icon_id WHERE f.icon_type = 1'
            ):
                if page_url not in mapping:
                    mapping[page_url] = icon_id
            banks[profile] = {'bitmaps': bitmaps, 'mapping': mapping, 'urls': favicon_urls}
        finally:
            con.close()
    return banks


def build_site_catalog(rows, site_counts, banks):
    """Group eTLD+1 domains first, then union domains with the same primary logo URL."""
    exact_candidates = defaultdict(Counter)
    domain_candidates = defaultdict(Counter)
    logo_url_counts = defaultdict(Counter)

    for row in rows:
        bank = banks.get(row['profile'])
        if not bank:
            continue
        icon_id = bank['mapping'].get(row['url'])
        if icon_id is None:
            continue
        key = row['site_key']
        exact_candidates[key][(row['profile'], icon_id)] += 1
        url = bank['urls'].get(icon_id, '')
        if url.startswith(('http://', 'https://')) and url not in NON_BRAND_LOGO_URLS:
            logo_url_counts[key][url] += 1

    # Domain-level icon mapping is only a fallback for finding a display bitmap.
    for profile, bank in banks.items():
        for page_url, icon_id in bank['mapping'].items():
            try:
                parsed = urlsplit(page_url)
            except ValueError:
                continue
            if parsed.scheme.lower() not in ('http', 'https'):
                continue
            key = registrable_domain((parsed.hostname or '').lower())
            if key in site_counts:
                domain_candidates[key][(profile, icon_id)] += 1

    site_logo_url = {}
    for key in site_counts:
        candidates = logo_url_counts.get(key)
        if candidates:
            site_logo_url[key] = max(candidates.items(), key=lambda item: (item[1], item[0]))[0]

    parent = {key: key for key in site_counts}

    def find(key):
        while parent[key] != key:
            parent[key] = parent[parent[key]]
            key = parent[key]
        return key

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra == rb:
            return
        if ra < rb:
            parent[rb] = ra
        else:
            parent[ra] = rb

    by_logo_url = defaultdict(list)
    for key, url in site_logo_url.items():
        by_logo_url[url].append(key)
    for keys in by_logo_url.values():
        if len(keys) > 1:
            for key in keys[1:]:
                union(keys[0], key)

    grouped = defaultdict(list)
    for key in site_counts:
        grouped[find(key)].append(key)

    def url_host_key(url):
        try:
            return registrable_domain((urlsplit(url).hostname or '').lower())
        except ValueError:
            return ''

    def allowed_icon(key, url):
        # Non-brand icons are allowed only for the third party's own domain.
        return not (url in NON_BRAND_LOGO_URLS and url_host_key(url) != key)

    def ordered(counter, matching_url=None):
        items = []
        for (profile, icon_id), count in counter.items():
            bank = banks.get(profile)
            if not bank:
                continue
            url = bank['urls'].get(icon_id, '')
            if matching_url is not None and url != matching_url:
                continue
            items.append((profile, icon_id, count))
        items.sort(key=lambda item: (-item[2], item[0], item[1]))
        return items

    def pick_icon(members):
        for member in members:
            preferred = site_logo_url.get(member)
            candidate_lists = []
            if preferred:
                candidate_lists.append(ordered(exact_candidates.get(member, Counter()), preferred))
            candidate_lists.append(ordered(exact_candidates.get(member, Counter())))
            candidate_lists.append(ordered(domain_candidates.get(member, Counter())))
            for candidates in candidate_lists:
                for profile, icon_id, _count in candidates:
                    bank = banks[profile]
                    url = bank['urls'].get(icon_id, '')
                    if not allowed_icon(member, url):
                        continue
                    entry = bank['bitmaps'].get(icon_id)
                    if not entry:
                        continue
                    blob = entry[1]
                    if len(blob) > 90_000:
                        continue
                    return 'data:image/png;base64,' + base64.b64encode(blob).decode('ascii')
        return None

    rendered_groups = []
    for members in grouped.values():
        members = sorted(members, key=lambda key: (-site_counts[key], key))
        primary = members[0]
        total = sum(site_counts[key] for key in members)
        http_members = [key for key in members if '://' not in key]

        if primary == 'file://local':
            name = '本地文件'
            domain = 'file://'
            domain_title = 'file://'
        elif primary.startswith('chrome-extension://'):
            name = KNOWN_NAMES.get(primary, '浏览器扩展')
            domain = 'chrome-extension'
            domain_title = primary
        elif '://' in primary:
            name = KNOWN_NAMES.get(primary, primary)
            domain = primary if name != primary else ''
            domain_title = primary
        else:
            name = KNOWN_NAMES.get(primary, primary)
            if primary not in KNOWN_NAMES:
                known_member = next((key for key in members if key in KNOWN_NAMES), None)
                if known_member:
                    name = KNOWN_NAMES[known_member]
            if len(http_members) == 1:
                domain = http_members[0] if name != http_members[0] else ''
            elif name == primary:
                aliases = [key for key in http_members if key != primary]
                if len(aliases) <= 2:
                    domain = ' · '.join(aliases)
                else:
                    domain = f'{aliases[0]} 等 {len(aliases)} 个域名'
            else:
                if len(http_members) <= 3:
                    domain = ' · '.join(http_members)
                else:
                    domain = f'{http_members[0]} 等 {len(http_members)} 个域名'
            domain_title = ' · '.join(http_members)

        rendered_groups.append({
            'primary': primary,
            'name': name,
            'domain': domain,
            'domainTitle': domain_title,
            'domains': http_members,
            'count': total,
            'icon': pick_icon(members),
            'monogram': make_monogram(name),
            'tone': stable_hash(primary) % 6,
            'mergedMembers': len(members),
        })

    rendered_groups.sort(key=lambda site: (-site['count'], site['name'].lower(), site['primary']))
    merged_groups = [group for group in rendered_groups if group['mergedMembers'] > 1]
    raw_to_site = {}
    for site_id, site in enumerate(rendered_groups):
        for key in grouped[find(site['primary'])]:
            raw_to_site[key] = site_id
    stats = {
        'domainSites': len(site_counts),
        'unifiedSites': len(rendered_groups),
        'logoMergedGroups': len(merged_groups),
        'logoMergedDomains': sum(group['mergedMembers'] for group in merged_groups),
    }
    return rendered_groups, raw_to_site, stats


def make_note(title: str, body_html: str) -> str:
    return f'<div class="note"><h3>{html.escape(title)}</h3><p>{body_html}</p></div>'


def range_short(start_ms: int, end_ms: int) -> str:
    s = local_ms_to_dt(start_ms)
    e = local_ms_to_dt(end_ms)
    if s.year != e.year:
        return f'{s:%Y.%m.%d} – {e:%Y.%m.%d}'
    if s.month != e.month:
        return f'{s:%m.%d} – {e:%m.%d}'
    if s.date() == e.date():
        return f'{s:%m.%d}'
    return f'{s:%m.%d} – {e:%m.%d}'


def normalize_title(title: str) -> str:
    """Title identity for consecutive deduplication; empty titles never merge."""
    cleaned = INVISIBLE_TITLE_CHARS.sub('', title or '')
    return re.sub(r'\s+', ' ', cleaned).strip()


def dedupe_consecutive_titles(rows):
    """Keep the first visit of each consecutive identical-title run; blank titles never merge."""
    kept = []
    dropped = 0
    previous = None
    for row in rows:
        identity = normalize_title(row['title'])
        if identity and identity == previous:
            dropped += 1
            continue
        kept.append(row)
        previous = identity or None
    return kept, dropped


def main(snapshot_dir=None, output_path=None):
    global SNAPSHOT
    if snapshot_dir is not None:
        SNAPSHOT = Path(snapshot_dir).expanduser().resolve()
    if not SNAPSHOT.is_dir():
        raise SystemExit(f'Snapshot directory not found: {SNAPSHOT}. Run generate.py first.')

    raw_rows, zero_profiles, all_profiles = read_history_rows()
    if not raw_rows:
        raise SystemExit('No Edge visits found for this month in the snapshot.')
    all_profile_names = sorted({row['profile'] for row in raw_rows}, key=profile_sort_key)
    raw_profile_index = {name: i for i, name in enumerate(all_profile_names)}
    raw_rows.sort(key=lambda row: (row['ms'], raw_profile_index[row['profile']], row['visit_us'], row['visit_id']))
    rows, dropped_visits = dedupe_consecutive_titles(raw_rows)
    for previous, current in zip(rows, rows[1:]):
        title = normalize_title(current['title'])
        if title and title == normalize_title(previous['title']):
            raise AssertionError('Consecutive title deduplication invariant failed.')

    profile_counts = Counter(row['profile'] for row in rows)
    profiles = sorted(profile_counts, key=profile_sort_key)
    profile_index = {name: i for i, name in enumerate(profiles)}

    site_counts = Counter(row['site_key'] for row in rows)
    banks = load_favicon_banks(profiles)
    sites, raw_to_site, site_stats = build_site_catalog(rows, site_counts, banks)

    pages = []
    page_index = {}
    visits = []
    for row in rows:
        site_id = raw_to_site[row['site_key']]
        page_key = (site_id, row['url'], row['title'])
        page_id = page_index.get(page_key)
        if page_id is None:
            page_id = len(pages)
            page_index[page_key] = page_id
            pages.append({'site': site_id, 'url': row['url'], 'title': row['title']})
        visits.append([row['ms'], page_id, profile_index[row['profile']]])

    first_ms = visits[0][0]
    last_ms = visits[-1][0]
    actual_days = len({row['ms'] // 86_400_000 for row in rows})
    generated_at_ms = local_dt_to_ms(NOW)
    meta = {
        'month': MONTH_ID,
        'year': YEAR,
        'monthNumber': MONTH,
        'monthLabel': MONTH_LABEL,
        'chineseMonth': CHINESE_MONTH,
        'englishMonth': ENGLISH_MONTH,
        'today': NOW.strftime('%Y-%m-%d'),
        'timezone': 'Asia/Shanghai',
        'timezoneLabel': '北京时间（UTC+8）',
        'generatedAt': NOW.strftime('%Y-%m-%d %H:%M:%S'),
        'generatedAtMs': generated_at_ms,
        'defaultCutoffMinutes': DEFAULT_CUTOFF,
        'gapLimitMinutes': DEFAULT_GAP_MINUTES,
        'gapMinMinutes': 1,
        'gapMaxMinutes': 720,
        'rawVisits': len(raw_rows),
        'droppedDuplicateVisits': dropped_visits,
        'totalVisits': len(visits),
        'totalSites': len(sites),
        'actualDays': actual_days,
        'actualRangeShort': range_short(first_ms, last_ms),
        'firstVisitMs': first_ms,
        'lastVisitMs': last_ms,
        'profiles': [{'name': name, 'count': profile_counts[name]} for name in profiles],
        **site_stats,
    }
    data = {'meta': meta, 'sites': sites, 'pages': pages, 'visits': visits}

    json_text = json.dumps(data, ensure_ascii=False, separators=(',', ':'))
    json_text = (
        json_text.replace('&', '\\u0026')
        .replace('<', '\\u003c')
        .replace('>', '\\u003e')
        .replace('\u2028', '\\u2028')
        .replace('\u2029', '\\u2029')
    )

    css_text = (SRC / 'report.css').read_text(encoding='utf-8')
    js_text = (SRC / 'app.js').read_text(encoding='utf-8')
    shell_text = (SRC / 'shell.html').read_text(encoding='utf-8')

    replacements = {
        'REPORT_CSS': css_text,
        'REPORT_JS': js_text,
        'REPORT_DATA': json_text,
        'MONTH_LABEL': html.escape(MONTH_LABEL),
        'MONTH_NUMBER': str(MONTH),
    }
    expected = set(re.findall(r'%%([A-Z0-9_]+)%%', shell_text))
    missing = expected - replacements.keys()
    if missing:
        raise SystemExit(f'Unfilled shell placeholders: {sorted(missing)}')
    output_html = shell_text
    for token, value in replacements.items():
        output_html = output_html.replace(f'%%{token}%%', value)

    output_file = Path(output_path).expanduser().resolve() if output_path else ROOT / f'edge-history-{MONTH_ID}.html'
    output_file.parent.mkdir(parents=True, exist_ok=True)
    output_file.write_text(output_html, encoding='utf-8', newline='\n')

    print(f'month: {MONTH_ID}; snapshot: {NOW.strftime("%Y-%m-%d %H:%M:%S")} UTC+8')
    print(f'raw visits: {len(raw_rows)}; consecutive same-title dropped: {dropped_visits}; kept visits: {len(visits)}')
    print(f'profiles: {dict(profile_counts)}; raw zero profiles: {zero_profiles}')
    print(f'pages: {len(pages)}; raw domain sites: {site_stats["domainSites"]}; unified sites: {len(sites)}; icons: {sum(1 for s in sites if s["icon"])}; actual days: {actual_days}; default gap: {DEFAULT_GAP_MINUTES} min')
    print(f'logo merges: {site_stats["logoMergedGroups"]} groups / {site_stats["logoMergedDomains"]} domains -> reduction {site_stats["domainSites"] - len(sites)}')
    print(f'coverage: {fmt_ms(first_ms, "%Y-%m-%d %H:%M:%S")} -> {fmt_ms(last_ms, "%Y-%m-%d %H:%M:%S")}')
    print(f'output: {output_file} ({output_file.stat().st_size:,} bytes)')
    return output_file


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Build the offline Edge history report from an existing snapshot.')
    parser.add_argument('--snapshot', type=Path, default=None, help='snapshot directory created by generate.py')
    parser.add_argument('--output', type=Path, default=None, help='output HTML path (default: workspace root)')
    arguments = parser.parse_args()
    main(snapshot_dir=arguments.snapshot, output_path=arguments.output)
