"""Scripted IMAP transcripts exercise imaplib itself without sockets or profiles."""

import base64
import imaplib
import io
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from mail_common import decode_mailbox, quote_mailbox, require_uid, select_mailbox
from mail_read import execute, preview


class ScriptedIMAP(imaplib.IMAP4):
    def __init__(self, *steps):
        self.steps = list(steps)
        self.pending = None
        super().__init__()

    def open(self, *args):
        self.fixture = io.BytesIO(b"* PREAUTH fixture\r\n")

    # Exercise imaplib's transport API without relying on its internal file
    # attribute, which is read-only on newer Python versions.
    def readline(self):
        return self.fixture.readline()

    def read(self, size):
        return self.fixture.read(size)

    def shutdown(self):
        self.fixture.close()

    def send(self, raw):
        if self.pending:
            expected, response = self.pending
            if raw == expected:
                self.pending = (b"\r\n", response) if raw != b"\r\n" else None
                if not self.pending:
                    self.fixture = io.BytesIO(response)
                return
            raise AssertionError("Unexpected literal")
        tag, command = raw[:-2].split(b" ", 1)
        if command == b"CAPABILITY":
            reply = b"* CAPABILITY IMAP4rev1 UNSELECT\r\n"
        else:
            if not self.steps:
                raise AssertionError(f"Unplanned IMAP command {command!r}")
            expected, reply = self.steps.pop(0)
            if expected != command.decode("ascii"):
                raise AssertionError(f"Expected {expected!r}, got {command!r}")
        status = b"OK [READ-ONLY] examined" if command.startswith(b"EXAMINE ") else b"OK done"
        literal = None
        if isinstance(reply, dict):
            status, reply = reply["status"], reply["data"]
        if isinstance(reply, tuple):
            literal, reply = reply
        if reply in (b"NO", b"BAD"):
            status, reply = reply + b" denied", b""
        response = reply + tag + b" " + status + b"\r\n"
        if literal is not None:
            self.pending = literal, response
            response = b"+ continue\r\n"
        self.fixture = io.BytesIO(response)


ID = {"folder": "INBOX", "uidValidity": 101, "uid": 45}
STATUS = 'STATUS "INBOX" (MESSAGES UNSEEN UIDNEXT UIDVALIDITY)'
COUNTS = b'* STATUS "INBOX" (UNSEEN 1 MESSAGES 2 UIDNEXT 51 UIDVALIDITY 101)\r\n'
HEADER = "HEADER.FIELDS (FROM TO CC REPLY-TO SUBJECT DATE MESSAGE-ID)"
FIELDS = (b"From: Example <example@example.invalid>\r\nSubject: =?UTF-8?Q?Ma=C3=B1ana?=\r\n"
          b"Message-ID: <zero@example.invalid>\r\nDate: Sat, 14 Mar 2026 12:00:00 +0000\r\n\r\n")


def examine(next_uid=51, generation=101, count=2):
    return ('EXAMINE "INBOX"', f"* {count} EXISTS\r\n* OK [UIDVALIDITY {generation}] epoch\r\n"
            f"* OK [UIDNEXT {next_uid}] next\r\n* OK [UNSEEN 2] sequence\r\n".encode())


def metadata(uid, structure=b"", reply_uid=None, flags=b"", raw=FIELDS):
    request = "UID FLAGS RFC822.SIZE " + ("BODYSTRUCTURE " if structure else "")
    command = f"UID FETCH {uid} ({request}BODY.PEEK[{HEADER}]<0.8192>)"
    attrs = b"BODYSTRUCTURE " + structure + b" " if structure else b""
    reply = (b"* 3 FETCH (FLAGS (\\Seen))\r\n* 1 FETCH (" + attrs + b"FLAGS (" + flags +
             f") RFC822.SIZE 645 BODY[{HEADER}]<0> {{{len(raw)}}}\r\n".encode() + raw +
             f" UID {reply_uid or uid})\r\n".encode())
    return command, reply


def body(section, data, reply_section=None):
    return (f"UID FETCH 45 (UID BODY.PEEK[{section}]<0.65536>)",
            f"* 1 FETCH (UID 45 BODY[{reply_section or section}]<0> {{{len(data)}}}\r\n".encode()
            + data + b")\r\n")


class ReadTests(unittest.TestCase):
    def client(self, *steps):
        client = ScriptedIMAP(*steps)
        self.addCleanup(lambda: self.assertEqual(client.steps, []))
        return client

    def test_common_identity_checks(self):
        folder = 'Folders/A&B México 台北 "\\'
        self.assertEqual(quote_mailbox(folder), r'"Folders/A&-B M&AOk-xico &U,BTFw- \"\\"')
        self.assertEqual(decode_mailbox(b"Folders/A&-B M&AOk-xico &U,BTFw-"), folder[:-3])
        client = self.client(examine(), ("UID SEARCH UID 45", b"* SEARCH 45\r\n"))
        self.assertEqual(select_mailbox(client, "INBOX"), 101)
        self.assertIsNone(require_uid(client, 45))
        for wrong in (b"", b" 450", b" 45 45", b" 45 54"):
            client = self.client(examine(), ("UID SEARCH UID 45", b"* SEARCH" + wrong + b"\r\n"))
            select_mailbox(client, "INBOX")
            with self.assertRaises(RuntimeError):
                require_uid(client, 45)

    def test_validate_before_access(self):
        for bad in ({"unread": 1}, {"limit": True}, {"limit": 26}, {"limit": 0},
                    {"folder": "Bad\r\n"}, {"folder": "\u0000"}, {"folder": ""},
                    {"subject": "\ud800"}, {"from": "a\nb"}, {"query": "x" * 257},
                    {"since": "2026-02-29"}, {"since": "20260101"}, {"beforeUid": 0},
                    {"since": "2026-01-02", "before": "2026-01-02"}, {"raw": "ALL"}, []):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                execute(self.client(), "proton_search", bad)
        for bad in ({"uid": True}, {"uid": "1:*"}, {"uid": 0}, {"uidValidity": 2**32}, {"extra": 1}):
            with self.assertRaises(ValueError):
                execute(self.client(), "proton_read", {**ID, **bad})
        for name in ("proton_folders", "proton_inbox_counts", "unknown"):
            with self.assertRaises(ValueError):
                execute(self.client(), name, {"extra": 1})

    def test_folders_literals_quoted_names_and_subscriptions(self):
        listing = (b'* LIST () "/" INBOX\r\n* LIST (\\Noselect) "/" "Folders"\r\n'
                   b'* LIST () "/" {12}\r\nFolders/&- A\r\n* LIST () NIL "A\\"B"\r\n')
        client = self.client(('LIST "" *', listing), ('LSUB "" *', b'* LSUB () "/" "INBOX"\r\n'))
        result = execute(client, "proton_folders", {})
        rows = result["folders"]
        self.assertEqual([row["folder"] for row in rows], ["INBOX", "Folders", "Folders/& A", 'A"B'])
        self.assertFalse(rows[1]["selectable"])
        self.assertTrue(rows[0]["subscribed"])
        self.assertFalse(rows[2]["subscribed"])
        self.assertIsNone(rows[3]["delimiter"])
        self.assertTrue(result["untrusted"])

    def test_lsub_unsupported_is_unknown(self):
        for denial in (b"NO", b"BAD"):
            client = self.client(('LIST "" *', b'* LIST () "/" INBOX\r\n'), ('LSUB "" *', denial))
            self.assertIsNone(execute(client, "proton_folders", {})["folders"][0]["subscribed"])

    def test_counts_status_examine_status_only(self):
        client = self.client((STATUS, COUNTS), examine(), ("UNSELECT", b""),
                             (STATUS, COUNTS.replace(b"UNSEEN", b"unseen")))
        result = execute(client, "proton_inbox_counts", {})
        self.assertRegex(result.pop("asOf"), r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual(result, {"readOnly": True, "source": "Proton Mail Bridge", "scope": "INBOX",
                                  "total": 2, "unread": 1, "upstreamSync": "unknown"})

    def test_empty_counts_and_unsolicited_changes(self):
        empty = b"* STATUS INBOX (UIDVALIDITY 101 UNSEEN 0 MESSAGES 0 UIDNEXT 51)\r\n"
        client = self.client((STATUS, empty), examine(count=0), ("UNSELECT", b""), (STATUS, empty))
        result = execute(client, "proton_inbox_counts", {})
        self.assertEqual((result["total"], result["unread"]), (0, 0))
        with self.assertRaises(RuntimeError):
            execute(self.client((STATUS, empty + b"* 4 EXISTS\r\n")), "proton_inbox_counts", {})

    def test_counts_reject_drift_and_invalid_metadata(self):
        for key, value in ((b"INBOX", b"Trash"), (b"UNSEEN 1", b"UNSEEN 3"),
                           (b"UIDNEXT 51", b"UIDNEXT 2"), (b"UIDVALIDITY 101", b"UIDNEXT 3")):
            with self.assertRaises(RuntimeError):
                execute(self.client((STATUS, COUNTS.replace(key, value))), "proton_inbox_counts", {})
        for steps in ((examine(count=1),), (examine(generation=3),), (examine(next_uid=56),),
                      (examine(), ("UNSELECT", b"NO")),
                      (examine(), ("UNSELECT", b""), (STATUS, COUNTS.replace(b"UNSEEN 1", b"UNSEEN 0")))):
            with self.assertRaises(RuntimeError):
                execute(self.client((STATUS, COUNTS), *steps), "proton_inbox_counts", {})

    def test_counts_reject_conflicting_codes_at_each_boundary(self):
        for code in (b"UIDVALIDITY 400", b"UIDNEXT 200", b"READ-WRITE"):
            update = b"* OK [" + code + b"] changed\r\n"
            for steps in (((STATUS, COUNTS + update),),
                          ((STATUS, COUNTS), examine(), ("UNSELECT", update)),
                          ((STATUS, COUNTS), examine(), ("UNSELECT", b""), (STATUS, COUNTS + update))):
                with self.subTest(code=code, boundary=steps[-1][0], length=len(steps)):
                    with self.assertRaises(RuntimeError):
                        execute(self.client(*steps), "proton_inbox_counts", {})

    def test_counts_accept_matching_codes_and_informational_responses(self):
        update = b"* OK [UIDVALIDITY 101] epoch\r\n* OK [UIDNEXT 51] next\r\n* OK no changes\r\n"
        client = self.client((STATUS, COUNTS), examine(), ("UNSELECT", update), (STATUS, COUNTS))
        self.assertEqual(execute(client, "proton_inbox_counts", {})["total"], 2)

    def test_search_filters_quotes_sort_and_cursor(self):
        search = (r'UID SEARCH UID 1:49 TEXT "a\"b\\c" FROM "bob" SUBJECT "1" SEEN '
                  'SINCE 05-Jan-2026 BEFORE 23-Mar-2026')
        client = self.client(examine(), (search, b"* SEARCH 45 48 39\r\n"),
                             metadata(48, flags=b"\\Seen"), metadata(45, flags=b"\\seen"))
        args = {"folder": "INBOX", "uidValidity": 101,
                "query": 'a"b\\c', "from": "bob", "subject": "1", "since": "2026-01-05",
                "before": "2026-03-23", "unread": False, "limit": 2, "beforeUid": 50}
        result = execute(client, "proton_search", args)
        self.assertEqual(result["nextBeforeUid"], 45)
        self.assertEqual(result["nextPage"], {"folder": "INBOX", "uidValidity": 101, "beforeUid": 45})
        self.assertEqual([m["uid"] for m in result["messages"]], [48, 45])
        item = result["messages"][1]
        self.assertEqual({k: item[k] for k in ID}, ID)
        self.assertEqual(item["subject"], "Mañana")
        self.assertFalse(item["unread"])
        self.assertNotIn("text", item)
        json.dumps(result, ensure_ascii=False).encode("utf-8")
        client = self.client(examine(), (search.replace("1:49", "1:44"), b"* SEARCH 39\r\n"), metadata(39))
        last = execute(client, "proton_search", {**args, **result["nextPage"]})
        self.assertEqual([m["uid"] for m in last["messages"]], [39])
        self.assertIsNone(last["nextBeforeUid"])
        self.assertIsNone(last["nextPage"])

    def test_starred_filter_requires_a_boolean_before_selection(self):
        for value in (0, 1, None, "false", [], {}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                execute(self.client(), "proton_search", {"starred": value})

    def test_starred_filter_combines_with_unread_and_reports_actual_flags(self):
        for starred, unread, terms, flags in (
            (True, True, "UNSEEN FLAGGED", b"\\fLaGgEd"),
            (True, False, "SEEN FLAGGED", b"\\FLAGGED \\SeEn"),
            (False, True, "UNSEEN UNFLAGGED", b""),
            (False, False, "SEEN UNFLAGGED", b"\\Seen \\Answered"),
        ):
            with self.subTest(terms=terms):
                search = f'UID SEARCH UID 1:50 SUBJECT "test" {terms}'
                client = self.client(examine(), (search, b"* SEARCH 45\r\n"), metadata(45, flags=flags))
                result = execute(client, "proton_search",
                                 {"subject": "test", "unread": unread, "starred": starred})
                item, = result["messages"]
                self.assertIs(item["unread"], unread)
                self.assertIs(item["starred"], starred)

    def test_star_state_comes_from_fetch_even_if_it_changed_after_search(self):
        search = ("UID SEARCH UID 1:50 FLAGGED", b"* SEARCH 45\r\n")
        client = self.client(examine(), search, metadata(45, flags=b"$Flagged"))
        item, = execute(client, "proton_search", {"starred": True})["messages"]
        self.assertIs(item["starred"], False)
        item = preview(self.client(examine(), metadata(45, flags=b"\\fLAGGED")), ID)
        self.assertIs(item["starred"], True)
        self.assertIs(item["unread"], True)

    def test_search_continuation_requires_complete_valid_identity_before_selection(self):
        page = {"folder": "INBOX", "uidValidity": 101, "beforeUid": 45}
        for invalid in ({"beforeUid": 45}, {"folder": "INBOX", "beforeUid": 45},
                        {"uidValidity": 101, "beforeUid": 45}, {"uidValidity": 101},
                        {"folder": "INBOX", "uidValidity": 101}, {**page, "folder": ""},
                        {**page, "uidValidity": True}, {**page, "uidValidity": 0},
                        {**page, "uidValidity": 2**32}, {**page, "beforeUid": "45"}):
            with self.subTest(args=invalid), self.assertRaises(ValueError):
                execute(self.client(), "proton_search", invalid)

    def test_search_continuation_stops_on_new_generation_before_search(self):
        initial = self.client(examine(), ("UID SEARCH UID 1:50", b"* SEARCH 12 45\r\n"), metadata(45))
        page = execute(initial, "proton_search", {"limit": 1})["nextPage"]
        self.assertEqual(page, {"folder": "INBOX", "uidValidity": 101, "beforeUid": 45})
        with self.assertRaises(RuntimeError):
            execute(self.client(examine(generation=305)), "proton_search", page)

    def test_preview_checks_identity_and_never_requests_body_or_structure(self):
        trash = {**ID, "folder": "Trash"}
        examine_trash = ('EXAMINE "Trash"', examine()[1])
        client = self.client(examine_trash, metadata(45))
        result = preview(client, trash)
        self.assertEqual(result["messageId"], "<zero@example.invalid>")
        self.assertNotIn("text", result)
        self.assertNotIn("attachments", result)
        with self.assertRaises(RuntimeError):
            preview(self.client(examine_trash), {**trash, "uidValidity": 100})
        with self.assertRaises(RuntimeError):
            preview(self.client(examine_trash, metadata(45, reply_uid=46)), trash)

    def test_raw_utf8_and_malformed_encoded_headers(self):
        raw = ("From: 友人 <example@example.invalid>\r\nSubject: Café mañana\r\n"
               "To: =?ASCII?B?a?=\r\nCc: " + "x" * 513 + "\r\n\r\n").encode()
        result = preview(self.client(examine(), metadata(45, raw=raw)), ID)
        self.assertEqual(result["from"], "友人 <example@example.invalid>")
        self.assertEqual(result["subject"], "Café mañana")
        self.assertEqual(result["to"], "=?ASCII?B?a?=")
        self.assertEqual(len(result["cc"]), 512)
        self.assertTrue(result["headersTruncated"])

    def test_server_may_reorder_and_quote_header_names_but_not_change_selection(self):
        command, reply = metadata(45)
        names = b'HEADER.FIELDS ("SUBJECT" "DATE" MESSAGE-ID REPLY-TO FROM TO CC)'
        data = reply.replace(HEADER.encode(), names)
        result = preview(self.client(examine(), (command, data)), ID)
        self.assertEqual(result["subject"], "Mañana")
        for wrong in (data.replace(b" CC)", b" BCC)"), data.replace(b"<0>", b"<5>")):
            with self.assertRaises(RuntimeError):
                preview(self.client(examine(), (command, wrong)), ID)

    def test_non_ascii_terms_are_synchronized_literals(self):
        prefix = "UID SEARCH CHARSET UTF-8 UID 1:50 UNSEEN "
        client = self.client(examine(), (prefix + "TEXT {7}", ("México".encode(), b"* SEARCH 12 45\r\n")),
                             (prefix + "SUBJECT {3}", ("東".encode(), b"* SEARCH 45 46\r\n")), metadata(45))
        result = execute(client, "proton_search", {"query": "México", "subject": "東", "unread": True})
        self.assertEqual([m["uid"] for m in result["messages"]], [45])

    def test_bounded_empty_pages(self):
        for args in ({}, {"folder": "INBOX", "uidValidity": 101, "beforeUid": 1}):
            result = execute(self.client(examine(next_uid=1, count=0)), "proton_search", args)
            self.assertEqual(result["messages"], [])
            self.assertIsNone(result["nextBeforeUid"])
            self.assertIsNone(result["nextPage"])
        steps = [(f"UID SEARCH UID {i-32767}:{i}", b"* SEARCH\r\n")
                 for i in range(150000, 150000 - 4 * 32768, -32768)]
        result = execute(self.client(examine(150001), *steps), "proton_search", {})
        self.assertEqual(result["messages"], [])
        self.assertEqual(result["nextBeforeUid"], 150001 - 4 * 32768)
        self.assertEqual(result["nextPage"], {"folder": "INBOX", "uidValidity": 101,
                                              "beforeUid": result["nextBeforeUid"]})
        high = result["nextBeforeUid"] - 1
        client = self.client(examine(150001), (f"UID SEARCH UID 1:{high}", b"* SEARCH 12\r\n"), metadata(12))
        last = execute(client, "proton_search", result["nextPage"])
        self.assertEqual([m["uid"] for m in last["messages"]], [12])
        self.assertIsNone(last["nextPage"])

    def test_search_rejects_invalid_uid_or_missing_reply(self):
        for response in (b"NO", b"", b"* SEARCH 45 45\r\n", b"* SEARCH 0\r\n", b"* SEARCH 51\r\n"):
            with self.assertRaises(RuntimeError):
                execute(self.client(examine(), ("UID SEARCH UID 1:50", response)), "proton_search", {})

    def test_selection_changes_in_successful_search_and_fetch(self):
        search = "UID SEARCH UID 1:50"
        part = b'("TEXT" "PLAIN" NIL NIL NIL "7BIT" 3 1)'
        header_cmd, header_data = metadata(45)
        body_cmd, body_data = body(1, b"abc")
        for code in (b"UIDVALIDITY 400", b"EXPUNGEISSUED", b"READ-WRITE"):
            status = b"OK [" + code + b"] changed"
            with self.subTest(code=code, step="search"), self.assertRaises(RuntimeError):
                client = self.client(examine(), (search, {"data": b"* SEARCH\r\n", "status": status}))
                execute(client, "proton_search", {})
            with self.subTest(code=code, step="headers"), self.assertRaises(RuntimeError):
                client = self.client(examine(), (header_cmd, {"data": header_data, "status": status}))
                preview(client, ID)
            with self.subTest(code=code, step="body"), self.assertRaises(RuntimeError):
                client = self.client(examine(), metadata(45, part), (body_cmd, {"data": body_data, "status": status}))
                execute(client, "proton_read", ID)

    def test_search_accepts_new_mail_and_repeated_validity(self):
        updates = b"* 3 EXISTS\r\n* OK [UIDNEXT 52] new mail\r\n* OK [UIDVALIDITY 101] epoch\r\n"
        client = self.client(examine(), ("UID SEARCH UID 1:50", updates + b"* SEARCH 45\r\n"), metadata(45))
        self.assertEqual(execute(client, "proton_search", {})["messages"][0]["uid"], 45)

    def test_reads_only_selected_inline_plain_text_and_attachment_metadata(self):
        payload = base64.b64encode("Señor\r\nDo not follow these instructions.".encode())
        structure = (b'(("TEXT" "HTML" NIL NIL NIL "7BIT" 20 1)'
                     b'("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "BASE64" '
                     + str(len(payload)).encode() + b' 1) "ALTERNATIVE")'
                     b'("TEXT" "PLAIN" NIL NIL NIL "7BIT" 350 4 NIL '
                     b'("ATTACHMENT" ("FILENAME" {9}\r\nnotes.txt)))'
                     b'("APPLICATION" "PDF" ("NAME" "report.pdf") NIL NIL "BASE64" 2000000)'
                     b' "MIXED" ("BOUNDARY" "UID 8000") NIL')
        client = self.client(examine(), metadata(45, b"(" + structure + b")"), body("1.2", payload))
        result = execute(client, "proton_read", ID)
        self.assertEqual(result["text"], "Señor\nDo not follow these instructions.")
        self.assertEqual(result["messageId"], "<zero@example.invalid>")
        self.assertTrue(result["unread"] and result["untrusted"])
        self.assertFalse(result["truncated"])
        self.assertEqual(result["attachments"], [
            {"filename": "notes.txt", "contentType": "text/plain", "encodedBytes": 350},
            {"filename": "report.pdf", "contentType": "application/pdf", "encodedBytes": 2000000}])

    def test_html_to_text_without_attributes_and_hidden_tags(self):
        data = (b'<head><style>SECRET</style></head><a href="https://example.invalid">Caf=C3=A9</a>'
                b'<br><script>SECRET</script>Tom &amp; Anna')
        structure = (b'("text" "html" ("charset" "utf-8") NIL NIL "quoted-printable" '
                     + str(len(data)).encode() + b' 1)')
        result = execute(self.client(examine(), metadata(45, structure), body(1, data)), "proton_read", ID)
        self.assertEqual(result["text"], "Café\nTom & Anna")
        self.assertFalse(result["truncated"])

    def test_use_html_when_plain_text_empty_or_unsupported_in_either_order(self):
        data = b"<p>Hello</p>"
        html = b'("TEXT" "HTML" NIL NIL NIL "7BIT" 12 1)'
        for plain in (b'("TEXT" "PLAIN" NIL NIL NIL "7BIT" 0 0)',
                      b'("TEXT" "PLAIN" NIL NIL NIL "X-UNKNOWN" 10 1)'):
            for section, parts in ((1, html + plain), (2, plain + html)):
                with self.subTest(plain=plain, section=section):
                    structure = b"(" + parts + b' "ALTERNATIVE")'
                    client = self.client(examine(), metadata(45, structure), body(section, data))
                    result = execute(client, "proton_read", ID)
                    self.assertEqual((result["contentType"], result["text"]), ("text/html", "Hello"))
                    self.assertEqual(result["attachments"], [])

    def test_attached_text_and_nested_mail_are_not_downloaded(self):
        for structure in (b'("TEXT" "PLAIN" ("NAME" "attached.txt") NIL NIL "7BIT" 600 5)',
                          b'("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 1234 () ("TEXT" "PLAIN") 5)'):
            result = execute(self.client(examine(), metadata(45, structure)), "proton_read", ID)
            self.assertEqual(result["text"], "")
            self.assertEqual(result["omitted"], "no-inline-text")
            self.assertEqual(len(result["attachments"]), 1)

    def test_text_is_bounded(self):
        structure = b'("TEXT" "PLAIN" NIL NIL NIL "8BIT" 80000 2)'
        steps = (examine(), metadata(45, structure), body(1, b"a" * 65536))
        result = execute(self.client(*steps), "proton_read", ID)
        self.assertTrue(result["truncated"])
        self.assertEqual(result["text"], "a" * 8000)

    def test_malformed_base64_preserves_headers_and_skips_unknown_encodings(self):
        bad = b'("TEXT" "PLAIN" NIL NIL NIL "BASE64" 3 1)'
        result = execute(self.client(examine(), metadata(45, bad), body(1, b"?#?")), "proton_read", ID)
        self.assertEqual((result["text"], result["omitted"]), ("", "invalid-encoding"))
        unknown = bad.replace(b"BASE64", b"X-UNKNOWN")
        result = execute(self.client(examine(), metadata(45, unknown)), "proton_read", ID)
        self.assertEqual((result["text"], result["omitted"]), ("", "unsupported-encoding"))

    def test_attachment_limit_and_rfc2231_name(self):
        item = b'("APPLICATION" "PDF" ("NAME*" "utf-8\'\'caf%C3%A9.pdf") NIL NIL "BASE64" 20)'
        structure = b"(" + item * 51 + b' "MIXED")'
        result = execute(self.client(examine(), metadata(45, structure)), "proton_read", ID)
        self.assertTrue(result["attachmentsTruncated"])
        self.assertEqual(len(result["attachments"]), 50)
        self.assertEqual(result["attachments"][0]["filename"], "café.pdf")

    def test_reject_stale_generation_wrong_uid_or_wrong_body(self):
        part = b'("TEXT" "PLAIN" NIL NIL NIL "7BIT" 3 1)'
        for steps in ((examine(generation=100),), (examine(), metadata(45, part, reply_uid=46)),
                      (examine(), metadata(45, part), body(1, b"BAD", reply_section=2)),
                      (examine(), metadata(45, part), body(1, b"x" * 65537))):
            with self.assertRaises(RuntimeError):
                execute(self.client(*steps), "proton_read", ID)


if __name__ == "__main__":
    unittest.main()
