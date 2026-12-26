import hashlib
import unittest
from contextlib import nullcontext
from threading import Event
from unittest.mock import Mock, patch

from app.browser_login import (
    MUSIC, build_auth_headers, sign_in, youtube_cookie_header,
)


class BrowserLoginTests(unittest.TestCase):
    def test_cookie_only_becomes_signed_browser_auth(self):
        cookies = [
            {'name': '__Secure-3PAPISID', 'domain': '.youtube.com', 'value': 'test-secret'},
            {'name': 'SID', 'domain': '.google.com', 'value': 'unrelated'},
            {'name': 'SID', 'domain': 'music.youtube.com', 'value': 'line\r\nbreak'},
            {'name': 'SID', 'domain': '.youtube.com', 'value': 'partition', 'partitionKey': {}},
            {'name': 'HSID', 'domain': '.youtube.com', 'value': 'expired', 'expires': 100},
        ]
        with patch('app.browser_login.time.time', return_value=200):
            headers = build_auth_headers(youtube_cookie_header(cookies), auth_user='2')
        expected = hashlib.sha1(f'200 test-secret {MUSIC}'.encode()).hexdigest()
        self.assertEqual(headers['Authorization'], f'SAPISIDHASH 200_{expected}')
        self.assertEqual(headers['Cookie'], '__Secure-3PAPISID=test-secret')
        self.assertEqual(headers['X-Goog-AuthUser'], '2')

    def test_unsigned_session_is_ignored(self):
        self.assertIsNone(youtube_cookie_header([
            {'name': 'VISITOR_INFO1_LIVE', 'domain': '.youtube.com', 'value': 'guest'},
        ]))
    @patch('app.browser_login._music_page', return_value='ws://127.0.0.1:1234/devtools/page/test')
    @patch('app.browser_login._debug_endpoint', return_value=('127.0.0.1:1234', '/devtools/browser/test'))
    @patch('app.browser_login.subprocess.Popen')
    @patch('app.browser_login.tempfile.TemporaryDirectory', return_value=nullcontext('test-profile'))
    @patch('app.browser_login.Path.mkdir')
    @patch('app.browser_login.find_browser', return_value='msedge.exe')
    def test_debugging_only_starts_after_login_window_exits(
        self, _find, _mkdir, _directory, popen, _endpoint, _page,
    ):
        cancel = Event()
        with patch.object(cancel, 'wait') as wait:
            visible = Mock()
            visible.poll.side_effect = [None, 0, 0]
            hidden = Mock()
            hidden.poll.return_value = None
            popen.side_effect = [visible, hidden]
            verify = Mock(return_value={'name': 'Test'})
            cdp = Mock(side_effect=[
                {'cookies': [
                    {'name': '__Secure-3PAPISID', 'domain': '.youtube.com', 'value': 'test-secret'},
                ]},
                {'result': {'value': {'index': 2, 'loggedIn': True}}},
                {},
            ])
            websocket = Mock(WebSocketException=OSError)

            def wait_for_close(_seconds):
                self.assertEqual(popen.call_count, 1)

            wait.side_effect = wait_for_close
            with patch.dict('sys.modules', websocket=websocket), patch('app.browser_login._send_cdp', cdp):
                headers, account = sign_in('.', verify, Mock(), cancel=cancel)

        visible_args = popen.call_args_list[0].args[0]
        hidden_args = popen.call_args_list[1].args[0]
        self.assertFalse(any(arg.startswith('--remote-debugging') for arg in visible_args))
        self.assertIn('--remote-debugging-port=0', hidden_args)
        self.assertIn('--headless', hidden_args)
        self.assertEqual(visible_args[1], hidden_args[1])
        self.assertEqual(headers['X-Goog-AuthUser'], '2')
        self.assertEqual(account, {'name': 'Test'})
        verify.assert_called_once_with(headers)
