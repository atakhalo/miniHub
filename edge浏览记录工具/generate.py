#!/usr/bin/env python3
"""One-click entry: refresh an Edge snapshot, then build the offline HTML report."""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import sys
import time
import webbrowser
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
WORKSPACE = HERE.parents[1]
DEFAULT_SNAPSHOT = HERE / 'snapshot'
TZ = timezone(timedelta(hours=8))


def default_edge_user_data() -> Path:
    local = os.environ.get('LOCALAPPDATA')
    if local:
        return Path(local) / 'Microsoft' / 'Edge' / 'User Data'
    return Path.home() / 'AppData' / 'Local' / 'Microsoft' / 'Edge' / 'User Data'


def profile_sort_key(name: str):
    if name == 'Default':
        return (0, 0, '')
    match = re.fullmatch(r'Profile (\d+)', name)
    if match:
        return (1, int(match.group(1)), '')
    return (2, 0, name)


def find_profile_dirs(edge_user_data: Path):
    edge_user_data = edge_user_data.expanduser().resolve()
    if not edge_user_data.is_dir():
        raise FileNotFoundError(f'Edge 用户数据目录不存在：{edge_user_data}')
    profiles = []
    for child in edge_user_data.iterdir():
        if not child.is_dir():
            continue
        if child.name != 'Default' and not re.fullmatch(r'Profile \d+', child.name):
            continue
        if (child / 'History').is_file():
            profiles.append(child)
    return sorted(profiles, key=lambda path: profile_sort_key(path.name))


def copy_with_retry(source: Path, destination: Path, attempts: int = 6) -> None:
    """Copy without locking Edge; retry briefly if Edge is mid-write."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(destination.name + '.copying')
    last_error = None
    for attempt in range(attempts):
        try:
            shutil.copyfile(source, temporary)
            os.replace(temporary, destination)
            return
        except OSError as error:
            last_error = error
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
            if attempt + 1 < attempts:
                time.sleep(0.25 * (attempt + 1))
    raise RuntimeError(f'无法复制 {source}（Edge 可能正在写入）：{last_error}')


def verify_history_database(path: Path) -> None:
    connection = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        result = connection.execute('PRAGMA quick_check').fetchone()[0]
    finally:
        connection.close()
    if result != 'ok':
        raise RuntimeError(f'快照数据库完整性检查失败：{path} → {result}')


def refresh_snapshot(edge_user_data: Path, snapshot: Path):
    profiles = find_profile_dirs(edge_user_data)
    if not profiles:
        raise RuntimeError(f'没有在 {edge_user_data} 中找到带 History 的 Edge 配置。')
    snapshot = snapshot.expanduser().resolve()
    snapshot.mkdir(parents=True, exist_ok=True)
    copied = []
    for profile in profiles:
        target_dir = snapshot / profile.name
        target_dir.mkdir(parents=True, exist_ok=True)
        history = profile / 'History'
        target_history = target_dir / 'History'
        copy_with_retry(history, target_history)
        for suffix in ('-wal', '-shm'):
            source_side = Path(str(history) + suffix)
            target_side = Path(str(target_history) + suffix)
            if source_side.is_file():
                copy_with_retry(source_side, target_side)
            else:
                target_side.unlink(missing_ok=True)
        favicons = profile / 'Favicons'
        target_favicons = target_dir / 'Favicons'
        if favicons.is_file():
            copy_with_retry(favicons, target_favicons)
        else:
            target_favicons.unlink(missing_ok=True)
            for suffix in ('-wal', '-shm'):
                Path(str(target_favicons) + suffix).unlink(missing_ok=True)
        copied.append(profile.name)

    for name in copied:
        verify_history_database(snapshot / name / 'History')

    manifest = {
        'refreshedAt': datetime.now(TZ).isoformat(timespec='seconds'),
        'profiles': copied,
    }
    manifest_tmp = snapshot / 'manifest.json.copying'
    manifest_tmp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    os.replace(manifest_tmp, snapshot / 'manifest.json')
    return copied


def parse_arguments(argv=None):
    parser = argparse.ArgumentParser(
        description='刷新本机 Edge 浏览历史快照并生成本月离线 HTML 报告。',
    )
    parser.add_argument('--edge-user-data', type=Path, default=default_edge_user_data(),
                        help='Edge 的 User Data 目录（默认：%%LOCALAPPDATA%%\\Microsoft\\Edge\\User Data）')
    parser.add_argument('--snapshot', type=Path, default=DEFAULT_SNAPSHOT,
                        help='快照工作目录（默认在 snapshot）')
    parser.add_argument('--output', type=Path, default=None,
                        help='HTML 输出路径（默认：工作区根目录的 edge-history-YYYY-MM.html）')
    parser.add_argument('--no-refresh', action='store_true',
                        help='不复制 Edge 数据库，直接用现有快照重建 HTML')
    parser.add_argument('--open', action='store_true',
                        help='生成成功后用默认浏览器打开 HTML')
    return parser.parse_args(argv)


def main(argv=None) -> int:
    args = parse_arguments(argv)
    snapshot = args.snapshot.expanduser().resolve()
    if not args.no_refresh:
        try:
            profiles = refresh_snapshot(args.edge_user_data, snapshot)
        except (OSError, RuntimeError) as error:
            print(f'\n刷新快照失败：{error}', file=sys.stderr)
            return 2
        print(f'[1/2] 已刷新 Edge 快照：{len(profiles)} 个配置 → {snapshot}')
    else:
        if not snapshot.is_dir():
            print(f'快照目录不存在：{snapshot}', file=sys.stderr)
            return 2
        print(f'[1/2] 跳过刷新，使用现有快照 → {snapshot}')

    import build_report as builder

    print('[2/2] 正在生成 HTML…')
    try:
        output_file = builder.main(
            snapshot_dir=snapshot,
            output_path=args.output.expanduser().resolve() if args.output else None,
        )
    except (OSError, RuntimeError, SystemExit) as error:
        print(f'\n生成 HTML 失败：{error}', file=sys.stderr)
        return 1

    print(f'\n完成：{output_file}')
    if args.open:
        try:
            if os.name == 'nt':
                os.startfile(str(output_file))
            else:
                webbrowser.open(output_file.as_uri())
        except Exception as error:  # opening is optional; the report is already written
            print(f'HTML 已生成，但自动打开失败：{error}', file=sys.stderr)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
