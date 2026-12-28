"""Windows release builder for YouSound.

Freeze once in a unique *local temporary directory*. Publish both executables
only after a complete, verified build. If a running copy (or a sync provider)
locks the existing files in dist, publish a fresh release folder instead of
failing or deleting the running program.
"""
from __future__ import annotations

import argparse
from datetime import datetime
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import traceback
import uuid

ROOT = Path(__file__).resolve().parent
LOG = ROOT / 'build' / 'build.log'
EXE_MIN_SIZE = 100_000


def build_command(one_dir: bool = False, runtime_hook: Path | None = None,
                  staging_root: Path | None = None) -> list[str]:
    build_root = staging_root if staging_root is not None else ROOT / 'build'
    command = [
        sys.executable, '-m', 'PyInstaller',
        '--noconfirm', '--clean',
        '--onedir' if one_dir else '--onefile',
        '--windowed', '--noupx',
        '--name', 'YouSound',
        '--distpath', str(build_root / 'dist' if staging_root is not None else ROOT / 'dist'),
        '--workpath', str(build_root / 'pyinstaller'),
        '--specpath', str(build_root),
        '--icon', str(ROOT / 'build' / 'YouSound.ico'),
        '--version-file', str(ROOT / 'build' / 'YouSound.version'),
        '--add-data', f'{ROOT / "app" / "web"}{os.pathsep}{"app/web"}',
        '--add-data', f'{ROOT / "build" / "YouSound.ico"}{os.pathsep}{"app/web"}',
        '--collect-submodules', 'yt_dlp',
        '--collect-data', 'yt_dlp',
        '--collect-all', 'yt_dlp_ejs',
        '--collect-submodules', 'ytmusicapi',
        '--collect-data', 'ytmusicapi',
        '--collect-submodules', 'pystray',
        '--hidden-import', 'webview.platforms.edgechromium',
    ]
    if runtime_hook:
        command.extend(['--runtime-hook', str(runtime_hook)])
    command.append(str(ROOT / 'main.pyw'))
    return command


def prerequisites() -> None:
    if os.name != 'nt':
        raise RuntimeError('Windows-EXE-Dateien können nur auf Windows erstellt werden. Starte build_exe.bat auf Windows.')
    if sys.version_info < (3, 11):
        raise RuntimeError('Python 3.11 oder neuer wird benötigt (empfohlen: 3.12/3.13).')
    missing = [name for name in ('PyInstaller', 'webview', 'yt_dlp', 'yt_dlp_ejs', 'ytmusicapi', 'pystray', 'PIL')
               if importlib.util.find_spec(name) is None]
    if missing:
        raise RuntimeError('Fehlende Build-Pakete: ' + ', '.join(missing) +
                           '. Bitte mit dem gleichen Python-Interpreter requirements.txt installieren.')
    if not (ROOT / 'app' / 'web' / 'index.html').is_file():
        raise RuntimeError('Die Dateien in app/web fehlen. Bitte das vollständige ZIP entpacken.')


def run_logged(command: list[str], log, *, cwd: Path = ROOT) -> None:
    readable = subprocess.list2cmdline(command)
    print('\n> ' + readable, flush=True)
    log.write('\n> ' + readable + '\n')
    log.flush()
    with subprocess.Popen(command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
        assert process.stdout is not None
        for line in process.stdout:
            decoded = line.decode('utf-8', errors='replace')
            if '\ufffd' in decoded:
                decoded = line.decode('cp1252', errors='replace')
            log.write(decoded)
            log.flush()
            try:
                print(decoded, end='', flush=True)
            except UnicodeError:
                print(decoded.encode('ascii', errors='replace').decode('ascii'), end='', flush=True)
        returncode = process.wait()
    if returncode:
        raise RuntimeError(f'Befehl fehlgeschlagen (Exit-Code {returncode}). Details: {LOG}')


def signing_tool() -> Path | None:
    from_path = shutil.which('signtool.exe')
    if from_path:
        return Path(from_path)
    kit = Path(os.getenv('ProgramFiles(x86)', r'C:\Program Files (x86)')) / 'Windows Kits' / '10' / 'bin'
    matches = sorted(kit.glob('*/x64/signtool.exe'), reverse=True) if kit.exists() else []
    return matches[0] if matches else None


def sign(exe: Path, log) -> None:
    cert = os.environ.get('AURORA_SIGN_THUMBPRINT', '').strip()
    if not cert:
        print('Hinweis: Keine digitale Code-Signing-Signatur konfiguriert; Windows SmartScreen kann warnen.')
        return
    tool = signing_tool()
    if not tool:
        raise RuntimeError('AURORA_SIGN_THUMBPRINT ist gesetzt, aber signtool.exe fehlt. ' +
                           'Windows SDK Signing Tools installieren oder die Variable entfernen.')
    run_logged([str(tool), 'sign', '/sha1', cert, '/fd', 'SHA256', '/tr',
                'https://timestamp.digicert.com', '/td', 'SHA256', '/d', 'YouSound', str(exe)], log)
    run_logged([str(tool), 'verify', '/pa', '/v', str(exe)], log)


def verify_executables(directory: Path) -> tuple[Path, Path]:
    desktop = directory / 'YouSound.exe'
    local = directory / 'YouSoundLocal.exe'
    for exe in (desktop, local):
        if not exe.is_file() or exe.stat().st_size < EXE_MIN_SIZE:
            raise RuntimeError(f'Keine gültige fertige EXE: {exe}')
    return desktop, local


def unique_release_path(dist: Path) -> Path:
    """Keep executable basenames unchanged so the Local-mode detection works."""
    timestamp = datetime.now().strftime('%Y%m%d-%H%M%S')
    for attempt in range(100):
        suffix = '' if attempt == 0 else f'-{attempt}'
        candidate = dist / f'YouSound-Release-{timestamp}{suffix}'
        if not candidate.exists():
            return candidate
    raise RuntimeError('Kein freier Release-Verzeichnisname im dist-Ordner verfügbar.')


def publish_onefile(stage: Path, dist: Path, log) -> tuple[Path, Path, bool]:
    """Prefer traditional stable names; fall back cleanly when Windows denies replace."""
    dist.mkdir(parents=True, exist_ok=True)
    source_desktop, source_local = verify_executables(stage)
    pending: list[tuple[Path, Path]] = []
    try:
        # Prepare both EXEs before touching the previous release. Same-volume
        # os.replace below is atomic for an individual file on Windows.
        for source in (source_desktop, source_local):
            dest = dist / source.name
            temporary = dist / f'.{source.stem}-{uuid.uuid4().hex}.tmp'
            pending.append((temporary, dest))
            shutil.copy2(source, temporary)
        for temporary, dest in pending:
            os.replace(temporary, dest)
        return verify_executables(dist) + (False,)
    except PermissionError as error:
        reason = f'Windows blockiert das Ersetzen einer vorhandenen EXE: {error}'
    except OSError as error:
        # Some synced/network filesystems also reject overwrite or rename.
        # Preserve their details and attempt the independent release folder.
        reason = f'EXE konnte im Standardordner nicht veröffentlicht werden: {error}'
    finally:
        for temporary, _ in pending:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass

    log.write('\nHINWEIS: ' + reason + '\n')
    print('\n' + reason, flush=True)
    print('Die vorhandene EXE bleibt nutzbar; Ausgabe stattdessen in neuem Release-Ordner.', flush=True)
    fallback = unique_release_path(dist)
    fallback.mkdir(parents=True, exist_ok=False)
    try:
        for source in (source_desktop, source_local):
            shutil.copy2(source, fallback / source.name)
        desktop, local = verify_executables(fallback)
    except Exception:
        shutil.rmtree(fallback, ignore_errors=True)
        raise
    return desktop, local, True


def publish_onedir(stage: Path, dist: Path, log) -> tuple[Path, Path, bool]:
    """Safe folder swap with rollback; never delete a folder containing running EXEs."""
    dist.mkdir(parents=True, exist_ok=True)
    verify_executables(stage)
    target = dist / 'YouSound'
    pending = dist / f'.YouSound-pending-{uuid.uuid4().hex}'
    backup = dist / f'.YouSound-previous-{uuid.uuid4().hex}'
    shutil.copytree(stage, pending)
    moved_previous = False
    try:
        if target.exists():
            os.replace(target, backup)
            moved_previous = True
        try:
            os.replace(pending, target)
        except OSError:
            if moved_previous:
                os.replace(backup, target)
                moved_previous = False
            raise
    except OSError as error:
        reason = f'Vorhandener Programmordner kann nicht ersetzt werden: {error}'
        print('\n' + reason, flush=True)
        log.write('\nHINWEIS: ' + reason + '\n')
        fallback = unique_release_path(dist)
        try:
            os.replace(pending, fallback)
        except OSError:
            shutil.copytree(pending, fallback)
        finally:
            if pending.exists():
                shutil.rmtree(pending, ignore_errors=True)
        return verify_executables(fallback) + (True,)
    finally:
        if pending.exists():
            shutil.rmtree(pending, ignore_errors=True)
    if moved_previous:
        try:
            shutil.rmtree(backup)
        except OSError as error:
            log.write(f'WARNUNG: Alter Build liegt weiterhin unter {backup}: {error}\n')
    return verify_executables(target) + (False,)


def main() -> int:
    parser = argparse.ArgumentParser(description='YouSound Windows-EXE-Builder mit Build-Protokoll')
    parser.add_argument('--onedir', action='store_true', help='robustere Ordner-Build-Variante, statt einer einzelnen EXE')
    args = parser.parse_args()
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open('w', encoding='utf-8') as log:
        try:
            print(f'YouSound Windows Builder | Python {sys.version.split()[0]} | {sys.executable}', flush=True)
            log.write(f'Python {sys.version}\nExecutable: {sys.executable}\n')
            prerequisites()
            run_logged([sys.executable, str(ROOT / '.package.py'), '--icon'], log)
            hook = None
            app_id = os.environ.get('AURORA_DISCORD_APPLICATION_ID', '').strip()
            if app_id:
                if not app_id.isascii() or not app_id.isdecimal() or not (16 <= len(app_id) <= 22):
                    raise RuntimeError('AURORA_DISCORD_APPLICATION_ID muss eine gültige numerische Discord Application-ID sein.')
                hook = ROOT / 'build' / 'discord_release.py'
                hook.write_text('import os\nos.environ["AURORA_DISCORD_APPLICATION_ID"] = ' + repr(app_id) + '\n', encoding='utf-8')
            else:
                stale_hook = ROOT / 'build' / 'discord_release.py'
                if stale_hook.exists():
                    stale_hook.unlink()

            # G: can be a Google Drive sync filesystem. Freeze on the local
            # Windows temp volume instead: this also prevents overwriting a
            # still-running YouSound.exe during PyInstaller's EXE stage.
            with tempfile.TemporaryDirectory(prefix='YouSound-build-', ignore_cleanup_errors=True) as temp:
                stage = Path(temp)
                print(f'Lokaler Build-Zwischenordner: {stage}', flush=True)
                log.write(f'Lokaler Build-Zwischenordner: {stage}\n')
                run_logged(build_command(args.onedir, hook, stage), log)
                staged = stage / 'dist' / ('YouSound' if args.onedir else '')
                desktop = staged / 'YouSound.exe'
                local = staged / 'YouSoundLocal.exe'
                if not desktop.is_file() or desktop.stat().st_size < EXE_MIN_SIZE:
                    raise RuntimeError(f'PyInstaller hat keine gültige fertige EXE erstellt: {desktop}')
                shutil.copy2(desktop, local)
                verify_executables(staged)
                # Sign before publishing. If signing fails, the old release is untouched.
                sign(desktop, log)
                sign(local, log)
                if args.onedir:
                    published_desktop, published_local, fallback = publish_onedir(staged, ROOT / 'dist', log)
                else:
                    published_desktop, published_local, fallback = publish_onefile(staged, ROOT / 'dist', log)

            print(f'\nERFOLG: {published_desktop}\n         {published_local}', flush=True)
            if fallback:
                print('HINWEIS: Die bisherige EXE war gesperrt oder der Zielordner nicht ersetzbar.')
                print('Bitte die NEUEN Dateien im oben genannten Release-Ordner starten.')
            print('Desktop und Local sind zwei Startmodi desselben Builds; die EXE-Namen bestimmen den Modus.')
            print('Hinweis: Microsoft Edge WebView2 Runtime wird für die Desktopansicht benötigt.')
            log.write('\nERFOLGREICH: ' + str(published_desktop) + '\n' + str(published_local) + '\n')
            if fallback:
                log.write('HINWEIS: Gesperrte vorherige Version; neue Version in separatem Release-Ordner.\n')
            return 0
        except (Exception, KeyboardInterrupt) as error:
            message = f'\nBUILD FEHLGESCHLAGEN: {error}\nBuild-Protokoll: {LOG}\n'
            print(message, file=sys.stderr, flush=True)
            log.write(message + traceback.format_exc() + '\n')
            return 1


if __name__ == '__main__':
    raise SystemExit(main())
