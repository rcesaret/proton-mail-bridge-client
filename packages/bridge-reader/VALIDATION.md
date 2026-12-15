# Validation record for the offline mail prototype

**Baseline** · upstream `c081b3d166732bbad9714f98b0e704cd6b770ddc` · isolated Node 24.22.1 · Windows · no runtime package dependencies

**Result** · 113 automated tests passed, 0 failed, 0 skipped. The optional MCP SDK exercise also passed. Run the [commands in the README](README.md) from this package. All messages, decisions and outcomes are simulated.

## End-to-end evidence

The scenario asks two MCP sessions to find the same two requests, extracts the exact deadline lines including their character offsets, compares two calendar weeks and proposes a filter. It checks that session handles differ, access is denied without owner selection, and a consumed approval cannot be reused. One test week has six messages and the preceding one has two. An out-of-scope label view is excluded. There is no evidence about actual replies in Sent. A separate owner channel reviews the exact proposed reply, simulated send and organization action. The assertions check one new draft, one accepted sample and one label change. A different request with a lost acknowledgment remains held after a worker restart.

| Area | Evidence and remaining limit |
|---|---|
| L01–L03 · permissions and coverage | [Sessions](test/session.test.mjs), [protocol](test/protocol.test.mjs), [scan](test/scan.test.mjs). Three metadata tools, four with text, ten in the lab and eleven with optional history. Six in-scope fixture messages, four unread, two outside scope. Empty, capped, disconnected and generation-changed cases are distinguished. |
| L04–L06 · history and analysis | [Analysis](test/analysis.test.mjs), [acceptance](test/acceptance.test.mjs). Duplicate handles, repeated observations, explicit and ambiguous English/Spanish dates, quoted history, resolved lines, Chicago DST days, expired selections and incomplete comparison windows. No cross-folder identity guarantee or classifier accuracy claim. |
| L07 · monitoring | [Checkpoint tests](test/monitor.test.mjs) and [worker recovery](test/monitor-cli.test.mjs). A partial scan cannot advance the checkpoint. A new worker recovers a pending count of 32, including 16 already-read items. Replay then reports zero new arrivals. An owner lock may require manual recovery after a crash. |
| L08–L09 · configuration and organization | [Filter tests](test/filters.test.mjs), [workflow](test/workflow.test.mjs), [acceptance](test/acceptance.test.mjs). Reject ambiguous label destinations, unsupported actions, partial changes and conflicting undo. The limited Sieve preview does not run the Proton rule engine. |
| L10–L11 · review and delivery | [Review](test/review.test.mjs), [delivery](test/delivery.test.mjs) and [two-client scenario](scripts/scenario.mjs). The model has no decision endpoint. Uncertain and partially accepted requests hold overlapping recipients across process restarts. Ledger protection against deletion, deliberate rollback and power failure is outside this simulation. |
| W01–W03 · protocol | [20 disposable wire tests](test/wire.test.mjs). Mandatory STARTTLS or implicit TLS, wrong trust, changed leaf, wrong IP and simulated expiry before login. Folded UTF-8 subjects, restricted headers, one selected multipart section, eight refusal cases. Test grammar only. Production ImapFlow, Bridge and real certificate provisioning have not been tested. |
| H01–H02 · hosts | [MCP SDK check](scripts/sdk-check.mjs) with SDK 1.29.0 and three independent stdio clients. The lab denies foreign handles and model approval attempts. Actual Codex, ChatGPT Desktop and Claude hosts, their transcripts, Windows identities and access to unrelated tools remain untested. |

## Performance and limits

[Benchmark](scripts/benchmark.mjs) uses five warm-up batches followed by 21 measured batches of eight operations each. Order rotates. Values below are one run on synthetic in-memory records. Bytes are summed UTF-8 JSON fields, excluding array punctuation. They do not measure network payload, peak memory, IMAP speed or total time in an AI client.

| Records | Count fields | List fields | Filtered scan | Repopulate from listed headers | Repeated lookup |
|---:|---:|---:|---:|---:|---:|
| 25 | 1,491 B | 3,067 B | 0.081 ms | 0.039 ms | 0.006 ms |
| 250 | 15,142 B | 31,134 B | 1.177 ms | 0.576 ms | 0.049 ms |

At 250 records the reduced count projection used about 51% fewer bytes. A repeated lookup uses only the approved headers already listed. It excludes both the initial listing and population cost. For this workload the in-memory collection is sufficient to explore repeated queries. Its scans are linear. The fixture enumerates selected UIDs before projecting requested fields. An actual transport should read finite intervals against an independently captured UID upper bound and measure total bytes, runtime, cancellation and reconnect behavior.

## Readiness decisions

1. Preserve the smallest profile, current limits, one-use text grants, count-only notifications and owner-controlled approvals. The root application’s settings do not configure this package.
2. Validate the actual IMAP adapter and hosting environment on disposable data. Keep live access disabled if identity, certificate, coverage, secret isolation or policy enforcement remains uncertain.
3. Only after separate authorization, compare a selected folder with Proton and verify unread state. Deliberately approve individual text disclosure. Keep server credentials outside the model, command history, client JSON and synchronized directories.
4. Test monitoring and retained state with an explicit retention policy. Keep filters manual. Approve organization, new drafts and sending separately. Any uncertain real delivery would need reconciliation before another attempt.

The lab provides no public listener, real IMAP or SMTP configuration, persistent daemon, client installation or disclosure of user mail.
