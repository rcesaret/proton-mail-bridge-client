"""One authorized localhost request. Python -I -S -B, no external dependencies."""
import base64
from contextlib import contextmanager
import hashlib
import hmac
import imaplib
import json
from pathlib import Path
import re
import smtplib
import ssl
import sys
import unicodedata

# Only our reviewed private installation is added to the isolated stdlib path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import mail_actions
import mail_compose
import mail_read
from mail_common import quote, single_line, validate_fields, validate_uid

HOST = "127.0.0.1"
DEFAULTS = {"defaultFolder": "INBOX", "pageSize": 10, "markReadOnOpen": False}
READ = ("proton_folders", "proton_inbox_counts", "proton_read", "proton_search")
EDIT = ("proton_organize", "proton_mailbox", "proton_purge")
REFUSED = {"status": "not_authorized", "retry": False}
UNKNOWN = {"status": "unknown", "retry": False,
           "advice": "Check the mailbox before acting. Do not repeat the operation."}


def settings(data):
    validate_fields(data, DEFAULTS)
    single_line(data["defaultFolder"])
    if (type(data["pageSize"]) is not int or not 1 <= data["pageSize"] <= 25
            or type(data["markReadOnOpen"]) is not bool):
        raise ValueError("Bad settings")
    return data


def tls_profile():
    # The self-signed leaf was verified and bound to the account at enrollment.
    # No authentication until check_peer matches that exact certificate.
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def check_peer(sock, pin, port):
    if sock.getpeername() != (HOST, port) or sock.getsockname()[0] != HOST:
        raise ValueError("Wrong peer")
    der = sock.getpeercert(binary_form=True)
    if not der or not hmac.compare_digest(hashlib.sha256(der).hexdigest(), pin):
        raise ValueError("Identity mismatch")
    # The Windows side independently checks the DER digest and validity dates.
    print("CERT", base64.b64encode(der).decode("ascii"), flush=True)
    if sys.stdin.buffer.readline(16) not in (b"TRUSTED\n", b"TRUSTED\r\n"):
        raise ValueError("Untrusted certificate")


@contextmanager
def connection(identity, *, smtp=False):
    port = 1025 if smtp else 1143
    client = None
    try:
        if smtp:
            client = smtplib.SMTP(HOST, port, local_hostname="localhost", timeout=12)
            if client.starttls(context=tls_profile())[0] != 220:
                raise ValueError("TLS required")
        else:
            client = imaplib.IMAP4(HOST, port, timeout=12)
            if client.starttls(ssl_context=tls_profile())[0] != "OK":
                raise ValueError("TLS required")
        check_peer(client.sock, identity["pin"], port)
        if smtp:
            if client.ehlo()[0] != 250 or "PLAIN" not in client.esmtp_features.get("auth", "").upper().split():
                raise ValueError("SMTP AUTH required")
            # SMTP.login can silently try multiple mechanisms. Make one attempt.
            auth = "\0" + identity["username"] + "\0" + identity["password"]
            if client.auth("PLAIN", lambda challenge=None: auth)[0] != 235:
                raise ValueError("SMTP login rejected")
        else:
            if client.login(quote(identity["username"]), identity["password"])[0] != "OK":
                raise ValueError("Login rejected")
            status, caps = client.capability()
            if status != "OK" or not caps or not caps[-1]:
                raise ValueError("Missing capabilities")
            client.capabilities = tuple(caps[-1].decode("ascii").upper().split())
        yield client
    finally:
        if client is not None:
            try:
                if smtp:
                    client.quit()
                else:
                    # CLOSE can expunge unrelated messages.
                    client.logout()
            except Exception:
                try:
                    client.close() if smtp else client.shutdown()
                except Exception:
                    pass


def safe_preview(value):
    return "".join(c if unicodedata.category(c)[0] != "C" and c not in "\u2028\u2029"
                   else ascii(c)[1:-1] for c in str(value))[:1024]


def execute(name, args, config, identity, confirm, connect=connection):
    if type(args) is not dict:
        raise ValueError("Object required")
    settings(config)
    if name == "proton_settings":
        validate_fields(args, ())
        return {"settings": config, "scope": "local_connector", "readOnlyOverride": True, "starredFilter": True,
                "confirmationRequired": ["proton_send", "proton_purge"]}
    if name == "proton_configure":
        validate_fields(args, (), DEFAULTS)
        if not args:
            raise ValueError("Missing changes")
        return {"settings": settings({**config, **args}), "scope": "local_connector"}
    if name in ("proton_send", "proton_draft"):
        message = mail_compose.build_message(identity["username"], args)
        send = name == "proton_send"
        if send and not confirm("SEND", mail_compose.preview(message)):
            return REFUSED
        with connect(identity, smtp=send) as client:
            return (mail_compose.deliver if send else mail_compose.save_draft)(client, message)
    if name not in READ + EDIT:
        raise ValueError("Unknown operation")
    mark_after_read = False
    if name == "proton_read":
        # Check in the same serialized operation as the fetch, so another
        # client changing preferences cannot turn a read-only call into STORE.
        args = args.copy()
        peek = args.pop("readOnly", False)
        if type(peek) is not bool:
            raise ValueError("Invalid read mode")
        mark_after_read = config["markReadOnOpen"] and not peek
    if name == "proton_search":
        # Another client can change the shared default folder between pages.
        mail_read.validate_search_page(args)
        args = {"folder": config["defaultFolder"], "limit": config["pageSize"], **args}
    if name == "proton_purge":
        validate_fields(args, ("folder", "uid", "uidValidity"))
        if args["folder"] != "Trash":
            raise ValueError("Trash only")
        uid, epoch = validate_uid(args["uid"]), validate_uid(args["uidValidity"])
        with connect(identity) as client:
            target = mail_read.preview(client, args)
        details = [f"Trash    UIDVALIDITY {epoch}    UID {uid}"]
        if target.get("headersTruncated"):
            details.append("WARNING: Headers are incomplete. Deny if you cannot verify this message.")
        details.extend(k + "    " + safe_preview(target.get(k, "")) for k in ("from", "date", "subject", "messageId"))
        if not confirm("PURGE", "\n".join(details)):
            return REFUSED
        # The fresh write connection rechecks the mailbox epoch and UID.
        del target
    with connect(identity) as client:
        if name in EDIT:
            return mail_actions.execute(client, name, args)
        result = mail_read.execute(client, name, args)
        if mark_after_read and result.get("unread"):
            try:
                result["markRead"] = mail_actions.execute(client, "proton_organize", {**args, "action": "mark_read"})
            except Exception:
                result["markRead"] = UNKNOWN
        return result


def serialize(obj):
    raw = json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if len(raw) > 786432:
        raise ValueError("Oversized result")
    return base64.b64encode(raw).decode("ascii")


def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Repeated key")
    return obj


def decode(line):
    return json.loads(base64.b64decode(line, validate=True).decode("utf-8"), object_pairs_hook=unique)


def approve(kind, preview):
    payload = base64.b64encode(preview.encode("utf-8")).decode("ascii")
    if len(payload) > 262144:
        return False
    print("REVIEW", kind, payload, flush=True)
    return sys.stdin.buffer.readline(16) in (b"APPROVE\n", b"APPROVE\r\n")


def main():
    raw = sys.stdin.buffer.readline(110000)
    if not raw.endswith(b"\n"):
        raise ValueError("Incomplete request")
    request, stored, secrets = raw.rstrip(b"\r\n").split(b" ", 2)
    obj = decode(request)
    validate_fields(obj, ("name", "args"))
    config = DEFAULTS.copy() if stored == b"-" else decode(stored)
    identity = json.loads(secrets.decode("ascii"), object_pairs_hook=unique)
    validate_fields(identity, ("pin", "username", "password"))
    if not re.fullmatch("[a-f0-9]{64}", identity["pin"]):
        raise ValueError("Invalid pin")
    name = obj["name"]
    try:
        result = execute(name, obj["args"], config, identity, approve)
        if name == "proton_configure":
            print("SETTINGS", serialize(result["settings"]), flush=True)
            if sys.stdin.buffer.readline(16) not in (b"SAVED\n", b"SAVED\r\n"):
                raise RuntimeError("Settings unavailable")
        print("RESULT", serialize(result), flush=True)
    except Exception:
        if name in EDIT + ("proton_draft", "proton_send", "proton_configure") or (
                name == "proton_read" and config.get("markReadOnOpen") and
                type(obj.get("args")) is dict and obj["args"].get("readOnly") is not True):
            print("RESULT", serialize(UNKNOWN), flush=True)
        else:
            raise


if __name__ == "__main__":
    try:
        if not (sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode
                and sys.argv[1:] == ["--owner-request"] and not sys.stdin.isatty() and not sys.stdout.isatty()):
            raise ValueError("Private pipe required")
        main()
    except BaseException:
        sys.exit(1)
