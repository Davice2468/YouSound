"""Pure conversion and BetterLyrics TTML parsing regression tests."""
import sys
import types
import unittest
from unittest.mock import Mock, patch

# No native WebView runtime required for backend data-only tests.
sys.modules.setdefault('webview', types.ModuleType('webview'))
from app.backend import Bridge, LocalRuntime, track_from_api, thumbnail, parse_ttml



class LocalRuntimeTests(unittest.TestCase):
    def test_same_request_id_in_two_tabs_routes_each_response(self):
        runtime = LocalRuntime()
        runtime.bridge = Mock()
        runtime.bridge.search.return_value = {'queued': True}

        runtime.call('tab-alpha', 'search', [1, 'alpha'])
        runtime.call('tab-bravo', 'search', [1, 'bravo'])
        first, second = runtime.bridge.search.call_args_list
        self.assertNotEqual(first.args[0], second.args[0])

        for call in (second, first):
            task_id, query = call.args
            runtime.emit('response', {'id': task_id, 'ok': True, 'value': query})

        for client, expected in [('tab-alpha', 'alpha'), ('tab-bravo', 'bravo')]:
            self.assertEqual(runtime.events[client], [{
                'kind': 'response', 'data': {'id': 1, 'ok': True, 'value': expected},
            }])
        self.assertFalse(runtime.task_clients)


class DataTests(unittest.TestCase):
    def test_track_conversion(self):
        t = track_from_api({'videoId': 'abcdefghijk', 'title': '<Test>',
            'artists': [{'name': 'Alice'}, {'name': 'Bob'}],
            'thumbnails': [{'url': 'small'}, {'url': 'large'}],
            'duration': '3:15', 'setVideoId': 'set1'})
        self.assertEqual(t['id'], 'abcdefghijk')
        self.assertEqual(t['artist'], 'Alice, Bob')
        self.assertEqual(t['cover'], 'large')
        self.assertEqual(t['duration'], 195)
        self.assertEqual(t['setVideoId'], 'set1')

    def test_empty_thumbnail(self):
        self.assertEqual(thumbnail({}), '')

    def test_largest_thumbnail_not_last(self):
        self.assertEqual(thumbnail({'thumbnails': [
            {'url': 'large', 'width': 1024, 'height': 1024},
            {'url': 'tiny', 'width': 120, 'height': 120},
            {'url': 'medium', 'width': 360, 'height': 360},
        ]}), 'large')

    def test_ttml_lines_and_words(self):
        ttml = '''<tt xmlns="http://www.w3.org/ns/ttml"><body><div>
        <p begin="00:01.500" end="00:03.000"><span begin="00:01.500" end="00:02.000">Hello</span> <span begin="00:02.000" end="00:03.000">world</span></p>
        </div></body></tt>'''
        rows = parse_ttml(ttml)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['time'], 1.5)
        self.assertEqual(rows[0]['words'][1]['time'], 2.0)
        self.assertIn('Hello', rows[0]['text'])

    def test_bad_ttml(self):
        self.assertEqual(parse_ttml('<tt><broken>'), [])
        self.assertEqual(parse_ttml(''), [])


if __name__ == '__main__':
    unittest.main()

class EdgeCaseTests(unittest.TestCase):
    def test_duration_invalid_is_safe(self):
        self.assertEqual(track_from_api({'videoId': 'abcdefghijk', 'duration': '??'})['duration'], 0)

    def test_duplicate_playlist_items_keep_distinct_set_ids(self):
        a = track_from_api({'videoId': 'abcdefghijk', 'setVideoId': 'set-a'})
        b = track_from_api({'videoId': 'abcdefghijk', 'setVideoId': 'set-b'})
        self.assertEqual(a['id'], b['id'])
        self.assertNotEqual(a['setVideoId'], b['setVideoId'])

    def test_ttml_malicious_markup_not_expanded(self):
        dangerous = '<!DOCTYPE x [<!ENTITY x SYSTEM "file:///etc/passwd">]><tt><p>&x;</p></tt>'
        self.assertEqual(parse_ttml(dangerous), [])

    def test_missing_thumbnail_structure(self):
        self.assertEqual(thumbnail({'thumbnails': [{'width': 100}]}), '')


class PlaylistWriteTests(unittest.TestCase):
    def setUp(self):
        self.bridge = Bridge.__new__(Bridge)
        self.client = Mock()
        self.bridge._playlist_write = lambda task_id, kind, operation: operation(self.client)

    def test_create_is_private(self):
        self.client.create_playlist.return_value = 'PL-new'
        self.assertEqual(self.bridge.create_playlist(1, ' Test '), {'id': 'PL-new'})
        self.client.create_playlist.assert_called_once_with('Test', '', privacy_status='PRIVATE')

    def test_remove_uses_the_selected_occurrence(self):
        self.client.remove_playlist_items.return_value = 'STATUS_SUCCEEDED'
        self.bridge.remove_playlist_track(1, 'PL-test', 'abcdefghijk', 'set-b')
        self.client.remove_playlist_items.assert_called_once_with(
            'PL-test', [{'videoId': 'abcdefghijk', 'setVideoId': 'set-b'}])

    def test_add_reports_an_existing_song(self):
        self.client.add_playlist_items.return_value = {'status': 'STATUS_FAILED_DUPLICATE_VIDEO'}
        with self.assertRaisesRegex(ValueError, 'bereits'):
            self.bridge.add_playlist_track(1, 'PL-test', 'abcdefghijk')

    def test_delete_accepts_success_without_status(self):
        self.client.delete_playlist.return_value = {'responseContext': {}}
        self.bridge.delete_playlist(1, 'PL-test')
        self.client.delete_playlist.assert_called_once_with('PL-test')

    def test_rename_updates_the_server_title(self):
        self.client.edit_playlist.return_value = 'STATUS_SUCCEEDED'
        self.bridge.rename_playlist(1, 'PL-test', ' Neuer Name ')
        self.client.edit_playlist.assert_called_once_with('PL-test', title='Neuer Name')


class PlaylistCompatTests(unittest.TestCase):
    """Library schema compatibility without an authenticated network request."""
    def setUp(self):
        self.bridge = Bridge.__new__(Bridge)
        self.client = Mock()
        self.bridge._yt = lambda: self.client
        self.bridge.async_call = lambda task_id, kind, func, write=False: func()
        self.auth_patch = patch('app.backend.AUTH', Mock(exists=Mock(return_value=True)))
        self.auth_patch.start()
        self.addCleanup(self.auth_patch.stop)

    def test_missing_owned_field_does_not_hide_legacy_playlists(self):
        self.client.get_library_playlists.return_value = [
            {'playlistId': 'PLlegacy', 'title': 'Eigene Liste'},
            {'playlistId': 'PLshared', 'title': 'Andere Liste', 'owned': False},
            {'playlistId': 'PLown', 'title': 'Playlist', 'owned': True},
        ]
        playlists = self.bridge.playlists(1)
        self.assertTrue(playlists[0]['owned'])
        self.assertFalse(playlists[1]['owned'])
        self.assertTrue(playlists[2]['owned'])

    def test_successful_newer_status_variants_are_accepted(self):
        Bridge._check_playlist_result({'status': 'STATUS_SUCCEEDED', 'playlistEditResults': []})
        Bridge._check_playlist_result({'status': 'STATUS_SUCCEEDED_WITH_WARNINGS'})

    def test_failed_write_does_not_report_success(self):
        with self.assertRaises(ValueError):
            Bridge._check_playlist_result({'responseContext': {}})
