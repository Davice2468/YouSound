import json
import sys
import types
import unittest
from concurrent.futures import Future
from unittest.mock import patch

sys.modules.setdefault('webview', types.ModuleType('webview'))
from app.backend import Bridge, _safe_diagnostic


class AudioDiagnosticTests(unittest.TestCase):
    def test_signed_urls_and_secrets_are_redacted(self):
        message = 'ERROR https://example.com/song?expire=123&signature=secret cookie=abc123 authorization: Bearer secret'
        safe = _safe_diagnostic(message)
        self.assertNotIn('signature=', safe)
        self.assertNotIn('abc123', safe)
        self.assertNotIn('Bearer secret', safe)
        self.assertIn('[URL]', safe)

    def test_stream_requests_use_separate_audio_pool(self):
        bridge = Bridge()
        bridge.emit = lambda kind, payload: None
        try:
            calls = []
            class ImmediatePool:
                def submit(self, func):
                    calls.append('audio')
                    future = Future()
                    try:
                        future.set_result(func())
                    except Exception as exc:
                        future.set_exception(exc)
                    return future
            bridge.stream_pool = ImmediatePool()
            bridge.async_call(3, 'stream', lambda: {'url': 'https://example.com/audio'})
            self.assertEqual(calls, ['audio'])
        finally:
            bridge.pool.shutdown(wait=False)
            bridge.writes.shutdown(wait=False)
