# Bridge reader · offline agent prototype

This subdirectory adds a synthetic-mail MCP server and independent tests to [googlarz/proton-mail-bridge-client](https://github.com/googlarz/proton-mail-bridge-client/tree/c081b3d166732bbad9714f98b0e704cd6b770ddc). The fork keeps the upstream application intact. **The commands here never open a personal mailbox or send email.** The application at the repository root has different capabilities and defaults. Run the commands from this directory. Do not add credentials.

## Try it

Use Node.js 24 or later. No dependency installation or build step is needed for the lab. The test suite additionally uses OpenSSL (Git for Windows includes it) and the upstream fake Bridge fixture in this checkout. A single directory copied without the repository will lack that fixture.

```powershell
Set-Location packages/bridge-reader
node scripts/demo.mjs
node scripts/monitor.mjs
node scripts/review.mjs
node --test "test/*.test.mjs"
```

- The first command after changing directories returns an analysis of six synthetic messages, including four unread, two matching an agenda filter and one matching a Unicode history search. It leaves all proposed actions pending.
- The monitor demonstration starts with three items, simulates a disconnect and a partial result, then restarts its worker. It reports 32 newly observed messages, zero on replay and a reset on UIDVALIDITY change. It uses a temporary checkpoint and exits. It does not install a scheduled task.
- The review demo requires a terminal. Choose a sample action, verify the full record and type the requested phrase to apply it to the in-memory sample. Any other response rejects it. An approved label, move or read-state change offers one undo. A simulated send only appends to a local array.

## Capability matrix

All ten capabilities have **P0 priority**. The right column describes remaining prerequisites for use with real mail.

| Capability | Working offline behavior | Before production |
|---|---|---|
| Search and retrieval | Fixed scope, sender and subject search, UTC date ranges, pagination, selected plain-text reads | Verified Bridge transport, exact folder discovery, MIME-part size enforcement |
| Agent analysis | Source handles, exact excerpts, candidate requests and dates | Validate output in each host and review what may reach hosted models |
| Privacy | Profile-specific tools, budgets, opaque expiring handles, no server mail files | Isolate credentials and policy from agent shell access, verify TLS before authentication |
| Multiple agents | MCP over stdio, independent sessions, metadata/text/lab profiles | Register the selected local clients and check each host’s actual permissions |
| Monitoring | UID reconciliation, high-water checkpoint, stale and reset states, overlap protection | Live inventory source, scheduling, durable notification delivery and crash recovery |
| Historical analysis | Daily counts, sender totals and opt-in session index | Verify backfill coverage and label overlap. Decide on retention before adding durable storage |
| Drafts | Complete, immutable action preview and reviewed create-once simulation | Separately authorize an append-only Drafts writer with a verified receipt |
| Organization | Reversible label, move and read-state batches | Test label and folder differences on disposable messages |
| Configuration | Sieve preview and explicit sample matches | Verify rules in [Proton Mail](https://proton.me/support/sieve-advanced-custom-filters) before manual activation |
| Sending | Exact recipient and body review, expiry, rejection, single-use decision and uncertain-result handling | Separate trusted review channel, durable idempotency, final recipient validation and verified SMTP delivery |

A pending proposal has no permission to act. The isolated review demo cannot approve another process’s proposals.

## MCP operation

Start `node src/stdio.mjs` with an optional profile. Standard input/output carries newline-delimited JSON-RPC only. A terminal that appears to wait for input is normal. Run the demo instead for human-readable output.

| Arguments | Tools |
|---|---|
| `metadata` (default) | `mail_status`, `mail_list`, `mail_count` |
| `text` | Metadata plus `mail_read_text` |
| `lab` | Text plus `mail_analyze`, `mail_extract`, `mail_monitor`, `mail_filter_preview`, `mail_propose_message`, `mail_propose_change` |
| `lab --index` | Lab plus `mail_history`, restricted to already listed headers |

Sample local host settings follow. Replace both paths with trusted absolute paths. Host configuration is optional. Existing host files should be merged deliberately. These examples contain no secrets.

**Codex TOML**

```toml
[mcp_servers.proton_sample]
command = "C:/path/to/node.exe"
args = ["C:/path/to/proton-mail-bridge-client/packages/bridge-reader/src/stdio.mjs", "metadata"]
```

**Claude Code MCP JSON**

```json
{
  "mcpServers": {
    "proton_sample": {
      "command": "C:/path/to/node.exe",
      "args": ["C:/path/to/proton-mail-bridge-client/packages/bridge-reader/src/stdio.mjs", "metadata"]
    }
  }
}
```

For an optional integration test, pass the directory of a trusted, already installed `@modelcontextprotocol/sdk` package to `node scripts/sdk-check.mjs <sdk-directory>`. The check launches three stdio clients and checks isolation and permission denial. It has been tested with SDK 1.29.0. This is distinct from actual Codex or Claude account integration.

## Data contract and limits

- Default scope is one synthetic account and its Review folder. The fixtures include another account and another folder with colliding UIDs. No argument can select a different host, account or folder. The executable accepts no production settings.
- A list page contains 10 records by default and 25 at most. Pass a returned cursor alone. A scan examines at most 250 headers and spends from a 500-record session budget. Coverage describes the source scan. A non-null cursor means more matching rows await retrieval. Partial scans have no guarantee of a complete newest-first global ordering.
- Time bounds are ISO UTC with seconds and optional three-digit milliseconds. The start is inclusive and the end exclusive. Grouping uses America/Chicago. IMAP receipt time takes precedence over UID order. Counts concern individual folder entries. They cannot establish a count of unique conversations across labels.
- Each session allows at most five body requests, including extractions and omissions. Each handle or cursor expires in ten minutes. A different session or changed scope generation invalidates the reference. The optional memory index expires ten minutes after session creation. Listing still works afterward. No durable mail index is created.
- Inline text is limited to 64 KiB encoded and 8,000 returned Unicode code points. HTML, attachments, ambiguous structure and oversized content are omitted. The sample data models MIME parts. No live MIME parser has been certified. Highlights and deadline candidates are extractive heuristics, not verified commitments. Mail content is untrusted.
- Preview recipient addresses are restricted to reserved example domains. Organization targets are a Review label, Archive folder and read/unread flags. Approvals expire in five minutes. An ambiguous result suppresses identical sends within that process. Restarting loses pending decisions and deduplication records.
- Checkpoints record scope and generation hashes, a UID high-water mark and time. Only completed inventory scans advance them. A crash can strand an exclusive lock. Verify its owner stopped before removing a stale lock. The scanner cannot observe mail that disappears between scans. A checkpoint does not establish delivery to a notification sink.

## Test boundary and rollback

The MCP session uses [an in-memory mailbox](src/mailbox.mjs). [The independent wire tests](test/wire.test.mjs) connect only to a temporary loopback fake IMAP server. They verify STARTTLS, rejection of the wrong CA before login, EXAMINE, PEEK and unchanged fixture flags. These narrow tests exercise whole-message PEEK on a synthetic sample. They do not prove partial MIME fetching or connect the MCP reader to Bridge. The credential and transport boundary remains open work.

Stop the process to discard the sample and any pending actions. No application registration, global package installation or background service is required. If you added a host configuration, remove only the sample entry. The root project remains subject to its own setup and [MIT license](../../LICENSE).
