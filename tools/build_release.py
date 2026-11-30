"""发布构建脚本：强制干净模板 + 构建后密钥扫描。

用法：
  python tools/build_release.py [版本号]

流程：
  1. 备份当前 sidecar/config.json 到临时目录（不留在仓库里）
  2. 用 config.example.json 生成干净模板
  3. 调 electron-builder 构建
  4. 扫描产物中是否残留密钥（lm_ / sk- / jwt_secret 非空）
  5. 恢复备份配置
  6. 输出 SHA256
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent          # 中转站/
APP = ROOT / 'app'
SIDECAR = ROOT / 'sidecar'
EXAMPLE = SIDECAR / 'config.example.json'
TARGET = SIDECAR / 'config.json'
BUNDLE = APP / 'electron' / 'sidecar_bundle.json'

SECRET_PATTERNS = [
    (re.compile(rb'lm_[A-Za-z0-9_\-]{25,}'), 'lm_key'),
    (re.compile(rb'sk-[A-Za-z0-9]{20,}'), 'sk-key'),
]


def build(version: str, out_dir: str) -> int:
    node = shutil.which('node') or r'C:\Program Files\nodejs\node.exe'
    cmd = [
        node,
        str(APP / 'node_modules' / 'electron-builder' / 'cli.js'),
        '--win', 'portable', '--x64',
        f'--config.directories.output={out_dir}',
    ]
    print('构建命令:', ' '.join(cmd))
    proc = subprocess.run(cmd, cwd=str(APP))
    return proc.returncode


def check_bundled_config(resources: Path) -> list[str]:
    """构建后校验包内配置：密钥字段必须为空。"""
    problems = []
    cfg_path = resources / 'sidecar' / 'config.json'
    try:
        cfg = json.loads(cfg_path.read_text(encoding='utf-8'))
    except Exception as e:
        return [f'无法读取包内配置: {e}']
    if cfg.get('lm_key'):
        problems.append('config.json 里 lm_key 非空')
    kb = cfg.get('knowledge') or {}
    if kb.get('jwt_secret'):
        problems.append('config.json 里 knowledge.jwt_secret 非空')
    if kb.get('username'):
        problems.append('config.json 里 knowledge.username 非空')
    if (cfg.get('write_scope') or '').strip():
        problems.append('config.json 里 write_scope 非空')
    return problems


def prepare_sidecar_bundle() -> Path:
    """把 sidecar 源码打进 app.asar，作为外部 resources/sidecar 缺失时的兜底。"""
    files = {}
    for f in sorted(SIDECAR.glob('*.py')):
        files[f.name] = f.read_text(encoding='utf-8')
    fallback = SIDECAR / 'persona_fallback.txt'
    if fallback.exists():
        files[fallback.name] = fallback.read_text(encoding='utf-8')
    if 'hub.py' not in files:
        raise FileNotFoundError(f'sidecar 缺少 hub.py: {SIDECAR}')
    BUNDLE.parent.mkdir(parents=True, exist_ok=True)
    BUNDLE.write_text(
        json.dumps(files, ensure_ascii=False, separators=(',', ':')),
        encoding='utf-8',
    )
    return BUNDLE


def check_sidecar(resources: Path) -> list[str]:
    """构建后校验外部 sidecar 与包内兜底都在。"""
    problems = []
    sidecar = resources / 'sidecar'
    if not (sidecar / 'hub.py').exists():
        problems.append('resources/sidecar/hub.py 不存在')
    py_count = len(list(sidecar.glob('*.py'))) if sidecar.exists() else 0
    if py_count < 10:
        problems.append(f'resources/sidecar 只有 {py_count} 个 .py 文件')
    if not (sidecar / 'config.json').exists():
        problems.append('resources/sidecar/config.json 不存在')
    asar = resources / 'app.asar'
    try:
        head = b''
        if asar.exists():
            with asar.open('rb') as fh:
                head = fh.read(2 * 1024 * 1024)
        if b'sidecar_bundle.json' not in head:
            problems.append('app.asar 内缺少 sidecar_bundle.json 兜底')
    except Exception as e:
        problems.append(f'无法检查 app.asar: {e}')
    return problems


def scan(path: Path) -> list[str]:
    hits = []
    for f in path.rglob('*'):
        if not f.is_file():
            continue
        if f.suffix.lower() not in {'.json', '.py', '.js', '.html', '.css', '.txt', '.yml'}:
            continue
        try:
            data = f.read_bytes()
        except Exception:
            continue
        for pattern, name in SECRET_PATTERNS:
            if pattern.search(data):
                hits.append(f'{f.relative_to(path)} → {name}')
    return hits


def main() -> int:
    version = sys.argv[1] if len(sys.argv) > 1 else json.loads(
        (APP / 'package.json').read_text(encoding='utf-8')
    )['version']
    print(f'=== 构建 v{version} ===')

    # 版本必须写进 package.json，否则构建出来的还是旧版本号
    pkg_path = APP / 'package.json'
    pkg = json.loads(pkg_path.read_text(encoding='utf-8'))
    if pkg.get('version') != version:
        pkg['version'] = version
        pkg_path.write_text(json.dumps(pkg, ensure_ascii=False, indent=2), encoding='utf-8')
        print(f'已写入版本 {version} → app/package.json')

    if not EXAMPLE.exists():
        print('缺少 config.example.json，无法生成干净模板')
        return 2

    backup_dir = Path(tempfile.mkdtemp(prefix='hub_cfg_'))
    backup = backup_dir / 'config.json'
    if TARGET.exists():
        shutil.copy2(TARGET, backup)
        print('已备份运行配置到临时目录')

    bundle_backup = BUNDLE.read_bytes() if BUNDLE.exists() else None

    try:
        shutil.copy2(EXAMPLE, TARGET)
        print('已用 config.example.json 生成干净模板')
        prepare_sidecar_bundle()
        print(f'已生成包内 sidecar 兜底: {BUNDLE.name}')

        code = build(version, 'dist-release')
        if code != 0:
            print(f'构建失败，退出码 {code}')
            return code

        out = APP / 'dist-release'
        exes = sorted(out.glob('*.exe'), key=lambda f: f.stat().st_mtime, reverse=True)
        exe = exes[0] if exes else None
        if len(exes) > 1:
            print('注意：目录里有多个 exe，取最新的:', exe.name)
        if not exe:
            print('没找到构建产物')
            return 3

        print('=== 扫描密钥 ===')
        hits = scan(out / 'win-unpacked')
        hits += check_bundled_config(out / 'win-unpacked' / 'resources')
        hits += check_sidecar(out / 'win-unpacked' / 'resources')
        if hits:
            print('构建包不完整或发现疑似密钥，**不要发布**：')
            for h in hits:
                print('  ', h)
            return 4
        print('未发现密钥残留')

        import hashlib

        sha = hashlib.sha256(exe.read_bytes()).hexdigest()
        print('=== 产物 ===')
        print('  文件:', exe.name)
        print('  大小:', round(exe.stat().st_size / 1048576, 1), 'MB')
        print('  SHA256:', sha)
        return 0
    finally:
        if bundle_backup is not None:
            BUNDLE.write_bytes(bundle_backup)
        elif BUNDLE.exists():
            BUNDLE.unlink()
        if backup.exists():
            shutil.copy2(backup, TARGET)
            print('已恢复运行配置')
        else:
            print('没有原配置可恢复（保持模板）')


if __name__ == '__main__':
    sys.exit(main())
