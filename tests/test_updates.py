import hashlib
from unittest.mock import Mock, patch

import pytest
import requests
from app.backend import Bridge


def release(tag='v1.3.5'):
    return {'tag_name': tag, 'draft': False, 'prerelease': False, 'assets': [{
        'name': 'YouSound-Setup.exe', 'state': 'uploaded', 'size': 100,
        'digest': 'sha256:' + 'a' * 64,
        'browser_download_url': f'https://github.com/Davice2468/YouSound/releases/download/{tag}/YouSound-Setup.exe',
    }]}


def check(data):
    response = Mock()
    response.json.return_value = data
    bridge = Bridge()
    try:
        with patch.object(requests, 'get', return_value=response), patch('app.backend.VERSION', '1.3.4'):
            return bridge._latest_release()
    finally:
        bridge.pool.shutdown()
        bridge.stream_pool.shutdown()
        bridge.preload_pool.shutdown()
        bridge.writes.shutdown()


def test_stable_release_uses_numeric_version_order():
    assert check(release('v1.3.5'))['available']
    assert not check(release('v1.3.3'))['available']
    assert check(release('v1.10.0'))['available']


def test_untrusted_or_unverifiable_installer_is_rejected():
    data = release()
    data['assets'][0]['browser_download_url'] = 'https://example.test/installer.exe'
    with pytest.raises(ValueError):
        check(data)
    data = release()
    data['assets'][0]['digest'] = None
    with pytest.raises(ValueError):
        check(data)


def test_prereleases_are_not_offered():
    data = release('v1.4.0')
    data['prerelease'] = True
    with pytest.raises(ValueError):
        check(data)


def test_installer_is_verified_before_launch(tmp_path):
    payload = b'test installer'
    metadata = {'available': True, 'version': '1.3.5',
                'url': 'https://github.com/Davice2468/YouSound/releases/download/v1.3.5/YouSound-Setup.exe',
                'digest': 'sha256:' + hashlib.sha256(payload).hexdigest(), 'size': len(payload)}
    response = Mock()
    response.url = 'https://release-assets.githubusercontent.com/test'
    response.iter_content.return_value = iter([payload])
    response.__enter__ = Mock(return_value=response)
    response.__exit__ = Mock(return_value=None)
    bridge = Bridge()
    bridge.async_call = lambda task, kind, function, **kwargs: function()
    try:
        with patch.object(bridge, '_latest_release', return_value=metadata), \
             patch('app.backend.os.name', 'nt'), patch('app.backend.sys.frozen', True, create=True), \
             patch('app.backend.tempfile.mkdtemp', return_value=str(tmp_path)), \
             patch.object(requests, 'get', return_value=response), patch('app.backend.subprocess.Popen') as launch:
            assert bridge.install_update(1)['started']
            launch.assert_called_once_with([str(tmp_path / 'YouSound-Setup.exe')])
    finally:
        bridge.pool.shutdown()
        bridge.stream_pool.shutdown()
        bridge.preload_pool.shutdown()
        bridge.writes.shutdown()


def test_tampered_installer_is_not_launched(tmp_path):
    metadata = {'available': True, 'version': '1.3.5',
                'url': 'https://github.com/Davice2468/YouSound/releases/download/v1.3.5/YouSound-Setup.exe',
                'digest': 'sha256:' + '0' * 64, 'size': 3}
    response = Mock()
    response.url = 'https://release-assets.githubusercontent.com/test'
    response.iter_content.return_value = iter([b'bad'])
    response.__enter__ = Mock(return_value=response)
    response.__exit__ = Mock(return_value=None)
    bridge = Bridge()
    bridge.async_call = lambda task, kind, function, **kwargs: function()
    try:
        with patch.object(bridge, '_latest_release', return_value=metadata), \
             patch('app.backend.os.name', 'nt'), patch('app.backend.sys.frozen', True, create=True), \
             patch('app.backend.tempfile.mkdtemp', return_value=str(tmp_path)), \
             patch.object(requests, 'get', return_value=response), patch('app.backend.subprocess.Popen') as launch:
            with pytest.raises(ValueError, match='nicht überprüft'):
                bridge.install_update(1)
            launch.assert_not_called()
    finally:
        bridge.pool.shutdown()
        bridge.stream_pool.shutdown()
        bridge.preload_pool.shutdown()
        bridge.writes.shutdown()
