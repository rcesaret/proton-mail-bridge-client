# Proton Mail for local agents on Windows

**[Connect the persistent mail tools](MAIL-ACCESS.md)** in a dedicated Codex or Claude Desktop Code project. The separate `proton_mail` server supports search, message text, new drafts, sending, labels, moves, Trash, folder management and connector preferences. It can make real changes. A Windows owner dialog reviews sends and permanent deletion requests. The other changes can take effect immediately.

## Synthetic lab and optional read-only projects

This subdirectory adds a synthetic-mail MCP server and independent tests to [googlarz/proton-mail-bridge-client](https://github.com/googlarz/proton-mail-bridge-client/tree/c081b3d166732bbad9714f98b0e704cd6b770ddc). The fork keeps the upstream application intact. **The default MCP server and demos use invented mail.** Only the Windows operator can enable [live aggregate Inbox counts](#live-inbox-counts-for-codex-and-claude-desktop) or run a [one-time count check](#windows-count-check). The application at the repository root has different capabilities and defaults. Run the commands from this directory. Keep credentials out of the checkout, shell commands, chat and client configuration.

## Version 0.2.0

Start with the `metadata` profile. Check `bridge-reader` 0.2.0, `simulated: true`, `Review` scope and exactly three tools before evaluating an agent. The `mail_status.capabilities` object distinguishes connection readiness, remaining metadata, one-use text grants and owner review. The standalone server cannot grant access or deliver messages. See [validation and compatibility](VALIDATION.md) for measured results and changed internal interfaces.

## Try it

Use Node.js 24 or later. No dependency installation or build step is needed for the lab. The test suite additionally uses OpenSSL (Git for Windows includes it) for disposable certificates. The test fixture listens only on a temporary loopback port.

```powershell
Set-Location packages/bridge-reader
node --test test/identity.test.mjs
node scripts/demo.mjs
node scripts/scenario.mjs
node scripts/scenario.mjs --interactive
node scripts/benchmark.mjs
node scripts/monitor.mjs
node scripts/review.mjs
node --test "test/*.test.mjs"
```

- The identity check launches the reader from an empty directory. The demo returns an analysis of six synthetic messages, including four unread, two matching an agenda filter and one matching a Unicode history search. It leaves all proposed actions pending.
- The **scenario** uses two independent MCP processes, one approved selection of two texts and a separate parent channel for owner review. It compares two weeks of fictional messages and previews a filter. The default mode scripts decisions for repeatable testing and exercises a lost acknowledgment across a process restart. Use `--interactive` to decide on each of the exact simulated proposals yourself. The scenario never accepts mailbox data or credentials.
- The **benchmark** reports projected UTF-8 header sizes and median per-call times for 25 and 250 synthetic records. It separates the cost of populating an index from later lookups. See [validation and limitations](VALIDATION.md).
- The monitor demonstration starts with three items, simulates a disconnect and a partial result, then restarts its worker twice, including after saving an undelivered count. It reports 32 newly observed messages, zero on replay and a reset on UIDVALIDITY change. It uses a temporary checkpoint and exits. It does not install a scheduled task.
- The review demo requires a terminal. Choose a sample action, verify the full record and type the requested phrase to apply it to the in-memory sample. Any other response rejects it. An approved label, move or read-state change offers one undo. A simulated send only appends to a local array.

## One local project for Claude Desktop Code and Codex

From this package, run the command below with a new absolute directory under an existing parent. Use a local path outside other projects. The script checks the sample identity, refuses existing destinations and writes only a guide and the two project configurations. Review them before use. Both clients launch the same absolute Node executable and reader script in separate processes. No credentials, global settings, project trust or scheduled jobs are added.

```powershell
node scripts/setup-project.mjs (Join-Path $HOME 'Proton-Reader')
```

1. In [Claude Desktop](https://code.claude.com/docs/en/desktop), select **Code**, start a **New session**, choose **Local** on Windows and open the new folder. Check the folder name before submitting a prompt. Review any project and `proton_sample` prompts yourself. Desktop discovers the folder's `.mcp.json`. A different Claude executable on PATH can have a different version, configuration and sign-in state.
2. Open that same folder as the project in [Codex](https://developers.openai.com/codex/mcp). Project configuration in `.codex/config.toml` requires a trusted project. If the server is absent, first check the working folder and trust status. Reopen a fresh session after configuration changes.
3. Run the prompt from the generated README separately in each host. A pass requires the actual `mail_status`, `mail_count` and `mail_list` calls. The sample has six unique entries, four unread and three pages of two. Both “Agenda for Friday” and “Older imported agenda” must appear. Only the Friday item matches the unread agenda query. A sequential count, three pages and filtered count charge 6, 6, 0, 0 and 6 records. The balance falls from 500 to 482. The two status calls are free. No body access is available. Upstream synchronization remains unknown. Stop on a different scope, profile or simulation flag.

A project configuration limits where this sample is discovered. Other tools, host history, model processing and local access remain subject to the host's own settings. Do not expose private mail. Recreate the project at a new path if the repository or Node installation moves.

### Check the Desktop-managed Claude Code executable without a window

On Windows, use the [Claude connection check](scripts/claude-check.mjs) with two explicit, trusted absolute paths. Set `$desktopCode` to the verified `claude.exe` under the Desktop-managed version directory in `%APPDATA%\Claude\claude-code`. Set `$agentSdk` to an installed `@anthropic-ai/claude-agent-sdk` package directory. Review the executable publisher and location when Desktop updates.

```powershell
Get-AuthenticodeSignature -LiteralPath $desktopCode
node scripts/claude-check.mjs $desktopCode $agentSdk
```

The check asks the [Anthropic Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript) to use that executable. It checks the resolved path, uses a disposable profile and provides only the synthetic metadata server. It verifies the connected reader name, version and exact three tools without submitting a prompt, calling tools, opening the GUI or changing trusted projects. No download is performed. Missing components or a different binary layout cause an error.

This isolates server discovery. A native `auth status` check in a terminal and the [Desktop Code tab](https://code.claude.com/docs/en/desktop) can have different sign-in and permission states. For a real model evaluation use the generated prompt in a fresh authorized local session. Never copy sign-in tokens. Host transcripts may include raw tool inputs, headers and results even after the reader process exits.

### Optional Codex host diagnostic

To check discovery independently of sign-in and of the user profile, pass the absolute path to a trusted native Codex executable. In PowerShell verify that the resolved path belongs to the intended installation.

```powershell
$codex = (Get-Command codex.exe -CommandType Application).Source
$codex
node scripts/codex-check.mjs $codex
```

The [diagnostic](scripts/codex-check.mjs) creates a disposable home and a new synthetic project. It trusts just that project inside the disposable home, then starts a read-only ephemeral thread through [Codex app-server](https://developers.openai.com/codex/app-server). It checks server identity, tool discovery, counts, pagination and recovery after an invalid date. It starts no model turn. A successful check with a failure in your normal session points to differences in the working directory, project trust, profile or permissions. Check those before changing sign-in or global settings.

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

For `mail_list` and `mail_count`, optional filters include `from`, `subjectContains`, `unread`, `since` and `before`. A no-filter count uses just UID, receipt time and read state. `mail_analyze` accepts `currentStart` (YYYY-MM-DD) and optional `days` from 1 to 31 to compare contiguous Chicago calendar windows. Do not mix that comparison with timestamp limits. A partial scan or a Chicago calendar window which has not ended suppresses the trend. Check `comparison.complete` separately from scan completion. `mail_propose_message` accepts an optional `replyToHandle` linking the source and its address to the review. No automatic quoted history is included.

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

## Handling partial observations

Successful `mail_list`, `mail_count` and `mail_analyze` responses report `metadataChargedThisCall` in inspected records and `metadataRemaining` for the whole session. A cursor drains cached rows at zero new cost. A continuation can charge for new inspections, even when none match. Coverage fields such as `examined` and `bytesCharged` are repeated on cached pages and cumulative across segments. Do not sum them across calls. After an error, use `mail_status` to reconcile the balance. Calendar validation happens before inspection, but an error during projection can spend budget.

For each call, inspect `complete`, `limitReason`, `omitted`, `upstreamSync` and `budgetExhausted`. Do not infer an empty inbox, a closed period or a complete historical record from a zero count.

1. In `mail_list`, send a returned `cursor` alone to drain buffered rows. After the last page, send any `continuation` alone to the **same tool** to inspect the next bounded range. Both tokens are opaque and single-use. Keep the same session.
2. Append list rows across segments and sort by receipt time for a combined view. An older UID can have a later receipt date. For `mail_count` and `mail_analyze`, replace prior aggregates with each cumulative result. Never add successive cumulative totals.
3. If a result is still partial without a token, report the observed scope, reason and uncertainty. Repeating the original query can consume the rest of the budget without increasing coverage.
4. Use history only for previously listed headers. It has explicit snapshot semantics and a last-listed scan time. A missing history hit cannot rule out mail. Inconsistent membership revokes the session's cached authority. Text evidence is never indexed.

## Data contract and limits

- Default scope is one synthetic account and its Review folder. The fixtures include another account and another folder with colliding UIDs. No argument can select a different host, account or folder. The executable accepts no production settings.
- A list page contains 10 records by default and 25 at most. Pass a returned cursor alone. A scan examines at most 250 projected records, 32 finite UID intervals, a 256 KiB projection budget or a one-second local scan budget and spends from a 500-record session budget. An inspection is charged before projection, including failures. A crossing row may be examined again on resumption. `bytesExamined` measures projected data including that row, `bytesCharged` is capped per segment and `bytesRetained` covers matches. Unsafe or unsupported headers produce explicit omissions. Coverage describes the source scan. A non-null cursor means more matching rows await retrieval. Partial scans have no guarantee of a complete newest-first global ordering.
- Time bounds are ISO UTC with seconds and optional three-digit milliseconds. The start is inclusive and the end exclusive. Grouping uses America/Chicago. IMAP receipt time takes precedence over UID order. Counts concern individual folder entries. They cannot establish a count of unique conversations across labels.
- Each session allows at most five body requests, including extractions and omissions. Each handle, cursor or continuation expires within ten minutes on wall or elapsed time. Replacing a selection clears previous grants even if the new selection fails. A different session or changed scope generation invalidates the reference. The optional memory index expires ten minutes after session creation. Listing still works afterward. No durable mail index is created.
- Inline text is limited to 64 KiB encoded and 8,000 returned Unicode code points. HTML, attachments, ambiguous structure and oversized content are omitted. The sample data models MIME parts. No live MIME parser has been certified. English and Spanish highlights and deadline candidates are heuristics. Check original excerpts and any missing Sent history. Mail content is untrusted.
- Preview recipient addresses are restricted to reserved example domains. Organization targets are a Review label, Archive folder and read/unread flags. The agent can see only the Review label. Owner review checks all prior labels. Moves allocate a destination UID, and undo checks for conflicts. Undo restores fixture objects only. Filter previews require printable ASCII subject fragments and unambiguous labels such as Followup. Approvals expire in five minutes. The review queue itself is ephemeral. The scenario additionally claims each envelope recipient before simulated acceptance and keeps uncertain or partial claims across worker restarts. It deletes its temporary synthetic ledger when the demonstration ends. There is no general-purpose writer.
- Checkpoints record scope and generation hashes, a UID high-water mark and time. Only completed inventory scans advance them. A crash can strand an exclusive lock. Verify its owner stopped before removing a stale lock. The scanner cannot observe mail that disappears between scans. The durable demonstration commits a pending count and key with the checkpoint. The next worker must acknowledge that key before another scan. The sink must suppress repeated deliveries. The on-demand MCP monitor tracks only its own in-memory session.

## Monitor and delivery compatibility

The durable monitor requires `pollMonitor(file, collect, {scope})` and `acknowledgeNotice(file, key, {scope})`. Set the expected account and folder independently of the collector. A complete snapshot needs both generation observations and `coverage: 'full'` for a full inventory. For a bounded collector, call the supplied `rangeFor(generation, upperUid)` and certify every UID in its open-left, closed-right range. The upper bound must be verified for the same generation. The interim `collecting` status carries no arrival claim. The v3 checkpoint stages progress separately. A generation reset starts a new baseline. A pending v2 notice replays with status `replay` and separate freshness. See [executable cases](test/monitor.test.mjs).

The simulated delivery ledger uses schema v2. It rejects incompatible state in place. Never delete a ledger to make a retry work. Fresh review is necessary after a verified refusal. Busy, stale and capacity outcomes are distinguished from uncertain acceptance. The owner-only simulation can reconcile an exact unknown batch with independent confirmation. Partial or unresolved recipients remain held. No MCP operation performs reconciliation. The temporary demo has no production durability guarantee. See [delivery tests](test/delivery.test.mjs).

## Live Inbox counts for Codex and Claude Desktop

Use this optional Windows pilot to answer one question. How many messages are in the Inbox, and how many are unread right now? The default sample and the repository root's application are separate. Keep existing sample projects intact. This profile has no tool for headers, senders, subjects, message identifiers, body text, other folders, outgoing mail or account changes.

### Prepare the agent project once

From this package, use the [generator](scripts/setup-counts-project.mjs) with Node 24 or later and the absolute path of a new, dedicated folder in an existing local directory. The project includes configuration for both hosts and a test prompt. Review it before granting project trust. Do not add mailbox credentials.

```powershell
node scripts/setup-counts-project.mjs (Join-Path $HOME 'Proton-Counts')
```

### Start a session privately

Run the following command yourself in a private Windows PowerShell console from this package. It assumes the same signed Bridge and Node installations and port as the one-time check below. Do not use an agent terminal or share a screen, transcript or clipboard history while entering secrets.

```powershell
powershell.exe -NoProfile -File .\scripts\Check-Bridge.ps1 -AgentSession
```

1. The launcher checks the code hashes, signed runtime and both ends of the Bridge connection. On first use, enter the Bridge username and existing generated mailbox password in the masked prompts. Choose a **different** strong local unlock phrase of at least 14 characters. Save the phrase in a password manager. The local phrase does not change either Proton credential.
2. After a successful read-only INBOX validation, the [Windows store](scripts/OwnerStore.ps1) writes a new encrypted record for the current Windows user under local application data in `ProtonReader/inbox.v1`. Later sessions require the local phrase and a matching Bridge certificate. A changed certificate, a wrong phrase or an untrusted file stops enrollment or unlock. Existing records are never overwritten. No automatic recovery or rotation is attempted.
3. Wait for **SESSION READY**. Keep that console open. The owner grants up to 12 additional aggregate reads over 25 minutes, with one request at a time. Press **Enter** in the operator console to end access early. Use a normal shutdown so the session file can be removed. Run the same command to unlock again.
4. Open the generated folder in a fresh Codex project or in Claude Desktop's **Code** tab with a **Local** session. Review prompts for the `proton_readonly` project server. Use the generated test prompt. Only `proton_inbox_counts` should be offered by this server. Never give either client a password or a session file.

For a repeatable Codex app-server diagnostic, use a trusted absolute Codex executable path. The diagnostic creates a temporary project in a disposable Codex home. Discovery does not need a session. Omit `--discover-only` to make **one live read** during an authorized session.

```powershell
node scripts/codex-counts-check.mjs $codexExecutable --discover-only
node scripts/claude-check.mjs $desktopCode $agentSdk --counts
```

The Claude command uses the verified Desktop executable and SDK paths described above. It discovers the tool in a disposable profile. Only a signed-in Desktop Code session tests Claude's model and normal project loading.

### What is protected

- The Windows store uses [DPAPI CurrentUser](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) with additional entropy derived by PBKDF2-HMAC-SHA256 from the unsaved unlock phrase and a random 16-byte salt (600,000 iterations). Access rules at creation restrict the directory and saved login to the owner. The record includes the approved certificate digest. Enrollment verifies the supplied login first. The unlock phrase never goes to the Node child.
- The [owner process](scripts/inbox-owner.mjs) receives the Bridge login over private stdin. Credentials must be usable in that process's memory during the session. Each accepted request obtains a new pinned read-only observation. The owner serves only a fixed count operation on an ephemeral IPv4 loopback port. The [MCP adapter](scripts/live-counts.mjs) reads a short-lived random grant from `ProtonReader/session.v1`. That file contains no Bridge credentials or mailbox data. Treat it as private.
- This grant permits **any local process able to read that file** to request counts during the window. It does not authenticate the identity of an AI host. This is a separate passphrase and limited interface within one Windows account. It does not protect against a compromised account, keylogger, modified launcher or process-memory access. Keep it locked except while testing. Local encryption cannot invalidate a credential previously disclosed elsewhere.
- The MCP result includes only the source, INBOX scope, read-only flag, observation time in UTC, total, unread and unknown upstream sync. Host or model history can retain these aggregates. Do not infer individual flag stability, a complete upstream sync, sender activity or account-wide totals. Missing or outdated results mean unavailable. Never report them as zero.

**Troubleshooting.** For STORE, PROFILE, UNLOCK or SAVE, leave the existing record intact and check profile, permissions, certificate and phrase privately. PHRASE means the unlock entries must match and differ from the Bridge password. For LOCAL, first check for an open owner window. A forced shutdown can leave a grant file until the 25-minute limit expires. No automatic retry or broader fallback occurs. For the other codes, see the table below.

## Windows count check

The optional [operator script](scripts/Check-Bridge.ps1) checks one folder on a local Windows installation. Run it yourself in a private, normal 64-bit PowerShell console with a trusted checkout, no transcript and no screen sharing. This test supports signed Proton Mail Bridge in its default Program Files location, IPv4 loopback on IMAP port 1143 with STARTTLS, and the signed OpenAI Windows Codex Node runtime (24 or later) in the user profile. There is no need to export the Bridge private key, install system trust, run as administrator or change the script execution policy.

From this package, use the first command for an optional no-login preflight. The second repeats verification before offering a one-time login.

```powershell
powershell.exe -NoProfile -File .\scripts\Check-Bridge.ps1 -CheckOnly
powershell.exe -NoProfile -File .\scripts\Check-Bridge.ps1
```

1. In Proton Mail, choose one small, non-sensitive folder with a known message count and unread count. Conversation totals can differ. In Bridge, check the account, IMAP endpoint and security mode.
2. Wait for the verified-process message. Enter the literal IMAP mailbox name. For example, a custom folder named Trial uses `Folders/Trial`, a label uses `Labels/Trial` and the inbox uses `INBOX`. Choose only a folder you intend to check. A blank entry cancels. Names are limited to the adapter's ASCII subset.
3. Use only the username and **Bridge-generated mailbox password** from [Bridge](https://proton.me/support/imap-smtp-and-pop3-setup) in the masked prompts. Keep your Proton account password private. Entering the two fields authorizes one login. No automatic retry or persistent enrollment occurs.
4. Compare both local totals with Proton Mail. Report only `MATCH`, `MISMATCH` or the `STOP` code. Never share a screenshot, mailbox name, password or certificate. A mismatch calls for checking account, folder, conversation grouping and concurrent arrivals before relying on the result.

The [private worker](scripts/owner-counts.mjs) takes a candidate self-signed public certificate on a credential-free connection. PowerShell checks both ends of that exact connection, the installed server image and its Proton AG signature, then rechecks process ownership. Only then does the worker accept an in-memory pin. A second connection verifies the chain, validity, loopback IP and exact pinned certificate before LOGIN. Each run repeats Windows verification. No permanent certificate trust or cross-run pin is created. The launcher checks the two module hashes, normalizing CRLF to LF. Update those hashes only after reviewing a changed build.

Credentials travel by a private stdin pipe to a short-lived process with a minimal environment. The worker has no message-fetch path in this mode. It checks authenticated capabilities and obtains two matching STATUS observations around EXAMINE and UNSELECT. It requires READ-ONLY and successful LOGOUT. It prints only total and unread counts or a fixed failure stage. Counts do not prove completeness of upstream sync or equality of individual flags. The helper creates no mailbox files and forwards no results to a model. It cannot protect against a compromised local account, other privileged processes, clipboard history or a modified launcher. Keep it outside agent sessions.

| Stop stage | What to check |
|---|---|
| LOCAL_CONSOLE, RUNTIME, SOURCE | Use the specified console, signed runtime and matching reviewed checkout. |
| PROBE, SOCKET, IMAGE, PUBLISHER, CHANGED, OWNER | Check Bridge is running with the documented settings. If the process or connection cannot be verified, stop. |
| INPUT, CONFIG, CREDENTIALS | Verify the supported mailbox spelling and Bridge fields locally. |
| CONNECT, STARTTLS, TLS, CAPABILITY | Confirm service identity, encryption and protocol compatibility before any fresh attempt. |
| LOGIN | Check the selected Bridge account and its generated mailbox password locally. |
| STATUS, EXAMINE, UNSELECT, RECHECK, LOGOUT, TIMEOUT, CHECK | No verified observation. Check exact folder path, changes during the check and server compatibility. |

## Test boundary and rollback

The MCP session uses [an in-memory mailbox](src/mailbox.mjs). [The wire tests](test/wire.test.mjs) use a narrow, fixture-only adapter for disposable IMAP traffic. They check STARTTLS and implicit TLS, bounded headers, a selected inline MIME section and unchanged flags. The [inspection module](src/bridge-connection.mjs) supports the separate Windows check and disposable loopback tests. It verifies the certificate chain, IP address, pinned leaf and encrypted capabilities before requesting credentials from its caller. It checks read-only mailbox status, optionally inventories a finite interval of at most 250 UID positions, then logs out. The owner may supply a fixed interval or a planner receiving the observed generation and UID ceiling. The [monitor fixture](test/bridge-monitor.test.mjs) uses one login per poll and retains the last good checkpoint on uncertain results. The interval limits the response size. A Bridge search may still scan the folder. The sample server never imports the inspector. Only the private Windows operator enables live counts. The automated tests use disposable credentials and cannot establish trust for a real installation. See [the test record](VALIDATION.md).

Stop the process to discard the sample and any pending actions. No application registration, global package installation or background service is required. If you added a host configuration, remove only the sample entry. The root project remains subject to its own setup and [MIT license](../../LICENSE).
