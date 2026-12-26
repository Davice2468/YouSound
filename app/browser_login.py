"""User-initiated YouTube Music sign-in in an isolated Windows browser."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener


MUSIC = 'https://music.youtube.com'
BROWSE = MUSIC + '/youtubei/v1/browse'


class BrowserLoginError(RuntimeError):
    pass


def find_browser():
    default = ''
    if os.name == 'nt':
        import winreg
        key = r'Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice'
        with suppress(OSError), winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as entry:
            default = winreg.QueryValueEx(entry, 'ProgId')[0].lower()

    browsers = [
        ('msedge', 'Microsoft/Edge/Application/msedge.exe'),
        ('chrome', 'Google/Chrome/Application/chrome.exe'),
    ]
    if default.startswith('chrome'):
        browsers.reverse()
    for name, relative in browsers:
        for variable in ('PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'):
            if base := os.getenv(variable):
                candidate = Path(base) / relative
                if candidate.is_file():
                    return str(candidate)
        if candidate := shutil.which(name + '.exe'):
            return candidate
    return None


def _send_cdp(ws, method, params=None):
    ws.send(json.dumps({'id': 1, 'method': method, 'params': params or {}}))
    while True:
        response = json.loads(ws.recv())
        if response.get('id') == 1:
            if 'error' in response:
                raise BrowserLoginError('Der Browser konnte die Sitzungsabfrage nicht ausführen.')
            return response.get('result', {})


def _debug_endpoint(profile_dir):
    port, path = (profile_dir / 'DevToolsActivePort').read_text(encoding='ascii').splitlines()[:2]
    if not 0 < int(port) < 65536 or not re.fullmatch(r'/devtools/browser/[\w-]+', path):
        raise ValueError('Ungültiger lokaler Debug-Endpunkt')
    return f'127.0.0.1:{port}', path


def youtube_cookie_header(cookies):
    """Select unpartitioned cookies scoped to the YouTube Music request."""
    matched = {}
    cookies = sorted(cookies, key=lambda c: (
        -len(c.get('path', '/')), c.get('domain', '').lower() != 'music.youtube.com'))
    for cookie in cookies:
        name, value = cookie.get('name', ''), cookie.get('value')
        domain = cookie.get('domain', '').lower()
        if domain not in ('music.youtube.com', '.music.youtube.com', '.youtube.com'):
            continue
        if not name or not isinstance(value, str) or any(c in name + value for c in '\r\n;'):
            continue
        if 'partitionKey' in cookie or cookie.get('partitionKeyOpaque'):
            continue
        if 0 < cookie.get('expires', -1) < time.time():
            continue
        matched.setdefault(name, value)
    if not matched.get('__Secure-3PAPISID'):
        return None
    return '; '.join(f'{name}={value}' for name, value in matched.items())


def build_auth_headers(cookie_header, auth_user='0'):
    # ytmusicapi uses this header to identify browser auth, then signs each
    # request afresh with the cookie. A Cookie header alone becomes guest auth.
    cookies = dict(part.strip().split('=', 1) for part in cookie_header.split(';'))
    stamp = str(int(time.time()))
    digest = hashlib.sha1(f"{stamp} {cookies['__Secure-3PAPISID']} {MUSIC}".encode()).hexdigest()
    return {
        'Authorization': f'SAPISIDHASH {stamp}_{digest}',
        'Cookie': cookie_header,
        'X-Goog-AuthUser': auth_user,
        'x-origin': MUSIC,
        'Origin': MUSIC,
        'Content-Type': 'application/json',
        'Accept': '*/*',
    }


def _music_page(endpoint, opener):
    with opener.open(f'http://{endpoint}/json/list', timeout=1) as response:
        targets = json.load(response)
    for target in targets:
        url = urlsplit(target.get('url', ''))
        target_id = target.get('id', '')
        if target.get('type') == 'page' and url.scheme == 'https' and url.netloc == 'music.youtube.com':
            if re.fullmatch(r'[\w-]+', target_id):
                return f'ws://{endpoint}/devtools/page/{target_id}'


def sign_in(profile_root, verify, progress, timeout=300, cancel=None):
    """Return verified headers and account details from a fresh browser profile."""
    import websocket

    browser = find_browser()
    if not browser:
        raise BrowserLoginError('Für die automatische Anmeldung wird Microsoft Edge oder Google Chrome benötigt.')
    profile_root = Path(profile_root).resolve()
    profile_root.mkdir(parents=True, exist_ok=True)
    opener = build_opener(ProxyHandler({}))

    def cancelled():
        if cancel is not None and cancel.is_set():
            raise BrowserLoginError('Anmeldung abgebrochen.')

    def pause():
        if cancel is None:
            time.sleep(1)
        else:
            cancel.wait(1)

    with tempfile.TemporaryDirectory(prefix='sitzung-', dir=profile_root, ignore_cleanup_errors=True) as directory:
        profile = Path(directory)
        cancelled()
        args = [browser, f'--user-data-dir={profile}', '--no-first-run',
                '--no-default-browser-check', '--disable-background-mode']
        name = 'Google Chrome' if Path(browser).stem.lower() == 'chrome' else 'Microsoft Edge'
        try:
            login = subprocess.Popen([*args, '--new-window', MUSIC + '/'])
        except OSError as exc:
            raise BrowserLoginError('Das Anmeldefenster konnte nicht gestartet werden.') from exc

        try:
            progress(f'{name} wurde geöffnet. Melde dich bei YouTube Music an und schließe das Fenster, sobald dein Konto dort angezeigt wird.')
            deadline = time.monotonic() + timeout
            while login.poll() is None:
                cancelled()
                if time.monotonic() >= deadline:
                    raise BrowserLoginError('Zeit für die Anmeldung abgelaufen. Starte die Verbindung erneut.')
                pause()
        finally:
            if login.poll() is None:
                _stop_browser(login)

        cancelled()
        progress('Anmeldefenster geschlossen. YouSound prüft jetzt deine YouTube-Music-Sitzung …')
        try:
            process = subprocess.Popen([
                *args, '--headless', '--remote-debugging-port=0',
                '--remote-debugging-address=127.0.0.1', MUSIC + '/',
            ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError as exc:
            raise BrowserLoginError('Die Browser-Sitzung konnte nicht zur Prüfung geöffnet werden.') from exc

        endpoint = browser_path = None
        seen_cookies = False
        started = time.monotonic()
        last_check = 0.0
        try:
            while time.monotonic() - started < 35:
                cancelled()
                if process.poll() is not None:
                    raise BrowserLoginError('Der Browser konnte die Sitzung nicht lesen. Starte die Verbindung erneut oder nutze den manuellen Sitzungsimport.')
                try:
                    if endpoint is None:
                        endpoint, browser_path = _debug_endpoint(profile)
                    page = _music_page(endpoint, opener)
                    if not page:
                        pause()
                        continue
                    if time.monotonic() - last_check < 4:
                        pause()
                        continue
                    last_check = time.monotonic()
                    ws = websocket.create_connection(page, timeout=2, suppress_origin=True, http_no_proxy=['127.0.0.1'])
                    try:
                        result = _send_cdp(ws, 'Network.getCookies', {'urls': [BROWSE]})
                        cookie_header = youtube_cookie_header(result.get('cookies', []))
                        if cookie_header:
                            page_config = _send_cdp(ws, 'Runtime.evaluate', {
                                'expression': """location.origin === 'https://music.youtube.com' &&
                                    {index: globalThis.ytcfg?.get('SESSION_INDEX'),
                                     loggedIn: globalThis.ytcfg?.get('LOGGED_IN')}""",
                                'returnByValue': True,
                            }).get('result', {}).get('value')
                            if not isinstance(page_config, dict) or page_config.get('loggedIn') is not True:
                                cookie_header = None
                            else:
                                value = str(page_config.get('index', '0'))
                                auth_user = value if value.isascii() and value.isdecimal() else '0'
                    finally:
                        ws.close(timeout=0)
                except (OSError, ValueError, websocket.WebSocketException, BrowserLoginError):
                    if endpoint is None and time.monotonic() - started > 20:
                        raise BrowserLoginError('Die lokale Browser-Verbindung ist nicht verfügbar. Prüfe die Browser-Richtlinien oder verbinde deine Sitzung manuell.') from None
                    pause()
                    continue
                if cookie_header:
                    if not seen_cookies:
                        progress('Google-Sitzung erkannt. YouSound prüft dein YouTube-Music-Konto …')
                        seen_cookies = True
                    headers = build_auth_headers(cookie_header, auth_user)
                    try:
                        account = verify(headers)
                    except Exception:
                        progress('YouTube Music hat das Konto noch nicht bestätigt. YouSound versucht es erneut.')
                    else:
                        cancelled()
                        return headers, account
                pause()
            if seen_cookies:
                raise BrowserLoginError('YouTube Music hat die Sitzung nicht bestätigt. Melde dich erneut an oder verwende den manuellen Sitzungsimport.')
            raise BrowserLoginError('Keine YouTube-Music-Sitzung gefunden. Warte beim nächsten Versuch, bis YouTube Music dein Konto anzeigt, bevor du das Browserfenster schließt.')
        finally:
            if endpoint and process.poll() is None:
                with suppress(Exception):
                    ws = websocket.create_connection(f'ws://{endpoint}{browser_path}', timeout=1,
                                                     suppress_origin=True, http_no_proxy=['127.0.0.1'])
                    try:
                        _send_cdp(ws, 'Browser.close')
                    finally:
                        ws.close(timeout=0)
            _stop_browser(process)


def _stop_browser(process):
    with suppress(OSError, subprocess.TimeoutExpired):
        if process.poll() is None:
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=2)
