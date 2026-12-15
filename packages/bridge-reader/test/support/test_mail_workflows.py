"""Multi-request agent workflows on disposable in-memory IMAP and SMTP peers."""

from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
import socket
import unittest
from unittest.mock import patch

import test_mail_actions as actions
import test_mail_compose as compose
import test_mail_read as read
import mail_worker as worker


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(socket, "create_connection",
                                       side_effect=AssertionError("Network is forbidden")))
        self.config = worker.DEFAULTS.copy()
        self.identity = {"username": "owner@example.invalid"}

    def request(self, name, args, *peers, confirm=None):
        pending = list(peers)

        @contextmanager
        def connect(identity, *, smtp=False):
            self.assertIs(identity, self.identity)
            self.assertTrue(pending, "Unexpected connection or automatic retry")
            peer = pending.pop(0)
            self.assertEqual(smtp, isinstance(peer, compose.FakeSMTP))
            yield peer

        def unexpected(*_):
            self.fail("Unexpected request for confirmation")

        try:
            return worker.execute(name, args, self.config, self.identity, confirm or unexpected, connect)
        finally:
            self.assertFalse(pending)
            for peer in peers:
                if hasattr(peer, "steps"):
                    self.assertFalse(peer.steps)

    def search_one(self, folder, epoch, uid):
        peer = read.ScriptedIMAP(
            (f'EXAMINE "{folder}"', read.examine(uid + 1, epoch)[1]),
            (f"UID SEARCH UID 1:{uid}", f"* SEARCH {uid}\r\n".encode()),
            read.metadata(uid))
        result = self.request("proton_search", {"folder": folder, "limit": 1}, peer)
        self.assertTrue(result["untrusted"])
        return result["messages"][0]

    def transfer(self, source, action, folder, epoch, uid):
        src = source["uid"]
        copying = action == "label"
        ack = f"OK [COPYUID {epoch} {src} {uid}] moved"
        command = (f'UID COPY {src} "{folder}"', ack) if copying else (
            f'UID MOVE {src} "{folder}"', "* " + ack, "* 1 EXPUNGE")
        found = (f"UID SEARCH UID {src}", f"* SEARCH {src}")
        peer = actions.ScriptedIMAP(self, [
            *([] if copying else [actions.CAP]),
            actions.selected(source["folder"], source["uidValidity"]), found, command,
            found if copying else (found[0], "* SEARCH"),
            actions.selected(folder, epoch, True), (f"UID SEARCH UID {uid}", f"* SEARCH {uid}")])
        args = {k: source[k] for k in read.ID}
        args["action"] = action
        if action in ("label", "move"):
            args["target"] = folder
        result = self.request("proton_organize", args, peer)
        self.assertTrue(result["verified"])
        # A second client independently searches the destination before acting.
        dest = self.search_one(folder, epoch, uid)
        self.assertEqual((dest["folder"], dest["uidValidity"], dest["uid"]),
                         (result["target"], result["targetUidValidity"], result["targetUid"]))
        self.assertEqual(dest["messageId"], source["messageId"])
        return dest

    def test_organize_across_clients_reacquires_each_destination(self):
        item = self.search_one("INBOX", 101, 45)
        label = self.transfer(item, "label", "Labels/Test", 41, 7)
        peer = actions.ScriptedIMAP(self, [
            actions.CAP, actions.selected("Labels/Test"), actions.FOUND, actions.UNDELETED,
            actions.MARK, actions.MARKED, actions.EXPUNGE, actions.ABSENT])
        ref = {k: label[k] for k in read.ID}
        removal = self.request("proton_organize", {**ref, "action": "unlabel"}, peer)
        self.assertTrue(removal["absentFromSource"])
        archived = self.transfer(item, "archive", "Archive", 83, 90)
        # Original reference disappeared. It must never be reused for a write.
        old = actions.ScriptedIMAP(self, [actions.selected("INBOX", 101), ("UID SEARCH UID 45", "* SEARCH")])
        with self.assertRaises(RuntimeError):
            self.request("proton_organize", {**read.ID, "action": "star"}, old)
        filed = self.transfer(archived, "move", "Folders/Test", 77, 107)
        trashed = self.transfer(filed, "trash", "Trash", 29, 63)
        restored = self.transfer(trashed, "restore", "INBOX", 101, 190)
        self.assertNotEqual(restored["uid"], item["uid"])

    def test_draft_and_submission_are_separate_and_a_lost_response_stops_delivery(self):
        args = {**compose.ARGS, "body": "Bcc: injected@example.invalid\nAn ordinary line of text."}
        drafts = compose.FakeIMAP(("OK", [b"[APPENDUID 8 91] saved"]))
        draft = self.request("proton_draft", args, drafts)
        self.assertEqual((draft["status"], draft["uidValidity"], draft["uid"]), ("saved", 8, 91))
        parse = BytesParser(policy=policy.default).parsebytes
        saved = parse(drafts.calls[0][3])
        self.assertEqual(str(saved["Bcc"]), args["bcc"][0])
        reviews = []

        def review(kind, summary):
            self.assertEqual(kind, "SEND")
            self.assertIn(args["bcc"][0], summary)
            self.assertIn("| Bcc: injected@example.invalid", summary)
            reviews.append(summary)
            return len(reviews) == 2

        refused = self.request("proton_send", args, confirm=review)
        self.assertEqual(refused, worker.REFUSED)
        self.assertEqual(len(drafts.calls), 1)
        smtp = compose.FakeSMTP(TimeoutError("Simulate a lost reply after submission"))
        result = self.request("proton_send", args, smtp, confirm=review)
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(len(reviews), 2)
        self.assertEqual(len(smtp.calls), 1)
        sender, envelope, wire = smtp.calls[0]
        sent = parse(wire)
        self.assertEqual(sender, self.identity["username"])
        self.assertEqual(envelope, args["to"] + args["cc"] + args["bcc"])
        self.assertIsNone(sent["Bcc"])
        self.assertEqual(sent.get_content(), saved.get_content())
