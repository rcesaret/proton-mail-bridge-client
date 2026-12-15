"""Shared validation and IMAP identity checks for one authenticated session."""

import base64
import re


MAX_UID = 0xFFFFFFFF


def validate_fields(args, required, optional=()):
    """Require an object with all required fields and no undeclared ones."""
    required = set(required)
    if type(args) is not dict or not required <= args.keys() <= required | set(optional):
        raise ValueError("Invalid fields")


def validate_uid(uid):
    if type(uid) is not int or not 1 <= uid <= MAX_UID:
        raise ValueError("Invalid UID or UIDVALIDITY")
    return uid


def single_line(value):
    if (type(value) is not str or not 1 <= len(value) <= 256 or not value.strip()
            or re.search(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff\u2028\u2029]", value)):
        raise ValueError("Invalid string")
    return value


def _quoted(value):
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def quote(value):
    return _quoted(single_line(value))


def _encode_span(match):
    value = match.group()
    if value == "&":
        return "&-"
    encoded = base64.b64encode(value.encode("utf-16-be"), altchars=b"+,")
    return "&" + encoded.rstrip(b"=").decode("ascii") + "-"


def _encode_mailbox(folder):
    return re.sub(r"&|[^\x20-\x7e]+", _encode_span, single_line(folder))


def quote_mailbox(folder):
    """Encode IMAP4rev1 modified UTF-7 before escaping quoted-string syntax."""
    return _quoted(_encode_mailbox(folder))


def decode_mailbox(raw):
    """Only return names that can be addressed again without changing bytes."""
    def decode_span(match):
        data = match.group(1)
        if not data:
            return "&"
        return base64.b64decode(data + "=" * (-len(data) % 4),
                                altchars=b"+,", validate=True).decode("utf-16-be")

    encoded = raw.decode("ascii")
    folder = re.sub(r"&([A-Za-z0-9+,]*)-", decode_span, encoded)
    if _encode_mailbox(folder) != encoded:
        raise RuntimeError("Invalid mailbox encoding")
    return folder


def response_number(client, key, *, allow_zero=False):
    """Read a single IMAP response code, rejecting missing or ambiguous data."""
    code, data = client.response(key)
    if (code != key or not data or len(data) != 1 or not isinstance(data[0], bytes)
            or not re.fullmatch(rb"0|[1-9][0-9]{0,9}", data[0])):
        raise RuntimeError("Invalid mailbox response")
    value = int(data[0])
    if value > MAX_UID or (not allow_zero and not value):
        raise RuntimeError("Invalid mailbox number")
    return value


def select_mailbox(client, folder, readonly=True):
    """Default to EXAMINE. Read UIDVALIDITY from this selection only."""
    if type(readonly) is not bool:
        raise ValueError("Invalid access mode")
    status, _ = client.select(quote_mailbox(folder), readonly=readonly)
    if status != "OK" or (readonly and "READ-WRITE" in client.untagged_responses):
        raise RuntimeError("Mailbox unavailable")
    return response_number(client, "UIDVALIDITY")


class MailboxChanged(RuntimeError):
    """A new UIDVALIDITY invalidated all previously selected UIDs."""


def check_generation(client, generation):
    """Consume unsolicited UIDVALIDITY codes, including tagged updates."""
    if "UIDVALIDITY" in client.untagged_responses:
        _, values = client.response("UIDVALIDITY")
        expected = str(generation).encode("ascii")
        if not values or any(value != expected for value in values):
            raise MailboxChanged("Mailbox generation changed")


def require_uid(client, uid, *, generation=None):
    """A successful UID command with no matching message is still tagged OK."""
    target = str(validate_uid(uid))
    status, rows = client.uid("SEARCH", None, "UID", target)
    if generation is not None:
        check_generation(client, generation)
    if status != "OK" or rows != [target.encode("ascii")]:
        raise RuntimeError("Message unavailable")
