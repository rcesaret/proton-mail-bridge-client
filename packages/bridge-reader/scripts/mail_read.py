"""Read-only operations on a fresh, already authenticated Bridge IMAP client.

No message data is evaluated. BODYSTRUCTURE supplies the MIME tree, so even a
large multipart message needs only a bounded header and one inline text PEEK.
"""

import base64
from datetime import UTC, date, datetime
from email.errors import HeaderParseError
from email.header import decode_header
from email.parser import HeaderParser
from email.utils import collapse_rfc2231_value, decode_params
from html.parser import HTMLParser
import imaplib
import quopri
import re

from mail_common import (MAX_UID, check_generation, decode_mailbox, quote, response_number, select_mailbox,
                         single_line, validate_fields, validate_uid)


_PAGE_MAX = 25
_WINDOW = 32768  # Largest possible SEARCH line stays well below imaplib's 1 MB cap.
_HEADER_BYTES = 8192
_TEXT_BYTES = 65536
_TEXT_CHARS = 8000
_TEXT_ENCODINGS = frozenset({"base64", "quoted-printable", "7bit", "8bit", "binary"})
_HEADER = "HEADER.FIELDS (FROM TO CC REPLY-TO SUBJECT DATE MESSAGE-ID)"
_HEADER_NAMES = frozenset(_HEADER.partition("(")[2].removesuffix(")").split())
_MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()


def _check(ok):
    if not ok:
        raise RuntimeError("Missing or inconsistent IMAP response")


def _ok(reply):
    status, data = reply
    _check(status == "OK")
    return data


def _number(value):
    _check(isinstance(value, str) and re.fullmatch(r"0|[1-9][0-9]{0,9}", value))
    number = int(value)
    _check(number <= MAX_UID)
    return number


# imaplib returns each literal as (prefix, bytes) followed by a separate
# trailer. Tokenize only the syntax, never literal content such as a subject.
_TOKEN = re.compile(rb' +|[()]|"(?:[^"\\\r\n]|\\["\\])*"|BODY\[[^]\r\n]*\](?:<[0-9]+>)?|[^\x00-\x20(){}"]+', re.I)


def _rows(data):
    if data == [None]:
        return
    stack = [[]]
    size = 0
    for chunk in data:
        literal = isinstance(chunk, tuple)
        if literal:
            prefix, value = chunk
            marker = re.search(rb"\{([0-9]{1,9})\}$", prefix)
            _check(marker and len(value) == int(marker[1]))
            size += len(value)
            line = prefix[:marker.start()]
        else:
            line = chunk
        _check(isinstance(line, bytes))
        size += len(line)
        _check(size <= 512 * 1024)
        pos = 0
        while pos < len(line):
            match = _TOKEN.match(line, pos)
            _check(match)
            token = match[0]
            pos = match.end()
            if token.startswith(b" "):
                continue
            if token == b"(":
                _check(len(stack) <= 40)
                stack[-1].append([])
                stack.append(stack[-1][-1])
            elif token == b")":
                _check(len(stack) > 1)
                stack.pop()
            elif token.startswith(b'"'):
                stack[-1].append(re.sub(rb"\\(.)", rb"\1", token[1:-1]))
            elif token.upper() == b"NIL":
                stack[-1].append(None)
            else:
                stack[-1].append(token.decode("ascii"))
        if literal:
            stack[-1].append(value)
        else:
            _check(len(stack) == 1)
            yield stack[0]
            stack = [[]]
            size = 0
    _check(not size)


def _string(value):
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    _check(isinstance(value, str))
    return value


def _pairs(items):
    _check(isinstance(items, list) and len(items) % 2 == 0)
    result = {}
    for key, value in zip(items[::2], items[1::2]):
        key = _string(key).upper()
        _check(key not in result)
        result[key] = value
    return result


def _mailboxes(rows):
    for row in _rows(rows):
        _check(len(row) >= 3 and isinstance(row[0], list))
        flags, delimiter, name = row[:3]
        if isinstance(name, str):
            name = name.encode("ascii")
        _check(isinstance(name, bytes))
        folder = decode_mailbox(name)
        flags = [_string(flag) for flag in flags]
        selectable = not any(flag.lower() in ("\\noselect", "\\nonexistent") for flag in flags)
        yield {"folder": folder, "delimiter": _string(delimiter) if delimiter else None,
               "flags": flags, "selectable": selectable}


def _folders(client):
    listed = list(_mailboxes(_ok(client.list('""', "*"))))
    subscribed = None
    try:
        status, rows = client.lsub('""', "*")
        if status == "OK":
            subscribed = {item["folder"] for item in _mailboxes(rows)}
    except imaplib.IMAP4.abort:
        raise
    except imaplib.IMAP4.error:
        pass  # An unsupported LSUB must not turn into a false subscription status.
    for item in listed:
        item["subscribed"] = None if subscribed is None else item["folder"] in subscribed
    return {"folders": listed[:500], "truncated": len(listed) > 500, "untrusted": True}


def _check_updates(client, generation, *, uid_next=None):
    # imaplib retains bracketed codes from both tagged and untagged replies.
    # SEARCH/FETCH tolerate new arrivals. Counts require a stable mailbox.
    responses = client.untagged_responses
    _check(not {"EXPUNGEISSUED", "READ-WRITE"} & responses.keys())
    if uid_next is not None:
        _check(not {"EXPUNGE", "EXISTS", "FETCH", "STATUS"} & responses.keys())
    check_generation(client, generation)
    if uid_next is not None and "UIDNEXT" in responses:
        _, values = client.response("UIDNEXT")
        _check(values and all(value == str(uid_next).encode("ascii") for value in values))


def _status(client):
    data = _ok(client.status('"INBOX"', "(MESSAGES UNSEEN UIDNEXT UIDVALIDITY)"))
    rows = list(_rows(data))
    _check(len(rows) == 1 and len(rows[0]) == 2 and _string(rows[0][0]).upper() == "INBOX")
    values = {k: _number(v) for k, v in _pairs(rows[0][1]).items()}
    _check(values.keys() == {"MESSAGES", "UNSEEN", "UIDNEXT", "UIDVALIDITY"})
    _check(values["UNSEEN"] <= values["MESSAGES"] < values["UIDNEXT"] and values["UIDVALIDITY"])
    _check_updates(client, values["UIDVALIDITY"], uid_next=values["UIDNEXT"])
    return values


def _counts(client):
    first = _status(client)
    generation = select_mailbox(client, "INBOX")
    _check("READ-ONLY" in client.untagged_responses)
    _check(generation == first["UIDVALIDITY"])
    _check(response_number(client, "EXISTS", allow_zero=True) == first["MESSAGES"])
    _check(response_number(client, "UIDNEXT") == first["UIDNEXT"])
    _check_updates(client, generation, uid_next=first["UIDNEXT"])
    # EXAMINE's UNSEEN is a sequence number. Only STATUS gives an unread count.
    _ok(client.unselect())
    _check_updates(client, generation, uid_next=first["UIDNEXT"])
    _check(first == _status(client))
    return {"source": "Proton Mail Bridge", "scope": "INBOX", "readOnly": True,
            "asOf": datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            "total": first["MESSAGES"], "unread": first["UNSEEN"], "upstreamSync": "unknown"}


def _filters(args):
    criteria, literals = [], []
    for key, criterion in (("query", "TEXT"), ("from", "FROM"), ("subject", "SUBJECT")):
        if key in args:
            value = single_line(args[key])
            if value.isascii():
                criteria.extend([criterion, quote(value)])
            else:
                literals.append((criterion, value.encode("utf-8")))
    for key, positive, negative in (("unread", "UNSEEN", "SEEN"), ("starred", "FLAGGED", "UNFLAGGED")):
        if key in args:
            if type(args[key]) is not bool:
                raise ValueError(f"Invalid {key} flag")
            criteria.append(positive if args[key] else negative)
    for key in ("since", "before"):
        if key in args:
            raw = args[key]
            if type(raw) is not str or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw):
                raise ValueError("Invalid search date")
            day = date.fromisoformat(raw)
            criteria.extend([key.upper(), f"{day.day:02}-{_MONTHS[day.month-1]}-{day.year:04}"])
    if "since" in args and "before" in args and args["since"] >= args["before"]:
        raise ValueError("Invalid search interval")
    return criteria, literals


def _matching_uids(client, generation, low, high, criteria, literals):
    # imaplib supports one final synchronizing literal per command. Intersect
    # separately searched Unicode terms rather than placing 8-bit text in quotes.
    matches = None
    for key, value in literals or [(None, None)]:
        terms = ["UID", f"{low}:{high}", *criteria]
        if key:
            terms = ["CHARSET", "UTF-8", *terms, key]
            client.literal = value
        try:
            data = _ok(client.uid("SEARCH", *terms))
        finally:
            if key:
                client.literal = None
        _check_updates(client, generation)
        _check(len(data) == 1 and isinstance(data[0], bytes))
        values = data[0].split()
        _check(len(values) <= high - low + 1)
        found = {_number(v.decode("ascii")) for v in values}
        _check(len(found) == len(values) and all(low <= uid <= high for uid in found))
        matches = found if matches is None else matches & found
        if not matches:
            break
    return sorted(matches, reverse=True)


def validate_search_page(args):
    """A continuation must carry its own mailbox and UID namespace."""
    if "beforeUid" not in args and "uidValidity" not in args:
        return
    if not {"folder", "uidValidity", "beforeUid"} <= args.keys():
        raise ValueError("Incomplete search continuation")
    single_line(args["folder"])
    validate_uid(args["uidValidity"])
    validate_uid(args["beforeUid"])


def _search(client, args):
    validate_fields(args, (), ("folder", "query", "from", "subject", "since", "before",
                               "unread", "starred", "limit", "beforeUid", "uidValidity"))
    validate_search_page(args)
    folder = args.get("folder", "INBOX")
    limit = args.get("limit", 10)
    if type(limit) is not int or not 1 <= limit <= _PAGE_MAX:
        raise ValueError("Invalid page size")
    before = args.get("beforeUid", MAX_UID)
    criteria, literals = _filters(args)
    generation = select_mailbox(client, folder)
    if "uidValidity" in args and args["uidValidity"] != generation:
        raise RuntimeError("Mailbox generation changed")
    _check_updates(client, generation)
    high = min(before, response_number(client, "UIDNEXT")) - 1
    matches = []
    cursor = None
    for _ in range(4):
        if not high:
            break
        low = max(1, high - _WINDOW + 1)
        matches.extend(_matching_uids(client, generation, low, high, criteria, literals))
        high = low - 1
        if len(matches) >= limit:
            cursor = matches[limit-1] if len(matches) > limit or high else None
            break
    else:
        # Include an empty continuation page when filters are very selective.
        cursor = high + 1 if high else None
    page = None if cursor is None else {"folder": folder, "uidValidity": generation, "beforeUid": cursor}
    return {"folder": folder, "uidValidity": generation, "untrusted": True,
            "messages": [_metadata(client, folder, generation, uid) for uid in matches[:limit]],
            "nextBeforeUid": cursor, "nextPage": page}


def _fetch(client, generation, uid, request):
    # UID can legally appear after the literal. Ignore unrelated unsolicited
    # flag updates but never associate another UID's literal with our request.
    data = _ok(client.uid("FETCH", str(uid), "(" + request + ")"))
    _check_updates(client, generation)
    result = None
    for row in _rows(data):
        _check(len(row) == 2 and _number(row[0]))
        fields = _pairs(row[1])
        if "FLAGS" in fields and fields.keys() <= {"UID", "FLAGS", "MODSEQ"}:
            continue
        _check(result is None and _number(fields.get("UID")) == uid)
        result = fields
    _check(result)
    return result


def _peek_value(fields, section, limit):
    keys = [key for key in fields if key.startswith("BODY[")]
    _check(len(keys) == 1)
    key = keys[0].removesuffix("<0>")
    if section == _HEADER:
        # Servers can return quoted or reordered field names.
        match = re.fullmatch(r"BODY\[HEADER\.FIELDS +\(([^()]*)\)\]", key)
        _check(match)
        names = match[1].split()
        _check(all(re.fullmatch(r'"[A-Z-]+"|[A-Z-]+', n) for n in names))
        _check(len(names) == len(_HEADER_NAMES) and {n.strip('"') for n in names} == _HEADER_NAMES)
    else:
        _check(key == f"BODY[{section}]")
    value = fields[keys[0]]
    _check(isinstance(value, bytes) and len(value) <= limit)
    return value


def _clean(value):
    return re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff\u202a-\u202e\u2066-\u2069]",
                  "\ufffd", value.replace("\r\n", "\n").replace("\r", "\n"))


def _decode(data, charset):
    try:
        return data.decode(charset or "utf-8", "replace")
    except (LookupError, ValueError):
        return data.decode("utf-8", "replace")


def _header(value):
    try:
        parts = decode_header(value)
        text = "".join(_decode(b, charset) if isinstance(b, bytes) else b for b, charset in parts)
    except (ValueError, LookupError, HeaderParseError):
        text = value
    return " ".join(_clean(text).split())


def _metadata(client, folder, generation, uid, *, read=False):
    request = "UID FLAGS RFC822.SIZE " + ("BODYSTRUCTURE " if read else "")
    fields = _fetch(client, generation, uid, request + f"BODY.PEEK[{_HEADER}]<0.{_HEADER_BYTES}>")
    raw = _peek_value(fields, _HEADER, _HEADER_BYTES)
    # compat32 BytesHeaderParser discards unencoded UTF-8 header octets.
    headers = HeaderParser().parsestr(raw.decode("utf-8", "replace"))
    flags = fields.get("FLAGS")
    _check(isinstance(flags, list))
    normalized = {_string(flag).lower() for flag in flags}
    result = {"folder": folder, "uidValidity": generation, "uid": uid,
              "size": _number(fields.get("RFC822.SIZE")),
              "unread": "\\seen" not in normalized,
              "starred": "\\flagged" in normalized,
              "headersTruncated": len(raw) == _HEADER_BYTES}
    for key in ("From", "To", "Cc", "Reply-To", "Subject", "Date", "Message-ID"):
        name = {"Reply-To": "replyTo", "Message-ID": "messageId"}.get(key, key.lower())
        value = _header(headers.get(key, ""))
        result["headersTruncated"] |= len(value) > 512
        result[name] = value[:512]
    if read:
        result.update(_content(client, generation, uid, fields.get("BODYSTRUCTURE")))
        result["untrusted"] = True
    return result


def _filename(params, name):
    pairs = [(k.lower(), _string(v)) for k, v in params.items()
             if k == name or k.startswith(name + "*")]
    if not pairs:
        return None
    try:
        value = decode_params([("", ""), *pairs])[1][1]
        return _header(collapse_rfc2231_value(value).strip('"'))[:512]
    except (ValueError, TypeError, LookupError):
        return _header(pairs[0][1])[:512]


def _parts(node, path=""):
    """Walk BODYSTRUCTURE without descending into an attached message."""
    _check(isinstance(node, list) and node)
    children = 0
    while children < len(node) and isinstance(node[children], list):
        children += 1
    if children:
        _check(children < len(node))
        kind = "multipart/" + _string(node[children]).lower()
        params = node[children+1] if len(node) > children + 1 else None
        disposition_index = children + 2
        size = None
    else:
        _check(len(node) >= 7)
        kind = _string(node[0]).lower() + "/" + _string(node[1]).lower()
        params, size = node[2], _number(node[6])
        # Extensions follow MD5. Text adds a line count, encapsulated
        # messages add envelope, structure and line count before MD5.
        disposition_index = 9 if kind.startswith("text/") else 11 if kind == "message/rfc822" else 8
    params = _pairs(params or [])
    disposition = node[disposition_index] if len(node) > disposition_index else None
    filename = _filename(params, "NAME")
    inline = True
    if disposition is not None:
        _check(isinstance(disposition, list) and len(disposition) == 2)
        inline = _string(disposition[0]).lower() == "inline"
        name = _filename(_pairs(disposition[1] or []), "FILENAME")
        if name is not None:
            filename = name
    if inline and filename is None and children:
        for index in range(children):
            child = f"{path}.{index+1}" if path else str(index+1)
            yield from _parts(node[index], child)
    elif inline and filename is None and kind in {"text/plain", "text/html"}:
        yield {"section": path or "1", "contentType": kind, "encodedBytes": size,
               "charset": _string(params.get("CHARSET") or "utf-8"),
               "encoding": _string(node[5]).lower()}
    else:
        yield {"filename": filename, "contentType": _clean(kind)[:128], "encodedBytes": size}


class _PlainHTML(HTMLParser):
    """Extract text only. No rendering, URL following or resource loading."""

    def __init__(self):
        super().__init__()
        self.text = []
        self.hidden = None

    def handle_starttag(self, tag, attrs):
        if not self.hidden and tag in {"head", "script", "style", "template", "iframe"}:
            self.hidden = tag
        elif tag in {"br", "p", "div", "li", "tr", "h1", "h2", "h3"}:
            self.handle_data("\n")

    def handle_endtag(self, tag):
        if tag == self.hidden:
            self.hidden = None

    def handle_data(self, data):
        if not self.hidden:
            self.text.append(data)


def _text_preference(part):
    # Pick one usable part from BODYSTRUCTURE before requesting any body bytes.
    return (part["encodedBytes"] > 0, part["encoding"] in _TEXT_ENCODINGS,
            part["contentType"] == "text/plain")


def _content(client, generation, uid, structure):
    attachments, body = [], None
    for item in _parts(structure):
        if "section" not in item:
            attachments.append(item)
        elif body is None or _text_preference(item) > _text_preference(body):
            body = item
    result = {"attachments": attachments[:50], "attachmentsTruncated": len(attachments) > 50,
              "text": "", "truncated": False}
    if body is None:
        return {**result, "omitted": "no-inline-text"}
    if body["encoding"] not in _TEXT_ENCODINGS:
        return {**result, "omitted": "unsupported-encoding"}
    if body["encodedBytes"] == 0:
        return {**result, "contentType": body["contentType"]}
    section = body["section"]
    fields = _fetch(client, generation, uid, f"UID BODY.PEEK[{section}]<0.{_TEXT_BYTES}>")
    data = _peek_value(fields, section, _TEXT_BYTES)
    truncated = len(data) < body["encodedBytes"] or len(data) == _TEXT_BYTES
    if body["encoding"] == "base64":
        data = b"".join(data.split())
        if truncated:
            data = data[:len(data) // 4 * 4]
        try:
            data = base64.b64decode(data, validate=True)
        except ValueError:
            return {**result, "omitted": "invalid-encoding"}
    elif body["encoding"] == "quoted-printable":
        data = quopri.decodestring(data)
    text = _decode(data, body["charset"])
    if body["contentType"] == "text/html":
        parser = _PlainHTML()
        parser.feed(text)
        parser.close()
        text = "".join(parser.text).strip()
    text = _clean(text)
    return {**result, "contentType": body["contentType"], "text": text[:_TEXT_CHARS],
            "truncated": truncated or len(text) > _TEXT_CHARS}


def _selected_message(client, args, *, read):
    validate_fields(args, ("folder", "uidValidity", "uid"))
    uid, generation = validate_uid(args["uid"]), validate_uid(args["uidValidity"])
    if select_mailbox(client, args["folder"]) != generation:
        raise RuntimeError("Mailbox generation changed")
    _check_updates(client, generation)
    return _metadata(client, args["folder"], generation, uid, read=read)


def preview(client, args):
    """Internal identity check for an owner review. No body or MIME tree."""
    return _selected_message(client, args, read=False)


def execute(client, name, args):
    """Dispatch exactly one operation. The caller owns authentication and logout."""
    if name == "proton_search":
        return _search(client, args)
    if name == "proton_read":
        return _selected_message(client, args, read=True)
    validate_fields(args, ())
    if name == "proton_folders":
        return _folders(client)
    if name == "proton_inbox_counts":
        return _counts(client)
    raise ValueError("Unknown read operation")
