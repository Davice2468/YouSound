"""YouSound: a native desktop shell, with a completely independent UI.

The service does no network I/O on the webview thread: all remote operations
run on daemon worker threads and notify the interface via its pywebview bridge.
"""
from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
import xml.etree.ElementTree as ET
import traceback
import tempfile
import webbrowser
import shutil
import subprocess
import mimetypes
import socket
import secrets
import struct
import base64
import contextlib
import logging
import hashlib
from logging.handlers import RotatingFileHandler
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote
from concurrent.futures import ThreadPoolExecutor, Future
from urllib.parse import urlsplit, parse_qs
from pathlib import Path
from urllib.parse import quote
from app.version import VERSION

APP_NAME = "YouSound"
# Distributor's registered Discord application, never an end-user setting.
# Set this for a branded release; Discord cannot accept unregistered app IDs.
DISCORD_APPLICATION_ID = os.environ.get('AURORA_DISCORD_APPLICATION_ID', '').strip()

DATA_ROOT = Path(os.getenv('LOCALAPPDATA') or Path.home())
LEGACY_APP_DIR = DATA_ROOT / 'AuroraMusic'
APP_DIR = DATA_ROOT / APP_NAME
if LEGACY_APP_DIR.is_dir() and not APP_DIR.exists():
    APP_DIR = LEGACY_APP_DIR
SETTINGS = APP_DIR / 'settings.json'
AUTH = APP_DIR / 'browser.json'
OAUTH = APP_DIR / 'oauth.json'
OAUTH_CONFIG = APP_DIR / 'oauth_client.json'
OFFLINE_DIR = APP_DIR / 'Offline'
OFFLINE_INDEX = OFFLINE_DIR / 'library.json'
LOG_DIR = APP_DIR / 'logs'
LOG_PATH = LOG_DIR / 'aurora.log'
VALID_VIDEO_ID = re.compile(r'^[a-zA-Z0-9_-]{11}$')
AUDIO_EXTENSIONS = ('m4a', 'webm', 'mp3', 'opus', 'ogg')
WEB = Path(getattr(sys, '_MEIPASS', Path(__file__).parent.parent)) / ('app/web' if getattr(sys, '_MEIPASS', None) else 'app/web')
# The path above resolves both the source tree and the PyInstaller data directory.


def _safe_diagnostic(message):
    """Don't persist signed audio URLs, credentials or authorization headers."""
    value = str(message or '')[:1600]
    value = re.sub(r'https?://[^\s\"<>]+', '[URL]', value, flags=re.IGNORECASE)
    value = re.sub(r'(?i)(authorization|cookie)\s*[:=]\s*[^\r\n]+', r'\1=[redacted]', value)
    value = re.sub(r'(?i)(sapisid|token|password|secret)\s*[:=]\s*[^\s,;]+', r'\1=[redacted]', value)
    return value


def _init_logger():
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log = logging.getLogger('aurora')
    if not log.handlers:
        log.setLevel(logging.INFO)
        handler = RotatingFileHandler(LOG_PATH, maxBytes=1_500_000,
                                      backupCount=3, encoding='utf-8')
        handler.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
        log.addHandler(handler)
    return log


LOGGER = _init_logger()


def safe_text(obj, fallback=''):
    return str(obj if obj is not None else fallback)


def thumbnail(obj):
    items = obj.get('thumbnails') or obj.get('thumbnail') or []
    if isinstance(items, dict):
        items = items.get('thumbnails', [])
    if not isinstance(items, list):
        return ''
    available = [item for item in items if isinstance(item, dict) and item.get('url')]
    if not available:
        return ''
    # API thumbnails are not always ordered from smallest to largest.
    largest = max(enumerate(available), key=lambda pair: (
        int(pair[1].get('width') or 0) * int(pair[1].get('height') or 0),
        int(pair[1].get('width') or 0), int(pair[1].get('height') or 0), pair[0]))
    return largest[1]['url']


def track_from_api(obj):
    artists = obj.get('artists') or []
    if isinstance(artists, list):
        artist = ', '.join(a.get('name', '') for a in artists if isinstance(a, dict))
    else:
        artist = str(artists)
    duration = obj.get('duration_seconds') or obj.get('duration') or obj.get('length') or 0
    if isinstance(duration, str):
        try:
            duration = sum(int(part) * 60 ** i for i, part in enumerate(reversed(duration.split(':'))))
        except ValueError:
            duration = 0
    if not isinstance(duration, (int, float)):
        duration = 0
    return {
        'id': safe_text(obj.get('videoId') or obj.get('id')),
        'setVideoId': obj.get('setVideoId'),
        'title': safe_text(obj.get('title'), 'Unbekannter Titel'),
        'artist': artist or safe_text(obj.get('author'), 'Unbekannter Künstler'),
        'album': (obj.get('album') or {}).get('name', '') if isinstance(obj.get('album'), dict) else '',
        'cover': thumbnail(obj),
        'duration': int(duration),
    }


def parse_ttml(ttml):
    """Extract line/word timings from BetterLyrics TTML without executing markup."""
    if not isinstance(ttml, str) or len(ttml) > 2_000_000:
        return []
    try:
        root = ET.fromstring(ttml)
    except ET.ParseError:
        return []
    def seconds(raw):
        if raw is None: return None
        raw = raw.removesuffix('s')
        try:
            parts = raw.split(':')
            return sum(float(part) * 60 ** i for i, part in enumerate(reversed(parts)))
        except ValueError:
            return None
    output = []
    for node in root.iter():
        if node.tag.rsplit('}', 1)[-1] != 'p':
            continue
        words = []
        for span in node.iter():
            if span is node: continue
            tag = span.tag.rsplit('}', 1)[-1]
            if tag != 'span' or any(child.tag.rsplit('}',1)[-1] == 'span' for child in span):
                continue
            text = ''.join(span.itertext()).strip()
            start = seconds(span.get('begin'))
            if text and start is not None:
                words.append({'time': start, 'end': seconds(span.get('end')), 'text': text})
        text = ' '.join(''.join(node.itertext()).split())
        if text:
            output.append({'time': seconds(node.get('begin')), 'text': text, 'words': words})
    return output



def stream_cache_deadline(url, now=None):
    """Conservatively cache an expiring YouTube URL; never serve past expiry."""
    now = time.time() if now is None else now
    try:
        parts = urlsplit(url)
        if parts.scheme not in ('http', 'https') or not parts.hostname:
            return 0.0
        expires = parse_qs(parts.query).get('expire', [None])[0]
        if expires is not None:
            # Allow time for WebView2 to establish a connection before expiry.
            return max(0.0, min(float(expires) - 90, now + 15 * 60)) if float(expires) - 90 > now else 0.0
        return now + 90  # Signed URLs with unknown expiry: very short cache.
    except (ValueError, TypeError, OverflowError):
        return 0.0


def verify_account(session):
    """Check a signed-in account, not merely a potentially public library response."""
    info = session.get_account_info()
    if not isinstance(info, dict) or not str(info.get('accountName') or '').strip():
        raise ValueError('YouTube Music hat kein angemeldetes Benutzerkonto bestätigt.')
    return {'name': str(info['accountName']), 'photo': info.get('accountPhotoUrl', '')}


def browser_cookiefile(headers, target):
    """Make a short-lived Netscape cookie file for the optional authenticated stream retry."""
    cookie = next((v for k, v in headers.items() if k.lower() == 'cookie'), '')
    with open(target, 'w', encoding='utf-8', newline='\n') as handle:
        handle.write('# Netscape HTTP Cookie File\n')
        for part in cookie.split(';'):
            name, sep, value = part.strip().partition('=')
            if not sep or not name or any(c in name + value for c in '\n\r\t'):
                continue
            # Only use the browser profile's YouTube authentication for YouTube hosts.
            handle.write(f'.youtube.com\tTRUE\t/\tTRUE\t0\t{name}\t{value}\n')


def atomic_json_write(path, data):
    """Replace JSON atomically to avoid truncated credentials and settings."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf8', dir=path.parent,
                                         prefix='.' + path.name + '-', suffix='.tmp',
                                         delete=False) as stream:
            temp_path = Path(stream.name)
            json.dump(data, stream, indent=2, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_path, path)
    finally:
        if temp_path and temp_path.exists():
            temp_path.unlink()



def audio_js_runtimes():
    """Detect supported JS runtimes in PATH or next to the bundled executable.

    yt-dlp needs one to solve newer YouTube challenges for some tracks.
    The version installed alongside an EXE must work without PATH changes.
    """
    locations = [Path(sys.executable).resolve().parent, APP_DIR / 'tools']
    for name in ('deno', 'node'):
        for directory in locations:
            executable = directory / (name + ('.exe' if os.name == 'nt' else ''))
            if executable.is_file():
                return {name: {'path': str(executable)}}
    if shutil.which('deno'):
        return {'deno': {}}
    if shutil.which('node'):
        return {'node': {}}
    return {}


class StreamLogger:
    def __init__(self, video_id):
        self.video_id = video_id

    def debug(self, message):
        pass

    def warning(self, message):
        LOGGER.warning('yt-dlp track=%s: %s', self.video_id, _safe_diagnostic(message))

    def error(self, message):
        self.warning(message)


def resolve_audio_format(ydl, video_id):
    from urllib.error import HTTPError
    from urllib.request import Request, urlopen

    started = time.monotonic()
    try:
        info = ydl.extract_info('https://www.youtube.com/watch?v=' + video_id, download=False)
    finally:
        LOGGER.info('Audio format lookup track=%s elapsed_ms=%d', video_id, round((time.monotonic() - started) * 1000))
    if not info:
        raise ValueError('Kein Audiostream gefunden.')
    url = info.get('url') or ''
    host = (urlsplit(url).hostname or '').lower()
    if host == 'googlevideo.com' or host.endswith('.googlevideo.com'):
        request = Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Range': 'bytes=0-0'})
        started = time.monotonic()
        try:
            with urlopen(request, timeout=5):
                pass
        except HTTPError as error:
            error.close()
            if error.code in (403, 404, 410):
                raise RuntimeError(f'Audio-CDN hat das Format abgelehnt (HTTP {error.code}).') from error
            # Let the player handle other CDN responses, including rate limits.
        except OSError:
            # A transient probe failure does not establish that playback will fail.
            pass
        finally:
            LOGGER.info('Audio availability check track=%s elapsed_ms=%d', video_id, round((time.monotonic() - started) * 1000))
    return info


def validated_video_id(value):
    ident = safe_text(value)
    if not VALID_VIDEO_ID.fullmatch(ident):
        raise ValueError('Ungültige YouTube-Video-ID.')
    return ident

def offline_file(video_id):
    """Only IDs and known audio extensions can address managed storage."""
    video_id = validated_video_id(video_id)
    for ext in AUDIO_EXTENSIONS:
        candidate = OFFLINE_DIR / f'{video_id}.{ext}'
        if candidate.is_file():
            return candidate
    return None

def offline_index():
    try:
        data = json.loads(OFFLINE_INDEX.read_text(encoding='utf8'))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def offline_library():
    result = []
    for video_id, meta in offline_index().items():
        if VALID_VIDEO_ID.fullmatch(video_id) and isinstance(meta, dict) and offline_file(video_id):
            result.append({'id': video_id, 'title': safe_text(meta.get('title')),
                           'artist': safe_text(meta.get('artist')),
                           'album': safe_text(meta.get('album')),
                           'cover': safe_text(meta.get('cover')),
                           'duration': int(meta.get('duration') or 0),
                           'savedAt': meta.get('savedAt', 0), 'offline': True})
    return sorted(result, key=lambda track: track['savedAt'], reverse=True)

def safe_audio_name(track, extension):
    title = safe_text(track.get('title') or 'Musik')
    artist = safe_text(track.get('artist') or '')
    name = f'{artist} - {title}' if artist else title
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', name).strip(' .')[:160]
    return (name or 'YouSound') + '.' + extension


class Bridge:
    def __init__(self):
        APP_DIR.mkdir(parents=True, exist_ok=True)
        self._window = None
        self._audio_base = f"http://127.0.0.1:{SERVER_PORT}"
        self.pool = ThreadPoolExecutor(max_workers=5, thread_name_prefix='aurora')
        # Audio must not wait behind search, account history or lyrics requests.
        self.stream_pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix='aurora-audio')
        self.preload_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='aurora-preload')
        self.writes = ThreadPoolExecutor(max_workers=1, thread_name_prefix='aurora-writes')
        self.lock = threading.RLock()
        self._client = None
        self._client_key = None
        self._stream_cache = {}
        self._stream_lock = threading.Lock()
        self._stream_inflight = {}
        self._auth_flow_lock = threading.Lock()
        self._auth_cancel = threading.Event()
        self._auth_mode = None
        self._maximized = True
        self._mini_window = False
        self._download_lock = threading.RLock()
        self._hotkey_thread = None
        self._hotkey_thread_id = 0
        self._update_lock = threading.Lock()
        try:
            self.settings = json.loads(SETTINGS.read_text(encoding='utf8'))
        except (OSError, ValueError):
            self.settings = {}
        if not isinstance(self.settings, dict):
            self.settings = {}

    def emit(self, kind, payload):
        if not self._window:
            return
        event = json.dumps({'kind': kind, 'data': payload}, ensure_ascii=False)
        try:
            self._window.evaluate_js(f'window.auroraReceive({event})')
        except Exception:
            pass

    def async_call(self, task_id, kind, func, write=False, preload=False):
        def run():
            try:
                data = func()
                self.emit('response', {'id': task_id, 'type': kind, 'ok': True, 'value': data})
            except Exception as exc:
                LOGGER.error('Backend %s failed: %s', kind, _safe_diagnostic(exc))
                self.emit('response', {'id': task_id, 'type': kind, 'ok': False, 'error': _safe_diagnostic(exc)})
        executor = self.writes if write else self.pool
        if kind == 'stream':
            executor = self.preload_pool if preload else self.stream_pool
        executor.submit(run)
        return {'queued': True}

    def open_log_folder(self):
        """Open the user's local diagnostic folder; never upload account data."""
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        if os.name == 'nt':
            os.startfile(str(LOG_DIR))
        elif sys.platform == 'darwin':
            subprocess.Popen(['open', str(LOG_DIR)])
        else:
            subprocess.Popen(['xdg-open', str(LOG_DIR)])
        return {'opened': True}

    def log_client_issue(self, context, message, video_id=''):
        """Non-blocking, redacted frontend diagnostics in the same rotating log."""
        kind = re.sub(r'[^a-zA-Z0-9 _.-]', '', safe_text(context))[:70]
        video = safe_text(video_id) if VALID_VIDEO_ID.fullmatch(safe_text(video_id)) else '-'
        LOGGER.warning('UI %s track=%s: %s', kind, video, _safe_diagnostic(message))
        return {'logged': True}

    def initial(self):
        return {'settings': self.settings, 'audioBase': self._audio_base,
                'localAvailable': _local_available(), 'authenticated': AUTH.exists() or OAUTH.exists(), 'authMode': 'oauth' if OAUTH.exists() else ('browser' if AUTH.exists() else None)}

    def check_update(self, task_id):
        return self.async_call(task_id, 'check_update', self._latest_release)

    def _latest_release(self):
        import requests
        response = requests.get('https://api.github.com/repos/Davice2468/YouSound/releases/latest',
                                headers={'Accept': 'application/vnd.github+json', 'User-Agent': 'YouSound/' + VERSION}, timeout=15)
        response.raise_for_status()
        release = response.json()
        tag = str(release.get('tag_name', ''))
        match = re.fullmatch(r'v?(\d+)\.(\d+)\.(\d+)', tag)
        if not match or release.get('draft') or release.get('prerelease'):
            raise ValueError('Ungültige Release-Version.')
        version = tuple(int(part) for part in match.groups())
        current = tuple(int(part) for part in VERSION.split('.'))
        assets = [asset for asset in release.get('assets', []) if asset.get('name') == 'YouSound-Setup.exe' and asset.get('state') == 'uploaded']
        if len(assets) != 1:
            raise ValueError('Installer im Release nicht gefunden.')
        asset = assets[0]
        expected = f'https://github.com/Davice2468/YouSound/releases/download/{tag}/YouSound-Setup.exe'
        digest = str(asset.get('digest') or '')
        size = asset.get('size')
        if asset.get('browser_download_url') != expected or not re.fullmatch(r'sha256:[0-9a-f]{64}', digest) or type(size) is not int or not 0 < size <= 250_000_000:
            raise ValueError('Ungültige Installer-Metadaten.')
        return {'available': version > current, 'version': '.'.join(match.groups()),
                'url': expected, 'digest': digest, 'size': size}

    def install_update(self, task_id):
        def run():
            if os.name != 'nt' or not getattr(sys, 'frozen', False):
                raise RuntimeError('Das Update ist nur in der installierten Windows-App verfügbar.')
            if not self._update_lock.acquire(blocking=False):
                raise RuntimeError('Ein Update wird bereits vorbereitet.')
            try:
                import requests
                release = self._latest_release()
                if not release['available']:
                    raise ValueError('Es ist kein neueres Update verfügbar.')
                directory = Path(tempfile.mkdtemp(prefix='YouSound-update-'))
                target = directory / 'YouSound-Setup.exe'
                try:
                    digest = hashlib.sha256()
                    size = 0
                    with requests.get(release['url'], stream=True, timeout=(15, 60)) as response:
                        response.raise_for_status()
                        final = urlsplit(response.url)
                        if final.scheme != 'https' or final.hostname not in ('github.com', 'release-assets.githubusercontent.com'):
                            raise ValueError('Unerwartete Download-Adresse.')
                        with target.open('wb') as stream:
                            for chunk in response.iter_content(128 * 1024):
                                size += len(chunk)
                                if size > release['size']:
                                    raise ValueError('Der Download ist größer als erwartet.')
                                digest.update(chunk)
                                stream.write(chunk)
                    if size != release['size'] or 'sha256:' + digest.hexdigest() != release['digest']:
                        raise ValueError('Der heruntergeladene Installer konnte nicht überprüft werden.')
                    subprocess.Popen([str(target)])
                except Exception:
                    shutil.rmtree(directory, ignore_errors=True)
                    raise
                return {'started': True}
            finally:
                self._update_lock.release()
        return self.async_call(task_id, 'install_update', run, write=True)

    def auth_status(self, task_id):
        """Verify a saved session remotely instead of trusting file existence."""
        def run():
            if not (AUTH.exists() or OAUTH.exists()):
                return {'authenticated': False, 'reason': 'Keine gespeicherte Sitzung'}
            try:
                account = verify_account(self._yt())
                return {'authenticated': True, 'account': account, 'mode': 'oauth' if OAUTH.exists() else 'browser'}
            except Exception as exc:
                # Don't delete credentials after a temporary offline/API failure.
                return {'authenticated': False, 'reason': str(exc)[:250]}
        return self.async_call(task_id, 'auth_status', run)

    def save_settings(self, settings):
        allowed = {'accent', 'accentMode', 'lastRandomAccent', 'theme', 'animations',
                   'reduceMotion', 'lyricsProvider', 'lyricGlow', 'equalizer',
                   'savedQueue', 'savedQueueIndex', 'volume', 'equalizerEnabled',
                   'equalizerPreset', 'normalization', 'crossfade', 'gapless',
                   'mono', 'balance', 'playbackRate', 'preservePitch', 'audioDevice',
                   'autoQueue', 'listeningHistory', 'discordEnabled', 'discordClientId',
                   'globalShortcuts', 'visualizer', 'surfaceTone', 'translucentUI', 'priorityEnabled', 'localPriorities', 'historySync', 'sidebarVisible', 'splitViewArrow'}
        with self.lock:
            updated = {**self.settings, **{k: v for k, v in settings.items() if k in allowed}}
            atomic_json_write(SETTINGS, updated)
            self.settings = updated
        return {'saved': True}

    def minimize_window(self):
        if self._window: self._window.minimize()

    def toggle_maximize_window(self):
        if not self._window: return
        if self._maximized: self._window.restore()
        else: self._window.maximize()
        self._maximized = not self._maximized

    def close_window(self):
        if self._window: self._window.destroy()

    def set_window_mode(self, mini):
        """Switch between a compact always-on-top player and the normal window."""
        if not self._window or not getattr(self._window, 'native', None):
            return False
        self._mini_window = bool(mini)
        self._window.on_top = self._mini_window
        if self._mini_window:
            self._window.restore()
            self._window.resize(470, 190)
        else:
            self._window.on_top = False
            self._window.maximize()
        return self._mini_window

    def discord_configuration(self):
        return {'available': bool(re.fullmatch(r'\d{15,22}', DISCORD_APPLICATION_ID)), 'windows': os.name == 'nt'}

    def discord_presence(self, enabled, client_id='', track=None):
        """Update Discord RPC without an extra background process or dependency."""
        client_id = DISCORD_APPLICATION_ID
        if not enabled and not re.fullmatch(r'\d{15,22}', client_id):
            return False
        if not re.fullmatch(r'\d{15,22}', client_id):
            raise ValueError('YouSound benötigt eine vom Herausgeber registrierte Discord Application-ID in der Release-Konfiguration.')
        if os.name != 'nt':
            raise RuntimeError('Discord Rich Presence wird derzeit unter Windows unterstützt.')
        payload = {'cmd': 'SET_ACTIVITY', 'args': {'pid': os.getpid(), 'activity': None},
                   'nonce': str(time.time_ns())}
        if isinstance(track, dict) and track.get('title'):
            payload['args']['activity'] = {
                'details': safe_text(track.get('title'))[:128],
                'state': safe_text(track.get('artist'))[:128],
                'assets': {'large_text': 'YouSound'},
                'instance': False,
            }
        def packet(opcode, body):
            raw = json.dumps(body, ensure_ascii=False).encode('utf8')
            return struct.pack('<II', opcode, len(raw)) + raw
        last_error = None
        for number in range(10):
            try:
                with open(rf'\\.\pipe\discord-ipc-{number}', 'r+b', buffering=0) as pipe:
                    pipe.write(packet(0, {'v': 1, 'client_id': client_id}))
                    header = pipe.read(8)
                    if len(header) == 8:
                        _, length = struct.unpack('<II', header)
                        pipe.read(min(length, 1_000_000))
                    pipe.write(packet(1, payload))
                    return True
            except OSError as exc:
                last_error = exc
        raise RuntimeError('Discord ist nicht geöffnet oder die Application-ID ist nicht freigeschaltet.') from last_error

    def set_global_shortcuts(self, enabled):
        if os.name != 'nt': return False
        if not enabled:
            if self._hotkey_thread_id:
                from ctypes import windll
                windll.user32.PostThreadMessageW(self._hotkey_thread_id, 0x0012, 0, 0)
            if self._hotkey_thread and self._hotkey_thread is not threading.current_thread():
                self._hotkey_thread.join(timeout=.5)
            self._hotkey_thread = None
            return False
        if self._hotkey_thread and self._hotkey_thread.is_alive(): return True
        def listen():
            from ctypes import Structure, byref, c_long, c_uint, c_void_p, windll
            from ctypes.wintypes import DWORD, HWND, LPARAM, POINT, UINT, WPARAM
            class MSG(Structure):
                _fields_ = [('hwnd', HWND), ('message', UINT), ('wParam', WPARAM),
                            ('lParam', LPARAM), ('time', DWORD), ('pt', POINT),
                            ('lPrivate', DWORD)]
            self._hotkey_thread_id = windll.kernel32.GetCurrentThreadId()
            # Ctrl+Alt+Space/Left/Right/Up/Down: play, previous, next, louder, quieter.
            keys = [(1, 0x20, 'toggle'), (2, 0x25, 'previous'), (3, 0x27, 'next'),
                    (4, 0x26, 'volumeUp'), (5, 0x28, 'volumeDown')]
            for ident, key, _ in keys: windll.user32.RegisterHotKey(None, ident, 0x0001 | 0x0002, key)
            msg = MSG()
            while windll.user32.GetMessageW(byref(msg), None, 0, 0) > 0:
                if msg.message == 0x0312:
                    action = next((action for ident, _, action in keys if ident == msg.wParam), '')
                    if action: self.emit('hotkey', {'action': action})
            for ident, _, _ in keys: windll.user32.UnregisterHotKey(None, ident)
            self._hotkey_thread_id = 0
        self._hotkey_thread = threading.Thread(target=listen, daemon=True, name='aurora-hotkeys')
        self._hotkey_thread.start()
        return True

    def server_autostart_status(self):
        if os.name != 'nt': return False
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Microsoft\Windows\CurrentVersion\Run') as key:
                winreg.QueryValueEx(key, 'YouSoundLocal')
            return True
        except OSError:
            return False

    def set_server_autostart(self, enabled):
        if os.name != 'nt': raise RuntimeError('Autostart wird derzeit unter Windows unterstützt.')
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r'Software\Microsoft\Windows\CurrentVersion\Run', 0, winreg.KEY_SET_VALUE) as key:
            if enabled:
                if not _local_available():
                    raise ValueError("YouSound Local ist nicht installiert.")
                winreg.SetValueEx(key, 'YouSoundLocal', 0, winreg.REG_SZ, subprocess.list2cmdline(_server_command()))
            else:
                try: winreg.DeleteValue(key, 'YouSoundLocal')
                except FileNotFoundError: pass
        return bool(enabled)

    def open_local_server(self):
        if not _local_available():
            raise ValueError("YouSound Local ist nicht installiert.")
        if not _server_running():
            subprocess.Popen(_server_command(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
            for _ in range(30):
                if _server_running(): break
                time.sleep(.1)
        webbrowser.open('http://127.0.0.1:8765/')

    def _yt(self):
        from ytmusicapi import YTMusic
        with self.lock:
            source = OAUTH if OAUTH.exists() else AUTH
            key = (str(source), source.stat().st_mtime_ns) if source.exists() else None
            if self._client is None or key != self._client_key:
                if OAUTH.exists():
                    from ytmusicapi import OAuthCredentials
                    config = json.loads(OAUTH_CONFIG.read_text('utf8'))
                    self._client = YTMusic(str(OAUTH), oauth_credentials=OAuthCredentials(client_id=config['client_id'], client_secret=config['client_secret']), language='de')
                else:
                    self._client = YTMusic(str(AUTH) if AUTH.exists() else None, language='de')
                self._client_key = key
            return self._client

    def search(self, task_id, query):
        def run():
            query_text = safe_text(query).strip()[:180]
            if not query_text:
                return []
            from functools import partial
            from requests import Session
            from ytmusicapi import YTMusic
            # Use English shelf labels for catalogue parsing.
            # Keep this catalogue request separate from the German account client.
            with Session() as transport:
                transport.request = partial(transport.request, timeout=15)
                catalogue = YTMusic(language='en', requests_session=transport)
                results = []
                failures = []
                # The filtered endpoint is precise, the unfiltered endpoint catches
                # artist names, spelling variants and result shelves renamed by YouTube.
                for search_filter in ('songs', 'videos', None):
                    try:
                        batch = catalogue.search(query_text, filter=search_filter, limit=40)
                    except Exception as error:
                        failures.append(error)
                        continue
                    results.extend(batch or [])
                    if search_filter == 'songs' and len(results) >= 30:
                        break
                if not results and failures:
                    raise RuntimeError('Die Suche bei YouTube Music ist gerade nicht verfügbar.') from failures[-1]
            tracks, seen = [], set()
            for entry in results:
                if not isinstance(entry, dict):
                    continue
                video_id = safe_text(entry.get('videoId'))
                if not VALID_VIDEO_ID.fullmatch(video_id) or video_id in seen:
                    continue
                seen.add(video_id)
                tracks.append(track_from_api(entry))
                if len(tracks) >= 60: break
            return tracks
        return self.async_call(task_id, 'search', run)

    def home(self, task_id):
        def run():
            client = self._yt()
            sections = []
            for section in client.get_home(limit=24):
                items = []
                for entry in section.get('contents') or []:
                    if not isinstance(entry, dict):
                        continue
                    if entry.get('videoId'):
                        items.append(track_from_api(entry))
                        continue
                    browse_id = entry.get('browseId') or ''
                    collection_id = entry.get('playlistId') or (browse_id if browse_id.startswith('MPRE') else '')
                    if collection_id:
                        items.append({
                            'id': collection_id, 'title': entry.get('title') or 'Playlist',
                            'artist': entry.get('description') or ('Album' if collection_id.startswith('MPRE') else 'Playlist'),
                            'cover': thumbnail(entry), 'collection': True,
                        })
                if items:
                    sections.append({'title': section.get('title') or 'Entdecken', 'items': items})
            if not sections:
                fallback = client.search('new music', filter='songs', limit=24)
                sections = [{'title': 'Neue Musik entdecken',
                             'items': [track_from_api(x) for x in fallback if x.get('videoId')]}]
            return sections
        return self.async_call(task_id, 'home', run)

    def recommendations(self, task_id, video_id):
        def run():
            watch = self._yt().get_watch_playlist(videoId=video_id, limit=16, radio=True)
            tracks = []
            seen = {video_id}
            for entry in watch.get('tracks') or []:
                if entry.get('videoId') and entry['videoId'] not in seen:
                    tracks.append(track_from_api(entry))
                    seen.add(entry['videoId'])
            return tracks
        return self.async_call(task_id, 'recommendations', run)

    def playlists(self, task_id):
        def run():
            if not (AUTH.exists() or OAUTH.exists()):
                return []
            return [{'id': safe_text(p.get('playlistId')), 'title': p.get('title', 'Playlist'),
                     'cover': thumbnail(p), 'count': p.get('count', ''), 'owned': p.get('owned') is not False}
                    for p in self._yt().get_library_playlists(limit=150)]
        return self.async_call(task_id, 'playlists', run)

    def playlist(self, task_id, playlist_id):
        def run():
            client = self._yt()
            if playlist_id.startswith('MPRE'):
                p = client.get_album(playlist_id)
            elif playlist_id.startswith('RD') and not playlist_id.startswith('RDCLAK'):
                p = client.get_watch_playlist(playlistId=playlist_id, limit=50)
                p['title'] = 'Mix'
            else:
                p = client.get_playlist(playlist_id, limit=1000)
            return {'id': playlist_id, 'title': p.get('title', 'Playlist'), 'cover': thumbnail(p),
                    'owned': bool(p.get('owned', False)), 'tracks': [track_from_api(t) for t in p.get('tracks') or [] if t.get('videoId')]}
        return self.async_call(task_id, 'playlist', run)

    def rate_song(self, task_id, video_id, liked):
        def run():
            if not (AUTH.exists() or OAUTH.exists()):
                raise ValueError('Bitte zuerst dein YouTube-Music-Konto verbinden.')
            if not re.fullmatch(r'[a-zA-Z0-9_-]{11}', safe_text(video_id)):
                raise ValueError('Ungültige Video-ID')
            from ytmusicapi import LikeStatus
            value = 'LIKE' if liked is True else 'INDIFFERENT' if liked is False else safe_text(liked)
            if value not in ('LIKE', 'DISLIKE', 'INDIFFERENT'):
                raise ValueError('Unbekannte Songbewertung')
            return self._yt().rate_song(video_id, LikeStatus(value))
        return self.async_call(task_id, 'rate_song', run, write=True)

    def _playlist_write(self, task_id, kind, operation):
        with self.lock:
            if not (AUTH.exists() or OAUTH.exists()):
                raise ValueError('Bitte zuerst ein Konto verbinden.')
            client = self._yt()

        def run():
            with self.lock:
                if self._client is not client:
                    raise ValueError('Das verbundene Konto hat sich geändert.')
                return operation(client)
        return self.async_call(task_id, kind, run, write=True)

    @staticmethod
    def _check_playlist_result(result, allow_response_context=False):
        status = result.get('status') if isinstance(result, dict) else result
        if isinstance(status, str) and status.startswith('STATUS_SUCCEEDED'):
            return
        if (allow_response_context and isinstance(result, dict) and status is None
                and 'responseContext' in result and 'error' not in result):
            return
        if status == 'STATUS_FAILED_DUPLICATE_VIDEO':
            raise ValueError('Der Titel ist bereits in dieser Playlist.')
        error = result.get('error') if isinstance(result, dict) else None
        detail = error.get('message') if isinstance(error, dict) else None
        if not detail and isinstance(status, str) and re.fullmatch(r'STATUS_[A-Z0-9_]+', status):
            detail = status
        suffix = f' ({_safe_diagnostic(detail)[:350]})' if detail else ''
        raise ValueError(f'YouTube Music hat die Playlist-Änderung abgelehnt{suffix}.')

    def create_playlist(self, task_id, title):
        def run(client):
            name = safe_text(title).strip()
            if not 1 <= len(name) <= 150:
                raise ValueError('Gib einen Namen mit höchstens 150 Zeichen ein.')
            playlist_id = client.create_playlist(name, '', privacy_status='PRIVATE')
            if not isinstance(playlist_id, str) or not re.fullmatch(r'[\w-]+', playlist_id) or playlist_id.startswith('STATUS_'):
                raise ValueError('YouTube Music hat die neue Playlist nicht bestätigt.')
            return {'id': playlist_id}
        return self._playlist_write(task_id, 'create_playlist', run)

    def rename_playlist(self, task_id, playlist_id, title):
        def run(client):
            name = safe_text(title).strip()
            if not 1 <= len(name) <= 150 or '<' in name or '>' in name:
                raise ValueError('Gib einen Namen mit höchstens 150 Zeichen und ohne spitze Klammern ein.')
            self._check_playlist_result(client.edit_playlist(playlist_id, title=name))
        return self._playlist_write(task_id, 'rename_playlist', run)

    def open_playlist_in_browser(self, playlist_id):
        if not re.fullmatch(r'[a-zA-Z0-9_-]+', safe_text(playlist_id)):
            raise ValueError('Ungültige Playlist-ID.')
        if not webbrowser.open(f'https://music.youtube.com/playlist?list={playlist_id}'):
            raise RuntimeError('YouTube Music konnte nicht im Browser geöffnet werden.')

    def delete_playlist(self, task_id, playlist_id):
        def run(client):
            self._check_playlist_result(client.delete_playlist(playlist_id), allow_response_context=True)
        return self._playlist_write(task_id, 'delete_playlist', run)

    def add_playlist_track(self, task_id, playlist_id, video_id):
        def run(client):
            ident = validated_video_id(video_id)
            if not re.fullmatch(r'[a-zA-Z0-9_-]+', safe_text(playlist_id)):
                raise ValueError('Ungültige Playlist-ID.')
            from ytmusicapi.exceptions import YTMusicError
            try:
                self._check_playlist_result(client.add_playlist_items(playlist_id, [ident]))
            except (ValueError, YTMusicError) as exc:
                detail = _safe_diagnostic(exc)
                LOGGER.warning('Playlist add failed track=%s playlist=%s: %s', ident, playlist_id, detail)
                raise ValueError(detail[:500]) from exc
        return self._playlist_write(task_id, 'add_playlist_track', run)

    def remove_playlist_track(self, task_id, playlist_id, video_id, set_video_id):
        def run(client):
            if not set_video_id or not re.fullmatch(r'[a-zA-Z0-9_-]{11}', safe_text(video_id)):
                raise ValueError('Die Playlist-Zeile konnte nicht identifiziert werden.')
            self._check_playlist_result(client.remove_playlist_items(
                playlist_id, [{'videoId': video_id, 'setVideoId': set_video_id}]))
        return self._playlist_write(task_id, 'remove_playlist_track', run)

    def reorder(self, task_id, playlist_id, moved_set_id, successor_set_id):
        def run(client):
            if not moved_set_id:
                raise ValueError('Der Titel enthält keine Set-ID für die Synchronisierung.')
            move = (moved_set_id, successor_set_id) if successor_set_id else moved_set_id
            self._check_playlist_result(client.edit_playlist(playlist_id, moveItem=move))
        return self._playlist_write(task_id, 'reorder', run)

    def _start_auth_flow(self, task_id, kind, operation):
        with self._auth_flow_lock:
            if self._auth_mode is not None:
                raise ValueError('Eine Kontoaktion läuft bereits.')
            if AUTH.exists() or OAUTH.exists():
                raise ValueError('Trenne zuerst das verbundene YouTube-Music-Konto.')
            self._auth_mode = kind
            self._auth_cancel.clear()

        def run():
            try:
                return operation()
            finally:
                with self._auth_flow_lock:
                    self._auth_mode = None
        return self.async_call(task_id, kind, run)

    def _show_after_login(self):
        try:
            if self._window:
                self._window.show()
        except Exception:
            pass

    def _save_browser_session(self, headers):
        with self.lock:
            atomic_json_write(AUTH, headers)
            OAUTH.unlink(missing_ok=True)
            OAUTH_CONFIG.unlink(missing_ok=True)
            self._client = self._client_key = None

    def browser_login(self, task_id):
        """User-initiated sign-in in YouSound's own WebView2 window."""
        def verify(headers):
            from functools import partial
            from requests import Session
            from ytmusicapi import YTMusic

            with Session() as transport:
                transport.request = partial(transport.request, timeout=6)
                return verify_account(YTMusic(headers, requests_session=transport, language='de'))

        def run():
            from .browser_login import BrowserLoginError
            self.emit('oauth_progress', {'message': 'Das interne YouSound-Anmeldefenster wurde geöffnet.'})
            process = subprocess.Popen(_login_helper_command())
            deadline = time.monotonic() + 300
            try:
                while process.poll() is None:
                    if self._auth_cancel.wait(.25):
                        process.terminate()
                        raise BrowserLoginError('Anmeldung abgebrochen.')
                    if time.monotonic() >= deadline:
                        process.terminate()
                        raise BrowserLoginError('Zeit für die Anmeldung abgelaufen.')
            finally:
                if process.poll() is None:
                    process.kill()
            if process.returncode != 0 or not AUTH.exists():
                raise BrowserLoginError('Die interne Anmeldung wurde geschlossen, bevor YouTube Music das Konto bestätigt hat.')
            self.emit('oauth_progress', {'message': 'YouSound prüft jetzt deine YouTube-Music-Sitzung …'})
            headers = json.loads(AUTH.read_text(encoding='utf8'))
            account = verify(headers)
            with self._auth_flow_lock:
                if self._auth_cancel.is_set():
                    raise BrowserLoginError('Anmeldung abgebrochen.')
                self._save_browser_session(headers)
            self._show_after_login()
            return {'connected': True, 'mode': 'browser', 'account': account}

        return self._start_auth_flow(task_id, 'browser_login', run)

    def cancel_browser_login(self):
        with self._auth_flow_lock:
            if self._auth_mode != 'browser_login':
                return {'cancelled': False}
            self._auth_cancel.set()
        return {'cancelled': True}

    def oauth_login(self, task_id, client_id, client_secret):
        return self._start_auth_flow(task_id, 'oauth_login',
                                     lambda: self._oauth_login_impl(client_id, client_secret))

    def _oauth_login_impl(self, client_id, client_secret):
        from google_auth_oauthlib.flow import InstalledAppFlow
        from ytmusicapi import OAuthCredentials, YTMusic

        cid = str(client_id or '').strip()
        secret = str(client_secret or '').strip()
        if not cid or not secret or len(cid) > 500 or len(secret) > 500:
            raise ValueError('OAuth-Client-ID und Client-Secret für eine Desktop-App eingeben.')
        client_config = {'installed': {
            'client_id': cid,
            'client_secret': secret,
            'auth_uri': 'https://accounts.google.com/o/oauth2/v2/auth',
            'token_uri': 'https://oauth2.googleapis.com/token',
            'redirect_uris': ['http://127.0.0.1'],
        }}
        flow = InstalledAppFlow.from_client_config(
            client_config, scopes=['https://www.googleapis.com/auth/youtube'],
            autogenerate_code_verifier=True)
        self.emit('oauth_progress', {'message': 'Bitte melde dich im Standardbrowser an. Die Freigabe wird automatisch an YouSound zurückgegeben.'})
        credentials = flow.run_local_server(
            host='127.0.0.1', port=0, open_browser=True,
            authorization_prompt_message='', timeout_seconds=180,
            success_message='YouSound: Anmeldung empfangen. Du kannst diesen Tab schließen und zur App zurückkehren.',
            access_type='offline', prompt='consent',
        )
        if not credentials.token or not credentials.refresh_token:
            raise ValueError('Google hat keinen dauerhaft erneuerbaren Zugriff gewährt. Bitte erneut anmelden.')
        verified_token = {
            'access_token': credentials.token,
            'refresh_token': credentials.refresh_token,
            'expires_at': int(credentials.expiry.timestamp()) if credentials.expiry else int(time.time()) + 3500,
            'token_type': 'Bearer',
            'scope': 'https://www.googleapis.com/auth/youtube',
        }
        # Do not replace a working account unless the token is accepted
        # by the actual YouTube Music library endpoint.
        with tempfile.TemporaryDirectory(prefix='aurora-auth-') as directory:
            candidate = Path(directory) / 'oauth.json'
            atomic_json_write(candidate, verified_token)
            session = YTMusic(
                str(candidate), oauth_credentials=OAuthCredentials(
                    client_id=cid, client_secret=secret), language='de')
            account = verify_account(session)
            verified_token = json.loads(candidate.read_text('utf8'))
        with self.lock:
            atomic_json_write(OAUTH_CONFIG, {'client_id': cid, 'client_secret': secret})
            atomic_json_write(OAUTH, verified_token)
            AUTH.unlink(missing_ok=True)
            self._client = self._client_key = None
        self._show_after_login()
        return {'connected': True, 'account': account}

    def import_auth(self, task_id, raw):
        return self._start_auth_flow(task_id, 'import_auth', lambda: self._import_auth_impl(raw))

    def _import_auth_impl(self, raw):
        """Import a YouTube Music network request header block, never account passwords."""
        from ytmusicapi import setup
        raw = str(raw or '')
        if len(raw) > 250_000:
            raise ValueError('Die Header sind zu groß.')
        if 'cookie' not in raw.lower():
            raise ValueError('Es fehlt der Cookie-Header einer angemeldeten YouTube-Music-Anfrage.')
        try:
            generated = setup(headers_raw=raw)
            parsed = json.loads(generated) if isinstance(generated, str) else generated
            if not isinstance(parsed, dict) or not any(k.lower() == 'cookie' for k in parsed):
                raise ValueError('Ungültige Anmeldedaten.')
            from ytmusicapi import YTMusic
            account = verify_account(YTMusic(parsed, language='de'))
        except Exception as exc:
            raise ValueError('Die Header konnten nicht als angemeldete YouTube-Music-Sitzung bestätigt werden.') from exc
        self._save_browser_session(parsed)
        return {'connected': True, 'account': account}

    def logout(self):
        with self._auth_flow_lock:
            if self._auth_mode is not None:
                raise ValueError('Warte, bis die laufende Anmeldung beendet ist, oder brich sie ab.')
            with self.lock:
                for file in (AUTH, OAUTH, OAUTH_CONFIG):
                    file.unlink(missing_ok=True)
                self._client = self._client_key = None
                with self._stream_lock:
                    self._stream_cache.clear()
            try:
                shutil.rmtree(APP_DIR / 'login-browser')
            except FileNotFoundError:
                pass
            except OSError:
                return {'ok': True, 'warning': 'Das YouSound-Browserprofil konnte nicht gelöscht werden. Schließe das Anmeldefenster und versuche es erneut.'}
            try:
                shutil.rmtree(APP_DIR / 'login-webview')
            except FileNotFoundError:
                pass
            except OSError:
                return {'ok': True, 'warning': 'Das interne Anmeldeprofil konnte nicht vollständig gelöscht werden.'}
        return {'ok': True}

    def open_login(self):
        webbrowser.open('https://music.youtube.com/')
        return {'ok': True}

    def stream(self, task_id, video_id, force_refresh=False, prefer_webm=False, preload=False):
        """Resolve media on a worker; share concurrent lookups for the same title."""
        def run():
            ident = validated_video_id(video_id)
            saved = offline_file(ident)
            if saved:
                return {'url': f'{self._audio_base}/api/offline/{ident}',
                        'duration': 0, 'offline': True}
            key = (ident, bool(prefer_webm))
            with self._stream_lock:
                cached = self._stream_cache.pop(key, None) if force_refresh else self._stream_cache.get(key)
                if cached and not force_refresh and cached[0] > time.time():
                    return dict(cached[1])
                future = None if force_refresh else self._stream_inflight.get(key)
                owner = future is None
                if owner:
                    future = Future()
                    self._stream_inflight[key] = future
            if not owner:
                # A restored title can be prewarmed while the user presses play.
                # Reuse that work rather than resolving the same signature twice.
                return dict(future.result(timeout=80))
            try:
                import yt_dlp
                # A missing JS challenge solver can make particular YouTube titles
                # expose no playable audio formats at all. Keep yt-dlp and the
                # matching yt-dlp-ejs package together; Deno is preferred.
                opts = {'quiet': True, 'skip_download': True, 'logger': StreamLogger(ident),
                        'format': ('bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio/best'
                                   if prefer_webm else
                                   'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best'),
                        'noplaylist': True, 'socket_timeout': 12,
                        'retries': 1, 'extractor_retries': 1}
                opts['js_runtimes'] = audio_js_runtimes()
                if not opts['js_runtimes']:
                    LOGGER.info('No Deno/Node runtime detected for track=%s', ident)
                # When a browser session is available, try it first. Premium
                # tracks otherwise require two complete extractor round trips.
                info = None
                authenticated_error = None
                if AUTH.exists():
                    with tempfile.TemporaryDirectory(prefix='aurora-stream-') as directory:
                        try:
                            cookie_path = Path(directory) / 'youtube-cookies.txt'
                            browser_cookiefile(json.loads(AUTH.read_text('utf8')), cookie_path)
                            with yt_dlp.YoutubeDL({**opts, 'cookiefile': str(cookie_path)}) as ydl:
                                info = resolve_audio_format(ydl, ident)
                            LOGGER.info('Audio authenticated lookup succeeded track=%s', ident)
                        except Exception as error:
                            authenticated_error = error
                            LOGGER.info('Audio authenticated lookup failed track=%s type=%s', ident, type(error).__name__)
                try:
                    if info is None:
                        with yt_dlp.YoutubeDL(opts) as ydl:
                            info = resolve_audio_format(ydl, ident)
                except Exception as first_error:
                    LOGGER.info('Audio anonymous lookup failed track=%s type=%s', ident, type(first_error).__name__)
                    if ('only available to Music Premium members' in str(first_error)
                            or 'only available to Music Premium members' in str(authenticated_error)):
                        raise ValueError('YouTube meldet, dass dieser Titel Music Premium benötigt. Prüfe, ob das verbundene Konto Premium hat und die Anmeldung noch gültig ist.') from first_error
                    raise RuntimeError('Audiostream konnte nicht geöffnet werden: ' + str(first_error)) from first_error
                if not info:
                    raise ValueError('Kein Audiostream gefunden.')
                url = info.get('url') if urlsplit(info.get('url') or '').scheme in ('https', 'http') else None
                if not url:
                    # Only direct HTTP audio URLs work with WebView2's HTMLAudio;
                    # DASH fragments and HLS playlist URLs cannot be used as-is.
                    candidates = [item for item in info.get('formats') or []
                                  if item.get('url') and item.get('acodec') not in (None, 'none')
                                  and item.get('vcodec') == 'none'
                                  and item.get('protocol') in ('https', 'http')]
                    preferred = 'webm' if prefer_webm else 'm4a'
                    matches = [f for f in candidates if f.get('ext') == preferred]
                    candidates = matches or candidates
                    url = max(candidates, key=lambda f: (f.get('abr') or 0), default={}).get('url')
                if not url:
                    raise ValueError('Audiostream ist für diesen Titel nicht verfügbar.')
                if urlsplit(url).scheme not in ('https', 'http'):
                    raise ValueError('Die Stream-Adresse hat ein ungültiges Protokoll.')
                result = {'url': url, 'duration': info.get('duration') or 0,
                          'format': info.get('ext') or ''}
                deadline = stream_cache_deadline(url)
                with self._stream_lock:
                    if len(self._stream_cache) > 64:
                        now = time.time()
                        self._stream_cache = {k: v for k, v in self._stream_cache.items()
                                              if v[0] > now}
                        if len(self._stream_cache) > 64:
                            self._stream_cache.clear()
                    if deadline > time.time() and self._stream_inflight.get(key) is future:
                        self._stream_cache[key] = (deadline, result)
                future.set_result(result)
                return result
            except BaseException as error:
                future.set_exception(error)
                raise
            finally:
                with self._stream_lock:
                    if self._stream_inflight.get(key) is future:
                        del self._stream_inflight[key]
        return self.async_call(task_id, 'stream', run, preload=bool(preload))

    def offline_library(self):
        return offline_library()

    def download_song(self, task_id, track):
        """Download only user-authorized audio. Keep queue and account untouched."""
        def run():
            if not isinstance(track, dict):
                raise ValueError('Ungültige Titeldaten.')
            ident = validated_video_id(track.get('id'))
            with self._download_lock:
                existing = offline_file(ident)
                if not existing:
                    import yt_dlp
                    OFFLINE_DIR.mkdir(parents=True, exist_ok=True)
                    opts = {'quiet': True, 'no_warnings': True, 'noplaylist': True,
                            'format': 'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio',
                            'outtmpl': str(OFFLINE_DIR / (ident + '.%(ext)s')),
                            'restrictfilenames': True, 'overwrites': False,
                            'continuedl': True, 'retries': 3, 'fragment_retries': 3,
                            'socket_timeout': 20, 'concurrent_fragment_downloads': 3,
                            'extractor_retries': 2,
                            'progress_hooks': [lambda status: self.emit('download_progress', {
                                'id': ident, 'status': status.get('status'),
                                'percent': round(100 * status.get('downloaded_bytes', 0) / max(1, status.get('total_bytes') or status.get('total_bytes_estimate') or 1))
                            })]}
                    try:
                        with yt_dlp.YoutubeDL(opts) as downloader:
                            downloader.download(['https://www.youtube.com/watch?v=' + ident])
                    except Exception as error:
                        raise RuntimeError('Audio konnte nicht gespeichert werden: ' + str(error)) from error
                    existing = offline_file(ident)
                    if not existing:
                        raise RuntimeError('Der heruntergeladene Titel liegt nicht in einem unterstützten Audioformat vor.')
                index = offline_index()
                index[ident] = {key: str(track.get(key) or '')[:600] for key in ('title', 'artist', 'album', 'cover')}
                index[ident]['duration'] = max(0, int(track.get('duration') or 0))
                index[ident]['savedAt'] = time.time()
                atomic_json_write(OFFLINE_INDEX, index)
                return {'id': ident, 'filename': safe_audio_name(index[ident], existing.suffix.lstrip('.')),
                        'size': existing.stat().st_size}
        return self.async_call(task_id, 'download_song', run)

    def remove_download(self, task_id, video_id):
        def run():
            ident = validated_video_id(video_id)
            with self._download_lock:
                saved = offline_file(ident)
                if saved:
                    saved.unlink()
                index = offline_index()
                index.pop(ident, None)
                atomic_json_write(OFFLINE_INDEX, index)
            return {'removed': True}
        return self.async_call(task_id, 'remove_download', run)

    def export_song(self, video_id):
        """Desktop save-as dialog; browser mode uses the local HTTP attachment."""
        ident = validated_video_id(video_id)
        saved = offline_file(ident)
        if not saved:
            raise ValueError('Bitte zuerst den Titel in YouSound speichern.')
        import webview
        if not self._window:
            raise RuntimeError('Datei-Export ist nur im Desktopfenster möglich.')
        name = safe_audio_name(offline_index().get(ident, {}), saved.suffix[1:])
        try:
            target = self._window.create_file_dialog(webview.SAVE_DIALOG, save_filename=name,
                                                     file_types=(f'Audio (*{saved.suffix})',))
        except TypeError:
            target = self._window.create_file_dialog(webview.SAVE_DIALOG, save_filename=name)
        if not target:
            return {'cancelled': True}
        destination = Path(target[0] if isinstance(target, (list, tuple)) else target)
        if destination.resolve() == saved.resolve():
            return {'path': str(destination)}
        shutil.copyfile(saved, destination)
        return {'path': str(destination)}

    def liked_song_ids(self, task_id):
        def run():
            if not (AUTH.exists() or OAUTH.exists()):
                return []
            result = self._yt().get_liked_songs(limit=2000)
            return [track['videoId'] for track in (result.get('tracks') or []) if VALID_VIDEO_ID.fullmatch(safe_text(track.get('videoId')))]
        return self.async_call(task_id, 'liked_song_ids', run)

    def account_history(self, task_id):
        def run():
            if not (AUTH.exists() or OAUTH.exists()):
                return []
            return [track_from_api(track) for track in self._yt().get_history()[:100] if track.get('videoId')]
        return self.async_call(task_id, 'account_history', run)

    def report_history(self, task_id, video_id):
        def run():
            if not (AUTH.exists() or OAUTH.exists()):
                return {'reported': False}
            client = self._yt()
            result = client.add_history_item(client.get_song(validated_video_id(video_id)))
            status = getattr(result, 'status_code', 0)
            if status != 204:
                raise RuntimeError('YouTube Music hat den Hörverlauf-Eintrag nicht bestätigt.')
            return {'reported': True}
        return self.async_call(task_id, 'report_history', run)

    def lyrics(self, task_id, artist, song, album='', duration=0):
        def run():
            import urllib.request
            import urllib.parse
            args = {'s': str(song)[:150], 'a': str(artist)[:150], 'al': str(album or '')[:150], 'd': int(duration or 0)}
            url = 'https://api.betterlyrics.org/getLyrics?' + urllib.parse.urlencode(args)
            try:
                req = urllib.request.Request(url, headers={'User-Agent': 'YouSound/0.2'})
                with urllib.request.urlopen(req, timeout=9) as response:
                    result = json.load(response)
                lines = parse_ttml(result.get('ttml', ''))
                if lines:
                    return {'lines': lines, 'provider': 'BetterLyrics', 'attribution': 'https://betterlyrics.boidu.dev/'}
            except Exception:
                pass
            # Public fallback when BetterLyrics has no cache entry or requires a key.
            url = 'https://lrclib.net/api/get?' + urllib.parse.urlencode({'artist_name': artist, 'track_name': song})
            req = urllib.request.Request(url, headers={'User-Agent': 'YouSound/0.2 (desktop client)'})
            with urllib.request.urlopen(req, timeout=9) as response:
                obj = json.load(response)
            return {'synced': obj.get('syncedLyrics') or '', 'plain': obj.get('plainLyrics') or '', 'provider': 'LRCLIB'}
        return self.async_call(task_id, 'lyrics', run)


SERVER_HOST = '127.0.0.1'
SERVER_PORT = 8765
SERVER_METHODS = {
    'initial', 'auth_status', 'save_settings', 'log_client_issue', 'open_log_folder', 'check_update', 'install_update', 'search', 'home', 'recommendations',
    'playlists', 'playlist', 'rate_song', 'liked_song_ids', 'discord_configuration', 'create_playlist', 'rename_playlist',
    'delete_playlist', 'add_playlist_track', 'remove_playlist_track', 'reorder',
    'browser_login', 'cancel_browser_login', 'oauth_login', 'import_auth', 'logout',
    'open_login', 'open_playlist_in_browser', 'stream', 'lyrics',
    'offline_library', 'download_song', 'remove_download', 'export_song',
    'account_history', 'report_history',
    'server_autostart_status', 'set_server_autostart', 'open_local_server',
    'set_window_mode', 'discord_presence', 'set_global_shortcuts',
}


def _login_helper_command():
    if getattr(sys, 'frozen', False):
        desktop = Path(sys.executable).with_name('YouSound.exe')
        return [str(desktop if desktop.is_file() else Path(sys.executable)), '--login-only']
    pythonw = Path(sys.executable).with_name('pythonw.exe')
    return [str(pythonw if pythonw.is_file() else Path(sys.executable)),
            str(Path(__file__).parent.parent / 'main.pyw'), '--login-only']


def run_internal_login_helper():
    """Open a dedicated YouSound WebView2 window and persist a verified session."""
    import webview
    from functools import partial
    from requests import Session
    from ytmusicapi import YTMusic
    from .browser_login import MUSIC, build_auth_headers, youtube_cookie_header

    APP_DIR.mkdir(parents=True, exist_ok=True)
    webview.settings['OPEN_EXTERNAL_LINKS_IN_BROWSER'] = False
    outcome = {'connected': False}
    login = webview.create_window(
        'YouSound – YouTube Music anmelden', MUSIC + '/', width=1120, height=820,
        min_size=(760, 600), background_color='#101117', resizable=True,
        frameless=False, shadow=True,
    )

    def inspect_session():
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            try:
                config = login.evaluate_js("""(() => ({
                    loggedIn: globalThis.ytcfg?.get('LOGGED_IN') === true,
                    index: String(globalThis.ytcfg?.get('SESSION_INDEX') ?? '0')
                }))()""")
                if isinstance(config, dict) and config.get('loggedIn') is True:
                    raw_cookies = []
                    for jar in login.get_cookies() or []:
                        for morsel in jar.values():
                            raw_cookies.append({
                                'name': morsel.key, 'value': morsel.value,
                                'domain': morsel['domain'], 'path': morsel['path'] or '/',
                            })
                    cookie_header = youtube_cookie_header(raw_cookies)
                    if cookie_header:
                        auth_user = config.get('index', '0')
                        if not safe_text(auth_user).isascii() or not safe_text(auth_user).isdecimal():
                            auth_user = '0'
                        headers = build_auth_headers(cookie_header, safe_text(auth_user))
                        with Session() as transport:
                            transport.request = partial(transport.request, timeout=8)
                            verify_account(YTMusic(headers, requests_session=transport, language='de'))
                        atomic_json_write(AUTH, headers)
                        OAUTH.unlink(missing_ok=True)
                        OAUTH_CONFIG.unlink(missing_ok=True)
                        outcome['connected'] = True
                        login.destroy()
                        return
            except Exception:
                pass
            time.sleep(1)

    webview.start(inspect_session, gui='edgechromium', private_mode=False,
                  storage_path=str(APP_DIR / 'login-webview'), debug=False)
    return outcome['connected']


def _local_available():
    return not getattr(sys, 'frozen', False) or Path(sys.executable).with_name('YouSoundLocal.exe').is_file()


def _server_command():
    if getattr(sys, 'frozen', False):
        local = Path(sys.executable).with_name('YouSoundLocal.exe')
        return [str(local if local.is_file() else Path(sys.executable)), '--server']
    pythonw = Path(sys.executable).with_name('pythonw.exe')
    return [str(pythonw if pythonw.is_file() else Path(sys.executable)), str(Path(__file__).parent.parent / 'main.pyw'), '--server']


def _server_running():
    try:
        with socket.create_connection((SERVER_HOST, SERVER_PORT), timeout=.15): return True
    except OSError:
        return False


class LocalRuntime:
    """Lazily owns the full music backend while browser clients are active."""
    def __init__(self):
        self.bridge = None
        self.last_activity = 0.0
        self.events = {}
        self.task_clients = {}
        self.next_task_id = 0
        self.condition = threading.Condition()

    def _bridge(self):
        if self.bridge is None:
            self.bridge = Bridge()
            self.bridge.emit = self.emit
        self.last_activity = time.monotonic()
        return self.bridge

    def emit(self, kind, payload):
        event = {'kind': kind, 'data': payload}
        with self.condition:
            if kind == 'response':
                request = self.task_clients.pop(payload.get('id'), None)
                if request:
                    client, request_id = request
                    event['data'] = {**payload, 'id': request_id}
                    self.events.setdefault(client, []).append(event)
            else:
                for queue in self.events.values(): queue.append(event)
            self.condition.notify_all()

    def call(self, client, name, args):
        if name not in SERVER_METHODS: raise ValueError('Unbekannte YouSound-Funktion.')
        method = getattr(self._bridge(), name)
        if not args or type(args[0]) is not int:
            return method(*args)
        with self.condition:
            self.next_task_id += 1
            task_id = self.next_task_id
            self.task_clients[task_id] = (client, args[0])
            self.events.setdefault(client, [])
        try:
            result = method(task_id, *args[1:])
        except Exception:
            with self.condition:
                self.task_clients.pop(task_id, None)
            raise
        if not isinstance(result, dict) or not result.get('queued'):
            with self.condition:
                self.task_clients.pop(task_id, None)
        return result

    def poll(self, client):
        with self.condition:
            queue = self.events.setdefault(client, [])
            if not queue: self.condition.wait(15)
            result = queue[:]
            queue.clear()
            return result

    def reap(self):
        if self.bridge and time.monotonic() - self.last_activity > 300:
            bridge, self.bridge = self.bridge, None
            bridge._auth_cancel.set()
            bridge.set_global_shortcuts(False)
            bridge.pool.shutdown(wait=False, cancel_futures=True)
            bridge.stream_pool.shutdown(wait=False, cancel_futures=True)
            bridge.preload_pool.shutdown(wait=False, cancel_futures=True)
            bridge.writes.shutdown(wait=False, cancel_futures=True)


def _make_local_http_server(audio_token=None):
    runtime = LocalRuntime() if audio_token is None else None

    class Handler(BaseHTTPRequestHandler):
        server_version = 'AuroraLocal/1'
        def log_message(self, *_): pass
        def _client(self):
            value = self.headers.get('X-Aurora-Client', '')
            return value if re.fullmatch(r'[\w-]{8,80}', value) else None
        def _json(self, status, value):
            body = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(status);self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)));self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff');self.end_headers();self.wfile.write(body)
        def do_POST(self):
            if runtime is None:
                self.send_error(404);return
            client = self._client()
            origin = self.headers.get('Origin')
            if self.path != '/api/call' or not client or origin not in (None, f'http://{SERVER_HOST}:{SERVER_PORT}'):
                self._json(403, {'error': 'Zugriff verweigert.'});return
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if length > 300_000: raise ValueError('Anfrage zu groß.')
                data = json.loads(self.rfile.read(length))
                value = runtime.call(client, str(data.get('name', '')), data.get('args') or [])
                self._json(200, {'value': value})
            except Exception as exc:
                self._json(400, {'error': str(exc)})
        def do_GET(self):
            if audio_token is not None:
                prefix = f'/{audio_token}'
                if not self.path.startswith((prefix + '/api/audio?', prefix + '/api/offline/')):
                    self.send_error(404);return
                self.path = self.path[len(prefix):]
            if urlsplit(self.path).path.startswith('/api/offline/'):
                try:
                    ident = validated_video_id(urlsplit(self.path).path.rsplit('/', 1)[-1])
                    stored = offline_file(ident)
                    if not stored:
                        self.send_error(404);return
                    file_size = stored.stat().st_size
                    start, end = 0, file_size - 1
                    range_header = self.headers.get('Range', '')
                    if range_header:
                        match = re.fullmatch(r'bytes=(\d*)-(\d*)', range_header)
                        if not match or (not match[1] and not match[2]):
                            self.send_error(416);return
                        if not match[1]:
                            suffix = int(match[2]);start = max(0, file_size - suffix)
                        else:
                            start = int(match[1])
                            if match[2]: end = int(match[2])
                        end = min(end, file_size - 1)
                        if start > end or start >= file_size:
                            self.send_response(416);self.send_header('Content-Range', f'bytes */{file_size}');self.end_headers();return
                    downloadable = parse_qs(urlsplit(self.path).query).get('save', ['0'])[0] == '1'
                    mime = {'m4a': 'audio/mp4', 'webm': 'audio/webm', 'mp3': 'audio/mpeg', 'opus': 'audio/ogg', 'ogg': 'audio/ogg'}[stored.suffix[1:]]
                    self.send_response(206 if range_header else 200)
                    self.send_header('Content-Type', mime)
                    self.send_header('Accept-Ranges', 'bytes')
                    self.send_header('Content-Length', str(end - start + 1))
                    self.send_header('Cache-Control', 'private, no-store')
                    self.send_header('Access-Control-Allow-Origin', '*')
                    self.send_header('X-Content-Type-Options', 'nosniff')
                    if range_header:self.send_header('Content-Range', f'bytes {start}-{end}/{file_size}')
                    if downloadable:
                        filename = safe_audio_name(offline_index().get(ident, {}), stored.suffix[1:])
                        self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + quote(filename))
                    self.end_headers()
                    with stored.open('rb') as stream:
                        stream.seek(start)
                        remaining = end - start + 1
                        while remaining:
                            part = stream.read(min(128 * 1024, remaining))
                            if not part: break
                            self.wfile.write(part);remaining -= len(part)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                except (ValueError, OSError):
                    self.send_error(404)
                return
            if self.path.startswith('/api/audio?'):
                try:
                    encoded = parse_qs(urlsplit(self.path).query).get('source', [''])[0]
                    if not encoded or len(encoded) > 12_000: raise ValueError('Ungültige Audio-Adresse.')
                    encoded += '=' * (-len(encoded) % 4)
                    source = base64.urlsafe_b64decode(encoded.encode('ascii')).decode('utf8')
                    parts = urlsplit(source)
                    host = (parts.hostname or '').lower()
                    if parts.scheme != 'https' or not (host == 'googlevideo.com' or host.endswith('.googlevideo.com')):
                        raise ValueError('Unzulässige Audio-Quelle.')
                    from urllib.request import Request, urlopen
                    headers = {'User-Agent': 'Mozilla/5.0'}
                    if self.headers.get('Range'): headers['Range'] = self.headers['Range']
                    with urlopen(Request(source, headers=headers), timeout=30) as response:
                        self.send_response(getattr(response, 'status', 200))
                        for name in ('Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges'):
                            value = response.headers.get(name)
                            if value: self.send_header(name, value)
                        self.send_header('Access-Control-Allow-Origin', '*')
                        self.send_header('Cache-Control', 'no-store')
                        self.send_header('X-Content-Type-Options', 'nosniff')
                        self.end_headers()
                        while True:
                            # read1 returns available data without waiting to fill the whole buffer.
                            chunk = response.read1(32 * 1024)
                            if not chunk: break
                            self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                except Exception as exc:
                    LOGGER.warning('Local audio proxy failed: %s', _safe_diagnostic(exc))
                    self.send_error(502, 'Audiostream nicht erreichbar')
                return
            if self.path == '/api/events':
                client = self._client()
                if not client: self._json(403, {'error': 'Zugriff verweigert.'});return
                self._json(200, runtime.poll(client));return
            path = unquote(urlsplit(self.path).path)
            if path == '/': path = '/index.html'
            candidate = (WEB / path.lstrip('/')).resolve()
            try: candidate.relative_to(WEB.resolve())
            except ValueError: self.send_error(404);return
            if not candidate.is_file(): self.send_error(404);return
            body = candidate.read_bytes();kind = mimetypes.guess_type(candidate.name)[0] or 'application/octet-stream'
            self.send_response(200);self.send_header('Content-Type', kind);self.send_header('Content-Length', str(len(body)))
            self.send_header('X-Content-Type-Options', 'nosniff');self.send_header('Cache-Control', 'no-cache');self.end_headers();self.wfile.write(body)

    server = ThreadingHTTPServer((SERVER_HOST, 0 if audio_token else SERVER_PORT), Handler)
    return server, runtime


def run_local_server():
    APP_DIR.mkdir(parents=True, exist_ok=True)
    server, runtime = _make_local_http_server()
    def reaper():
        while True: time.sleep(60);runtime.reap()
    threading.Thread(target=reaper, daemon=True).start()
    standalone = ('--server' in sys.argv or
                  Path(sys.executable).stem.lower() in ('yousoundlocal', 'auroramusiclocal'))
    if standalone and os.name == 'nt':
        try:
            import pystray
            from PIL import Image
            logo = Image.open(WEB / 'aurora-logo.png').convert('RGBA').resize(
                (64, 64), Image.Resampling.LANCZOS)
            def open_aurora(_icon=None, _item=None):
                webbrowser.open(f'http://{SERVER_HOST}:{SERVER_PORT}/')
            def stop_service(icon, _item):
                threading.Thread(target=server.shutdown, daemon=True).start()
                icon.stop()
            icon = pystray.Icon('aurora-local', logo, 'YouSound Local', menu=pystray.Menu(
                pystray.MenuItem('YouSound öffnen', open_aurora, default=True),
                pystray.MenuItem('Lokalen Dienst beenden', stop_service)))
            threading.Thread(target=server.serve_forever, name='aurora-http', daemon=True).start()
            try:
                icon.run()
            finally:
                server.shutdown()
                server.server_close()
            return
        except (ImportError, RuntimeError) as exc:
            print(f'YouSound-Tray nicht verfügbar: {exc}', file=sys.stderr)
    try:
        server.serve_forever()
    finally:
        server.server_close()


def main():
    import webview
    APP_DIR.mkdir(parents=True, exist_ok=True)
    bridge = Bridge()
    page = (WEB / 'index.html').resolve().as_uri()
    win = webview.create_window('YouSound', page, width=1320, height=850, min_size=(860, 600),
                                background_color='#101117', maximized=True, js_api=bridge,
                                frameless=False, shadow=True)
    bridge._window = win
    audio_token = secrets.token_urlsafe(24)
    audio_server, _ = _make_local_http_server(audio_token)
    bridge._audio_base = f'http://{SERVER_HOST}:{audio_server.server_port}/{audio_token}'
    threading.Thread(target=audio_server.serve_forever, daemon=True, name='yousound-audio-http').start()
    # private_mode=False keeps WebView2's profile across sessions; app data remains local.
    try:
        def style_native_titlebar():
            if os.name != 'nt' or not getattr(win, 'native', None): return
            from ctypes import byref, c_int, sizeof, windll
            hwnd = win.native.Handle.ToInt64()
            for attribute, value in ((20, 1), (34, 0x171110), (35, 0x171110), (36, 0xEEE5E6)):
                setting = c_int(value)
                windll.dwmapi.DwmSetWindowAttribute(hwnd, attribute, byref(setting), sizeof(setting))
        icon = WEB / 'YouSound.ico'
        webview.start(style_native_titlebar, gui='edgechromium', private_mode=False,
                      storage_path=str(APP_DIR / 'webview'), debug=False,
                      icon=str(icon) if icon.is_file() else None)
    finally:
        audio_server.shutdown()
        audio_server.server_close()
        bridge._auth_cancel.set()
        bridge.set_global_shortcuts(False)
        bridge.pool.shutdown(wait=False, cancel_futures=True)
        bridge.stream_pool.shutdown(wait=False, cancel_futures=True)
        bridge.preload_pool.shutdown(wait=False, cancel_futures=True)
        bridge.writes.shutdown(wait=False, cancel_futures=True)


if __name__ == '__main__':
    if '--login-only' in sys.argv:
        raise SystemExit(0 if run_internal_login_helper() else 2)
    run_local_server() if '--server' in sys.argv else main()
