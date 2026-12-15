"""Exercise the real Python imaplib encoder and parser on scripted, in-memory I/O."""

from collections import deque
import imaplib
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from mail_actions import execute


CAP = ("CAPABILITY", "* CAPABILITY IMAP4rev1 MOVE UIDPLUS")
FOUND = ("UID SEARCH UID 7", "* SEARCH 7")
ABSENT = ("UID SEARCH UID 7", "* SEARCH")
UNDELETED = ("UID SEARCH UID 7 UNDELETED", "* SEARCH 7")
MARK = (r"UID STORE 7 +FLAGS.SILENT (\Deleted)",)
MARKED = ("UID SEARCH UID 7 DELETED", "* SEARCH 7")
EXPUNGE = ("UID EXPUNGE 7", "* 2 EXPUNGE")
UNDO = (r"UID STORE 7 -FLAGS.SILENT (\Deleted)",)
PURGE = {"folder": "Trash", "uidValidity": 41, "uid": 7}
DRIFT = "* OK [UIDVALIDITY 42] private detail"


def selected(path="INBOX", validity=41, readonly=False):
    command, mode = ("EXAMINE", "READ-ONLY") if readonly else ("SELECT", "READ-WRITE")
    return (f'{command} "{path}"', "* 2 EXISTS", f"* OK [UIDVALIDITY {validity}] selected",
            f"OK [{mode}] ready")


def listing(path, exists=True, verb="LIST"):
    cmd = f'{verb} "" "{path}"'
    return (cmd, f'* {verb} () "/" "{path}"') if exists else (cmd,)


def organize(client, action, folder="INBOX", **kwargs):
    return execute(client, "proton_organize", dict(
        folder=folder, uid=7, uidValidity=41, action=action, **kwargs))


class ScriptedIMAP(imaplib.IMAP4):
    """No socket. Any unexpected command, including a broad expunge, fails."""

    def __init__(self, test, steps):
        self.test = test
        self.steps = deque((CAP, *steps))
        self.responses = deque([b"* PREAUTH synthetic\r\n"])
        super().__init__()

    def open(self, *args):
        pass

    def shutdown(self):
        pass

    def send(self, data):
        tag, command = data.decode("ascii").removesuffix("\r\n").split(" ", 1)
        self.test.assertTrue(self.steps, f"Unexpected command {command}")
        expected, *responses = self.steps.popleft()
        self.test.assertEqual(command, expected)
        if not responses or (responses[-1] and responses[-1].startswith("* ")):
            responses.append("OK complete")
        for response in responses:
            if response is None:
                self.responses.append(b"")  # abrupt EOF
            else:
                line = response if response.startswith("* ") else f"{tag} {response}"
                self.responses.append((line + "\r\n").encode("ascii"))

    def readline(self):
        return self.responses.popleft()


class ActionTests(unittest.TestCase):
    def client(self, *steps):
        client = ScriptedIMAP(self, steps)
        self.addCleanup(lambda: self.assertFalse(client.steps))
        self.addCleanup(lambda: self.assertFalse(client.responses))
        return client

    def check(self, result, expected="verified"):
        self.assertEqual(result["status"], expected)
        self.assertIs(result["verified"], expected == "verified")
        self.assertNotIn("private detail", json.dumps(result, allow_nan=False))

    def test_no_bad_identity_reaches_select(self):
        client = self.client()
        for key in ("uid", "uidValidity"):
            for value in [0, -1, 2**32, 7.0, True, None, "7", "1:*", [7]]:
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    execute(client, "proton_purge", {**PURGE, key: value})
        for name, args in [
            ("proton_purge", {**PURGE, "action": "trash"}),
            ("proton_purge", {"folder": "Trash", "uid": 7}),
            ("proton_organize", {**PURGE, "action": "purge"}),
            ("proton_organize", {**PURGE, "action": "restore", "confirmed": True}),
            ("proton_organize", {**PURGE, "action": ["restore"]}),
            ("proton_mailbox", None), ("trash", PURGE),
        ]:
            with self.subTest(name=name, args=args), self.assertRaises(ValueError):
                execute(client, name, args)

    def test_unsafe_paths_and_unexpected_targets(self):
        client = self.client()
        for path in ("", "Folders/", "Folders//x", "Folders/../y", "Folders/.",
                     "Folders/a/b ", "Folders/%", "Folders/*", "Folders/a\\b",
                     "Folders/a\r\nEXPUNGE", "Folders/" + "x" * 249,
                     "Labels/a/b", "Labels/  a", "Drafts", "All Mail", None):
            with self.subTest(path=path), self.assertRaises(ValueError):
                organize(client, "star", path)
        for action, folder, extra in [
            ("move", "INBOX", {}), ("label", "INBOX", {}),
            ("move", "INBOX", {"target": "Trash"}),
            ("move", "Folders/Test", {"target": "Folders/test"}),
            ("move", "Labels/A", {"target": "Folders/B"}),
            ("label", "INBOX", {"target": "Folders/A"}),
            ("label", "Labels/A", {"target": "Labels/a"}),
            ("unlabel", "INBOX", {}), ("unlabel", "Trash", {}),
            ("unlabel", "Labels/A", {"target": "Labels/B"}),
            ("archive", "Archive", {}), ("archive", "Trash", {}),
            ("restore", "Archive", {}), ("trash", "Labels/A", {}),
            ("mark_read", "INBOX", {"target": None}),
        ]:
            with self.subTest(action=action, folder=folder), self.assertRaises(ValueError):
                organize(client, action, folder, **extra)
        for folder in ("Drafts", "trash", "Folders/Trash", "Labels/Trash", "INBOX"):
            with self.subTest(folder=folder), self.assertRaises(ValueError):
                execute(client, "proton_purge", {**PURGE, "folder": folder})

    def test_stale_and_ambiguous_identity(self):
        for steps in [
            (selected(validity=42),),
            (('SELECT "INBOX"', "NO private detail"),),
            (('SELECT "INBOX"', "* 1 EXISTS"),),
            (selected(), ABSENT),
            (selected(), ("UID SEARCH UID 7", "* SEARCH 8")),
            (selected(), ("UID SEARCH UID 7", "* SEARCH 7 8")),
            (selected(), ("UID SEARCH UID 7", "NO private detail")),
        ]:
            with self.subTest(steps=steps), self.assertRaises(RuntimeError):
                organize(self.client(*steps), "mark_read")
        with self.assertRaises(RuntimeError):
            execute(self.client(CAP, selected("Trash"), ABSENT), "proton_purge", PURGE)

    def test_generation_change_before_mutation_stops_all_writes(self):
        # No steps follow each generation change. Even one unexpected
        # command (including a compensating STORE) fails ScriptedIMAP.
        with self.assertRaises(RuntimeError):
            organize(self.client(CAP, selected(), (FOUND[0], DRIFT, "* SEARCH 7")), "archive")
        with self.assertRaises(RuntimeError):
            authorize = (UNDELETED[0], DRIFT, "* SEARCH 7")
            execute(self.client(CAP, selected("Trash"), FOUND, authorize), "proton_purge", PURGE)
        for reply in ("* SEARCH", "* SEARCH 7"):
            with self.subTest(reply=reply), self.assertRaises(RuntimeError):
                check = ("UID SEARCH UID 7 SEEN", reply, "OK [UIDVALIDITY 42] changed")
                organize(self.client(selected(), FOUND, check), "mark_read")

    def test_generation_change_never_verifies_or_cleans_up_by_stale_uid(self):
        for tail, status in [
            ([(MARK[0], DRIFT)], "outcome_unknown"),
            ([MARK, (MARKED[0], DRIFT, "* SEARCH 7")], "outcome_unknown"),
            ([MARK, MARKED, (EXPUNGE[0], DRIFT)], "outcome_unknown"),
            ([MARK, MARKED, EXPUNGE, (FOUND[0], DRIFT, "* SEARCH 7")], "accepted_unconfirmed"),
            ([MARK, MARKED, EXPUNGE, (ABSENT[0], DRIFT, "* SEARCH")], "accepted_unconfirmed"),
            ([MARK, MARKED, (EXPUNGE[0], "NO refused"), (FOUND[0], DRIFT, "* SEARCH 7")],
             "outcome_unknown"),
        ]:
            with self.subTest(tail=tail):
                client = self.client(CAP, selected("Trash"), FOUND, UNDELETED, *tail)
                result = execute(client, "proton_purge", PURGE)
                self.check(result, status)
                self.assertNotIn("absentFromSource", result)
                self.assertIn("Do not reuse", result["warning"])

    def test_transfer_generation_change_never_returns_target_identity(self):
        cmd = 'UID COPY 7 "Labels/Important"'
        ack = "OK [COPYUID 99 7 23] moved"
        for tail, status in [
            ([(cmd, DRIFT, ack)], "outcome_unknown"),
            ([(cmd, ack), (FOUND[0], DRIFT, "* SEARCH 7")], "accepted_unconfirmed"),
            ([(cmd, ack), FOUND, selected("Labels/Important", 99, True),
              ("UID SEARCH UID 23", DRIFT, "* SEARCH 23")], "accepted_unconfirmed"),
        ]:
            with self.subTest(tail=tail):
                client = self.client(selected(), FOUND, *tail)
                result = organize(client, "label", target="Labels/Important")
                self.check(result, status)
                self.assertNotIn("targetUid", result)
                self.assertNotIn("targetUidValidity", result)

    def test_generation_repeated_unchanged_is_tolerated_but_mixed_is_not(self):
        same = "* OK [UIDVALIDITY 41] unchanged"
        check = ("UID SEARCH UID 7 SEEN", same, "* SEARCH 7")
        self.check(organize(self.client(selected(), (FOUND[0], same, same, "* SEARCH 7"),
                                        check), "mark_read"))
        with self.assertRaises(RuntimeError):
            organize(self.client(selected(), (FOUND[0], same, DRIFT, "* SEARCH 7")), "mark_read")

    def test_exact_flag_changes(self):
        for action, operation, flag, check in [
            ("mark_read", "+", "Seen", "SEEN"), ("mark_unread", "-", "Seen", "UNSEEN"),
            ("star", "+", "Flagged", "FLAGGED"), ("unstar", "-", "Flagged", "UNFLAGGED"),
        ]:
            with self.subTest(action=action):
                lookup = f"UID SEARCH UID 7 {check}"
                client = self.client(selected(readonly=True), selected(), FOUND,
                                     (lookup, "* SEARCH"),
                                     (f"UID STORE 7 {operation}FLAGS.SILENT (\\{flag})",),
                                     (lookup, "* SEARCH 7"))
                client.select('"INBOX"', readonly=True)
                self.check(organize(client, action))

    def test_flag_no_change_rejections_and_unknown_outcomes(self):
        lookup = "UID SEARCH UID 7 SEEN"
        store = r"UID STORE 7 +FLAGS.SILENT (\Seen)"
        client = self.client(selected(), FOUND, (lookup, "* SEARCH 7"))
        self.assertTrue(organize(client, "mark_read")["unchanged"])
        for tail, expected in [
            ([(store, "NO private detail")], "rejected"),
            ([(store, None)], "outcome_unknown"),
            ([(store,), (lookup, "* SEARCH")], "accepted_unconfirmed"),
            ([(store,), (lookup, "NO private detail")], "accepted_unconfirmed"),
            ([(store,), (lookup, None)], "accepted_unconfirmed"),
        ]:
            with self.subTest(tail=tail):
                client = self.client(selected(), FOUND, (lookup, "* SEARCH"), *tail)
                self.check(organize(client, "mark_read"), expected)

    def test_move_and_copy_map_to_verified_destination_identity(self):
        for action, folder, target in [
            ("archive", "INBOX", "Archive"), ("trash", "Folders/Test", "Trash"),
            ("restore", "Trash", "INBOX"), ("move", "Archive", "Folders/A/B"),
            ("label", "INBOX", "Labels/Important"),
        ]:
            with self.subTest(action=action):
                copying = action == "label"
                params = {"target": target} if action in ("move", "label") else {}
                ack = "OK [COPYUID 99 7 23] moved"
                command = (f'UID COPY 7 "{target}"', ack) if copying else (
                    f'UID MOVE 7 "{target}"', "* " + ack, "* 2 EXPUNGE")
                client = self.client(*([] if copying else [CAP]), selected(folder), FOUND,
                                     command, FOUND if copying else ABSENT,
                                     selected(target, 99, True), ("UID SEARCH UID 23", "* SEARCH 23"))
                result = organize(client, action, folder, **params)
                self.check(result)
                self.assertEqual((result["target"], result["targetUidValidity"], result["targetUid"]),
                                 (target, 99, 23))

    def test_unproven_transfer_is_not_verified(self):
        cmd = 'UID MOVE 7 "Archive"'
        ack = (cmd, "* OK [COPYUID 99 7 23] moved")
        for steps in [
            [(cmd,)], [(cmd, "OK [COPYUID 99 8 23] mismatch")],
            [(cmd, "OK [COPYUID 99 7 21:23] multiple")],
            [(cmd, "OK [COPYUID 99 7 4294967296] invalid")],
            [ack, FOUND], [ack, ABSENT, selected("Archive", 100, True)],
            [ack, ABSENT, selected("Archive", 99, True), ("UID SEARCH UID 23", "* SEARCH")],
        ]:
            with self.subTest(steps=steps):
                client = self.client(CAP, selected(), FOUND, *steps)
                result = organize(client, "archive")
                self.check(result, "accepted_unconfirmed")
                self.assertNotIn("targetUid", result)

    def test_no_emulation_when_capabilities_missing(self):
        unavailable = ("CAPABILITY", "* CAPABILITY IMAP4rev1 XMOVE UIDPLUS2")
        with self.assertRaises(RuntimeError):
            organize(self.client(unavailable), "archive")
        with self.assertRaises(RuntimeError):
            organize(self.client(unavailable), "unlabel", "Labels/Test")
        with self.assertRaises(RuntimeError):
            execute(self.client(unavailable), "proton_purge", PURGE)

    def test_login_response_code_does_not_pollute_fresh_capability_check(self):
        # imaplib accumulates the tagged code sent by Gluon at login.
        # Model that previous reply without invoking any authentication.
        client = self.client(("NOOP", "OK [CAPABILITY IMAP4rev1 MOVE] synthetic"),
                             CAP, selected(), FOUND, ('UID MOVE 7 "Archive"', "NO private detail"))
        client.noop()
        self.check(organize(client, "archive"), "rejected")

    def test_only_label_uid_or_trash_uid_can_be_expunged(self):
        for path in ("Labels/Important", "Trash"):
            with self.subTest(path=path):
                client = self.client(CAP, selected(path), FOUND, UNDELETED,
                                     MARK, MARKED, EXPUNGE, ABSENT)
                if path == "Trash":
                    result = execute(client, "proton_purge", PURGE)
                    self.assertFalse(result["permanentDeletionVerified"])
                else:
                    result = organize(client, "unlabel", path)
                self.assertTrue(result["absentFromSource"])
                self.check(result)

    def test_no_broad_expunge_or_replay_on_partial_failure(self):
        with self.assertRaises(RuntimeError):
            execute(self.client(CAP, selected("Trash"), FOUND,
                                (UNDELETED[0], "* SEARCH")), "proton_purge", PURGE)
        for tail, status in [
            ([(MARK[0], "NO private detail")], "rejected"),
            ([MARK, (MARKED[0], "* SEARCH")], "accepted_unconfirmed"),
            ([MARK, MARKED, (EXPUNGE[0], None)], "outcome_unknown"),
            ([MARK, MARKED, (EXPUNGE[0], "NO private detail"), FOUND, UNDO, UNDELETED], "rejected"),
            ([MARK, MARKED, EXPUNGE, FOUND, UNDO, UNDELETED], "accepted_unconfirmed"),
            ([MARK, MARKED, EXPUNGE, ("UID SEARCH UID 7",)], "accepted_unconfirmed"),
        ]:
            with self.subTest(tail=tail):
                client = self.client(CAP, selected("Trash"), FOUND, UNDELETED, *tail)
                result = execute(client, "proton_purge", PURGE)
                self.check(result, status)
                self.assertIn("warning", result)

    def test_mailbox_namespace_validation(self):
        client = self.client()
        for action, name, extra in [
            ("delete_folder", "Folders/A", {}), ("create_label", "Folders/A", {}),
            ("subscribe", "INBOX", {}), ("unsubscribe", "Trash", {}),
            ("rename_folder", "Folders/A", {}),
            ("rename_label", "Labels/A", {"target": "Folders/B"}),
            ("rename_folder", "Folders/A", {"target": "Folders/a/sub"}),
            ("create_folder", "Folders/A", {"target": "Folders/B"}),
            ("rename_label", "Labels/A", {"target": "Labels/a"}),
        ]:
            with self.subTest(action=action), self.assertRaises(ValueError):
                execute(client, "proton_mailbox", dict(name=name, action=action, **extra))

    def test_mailbox_management_and_subscriptions(self):
        for kind, root in (("label", "Labels"), ("folder", "Folders")):
            path, target = root + "/R&D", root + "/Study"
            wire = root + "/R&-D"
            client = self.client(
                listing(wire, False), (f'CREATE "{wire}"',), listing(wire),
                listing(wire), listing(target, False), (f'RENAME "{wire}" "{target}"',),
                listing(target), listing(wire, False),
                listing(target), listing(target, False, "LSUB"),
                (f'SUBSCRIBE "{target}"',), listing(target, True, "LSUB"),
                listing(target), listing(target, True, "LSUB"),
                (f'UNSUBSCRIBE "{target}"',), listing(target, False, "LSUB"))
            for args in [
                dict(action="create_" + kind, name=path),
                dict(action="rename_" + kind, name=path, target=target),
                dict(action="subscribe", name=target), dict(action="unsubscribe", name=target),
            ]:
                with self.subTest(args=args):
                    self.check(execute(client, "proton_mailbox", args))

    def test_mailbox_readback_rejects_mismatch(self):
        args = {"action": "create_folder", "name": 'Folders/Café "A"'}
        wire = r'Folders/Caf&AOk- \"A\"'
        client = self.client(listing(wire, False), (f'CREATE "{wire}"',),
                             (listing(wire)[0], '* LIST () "/" "Folders/Other"'))
        self.check(execute(client, "proton_mailbox", args), "accepted_unconfirmed")
        with self.assertRaises(RuntimeError):
            execute(self.client(listing(wire)), "proton_mailbox", args)
        with self.assertRaises(RuntimeError):
            execute(self.client((listing(wire)[0], f'* LIST (\\Noselect) "/" "{wire}"')),
                    "proton_mailbox", args)


if __name__ == "__main__":
    unittest.main()
