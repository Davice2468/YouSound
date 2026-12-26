"""Stream URL lifecycle and atomic settings storage tests (no WebView needed)."""
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

sys.modules.setdefault('webview', types.ModuleType('webview'))
from app.backend import stream_cache_deadline, atomic_json_write


class StreamCacheTests(unittest.TestCase):
    def test_future_expiry_uses_guard_band(self):
        self.assertEqual(stream_cache_deadline('https://example.net/audio?expire=1600', 1000), 1510)

    def test_expired_url_is_not_cached(self):
        self.assertEqual(stream_cache_deadline('https://example.net/audio?expire=1001', 1000), 0)

    def test_extremely_long_expiry_is_capped(self):
        self.assertEqual(stream_cache_deadline('https://example.net/audio?expire=99999999', 1000), 1900)

    def test_missing_expiry_gets_short_ttl(self):
        self.assertEqual(stream_cache_deadline('https://example.net/audio', 1000), 1090)

    def test_rejects_non_web_and_invalid_expiry(self):
        self.assertEqual(stream_cache_deadline('file:///tmp/audio?expire=2000', 1000), 0)
        self.assertEqual(stream_cache_deadline('https://example.net/audio?expire=oops', 1000), 0)

    def test_atomic_storage_round_trip(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / 'account' / 'credentials.json'
            atomic_json_write(path, {'token': 'first'})
            atomic_json_write(path, {'token': 'second', 'ä': 1})
            self.assertEqual(json.loads(path.read_text('utf8')), {'token': 'second', 'ä': 1})
            self.assertEqual(list(path.parent.glob('*.tmp')), [])


if __name__ == '__main__':
    unittest.main()
