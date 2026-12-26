"""No Windows toolchain needed to verify release orchestration and locked-file fallback."""
from pathlib import Path
import importlib.util
import os
import sys

MODULE_PATH = Path(__file__).resolve().parents[1] / 'build_windows.py'
spec = importlib.util.spec_from_file_location('aurora_builder', MODULE_PATH)
builder = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(builder)


def fake_exe(directory: Path, name: str = 'YouSound.exe', *, content: bytes = b'MZ') -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    exe = directory / name
    exe.write_bytes(content + bytes(130_000))
    return exe


def test_build_command_creates_one_desktop_executable():
    command = builder.build_command()
    assert command[:3] == [sys.executable, '-m', 'PyInstaller']
    assert '--onefile' in command and '--windowed' in command
    assert command.count('YouSound') == 1
    assert '--collect-all' in command and 'yt_dlp_ejs' in command
    assert not any('YouSoundLocal' in argument for argument in command)
    assert command[-1].endswith('main.pyw')
    assert '--add-data' in command


def test_build_command_supports_onedir():
    command = builder.build_command(one_dir=True)
    assert '--onedir' in command and '--onefile' not in command


def test_build_command_stages_output_outside_synced_project(tmp_path):
    command = builder.build_command(staging_root=tmp_path / 'temp')
    assert command[command.index('--distpath') + 1] == str(tmp_path / 'temp' / 'dist')
    assert command[command.index('--workpath') + 1] == str(tmp_path / 'temp' / 'pyinstaller')
    assert command[command.index('--specpath') + 1] == str(tmp_path / 'temp')
    assert Path(command[command.index('--icon') + 1]) == builder.ROOT / 'build' / 'YouSound.ico'


def test_build_runs_once_and_copies_local_executable(tmp_path, monkeypatch):
    app = tmp_path / 'app' / 'web'
    app.mkdir(parents=True)
    (app / 'index.html').write_text('test')
    monkeypatch.setattr(builder, 'ROOT', tmp_path)
    monkeypatch.setattr(builder, 'LOG', tmp_path / 'build' / 'build.log')
    monkeypatch.setattr(builder, 'prerequisites', lambda: None)
    monkeypatch.delenv('AURORA_DISCORD_APPLICATION_ID', raising=False)
    monkeypatch.delenv('AURORA_SIGN_THUMBPRINT', raising=False)
    monkeypatch.setattr(sys, 'argv', ['build_windows.py'])
    calls = []

    def fake_run(command, log, **kwargs):
        calls.append(command)
        if 'PyInstaller' in command:
            dist = Path(command[command.index('--distpath') + 1])
            fake_exe(dist)

    monkeypatch.setattr(builder, 'run_logged', fake_run)
    assert builder.main() == 0
    assert len(calls) == 2  # icon generation + one PyInstaller call
    assert (tmp_path / 'dist' / 'YouSound.exe').read_bytes() == (
        tmp_path / 'dist' / 'YouSoundLocal.exe').read_bytes()
    assert 'ERFOLGREICH' in builder.LOG.read_text(encoding='utf8')


def test_locked_desktop_exe_yields_complete_fallback(tmp_path, monkeypatch):
    dist = tmp_path / 'dist'
    source = tmp_path / 'stage'
    original = fake_exe(dist, content=b'OLD')
    fake_exe(source, content=b'NEW')
    fake_exe(source, 'YouSoundLocal.exe', content=b'LOCAL')
    real_replace = os.replace

    def deny_locked_replace(src, dst):
        if Path(dst) == original:
            raise PermissionError(13, 'Locked by running YouSound', str(dst))
        return real_replace(src, dst)

    monkeypatch.setattr(builder.os, 'replace', deny_locked_replace)
    import io
    log = io.StringIO()
    desktop, local, fallback = builder.publish_onefile(source, dist, log)
    assert fallback is True
    assert desktop.parent == local.parent
    assert desktop.parent.name.startswith('YouSound-Release-')
    assert desktop.name == 'YouSound.exe'
    assert local.name == 'YouSoundLocal.exe'  # mandatory for Local-mode detection
    assert desktop.read_bytes().startswith(b'NEW')
    assert local.read_bytes().startswith(b'LOCAL')
    assert original.read_bytes().startswith(b'OLD')
    assert 'blockiert' in log.getvalue()


def test_locked_local_exe_yields_complete_fallback(tmp_path, monkeypatch):
    dist = tmp_path / 'dist'
    source = tmp_path / 'stage'
    fake_exe(dist, 'YouSound.exe', content=b'OLD')
    original_local = fake_exe(dist, 'YouSoundLocal.exe', content=b'OLD_LOCAL')
    fake_exe(source, content=b'NEW')
    fake_exe(source, 'YouSoundLocal.exe', content=b'NEW_LOCAL')
    real_replace = os.replace

    def deny_locked_replace(src, dst):
        if Path(dst) == original_local:
            raise PermissionError(13, 'Locked local service', str(dst))
        return real_replace(src, dst)

    monkeypatch.setattr(builder.os, 'replace', deny_locked_replace)
    import io
    desktop, local, fallback = builder.publish_onefile(source, dist, io.StringIO())
    assert fallback is True
    assert desktop.read_bytes().startswith(b'NEW')
    assert local.read_bytes().startswith(b'NEW_LOCAL')
    assert original_local.read_bytes().startswith(b'OLD_LOCAL')


def test_onedir_publish_replaces_idle_previous_folder(tmp_path):
    source = tmp_path / 'stage'
    dist = tmp_path / 'dist'
    fake_exe(source, content=b'NEW')
    fake_exe(source, 'YouSoundLocal.exe', content=b'NEW_LOCAL')
    fake_exe(dist / 'YouSound', content=b'OLD')
    import io
    desktop, local, fallback = builder.publish_onedir(source, dist, io.StringIO())
    assert not fallback
    assert desktop.read_bytes().startswith(b'NEW')
    assert local.read_bytes().startswith(b'NEW_LOCAL')
    assert not list(dist.glob('.YouSound-previous-*'))


def test_onedir_locked_previous_folder_has_separate_release(tmp_path, monkeypatch):
    source = tmp_path / 'stage'
    dist = tmp_path / 'dist'
    fake_exe(source, content=b'NEW')
    fake_exe(source, 'YouSoundLocal.exe', content=b'LOCAL')
    old = fake_exe(dist / 'YouSound', content=b'OLD')
    real_replace = os.replace

    def locked_dir(src, dst):
        if Path(src) == dist / 'YouSound':
            raise PermissionError(13, 'Folder locked', str(src))
        return real_replace(src, dst)

    monkeypatch.setattr(builder.os, 'replace', locked_dir)
    import io
    desktop, local, fallback = builder.publish_onedir(source, dist, io.StringIO())
    assert fallback
    assert desktop.name == 'YouSound.exe'
    assert local.name == 'YouSoundLocal.exe'
    assert desktop.parent == local.parent
    assert desktop.parent != old.parent
    assert old.read_bytes().startswith(b'OLD')


def test_failed_build_keeps_log(tmp_path, monkeypatch):
    monkeypatch.setattr(builder, 'ROOT', tmp_path)
    monkeypatch.setattr(builder, 'LOG', tmp_path / 'build' / 'build.log')
    monkeypatch.setattr(builder, 'prerequisites', lambda: None)
    monkeypatch.setattr(sys, 'argv', ['build_windows.py'])
    def fail(*args, **kwargs):
        raise RuntimeError('Test failure')
    monkeypatch.setattr(builder, 'run_logged', fail)
    assert builder.main() == 1
    assert 'Test failure' in builder.LOG.read_text(encoding='utf8')
