"""Hermetic composition and single-attempt Bridge write tests."""

import imaplib
import json
import smtplib
import sys
import unittest
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from mail_compose import build_message, deliver, preview, save_draft


LOGIN = "owner@example.org"
ARGS = {
    "to": ["first+tag@example.org", "next@example.org"],
    "cc": ["other@example.com"],
    "bcc": ["hidden@example.net"],
    "subject": "Résumé de la réunion",
    "body": "Hi, everyone!\r\n\nSee you at 10 — mañana.",
}


class FakeSMTP:
    # Exercise the standard library's real header removal and serialization.
    # No SMTP constructor, DNS resolution, connection or credentials.
    send_message = smtplib.SMTP.send_message

    def __init__(self, reply):
        self.reply = reply
        self.calls = []

    def ehlo_or_helo_if_needed(self):
        pass

    def sendmail(self, sender, recipients, wire, *options):
        self.calls.append((sender, recipients, wire))
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


class FakeIMAP:
    def __init__(self, reply):
        self.reply = reply
        self.calls = []

    def append(self, mailbox, flags, date, wire):
        self.calls.append((mailbox, flags, date, wire))
        if isinstance(self.reply, Exception):
            raise self.reply
        return self.reply


class CompositionTests(unittest.TestCase):
    def test_plain_text_minimum_and_body_header_separation(self):
        body = "Bcc: untrusted@example.com\n<script>literal text</script>"
        args = {"to": ["recipient@example.org"], "subject": "Hello", "body": body}
        msg = build_message(LOGIN, args)
        self.assertIsInstance(msg, EmailMessage)
        wire = msg.as_bytes()
        self.assertTrue(wire.isascii())
        self.assertNotIn(b"\n", wire.replace(b"\r\n", b""))
        parsed = BytesParser(policy=policy.default).parsebytes(wire)
        self.assertEqual(parsed["From"], LOGIN)
        self.assertEqual(parsed["To"], args["to"][0])
        self.assertNotIn("Cc", parsed)
        self.assertNotIn("Bcc", parsed)
        self.assertNotIn("Reply-To", parsed)
        self.assertIsNotNone(parsed["Date"].datetime)
        self.assertRegex(parsed["Message-ID"], r"^<[a-f0-9]{32}@example\.org>$")
        self.assertFalse(parsed.is_multipart())
        self.assertEqual(parsed.get_content_type(), "text/plain")
        self.assertEqual(parsed.get_content_charset(), "utf-8")
        self.assertEqual(parsed.get_content().replace("\r\n", "\n"), body + "\n")
        lines = preview(msg).splitlines()
        self.assertEqual(lines[1:5], [
            "Recipients: 1 (To 1, Cc 0, Bcc 0)", "To: recipient@example.org",
            "Cc: (none)", "Bcc: (none)",
        ])
        self.assertIn("| Bcc: untrusted@example.com", lines)

    def test_untrusted_input_cannot_supply_or_inject_headers(self):
        for field in ("from", "sender", "replyTo", "headers", "attachments", "confirm", "html"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                build_message(LOGIN, {**ARGS, field: "value"})
        for subject in (
            "a\r\nBcc: thief@example.com", "a\nTo: x", "a\rTo: x", "a\x00", "a\t",
            "a\u0085", "a\u2028", "a\u2029", "a\ud800",
            "=?utf-8?q?Hi=0D=0ABcc=3A_thief=40example.com?=",
            "=?UTF-8?B?DQpCY2M6IHZpY3RpbUBleGFtcGxlLmNvbQ==?=",
        ):
            with self.subTest(subject=subject), self.assertRaises(ValueError):
                build_message(LOGIN, {**ARGS, "subject": subject})

    def test_fields_types_and_bounds(self):
        for args in (None, [], {}, {"to": ["one@example.org"]}):
            with self.assertRaises(ValueError):
                build_message(LOGIN, args)
        for name, values in {
            "subject": [0, None, "", " ", "x" * 257],
            "body": [False, [], "", " \r\n", "x\0", "x\udfff", "x" * 16001, "😀" * 8193],
            "to": ["user@example.org", None, [], [None], ["next@example.org"] * 2],
            "cc": [[], ["FIRST+TAG@EXAMPLE.ORG"]],
            "bcc": [False, [], ["other@example.com"]],
        }.items():
            for value in values:
                with self.subTest(field=name), self.assertRaises(ValueError):
                    build_message(LOGIN, {**ARGS, name: value})
        to = [f"p{i}@example.org" for i in range(48)]
        msg = build_message(LOGIN, {**ARGS, "to": to, "subject": "á" * 256, "body": "😀" * 8192})
        self.assertEqual(len(msg["To"].addresses), 48)
        with self.assertRaises(ValueError):
            build_message(LOGIN, {**ARGS, "to": to + ["extra@example.org"]})

    def test_sender_and_recipients_use_simple_ascii_addresses(self):
        for value in (
            "Name <addr@example.com>", "x@example.org, y@example.com", "x@example.org\n",
            "x@example.org\r\nCc: c@example.org", "x..y@example.com", "x.@example.com",
            "x@localhost", "x@.example.net", "x@a-.example", "x@-a.example", "é@example.org",
            "a" * 65 + "@example.org", "x@" + "a" * 64 + ".org", "x@" + ("a." * 126) + "z",
        ):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    build_message(value, ARGS)
                with self.assertRaises(ValueError):
                    build_message(LOGIN, {**ARGS, "bcc": [value]})

    def test_preview_includes_bcc_and_escapes_embedded_controls(self):
        msg = build_message(LOGIN, {
            **ARGS, "subject": "Title\u202e!", "body": "A\nB\x1b[2J\t\u2066\u2028\\u2066",
        })
        text = preview(msg)
        for field in ("From", "Date", "Message-ID", "Content-Type"):
            self.assertIn(f"{field}: {msg[field]}", text)
        self.assertEqual(text.splitlines()[1:6], [
            "Recipients: 4 (To 2, Cc 1, Bcc 1)",
            "To: first+tag@example.org", "To: next@example.org",
            "Cc: other@example.com", "Bcc: hidden@example.net",
        ])
        self.assertIn(r"Subject: Title\u202e!", text)
        self.assertTrue(text.endswith("| A\n" + r"| B\x1b[2J\t\u2066\u2028\\u2066"))
        for char in ("\x1b", "\r", "\t", "\u2066", "\u2028", "\u202e"):
            self.assertNotIn(char, text)


class DraftTests(unittest.TestCase):
    def test_append_draft_once_with_bcc_and_tagged_uid(self):
        client = FakeIMAP(("OK", [b"[APPENDUID 998 42] private reply"]))
        msg = build_message(LOGIN, ARGS)
        receipt = save_draft(client, msg)
        self.assertEqual(receipt, {"status": "saved", "mailbox": "Drafts", "uidValidity": 998, "uid": 42})
        self.assertEqual(client.calls, [("Drafts", r"(\Draft)", None, msg.as_bytes())])
        parsed = BytesParser(policy=policy.default).parsebytes(client.calls[0][-1])
        self.assertEqual(parsed["Bcc"], ARGS["bcc"][0])
        self.assertEqual(parsed["Subject"], ARGS["subject"])

    def test_append_receipts_are_bounded_and_never_retried(self):
        for reply, status in (
            (("OK", [b"private reply"]), "saved"),
            (("OK", [b"private reply [APPENDUID 1 2]"]), "saved"),
            (("OK", [b"[APPENDUID 0 4]"]), "saved"),
            (("OK", [b"[APPENDUID 2 4:5]"]), "saved"),
            (("OK", [b"[APPENDUID 4294967296 4]"]), "saved"),
            (("NO", [b"[APPENDUID 1 2] private reply"]), "rejected"),
            (("BAD", [b"private reply"]), "rejected"),
            (("BYE", [b"private reply"]), "unknown"),
            (imaplib.IMAP4.abort("private reply"), "unknown"),
            (TimeoutError("private reply"), "unknown"),
        ):
            with self.subTest(reply=reply):
                client = FakeIMAP(reply)
                result = save_draft(client, build_message(LOGIN, ARGS))
                self.assertEqual(result, {"status": status, "mailbox": "Drafts"})
                self.assertNotIn("private", json.dumps(result))
                self.assertEqual(len(client.calls), 1)


class DeliveryTests(unittest.TestCase):
    def test_all_fifty_long_recipients_match_reviewed_lines_and_envelope(self):
        domain = ".".join(["a" * 63, "b" * 63, "c" * 61])
        addresses = [f"{n:02}" + "x" * 62 + "@" + domain for n in range(50)]
        msg = build_message(LOGIN, {
            **ARGS, "to": addresses[:46], "cc": addresses[46:48], "bcc": addresses[48:],
        })
        lines = preview(msg).splitlines()
        self.assertEqual(lines[1], "Recipients: 50 (To 46, Cc 2, Bcc 2)")
        fields = ["To"] * 46 + ["Cc"] * 2 + ["Bcc"] * 2
        self.assertEqual(lines[2:52], [f"{field}: {addr}" for field, addr in zip(fields, addresses)])
        self.assertTrue(lines[52].startswith("Subject: "))
        smtp = FakeSMTP({})
        self.assertEqual(deliver(smtp, msg)["accepted"], 50)
        self.assertEqual(smtp.calls[0][1], [line.split(": ", 1)[1] for line in lines[2:52]])

    def test_envelope_includes_bcc_wire_omits_it(self):
        smtp = FakeSMTP({})
        msg = build_message(LOGIN, ARGS)
        before = preview(msg)
        receipt = deliver(smtp, msg)
        self.assertEqual(receipt, {"status": "accepted", "accepted": 4, "refused": 0})
        self.assertEqual(len(smtp.calls), 1)
        sender, recipients, wire = smtp.calls[0]
        self.assertEqual(sender, LOGIN)
        self.assertEqual(recipients, ARGS["to"] + ARGS["cc"] + ARGS["bcc"])
        self.assertNotIn(ARGS["bcc"][0].encode(), wire)
        parsed = BytesParser(policy=policy.default).parsebytes(wire)
        self.assertNotIn("Bcc", parsed)
        self.assertEqual(parsed["Cc"], ARGS["cc"][0])
        self.assertEqual(parsed["Subject"], ARGS["subject"])
        self.assertEqual(parsed.get_content(), msg.get_content())
        self.assertEqual(preview(msg), before)

    def test_partial_rejected_or_ambiguous_submission_never_retries(self):
        refused = {"hidden@example.net": (550, b"private reply")}
        for reply, expected in (
            (refused, {"status": "partial", "accepted": 3, "refused": 1}),
            (smtplib.SMTPRecipientsRefused(refused), {"status": "rejected"}),
            (smtplib.SMTPSenderRefused(550, b"private reply", LOGIN), {"status": "rejected"}),
            (smtplib.SMTPDataError(451, b"private reply"), {"status": "rejected"}),
            (smtplib.SMTPDataError(-1, b"private reply"), {"status": "unknown"}),
            (smtplib.SMTPServerDisconnected("private reply"), {"status": "unknown"}),
            (TimeoutError("private reply"), {"status": "unknown"}),
            ({"unexpected@example.org": (550, b"private reply")}, {"status": "unknown"}),
            (None, {"status": "unknown"}),
        ):
            with self.subTest(reply=reply):
                smtp = FakeSMTP(reply)
                receipt = deliver(smtp, build_message(LOGIN, ARGS))
                self.assertEqual(receipt, expected)
                self.assertNotIn("private", json.dumps(receipt))
                self.assertEqual(len(smtp.calls), 1)


if __name__ == "__main__":
    unittest.main()
