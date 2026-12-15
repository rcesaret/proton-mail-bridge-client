"""Exercise owner-worker routing and pipe exchanges entirely in memory."""

import base64
import hashlib
import io
import json
import ssl
import sys
import unittest
from contextlib import contextmanager, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import mail_worker as worker


DER = b"synthetic certificate fixture"
IDENTITY = {
    "username": "owner@example.org",
    "password": "synthetic fixture only",
    "pin": hashlib.sha256(DER).hexdigest(),
}
MESSAGE = {
    "to": ["recipient@example.org"], "bcc": ["hidden@example.org"],
    "subject": "Meeting", "body": "First line\nSecond line",
}
TARGET = {"folder": "Trash", "uidValidity": 912, "uid": 27}


@contextmanager
def pipes(data):
    stdin = SimpleNamespace(buffer=io.BytesIO(data))
    with patch.object(sys, "stdin", stdin), redirect_stdout(io.StringIO()) as output:
        yield output


class IsolatedWorker(unittest.TestCase):
    def setUp(self):
        # Even a regression that bypasses the injected connection cannot
        # construct a real mail client in these tests.
        self.imap = self.enterContext(patch.object(worker.imaplib, "IMAP4"))
        self.smtp = self.enterContext(patch.object(worker.smtplib, "SMTP"))


class RoutingTests(IsolatedWorker):
    def setUp(self):
        super().setUp()
        self.config = worker.DEFAULTS.copy()
        self.sessions = []
        self.events = []
        self.confirm = Mock(return_value=False)
        self.read = self.enterContext(patch.object(worker.mail_read, "execute"))
        self.change = self.enterContext(patch.object(worker.mail_actions, "execute"))
        self.change.return_value = {"status": "verified"}

    @contextmanager
    def connect(self, identity, *, smtp=False):
        self.assertEqual(identity, IDENTITY)
        client = Mock()
        client.send_message.return_value = {}
        client.append.return_value = ("OK", [b"[APPENDUID 7 3] saved"])
        self.sessions.append(client)
        self.events.append(("open", smtp))
        try:
            yield client
        finally:
            self.events.append(("close", smtp))

    def execute(self, name, args):
        return worker.execute(name, args, self.config, IDENTITY, self.confirm, connect=self.connect)

    def test_preferences_are_local_and_strict(self):
        result = self.execute("proton_settings", {})
        self.assertEqual(result["settings"], {
            "defaultFolder": "INBOX", "pageSize": 10, "markReadOnOpen": False,
        })
        self.assertEqual(set(result["confirmationRequired"]), {"proton_send", "proton_purge"})
        self.assertIs(result["starredFilter"], True)
        with self.assertRaises(ValueError):
            self.execute("proton_configure", {"starredFilter": False})
        updated = self.execute("proton_configure", {"pageSize": 25, "markReadOnOpen": True})
        self.assertEqual(updated["settings"], {**self.config, "pageSize": 25, "markReadOnOpen": True})
        self.assertEqual(self.config["pageSize"], 10)
        for args in (
            {}, {"new": True}, {"pageSize": True}, {"pageSize": 0}, {"pageSize": 26},
            {"markReadOnOpen": 1}, {"defaultFolder": " \n"}, {"defaultFolder": "x" * 257},
        ):
            with self.subTest(args=args), self.assertRaises(ValueError):
                self.execute("proton_configure", args)
        self.assertEqual(self.events, [])
        self.confirm.assert_not_called()

    def test_invalid_commands_do_not_open_a_session_or_prompt(self):
        for name, args in (
            ("unknown", {}), ("proton_search", []), ("proton_settings", {"send": True}),
            ("proton_send", {**MESSAGE, "approved": True}), ("proton_send", {**MESSAGE, "to": []}),
            ("proton_purge", {**TARGET, "folder": "INBOX"}), ("proton_purge", {**TARGET, "uid": True}),
            ("proton_purge", {**TARGET, "uidValidity": 0}), ("proton_purge", {**TARGET, "approved": True}),
        ):
            with self.subTest(name=name, args=args), self.assertRaises(ValueError):
                self.execute(name, args)
        self.assertEqual(self.events, [])
        self.confirm.assert_not_called()

    def test_query_defaults_and_explicit_overrides(self):
        self.config.update(defaultFolder="Archive", pageSize=4)
        for name, args, expected in (
            ("proton_search", {"unread": True}, {"folder": "Archive", "limit": 4, "unread": True}),
            ("proton_search", {"folder": "Sent", "limit": 3}, {"folder": "Sent", "limit": 3}),
            ("proton_inbox_counts", {}, {}), ("proton_folders", {}, {}),
        ):
            self.assertIs(self.execute(name, args), self.read.return_value)
            self.read.assert_called_with(self.sessions[-1], name, expected)
        self.change.assert_not_called()
        self.confirm.assert_not_called()

    def test_search_continuation_does_not_follow_another_clients_default_folder(self):
        page = {"folder": "INBOX", "uidValidity": 101, "beforeUid": 45}
        self.config = self.execute("proton_configure", {"defaultFolder": "Archive"})["settings"]
        for invalid in ({"beforeUid": 45}, {"uidValidity": 101, "beforeUid": 45},
                        {"folder": "INBOX", "beforeUid": 45}, {"uidValidity": 101},
                        {**page, "uidValidity": False}, {**page, "folder": " "},
                        {**page, "beforeUid": 0}):
            with self.subTest(args=invalid), self.assertRaises(ValueError):
                self.execute("proton_search", invalid)
        self.assertEqual(self.events, [])
        self.read.assert_not_called()
        self.execute("proton_search", page)
        self.read.assert_called_once_with(self.sessions[-1], "proton_search", {**page, "limit": 10})
        self.assertEqual(self.config["defaultFolder"], "Archive")

    def test_edit_routing(self):
        for name, args in (
            ("proton_organize", {**TARGET, "action": "star"}),
            ("proton_mailbox", {"action": "create_label", "name": "Labels/Follow up"}),
        ):
            self.assertIs(self.execute(name, args), self.change.return_value)
            self.change.assert_called_with(self.sessions[-1], name, args)
        self.read.assert_not_called()
        self.confirm.assert_not_called()

    def test_mark_read_requires_opt_in_and_unread_message(self):
        for enabled, unread in ((False, True), (True, False), (True, True)):
            with self.subTest(enabled=enabled, unread=unread):
                self.config["markReadOnOpen"] = enabled
                self.read.return_value = {"unread": unread}
                result = self.execute("proton_read", TARGET)
                self.read.assert_called_with(self.sessions[-1], "proton_read", TARGET)
                if enabled and unread:
                    self.change.assert_called_once_with(
                        self.sessions[-1], "proton_organize", {**TARGET, "action": "mark_read"})
                    self.assertEqual(result["markRead"], self.change.return_value)
                else:
                    self.change.assert_not_called()
                    self.assertNotIn("markRead", result)

    def test_pinned_read_never_changes_flags_or_preferences(self):
        feature = self.execute("proton_settings", {})
        self.assertIs(feature["readOnlyOverride"], True)
        self.config["markReadOnOpen"] = True
        self.read.return_value = {"unread": True}
        args = {**TARGET, "readOnly": True}
        self.assertEqual(self.execute("proton_read", args), {"unread": True})
        self.read.assert_called_once_with(self.sessions[-1], "proton_read", TARGET)
        self.change.assert_not_called()
        self.assertIs(self.config["markReadOnOpen"], True)
        self.assertIs(args["readOnly"], True)
        for invalid in ("true", 1, 0, None):
            with self.assertRaises(ValueError):
                self.execute("proton_read", {**TARGET, "readOnly": invalid})
        self.assertEqual(len(self.sessions), 1)
        self.config["markReadOnOpen"] = False
        self.execute("proton_read", {**TARGET, "readOnly": False})
        self.change.assert_not_called()

    def test_failed_mark_read_preserves_message_and_reports_uncertainty(self):
        self.config["markReadOnOpen"] = True
        self.read.return_value = {"unread": True, "text": "message text"}
        self.change.side_effect = TimeoutError("private server reply")
        result = self.execute("proton_read", TARGET)
        self.assertEqual(result, {"unread": True, "text": "message text", "markRead": worker.UNKNOWN})
        self.read.assert_called_once()
        self.change.assert_called_once()
        self.assertEqual(self.events, [("open", False), ("close", False)])

    def test_new_draft_does_not_send(self):
        result = self.execute("proton_draft", MESSAGE)
        self.assertEqual(result["status"], "saved")
        self.assertEqual(self.events, [("open", False), ("close", False)])
        self.sessions[0].append.assert_called_once()
        self.sessions[0].send_message.assert_not_called()
        self.confirm.assert_not_called()

    def test_denied_send_never_opens_smtp(self):
        self.assertEqual(self.execute("proton_send", MESSAGE), worker.REFUSED)
        self.confirm.assert_called_once()
        self.assertEqual(self.confirm.call_args.args[0], "SEND")
        self.assertEqual(self.events, [])

    def test_approved_send_submits_only_the_reviewed_message(self):
        def approve(kind, text):
            self.assertEqual(self.events, [])
            self.assertEqual(kind, "SEND")
            self.assertIn("Bcc: hidden@example.org", text)
            self.assertIn("Second line", text)
            return True

        self.confirm.side_effect = approve
        self.assertEqual(self.execute("proton_send", MESSAGE)["status"], "accepted")
        self.assertEqual(self.events, [("open", True), ("close", True)])
        self.confirm.assert_called_once()
        submit = self.sessions[0].send_message
        submit.assert_called_once()
        sent = submit.call_args.args[0]
        self.assertEqual(worker.mail_compose.preview(sent), self.confirm.call_args.args[1])
        self.assertEqual(submit.call_args.kwargs["to_addrs"], MESSAGE["to"] + MESSAGE["bcc"])

    def test_purge_warns_when_identity_headers_are_clipped(self):
        with patch.object(worker.mail_read, "preview", return_value={"headersTruncated": True, "subject": "truncated"}):
            self.confirm.return_value = False
            self.assertEqual(self.execute("proton_purge", TARGET), worker.REFUSED)
            preview = self.confirm.call_args.args[1]
            self.assertLess(preview.index("Headers are incomplete"), preview.index("truncated"))
            self.change.assert_not_called()

    def test_purge_stops_if_target_cannot_be_verified(self):
        with patch.object(worker.mail_read, "preview", side_effect=RuntimeError("stale UID")):
            with self.assertRaises(RuntimeError):
                self.execute("proton_purge", TARGET)
        self.assertEqual(self.events, [("open", False), ("close", False)])
        self.confirm.assert_not_called()
        self.read.assert_not_called()
        self.change.assert_not_called()

    def test_purge_reviews_exact_trash_target_before_fresh_write_session(self):
        self.config["markReadOnOpen"] = True
        metadata = self.enterContext(patch.object(worker.mail_read, "preview"))
        metadata.return_value = {
            "from": "x@example.org", "subject": "test\n\u202e", "date": "yesterday",
            "messageId": "<id@example.org>", "unread": True, "text": "private message body",
        }

        for approved in (False, True):
            with self.subTest(approved=approved):
                self.events.clear()
                self.sessions.clear()
                self.confirm.reset_mock()
                metadata.reset_mock()

                def decide(kind, text):
                    self.assertEqual(kind, "PURGE")
                    self.assertEqual(self.events, [("open", False), ("close", False)])
                    for fragment in ("Trash", "912", "27", "x@example.org", "test", "<id@example.org>"):
                        self.assertIn(fragment, text)
                    self.assertNotIn("private message body", text)
                    self.assertNotIn("\u202e", text)
                    self.change.assert_not_called()
                    return approved

                self.confirm.side_effect = decide
                result = self.execute("proton_purge", TARGET)
                self.confirm.assert_called_once()
                metadata.assert_called_once_with(self.sessions[0], TARGET)
                self.read.assert_not_called()
                if approved:
                    self.assertEqual(len(self.sessions), 2)
                    self.change.assert_called_once_with(self.sessions[1], "proton_purge", TARGET)
                    self.assertEqual(result, self.change.return_value)
                else:
                    self.assertEqual(result, worker.REFUSED)
                    self.assertEqual(len(self.sessions), 1)
                    self.change.assert_not_called()


class ConnectionTests(IsolatedWorker):
    def fixture(self, smtp):
        port = 1025 if smtp else 1143
        client = (self.smtp if smtp else self.imap).return_value
        client.starttls.return_value = (220 if smtp else "OK", b"")
        client.sock.getpeername.return_value = ("127.0.0.1", port)
        client.sock.getsockname.return_value = ("127.0.0.1", 50123)
        client.sock.getpeercert.return_value = DER
        client.login.return_value = ("OK", [])
        client.capability.return_value = ("OK", [b"imap4rev1 uidplus move"])
        client.ehlo.return_value = (250, b"")
        client.esmtp_features = {"auth": "PLAIN LOGIN"}
        client.auth.return_value = (235, b"")
        return client

    def test_pinned_tls_and_one_authentication_per_session(self):
        for smtp in (False, True):
            with self.subTest(smtp=smtp), pipes(b"TRUSTED\r\n") as output:
                client = self.fixture(smtp)
                with worker.connection(IDENTITY, smtp=smtp) as authenticated:
                    self.assertIs(authenticated, client)
                    self.assertEqual(output.getvalue(), "CERT " + base64.b64encode(DER).decode() + "\n")
                    client.sock.getpeercert.assert_called_once_with(binary_form=True)
                    client.starttls.assert_called_once()
                    context = client.starttls.call_args.kwargs["context" if smtp else "ssl_context"]
                    self.assertIsInstance(context, ssl.SSLContext)
                    self.assertGreaterEqual(context.minimum_version, ssl.TLSVersion.TLSv1_2)
                if smtp:
                    self.smtp.assert_called_once_with("127.0.0.1", 1025, local_hostname="localhost", timeout=12)
                    client.auth.assert_called_once()
                    mechanism, response = client.auth.call_args.args
                    self.assertEqual(mechanism, "PLAIN")
                    self.assertEqual(response(), "\0" + IDENTITY["username"] + "\0" + IDENTITY["password"])
                    client.login.assert_not_called()
                    client.quit.assert_called_once()
                else:
                    self.imap.assert_called_once_with("127.0.0.1", 1143, timeout=12)
                    client.login.assert_called_once_with('"owner@example.org"', IDENTITY["password"])
                    self.assertIn("UIDPLUS", client.capabilities)
                    client.logout.assert_called_once()
                    client.close.assert_not_called()

    def test_tls_endpoint_digest_and_owner_checks_precede_authentication(self):
        for smtp in (False, True):
            for fail in ("tls", "host", "port", "local", "missing", "digest", "denied", "eof", "incomplete"):
                with self.subTest(smtp=smtp, fail=fail):
                    client = self.fixture(smtp)
                    client.reset_mock()
                    if fail == "tls":
                        client.starttls.return_value = (454 if smtp else "NO", b"")
                    elif fail == "host":
                        client.sock.getpeername.return_value = ("192.0.2.1", 1025 if smtp else 1143)
                    elif fail == "port":
                        client.sock.getpeername.return_value = ("127.0.0.1", 1234)
                    elif fail == "local":
                        client.sock.getsockname.return_value = ("192.0.2.1", 1234)
                    elif fail in ("missing", "digest"):
                        client.sock.getpeercert.return_value = None if fail == "missing" else b"different"
                    ack = {"denied": b"DENY\n", "eof": b"", "incomplete": b"TRUSTED"}.get(fail, b"TRUSTED\n")
                    with pipes(ack) as output, self.assertRaises(ValueError):
                        with worker.connection(IDENTITY, smtp=smtp):
                            self.fail("Untrusted session yielded a client")
                    if fail not in ("denied", "eof", "incomplete"):
                        self.assertEqual(output.getvalue(), "")
                    client.auth.assert_not_called()
                    client.login.assert_not_called()
                    (client.quit if smtp else client.logout).assert_called_once()

    def test_no_smtp_mechanism_fallback(self):
        client = self.fixture(True)
        client.esmtp_features = {"auth": "LOGIN"}
        with pipes(b"TRUSTED\n"), self.assertRaises(ValueError):
            with worker.connection(IDENTITY, smtp=True):
                self.fail("No approved mechanism")
        client.auth.assert_not_called()
        client.login.assert_not_called()


class PipeTests(IsolatedWorker):
    @staticmethod
    def frame(name, args, stored="-"):
        encoded = worker.serialize({"name": name, "args": args})
        return f"{encoded} {stored} {json.dumps(IDENTITY)}\n".encode("ascii")

    def test_default_and_persisted_settings(self):
        custom = {**worker.DEFAULTS, "defaultFolder": "Folders/México"}
        for stored, expected in (("-", worker.DEFAULTS), (worker.serialize(custom), custom)):
            with pipes(self.frame("proton_settings", {}, stored)) as output:
                worker.main()
            kind, data = output.getvalue().strip().split(" ")
            self.assertEqual(kind, "RESULT")
            self.assertEqual(worker.decode(data)["settings"], expected)
            self.assertNotIn(IDENTITY["password"], json.dumps(worker.decode(data)))
        self.imap.assert_not_called()
        self.smtp.assert_not_called()

    def test_configure_success_requires_saved_acknowledgment(self):
        request = self.frame("proton_configure", {"pageSize": 7})
        for ack in (b"SAVED\r\n", b"SAVED\n", b"SAVED", b"SAVED\r", b"DENY\n", b""):
            with pipes(request + ack) as output:
                worker.main()
            update, result = output.getvalue().splitlines()
            self.assertEqual(worker.decode(update.removeprefix("SETTINGS "))["pageSize"], 7)
            decoded = worker.decode(result.removeprefix("RESULT "))
            if ack in (b"SAVED\r\n", b"SAVED\n"):
                self.assertEqual(decoded["settings"]["pageSize"], 7)
            else:
                self.assertEqual(decoded, worker.UNKNOWN)

    def test_review_protocol_is_explicit_and_bounded(self):
        for ack in (b"", b"YES\n", b"APPROVE later\n", b"APPROVE", b"APPROVE\r", b"APPROVE\r\n", b"APPROVE\n"):
            with pipes(ack) as output:
                self.assertIs(worker.approve("SEND", "body\ná"), ack in (b"APPROVE\r\n", b"APPROVE\n"))
            kind, action, payload = output.getvalue().strip().split(" ")
            self.assertEqual((kind, action), ("REVIEW", "SEND"))
            self.assertEqual(base64.b64decode(payload).decode(), "body\ná")
        with pipes(b"APPROVE\n") as output:
            self.assertFalse(worker.approve("SEND", "x" * 200_000))
            self.assertEqual(output.getvalue(), "")

    def test_malformed_protocol_inputs_fail_closed(self):
        request = self.frame("proton_settings", {})
        repeated = base64.b64encode(b'{"name":"proton_settings","args":{"x":0,"x":1}}')
        for data in (
            request.rstrip(), b"BAD!\n", b"not-base64 - {}\n", b"A" * 110000 + b"\n",
            repeated + b" " + request.split(b" ", 1)[1],
            request.replace(IDENTITY["pin"].encode(), b"not-a-pin"),
        ):
            with pipes(data) as output, self.assertRaises(ValueError):
                worker.main()
            self.assertEqual(output.getvalue(), "")
        self.imap.assert_not_called()
        self.smtp.assert_not_called()
        with self.assertRaises(ValueError):
            worker.serialize({"x": "a" * 786432})
        with self.assertRaises(ValueError):
            worker.serialize({"x": float("nan")})

    def test_uncertain_write_returns_fixed_advice_without_retry(self):
        with patch.object(worker, "execute", side_effect=TimeoutError("private reply")) as execute:
            with pipes(self.frame("proton_send", MESSAGE)) as output:
                worker.main()
            execute.assert_called_once()
        result = worker.decode(output.getvalue().strip().removeprefix("RESULT "))
        self.assertEqual(result, worker.UNKNOWN)
        self.assertFalse(result["retry"])
        self.assertNotIn("private reply", json.dumps(result))


if __name__ == "__main__":
    unittest.main()
