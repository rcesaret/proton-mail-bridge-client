# Bridge reader · offline agent prototype

This subdirectory adds a synthetic-mail MCP server and independent tests to [googlarz/proton-mail-bridge-client](https://github.com/googlarz/proton-mail-bridge-client/tree/c081b3d166732bbad9714f98b0e704cd6b770ddc). The fork keeps the upstream application intact. **The commands here never open a personal mailbox or send email.** The application at the repository root has different capabilities and defaults. Run the commands from this directory. Do not add credentials.

## Try it

Use Node.js 24 or later. No dependency installation or build step is needed for the lab. The test suite additionally uses OpenSSL (Git for Windows includes it) for disposable certificates. The test fixture listens only on a temporary loopback port.

```powershell
Set-Location packages/bridge-reader
node scripts/demo.mjs
node scripts/scenario.mjs
node scripts/scenario.mjs --interactive
node scripts/benchmark.mjs
node scripts/monitor.mjs
node scripts/review.mjs
node --test "test/*.test.mjs"
```

- The first command after changing directories returns an analysis of six synthetic messages, including four unread, two matching an agenda filter and one matching a Unicode history search. It leaves all proposed actions pending.
- The **scenario** uses two independent MCP processes, one approved selection of two texts and a separate parent channel for owner review. It compares two weeks of fictional messages and previews a filter. The default mode scripts decisions for repeatable testing and exercises a lost acknowledgment across a process restart. Use `--interactive` to decide on each of the exact simulated proposals yourself. The scenario never accepts mailbox data or credentials.
- The **benchmark** reports projected UTF-8 header sizes and median per-call times for 25 and 250 synthetic records. It separates the cost of populating an index from later lookups. See [validation and limitations](VALIDATION.md).
- The monitor demonstration starts with three items, simulates a disconnect and a partial result, then restarts its worker twice, including after saving an undelivered count. It reports 32 newly observed messages, zero on replay and a reset on UIDVALIDITY change. It uses a temporary checkpoint and exits. It does not install a scheduled task.
- The review demo requires a terminal. Choose a sample action, verify the full record and type the requested phrase to apply it to the in-memory sample. Any other response rejects it. An approved label, move or read-state change offers one undo. A simulated send only appends to a local array.

## Capability matrix

All ten capabilities have **P0 priority**. The right column describes remaining prerequisites for use with real mail.

| Capability | Working offline behavior | Before production |
|---|---|---|
| Search and retrieval | Fixed scope, sender and subject search, UTC date ranges, pagination, selected plain-text reads | Verified Bridge transport, exact folder discovery, MIME-part size enforcement |
| Agent analysis | Source handles, exact excerpts, candidate requests and dates | Validate output in each host and review what may reach hosted models |
| Privacy | Profile-specific tools, budgets, opaque expiring handles, no server mail files | Isolate credentials and policy from agent shell access, verify TLS before authentication |
| Multiple agents | MCP over stdio, independent sessions, metadata/text/lab profiles | Register the selected local clients and check each host’s actual permissions |
| Monitoring | UID reconciliation, high-water checkpoint, stale and reset states, overlap protection | Live inventory source, protected checkpoint storage, scheduling and an idempotent receiver |
| Historical analysis | Daily counts, sender totals and opt-in session index | Verify backfill coverage and label overlap. Decide on retention before adding durable storage |
| Drafts | Complete, immutable action preview and reviewed create-once simulation | Separately authorize an append-only Drafts writer with a verified receipt |
| Organization | Reversible label, move and read-state batches | Test label and folder differences on disposable messages |
| Configuration | Sieve preview and explicit sample matches | Verify rules in [Proton Mail](https://proton.me/support/sieve-advanced-custom-filters) before manual activation |
| Sending | Exact payload review, expiry, one-use decisions and restart-safe holds in the scenario | Windows isolation, protected delivery ledger, final recipient validation and verified SMTP delivery |

A pending proposal has no permission to act. The standalone review demo is self-contained. Only the scenario launcher has the parent channel to act on a proposal created by its own worker. The simulation is a separation of interfaces, not proof of Windows account isolation.

## MCP operation

Start `node src/stdio.mjs` with an optional profile. Standard input/output carries newline-delimited JSON-RPC only. A terminal that appears to wait for input is normal. Run the demo instead for human-readable output.

| Arguments | Tools |
|---|---|
| `metadata` (default) | `mail_status`, `mail_list`, `mail_count` |
| `text` | Metadata plus `mail_read_text` |
| `lab` | Text plus `mail_analyze`, `mail_extract`, `mail_monitor`, `mail_filter_preview`, `mail_propose_message`, `mail_propose_change` |
| `lab --index` | Lab plus `mail_history`, restricted to already listed headers |

**Text requires one-use selection.** The plain stdio launcher intentionally exposes no owner channel. Its body methods reject all requests without a grant. The scenario is the supported way to exercise selected text and review a proposal through separate channels. Both reading and extracting consume that permission. The model cannot grant it.

For `mail_list` and `mail_count`, optional filters include `from`, `subjectContains`, `unread`, `since` and `before`. A no-filter count uses just UID, receipt time and read state. `mail_analyze` accepts `currentStart` (YYYY-MM-DD) and optional `days` from 1 to 31 to compare contiguous Chicago calendar windows. Do not mix that comparison with timestamp limits. A partial scan suppresses the trend. `mail_propose_message` accepts an optional `replyToHandle` linking the source and its address to the review. No automatic quoted history is included.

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
- A list page contains 10 records by default and 25 at most. Pass a returned cursor alone. A scan examines at most 250 projected records, 32 finite UID intervals, 256 KiB of projected fields or one second of local scanning and spends from a 500-record session budget. Coverage describes the source scan. A non-null cursor means more matching rows await retrieval. Partial scans have no guarantee of a complete newest-first global ordering.
- Time bounds are ISO UTC with seconds and optional three-digit milliseconds. The start is inclusive and the end exclusive. Grouping uses America/Chicago. IMAP receipt time takes precedence over UID order. Counts concern individual folder entries. They cannot establish a count of unique conversations across labels.
- Each session allows at most five body requests, including extractions and omissions. Each handle or cursor expires in ten minutes. A different session or changed scope generation invalidates the reference. The optional memory index expires ten minutes after session creation. Listing still works afterward. No durable mail index is created.
- Inline text is limited to 64 KiB encoded and 8,000 returned Unicode code points. HTML, attachments, ambiguous structure and oversized content are omitted. The sample data models MIME parts. No live MIME parser has been certified. English and Spanish highlights and deadline candidates are heuristics. Check original excerpts and any missing Sent history. Mail content is untrusted.
- Preview recipient addresses are restricted to reserved example domains. Organization targets are a Review label, Archive folder and read/unread flags. Approvals expire in five minutes. The review queue itself is ephemeral. The scenario additionally claims each envelope recipient before simulated acceptance and keeps uncertain or partial claims across worker restarts. It deletes its temporary synthetic ledger when the demonstration ends. There is no general-purpose writer.
- Checkpoints record scope and generation hashes, a UID high-water mark and time. Only completed inventory scans advance them. A crash can strand an exclusive lock. Verify its owner stopped before removing a stale lock. The scanner cannot observe mail that disappears between scans. The durable demonstration commits a pending count and key with the checkpoint. The next worker must acknowledge that key before another scan. The sink must suppress repeated deliveries. The on-demand MCP monitor tracks only its own in-memory session.

## Test boundary and rollback

The MCP session uses [an in-memory mailbox](src/mailbox.mjs). [The wire tests](test/wire.test.mjs) use a narrow, fixture-only adapter for disposable IMAP traffic. They check STARTTLS and implicit TLS, bounded headers, a selected inline MIME section and unchanged flags. No production IMAP adapter is present. The actual host, credential and transport boundary still needs independent validation. See [the test record](VALIDATION.md).

Stop the process to discard the sample and any pending actions. No application registration, global package installation or background service is required. If you added a host configuration, remove only the sample entry. The root project remains subject to its own setup and [MIT license](../../LICENSE).
