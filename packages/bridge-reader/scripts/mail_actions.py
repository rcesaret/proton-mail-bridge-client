"""Single-message and custom mailbox changes for an authenticated Proton Bridge.

The owner gate runs before dispatch. The caller logs out even on errors. Never
use CLOSE, unqualified EXPUNGE or a copy/delete emulation of MOVE here.
"""

import imaplib
import re

from mail_common import (MailboxChanged, check_generation, quote_mailbox, require_uid,
                         select_mailbox, validate_fields, validate_uid)


_ID = ("folder", "uidValidity", "uid")
_FLAGS = {
    "mark_read": ("+", r"\Seen", "SEEN"),
    "mark_unread": ("-", r"\Seen", "UNSEEN"),
    "star": ("+", r"\Flagged", "FLAGGED"),
    "unstar": ("-", r"\Flagged", "UNFLAGGED"),
}
_DESTINATIONS = {"archive": "Archive", "trash": "Trash", "restore": "INBOX"}
_MOVABLE = {"INBOX", "Archive", "Spam", "Sent"}
_PROTOCOL_ERRORS = (imaplib.IMAP4.error, OSError, EOFError, RuntimeError, ValueError)
_CHECK = "Check Bridge before retrying. The requested state was not confirmed."
_CHANGED = "Mailbox identity changed. Do not reuse the old UID. Inspect Bridge before acting."
_DELETED = r"Check the selected UID in Bridge before retrying. It may still have the \Deleted flag."


def _path(name):
    """Return the namespace. Disallow wildcards even in quoted LIST patterns."""
    quote_mailbox(name)  # Enforce the common length and character checks.
    parts = name.split("/")
    if (any(c in name for c in "*%\\")
            or any(p != p.strip() or p in ("", ".", "..") for p in parts)):
        raise ValueError("Invalid mailbox path")
    if len(parts) == 2 and parts[0] == "Labels":
        return "Labels"
    if len(parts) > 1 and parts[0] == "Folders":
        return "Folders"
    if name in _MOVABLE or name == "Trash":
        return "system"
    raise ValueError("Unsupported mailbox")


def _outcome(info, status, warning=None):
    result = {**info, "status": status, "verified": status == "verified"}
    if warning:
        result["warning"] = warning
    return result


def _write(info, send, verify):
    """Distinguish a lost acknowledgement from an inconclusive readback."""
    try:
        status, _ = send()
    except MailboxChanged:
        return _outcome(info, "outcome_unknown", _CHANGED)
    except _PROTOCOL_ERRORS:
        return _outcome(info, "outcome_unknown", _CHECK)
    if status != "OK":
        return _outcome(info, "rejected", "Bridge rejected the command.")
    try:
        if verify():
            return _outcome(info, "verified")
    except MailboxChanged:
        return _outcome(info, "accepted_unconfirmed", _CHANGED)
    except _PROTOCOL_ERRORS:
        pass
    return _outcome(info, "accepted_unconfirmed", _CHECK)


def _require_capability(client, capability):
    # imaplib caches pre-auth capabilities. Gluon also sends a tagged
    # [CAPABILITY ...] on LOGIN. Drain that before asking for one fresh row.
    client.response("CAPABILITY")
    status, rows = client.capability()
    if (status != "OK" or len(rows) != 1 or not isinstance(rows[0], bytes)
            or capability not in rows[0].upper().split()):
        raise RuntimeError("Required IMAP capability unavailable")


def _command(client, info, *args):
    # A new generation invalidates the identity even if the same numeric
    # UID still exists. Check before another write or a SELECT clears it.
    result = client.uid(*args)
    check_generation(client, info["uidValidity"])
    return result


def _matches(client, info, *criteria):
    uid = info["uid"]
    status, rows = _command(client, info, "SEARCH", None, "UID", str(uid), *criteria)
    if status == "OK" and rows == [str(uid).encode("ascii")]:
        return True
    if status == "OK" and rows == [b""]:
        return False
    raise RuntimeError("Ambiguous UID search result")


def _flag(client, info):
    uid = info["uid"]
    operation, flag, criterion = _FLAGS[info["action"]]
    if _matches(client, info, criterion):
        return _outcome({**info, "unchanged": True}, "verified")
    return _write(
        info,
        lambda: _command(client, info, "STORE", str(uid), operation + "FLAGS.SILENT", f"({flag})"),
        lambda: _matches(client, info, criterion),
    )


def _transfer(client, info):
    copying = info["action"] == "label"
    command = "COPY" if copying else "MOVE"
    uid = info["uid"]
    destination = quote_mailbox(info["target"])
    client.response("COPYUID")  # Drain any stale code before this command.

    def verify():
        # imaplib.uid() discards the tagged text. response() collects both
        # tagged COPYUID (COPY) and untagged OK [COPYUID ...] (MOVE).
        code, rows = client.response("COPYUID")
        if code != "COPYUID" or len(rows) != 1 or not isinstance(rows[0], bytes):
            return False
        match = re.fullmatch(rb"([1-9]\d{0,9}) ([1-9]\d{0,9}) ([1-9]\d{0,9})", rows[0])
        if not match:
            return False
        validity, source, new_uid = map(int, match.groups())
        if source != uid:
            return False
        validate_uid(validity)
        validate_uid(new_uid)
        if _matches(client, info) != copying:
            return False
        if select_mailbox(client, info["target"]) != validity:
            return False
        require_uid(client, new_uid, generation=validity)
        info.update(targetUidValidity=validity, targetUid=new_uid)
        return True

    return _write(info, lambda: _command(client, info, command, str(uid), destination), verify)


def _remove(client, info):
    # Bridge connector.go (36d7b6a6) RemoveMessagesFromMailbox unlabels
    # custom labels. Only Trash and Drafts can request permanent deletion.
    # Gluon 7e800978 scopes \Deleted to the selected mailbox in updates.go.
    # This function is reachable only for a label's own UID or a Trash UID.
    uid = info["uid"]
    if not _matches(client, info, "UNDELETED"):
        raise RuntimeError("UID missing or already marked for deletion")
    phase = "outcome_unknown"
    try:
        status, _ = _command(client, info, "STORE", str(uid), "+FLAGS.SILENT", r"(\Deleted)")
        if status != "OK":
            return _outcome(info, "rejected", "Bridge rejected the flag change.")
        if not _matches(client, info, "DELETED"):
            return _outcome(info, "accepted_unconfirmed", _DELETED)
        status, _ = _command(client, info, "EXPUNGE", str(uid))
        phase = "accepted_unconfirmed" if status == "OK" else "rejected"
        if not _matches(client, info):
            if status == "OK":
                return _outcome({**info, "absentFromSource": True}, "verified")
            return _outcome(info, "outcome_unknown", _CHECK)
        # A failed or ineffective expunge must not leave our mark for a
        # subsequent client to expunge. Never retry the expunge itself.
        status, _ = _command(client, info, "STORE", str(uid), "-FLAGS.SILENT", r"(\Deleted)")
        if status == "OK" and _matches(client, info, "UNDELETED"):
            return _outcome(info, phase, "UID still present. The deletion flag was cleared.")
    except MailboxChanged:
        # An earlier STORE may have been accepted, even if EXPUNGE failed.
        # Never attempt to clear a deletion flag by a now-invalid UID.
        return _outcome(info, "outcome_unknown" if phase == "rejected" else phase, _CHANGED)
    except _PROTOCOL_ERRORS:
        pass
    return _outcome(info, phase, _DELETED)


def _message(client, name, args):
    if name == "proton_purge":
        validate_fields(args, _ID)
        if args["folder"] != "Trash":
            raise ValueError("Purge requires Trash")
        # Other Proton labels can prevent server-side permanent deletion.
        info = {**args, "action": "purge", "permanentDeletionVerified": False}
    else:
        validate_fields(args, (*_ID, "action"), ("target",))
        action, folder = args["action"], args["folder"]
        if type(action) is not str or (action in ("move", "label")) != ("target" in args):
            raise ValueError("Invalid action or target")
        source = _path(folder)
        info = dict(args)
        if action == "unlabel":
            if source != "Labels":
                raise ValueError("Unlabel requires the UID in the label mailbox")
        elif action in _DESTINATIONS or action in ("move", "label"):
            if action == "restore":
                if folder != "Trash":
                    raise ValueError("Restore requires Trash")
            elif action != "label" and source != "Folders" and folder not in _MOVABLE:
                raise ValueError("Cannot move from this mailbox")
            if action in _DESTINATIONS:
                info["target"] = _DESTINATIONS[action]
            elif _path(args["target"]) != ("Labels" if action == "label" else "Folders"):
                raise ValueError("Invalid target namespace")
            if folder.casefold() == info["target"].casefold():
                raise ValueError("Target must differ from source")
        elif action not in _FLAGS:
            raise ValueError("Unsupported action")

    validate_uid(info["uid"])
    validate_uid(info["uidValidity"])
    action = info["action"]
    if action in ("purge", "unlabel"):
        _require_capability(client, b"UIDPLUS")
    elif action in _DESTINATIONS or action == "move":
        _require_capability(client, b"MOVE")
    if select_mailbox(client, info["folder"], readonly=False) != info["uidValidity"]:
        raise RuntimeError("UIDVALIDITY changed")
    require_uid(client, info["uid"], generation=info["uidValidity"])
    if action in _FLAGS:
        return _flag(client, info)
    if action in ("purge", "unlabel"):
        return _remove(client, info)
    return _transfer(client, info)


def _listed(client, path, subscription=False):
    # For these exact patterns Gluon emits one quoted mailbox or no row.
    pattern = quote_mailbox(path)
    listing = client.lsub if subscription else client.list
    status, rows = listing('""', pattern)
    if status == "OK" and rows == [None]:
        return False
    if status == "OK" and len(rows) == 1 and isinstance(rows[0], bytes):
        match = re.fullmatch(rb'\(([^()]*)\) "/" (.+)', rows[0])
        if (match and match[2] == pattern.encode("ascii")
                and rb"\noselect" not in match[1].lower().split()):
            return True
    raise RuntimeError("Mailbox listing is ambiguous or unavailable")


def _mailbox(client, args):
    validate_fields(args, ("action", "name"), ("target",))
    action, name = args["action"], args["name"]
    namespace = _path(name)
    if type(action) is not str or namespace == "system":
        raise ValueError("Only custom mailboxes can be managed")
    if action in ("subscribe", "unsubscribe"):
        validate_fields(args, ("action", "name"))
        if not _listed(client, name):
            raise RuntimeError("Mailbox unavailable")
        subscribe = action == "subscribe"
        change = client.subscribe if subscribe else client.unsubscribe
        if _listed(client, name, True) == subscribe:
            return _outcome({**args, "unchanged": True}, "verified")
        return _write(args, lambda: change(quote_mailbox(name)),
                      lambda: _listed(client, name, True) == subscribe)

    kind = "folder" if namespace == "Folders" else "label"
    if action == "create_" + kind:
        validate_fields(args, ("action", "name"))
        if _listed(client, name):
            raise RuntimeError("Mailbox already exists")
        return _write(args, lambda: client.create(quote_mailbox(name)),
                      lambda: _listed(client, name))
    if action != "rename_" + kind or "target" not in args:
        raise ValueError("Invalid mailbox action")
    target = args["target"]
    if (_path(target) != namespace or target.casefold() == name.casefold()
            or target.casefold().startswith(name.casefold() + "/")):
        raise ValueError("Invalid rename target")
    if not _listed(client, name) or _listed(client, target):
        raise RuntimeError("Unavailable source or occupied target")
    return _write(args, lambda: client.rename(quote_mailbox(name), quote_mailbox(target)),
                  lambda: _listed(client, target) and not _listed(client, name))


def execute(client, name, args):
    """Execute one validated action. Verification covers local Bridge state."""
    if name == "proton_mailbox":
        return _mailbox(client, args)
    if name in ("proton_organize", "proton_purge"):
        return _message(client, name, args)
    raise ValueError("Unsupported operation")
