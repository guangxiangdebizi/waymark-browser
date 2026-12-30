import argparse
import unittest

from waymark_browser.cli_format import describe_download, show_downloads, show_read, show_snapshot

DIALOGS = {"dialogs": [{"type": "confirm", "message": 'Delete "Q3"?', "answer": "dismissed", "by": "policy"},
                       {"type": "alert", "message": "已保存", "answer": "accepted", "by": "user"}], "dialogsDropped": 4}
NOTES = '\n[dialog: confirm "Delete \\"Q3\\"?" was dismissed]\n[dialog: alert "已保存" was accepted by the user]\n[dialog: and 4 earlier; see `waymark audit`]'


class DialogNotes(unittest.TestCase):
    """Issue #161: a result names a dialog once, so the text output must not drop it."""

    def test_snapshot(self):
        self.assertEqual(show_snapshot({"text": "Page: A", **DIALOGS}), "Page: A" + NOTES)
        self.assertEqual(show_snapshot({"unchanged": True, **DIALOGS}), "unchanged" + NOTES)
        self.assertEqual(show_snapshot({"text": "Page: A"}), "Page: A")

    def test_read(self):
        args = argparse.Namespace(page=1, grep=None, html=False)
        self.assertEqual(show_read({"text": "Body", **DIALOGS}, args), "Body" + NOTES)
        self.assertEqual(show_read({"unchanged": True, "hash": "h", **DIALOGS}, args), "unchanged (hash=h)" + NOTES)


FILE = {"id": "20261225T010203-0a1b2c3d", "name": "报表.csv", "bytes": 1200, "sha256": "", "scan": "not-scanned", "executable": False}


class PageFiles(unittest.TestCase):
    """A page saves a file by itself: the notice comes once, and the record is there before the file is."""

    def test_notes(self):
        notes = show_snapshot({"text": "Page: A", "downloads": [{**FILE, "status": "running"}, {**FILE, "status": "saved", "path": "/d/报表.csv"},
                                                                {**FILE, "status": "not_saved", "note": "the browser closed"}],
                               "fileWindow": {"answered": "cancelled", "note": "use upload"}})
        self.assertEqual(notes, "Page: A\n[file: 报表.csv running; id 20261225T010203-0a1b2c3d]\n[file: 报表.csv saved, /d/报表.csv; id 20261225T010203-0a1b2c3d]"
                                "\n[file: 报表.csv not saved: the browser closed; id 20261225T010203-0a1b2c3d]\n[file window: cancelled; use upload]")

    def test_passkey(self):
        self.assertEqual(show_snapshot({"text": "Page: A", "passkey": {"note": "go on another way"}}), "Page: A\n[passkey: go on another way]")

    def test_app_link(self):
        self.assertEqual(show_snapshot({"text": "Page: A", "appLink": {"scheme": "shop", "url": "shop://item", "note": "shop: needs a program"}}),
                         "Page: A\n[app link: shop://item; shop: needs a program]")

    def test_unfinished_is_not_quarantined(self):
        for status, words in (("running", "ARRIVING"), ("not_saved", "NOT SAVED")):
            record = {**FILE, "status": status, "note": "why"}
            for text in (show_downloads([record]), describe_download(record, None)):
                self.assertNotIn("QUARANTINED", text)
            self.assertIn(words, show_downloads([record]))
        self.assertEqual(describe_download({**FILE, "status": "not_saved", "note": "the browser closed"}, None),
                         "Not saved: 报表.csv (1200 bytes so far)  id 20261225T010203-0a1b2c3d\n  the browser closed")


if __name__ == "__main__":
    unittest.main()
