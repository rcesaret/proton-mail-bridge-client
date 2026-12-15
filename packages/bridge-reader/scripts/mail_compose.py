"""Plain-text mail for an authenticated Bridge session.

Pass the same, unmodified build_message result to preview and to the chosen
operation. The caller owns confirmation, authentication and session cleanup.
An unknown outcome must be reconciled before considering another attempt.
"""

import re
import smtplib
import unicodedata
from datetime import UTC, datetime
from email import policy
from email.headerregistry import Address
from email.message import EmailMessage
from uuid import uuid4


_ATOM = r"[A-Za-z0-9_+%-]+"
_LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
_ADDRESS = re.compile(rf"({_ATOM}(?:\.{_ATOM})*)@((?:{_LABEL}\.)+{_LABEL})")
_APPENDUID = re.compile(rb"\[APPENDUID ([1-9][0-9]{0,9}) ([1-9][0-9]{0,9})\](?: |$)", re.I)
_RECIPIENT_FIELDS = ("To", "Cc", "Bcc")


def _address(value: str) -> Address:
    if not isinstance(value, str) or len(value) > 254:
        raise ValueError("Invalid email address")
    match = _ADDRESS.fullmatch(value)
    if not match or len(match[1]) > 64:
        raise ValueError("Invalid email address")
    return Address(username=match[1], domain=match[2])


def build_message(username: str, args: dict) -> EmailMessage:
    """Use only the verified Bridge login as sender. Accept no raw headers."""
    required = {"to", "subject", "body"}
    if not isinstance(args, dict) or not required <= args.keys() <= required | {"cc", "bcc"}:
        raise ValueError("Invalid message fields")

    sender = _address(username)
    message = EmailMessage(policy=policy.SMTP)
    message["From"] = sender
    seen = set()
    for field in _RECIPIENT_FIELDS:
        if field.lower() not in args:
            continue
        values = args[field.lower()]
        if not isinstance(values, list) or not values or len(values) + len(seen) > 50:
            raise ValueError("Invalid recipient list")
        addresses = [_address(value) for value in values]
        for value in values:
            if value.lower() in seen:
                raise ValueError("Duplicate recipient")
            seen.add(value.lower())
        message[field] = addresses

    subject, body = args["subject"], args["body"]
    # The email header registry can decode a caller-supplied RFC 2047 word
    # into newlines *after* its ordinary header injection check.
    if (not isinstance(subject, str) or len(subject) > 256 or not subject.strip()
            or "=?" in subject
            or any(unicodedata.category(c) in {"Cc", "Cs", "Zl", "Zp"} for c in subject)):
        raise ValueError("Invalid subject")
    if (not isinstance(body, str) or len(body) > 16_000 or not body.strip() or "\0" in body
            or any(unicodedata.category(c) == "Cs" for c in body)
            or len(body.encode("utf-8")) > 32_768):
        raise ValueError("Invalid body")

    message["Subject"] = subject
    message["Date"] = datetime.now(UTC)
    # Avoid putting the local computer name in the Message-ID.
    message["Message-ID"] = f"<{uuid4().hex}@{sender.domain}>"
    message.set_content(body, charset="utf-8", cte="base64")
    return message


def _visible(text: str) -> str:
    return "".join(
        c.encode("unicode_escape").decode("ascii")
        if c == "\\" or unicodedata.category(c) in {"Cc", "Cf", "Cs", "Zl", "Zp"}
        else c
        for c in text
    )


def _recipient_groups(message: EmailMessage) -> dict[str, list[str]]:
    """Use the same ordered envelope addresses for review and submission."""
    return {
        field: [address.addr_spec for address in message[field].addresses] if field in message else []
        for field in _RECIPIENT_FIELDS
    }


def preview(message: EmailMessage) -> str:
    """Show all recipients, including Bcc, and visibly delimit untrusted text."""
    groups = _recipient_groups(message)
    total = sum(map(len, groups.values()))
    counts = ", ".join(f"{field} {len(addresses)}" for field, addresses in groups.items())
    lines = [f"From: {_visible(str(message['From']))}", f"Recipients: {total} ({counts})"]
    for field, addresses in groups.items():
        lines.extend(f"{field}: {_visible(address)}" for address in addresses or ["(none)"])
    for field in ("Subject", "Date", "Message-ID", "Content-Type"):
        lines.append(f"{field}: {_visible(str(message[field]))}")
    lines.append("")
    body = message.get_content().replace("\r\n", "\n")
    lines.extend("| " + _visible(line) for line in body.removesuffix("\n").split("\n"))
    return "\n".join(lines)


def save_draft(client, message: EmailMessage) -> dict:
    """Append once, preserving Bcc for editing. Never contact SMTP."""
    wire = message.as_bytes()
    result = {"status": "unknown", "mailbox": "Drafts"}
    try:
        status, data = client.append("Drafts", r"(\Draft)", None, wire)
    except Exception:
        # A disconnect can follow a successful write. Never expose a reply.
        return result
    if status in ("NO", "BAD"):
        result["status"] = "rejected"
    if status == "OK":
        result["status"] = "saved"
        # Only this command's tagged response can identify the new draft.
        if isinstance(data, list) and len(data) == 1 and isinstance(data[0], bytes):
            match = _APPENDUID.match(data[0])
            if match:
                validity, uid = map(int, match.groups())
                if max(validity, uid) <= 0xFFFFFFFF:
                    result.update(uidValidity=validity, uid=uid)
    return result


def deliver(smtp, message: EmailMessage) -> dict:
    """Submit once after independent approval. Acceptance is local to Bridge."""
    sender = message["From"].addresses[0].addr_spec
    recipients = [address for group in _recipient_groups(message).values() for address in group]
    # send_message removes the Bcc header on a copy. All reviewed recipients
    # stay in the explicit envelope, including those absent from the wire headers.
    try:
        refused = smtp.send_message(message, from_addr=sender, to_addrs=recipients)
    except (smtplib.SMTPRecipientsRefused, smtplib.SMTPSenderRefused, smtplib.SMTPHeloError):
        return {"status": "rejected"}
    except smtplib.SMTPDataError as exc:
        if 400 <= exc.smtp_code < 600:
            return {"status": "rejected"}
        return {"status": "unknown"}
    except Exception:
        return {"status": "unknown"}

    # A normal return requires at least one accepted recipient. Fail closed
    # on a contradictory receipt rather than guessing who got the message.
    if not isinstance(refused, dict) or not refused.keys() < set(recipients):
        return {"status": "unknown"}
    return {
        "status": "partial" if refused else "accepted",
        "accepted": len(recipients) - len(refused),
        "refused": len(refused),
    }
