# Bridge reader validation record

For the separate write-capable Windows connector, see [installation, security boundaries and validation](MAIL-ACCESS.md). The results below describe the earlier lab and limited owner sessions.

**Baseline** · upstream `c081b3d166732bbad9714f98b0e704cd6b770ddc` · isolated Node 24.22.1 · Windows · no runtime package dependencies

**0.2.0 result** · 273 automated tests passed on Windows, 0 failed, 0 skipped. The optional MCP SDK exercise also passed. Run the [commands in the README](README.md) from this package. Mail data and mailbox effects are simulated. The host observations below come from installed clients.

## Corrections and evaluation limits

The [first revision](https://github.com/rcesaret/proton-mail-bridge-client/tree/c46cd13a708f98247ad357eee0fd113703026e2a/packages/bridge-reader) passed 113 tests. The expanded suite covers clean-directory launch, resumable scans, elapsed-time expiry, stale selection, destination UID conflicts, distributed monitor state and simulated handoff recovery. Run the package tests from this directory. The root test command targets another program.

| Independent check | Original | Revised |
|---|---:|---:|
| Folder traversals for 250 results over 10 pages from 10,000 synthetic messages | 251 | 11 |
| Median in-process time for those pages | 60.50 ms | 9.57 ms |
| Outstanding requests detected out of 20 | 8 | 10 |
| False request candidates | 1 | 1 |
| Active time limits detected out of 20 | 13 | 16 |
| False time-limit candidates | 2 | 2 |

The paired timing run used two warm-up pairs followed by eleven measured pairs in alternating order on Windows with Node 24.22.1. Ordered projected fields and the remaining budget matched. The revision's `node scripts/benchmark.mjs` includes a standalone session measurement. Timings depend on load. Neither measurement includes Bridge, host transport or inference. The traversal count is the stable regression check.

The [40 synthetic cases](test/support/triage-cases.json) were prepared separately after the classifier was frozen. Twenty are English and twenty Spanish. Each row contains language, a binary request label, a binary deadline label and text. Deadlines can concern obligations owed by third parties. The [triage test](test/triage.test.mjs) exercises eight five-message sessions with simulated owner selection. All 108 revised excerpts matched their UTF-16 offsets. The test is now a regression set. New accuracy claims require a fresh sample.

Two additional blinded agent evaluations classified the same cases from selected text or from highlights with fallible candidate hints. Each matched all 40 pairs of labels in one run. The cases were short, the labels synthetic and the agents from the same model family. These results cannot establish accuracy for long threads, real mail or other hosts. Keep hints advisory. Check the original text, action owner, changed deadlines and missing Sent coverage. No separate agent framework is required for this exercise.

A Codex agent drove the server through direct stdio and verified the synthetic counts, paged subjects, read limits and recovery from invalid dates. This exercises the tool contract. The installed Codex app-server was also tested separately below. Live mailbox behavior remains unverified.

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
| H01–H02 · hosts | [MCP SDK check](scripts/sdk-check.mjs) with SDK 1.29.0 and three independent stdio clients. The lab denies foreign handles and model approval attempts. A Windows Codex app-server check exercised the native host API in an isolated writable home. This does not test a signed-in model turn, the default profile, ChatGPT Desktop, or access through other tools. |

## Host setup and transport checks

The earlier [agent evaluation revision](https://github.com/rcesaret/proton-mail-bridge-client/tree/b0fae1b70fe360347c4c8edf2cf9ba24be808036/packages/bridge-reader) passed 164 cases. [Project setup tests](test/setup-project.test.mjs) check paths with spaces, matching configurations for both hosts, invalid destinations and refusal to overwrite. A CLI OAuth failure on a separately installed Claude binary is inconclusive for the Code tab in Claude Desktop. Test Desktop through its own local session. A generated file alone does not establish that a client loaded it.

[Failure tests](test/codex-check.test.mjs) check rejection of relative executables and cleanup after launch failure without printing the missing path. The [repeatable host diagnostic](scripts/codex-check.mjs) passed with an isolated Windows Codex 0.156.1 app-server. Two additional fresh app-server processes opened the same generated project in a disposable writable Codex home. Each reported the connected reader at 0.2.0 with exactly three metadata tools. Each returned six distinct handles over three pages, four unread, two agenda subjects, zero body reads available and unknown upstream sync. Both rejected an impossible calendar date with the remaining metadata budget unchanged. Only this temporary home trusted the project for the diagnostic. These runs exercise the host tool path without model inference. In a separate check, two independent MCP SDK clients used the exact generated Claude launch command and arguments in the project directory. Both returned the expected metadata, rejected the unavailable body tool and issued different session handles. The interactive and headless checks below exercised the Desktop-managed runtime separately.

[Read-only connection tests](test/bridge-connection.test.mjs) add 44 cases using disposable certificates, fake credentials and a loopback fixture. They exercise TLS and STARTTLS, refusal before credential retrieval, read-only mailbox selection, bounded and zero-width UID checks, response validation, rechecks and logout. The adapter rejects unsupported protocol forms, including many legitimate mailbox names. A complete UID range says nothing about how far a Bridge has synchronized. No live baseline, mail body, message flag change, SMTP submission or certificate enrollment is part of this check.

[Three monitor integration cases](test/bridge-monitor.test.mjs) connect a fixture-only collector to the checkpoint code. They cover restart at the 250-position boundary, frozen coverage, replay and acknowledgment, a zero-width interval, conflicting observations and a deferred initial baseline. Synchronization readiness is an independent simulated input. A real collector needs separate evidence that the initial import has ended, because historical mail can receive new UIDs.

### Owner-authorized agent count checks

The [Windows storage test](test/owner-store.test.mjs) uses disposable login fields and an isolated test directory. It covers round-trip protection, changed pin, incorrect phrase, damaged records, refusal to overwrite and owner permissions. The [session tests](test/inbox-owner.test.mjs) connect a disposable IMAP fixture through the owner to the client. They verify independent reads, grant expiry, cancellation, quota, bad tokens, concurrent launch refusal, cleanup and selection of INBOX only. The [MCP client tests](test/live-counts.test.mjs) verify closed-session behavior, protocol limits, freshness, error redaction and the one-tool contract. [Project tests](test/setup-counts-project.test.mjs) exercise clean discovery and refusal of extra tools and invalid observations.

An additional Windows Codex app-server rehearsal used a disposable profile. Two fresh invocations returned different expected synthetic totals. The third invocation after locking failed without a count. This verifies the native transport and fresh observations without inference. Real host tests require the operator's private login. Do not publish real results, session files, timestamps identifying user activity or host transcripts here.

### Optional Windows owner check

[28 aggregate cases](test/counts.test.mjs) exercise STATUS, EXAMINE, UNSELECT and a second STATUS. They reject scope drift, invalid counts, changed UID generation or ceiling, unstable totals, missing authenticated capabilities, unhandled server responses and incomplete logout. The [Gluon capability test](https://github.com/ProtonMail/gluon/blob/7e800978ab4a9942829eb6116e33ea0278c03e91/tests/capability_test.go) shows why the worker checks UNSELECT after login. The [STATUS handler](https://github.com/ProtonMail/gluon/blob/7e800978ab4a9942829eb6116e33ea0278c03e91/internal/session/handle_status.go) returns an unread count. The [EXAMINE handler](https://github.com/ProtonMail/gluon/blob/7e800978ab4a9942829eb6116e33ea0278c03e91/internal/session/handle_examine.go) uses UNSEEN for a sequence number.

[Owner tests](test/owner-counts.test.mjs) verify the worker and adapter hashes, positive and negative disposable TLS paths, the exact command sequence, minimal output and cancellation. A [Windows-only test](test/support/owner-guard.ps1) uses simulated socket and process records to check owner, signer, image and changes during verification. The other tests run on both platforms. The tests supply no evidence of live account access, accepted credentials, real-mail accuracy or isolation from software already running as the owner. An actual run needs an interactive Windows console and a comparison with Proton Mail. No user observations or private material belong in this repository.

### Claude host evidence and budget accounting

Three local sessions ran in Claude Desktop Code on Windows using the project configuration. All three returned six distinct metadata entries, four unread and two agenda subjects over three pages. The first session used built-in tool discovery to load the sample server. The revised operator prompt explicitly permits this narrow discovery step. The second session rejected an impossible date without spending records and counted one unread agenda entry. A separate final status request established the remaining balance. The old response fields did not distinguish new charges from cached reads clearly enough to attribute the cost per call.

The revised [reader session](src/session.mjs) reports both an invocation debit and the current balance. In the third session the actual tool results gave the following sequence.

| Reader call | Records charged | Records remaining |
|---|---:|---:|
| Opening status | 0 | 500 |
| Count all | 6 | 494 |
| First list page | 6 | 488 |
| Second list page | 0 | 488 |
| Third list page | 0 | 488 |
| Count unread agenda matches | 6 | 482 |
| Closing status | 0 | 482 |

The model correctly reconciled the 18 inspections and reported no body access and unknown upstream sync. Its prose said six calls even though its table and the recorded results showed seven. Only the two status calls provided the full profile and capability flags. Score the underlying results separately from the narrative. No separate agent framework was needed. [Regression tests](test/resume.test.mjs) cover interleaved queries, repeated cached coverage and bounded continuation scans.

The [optional headless diagnostic](scripts/claude-check.mjs) passed with the Desktop-managed Claude Code 2.1.345 executable and Claude Agent SDK 0.2.96. It checked the identity and three metadata tools through a supplied configuration with a disposable profile. It did not test automatic project approval, account sign-in, tool execution or inference. A standalone launch of that same executable reported no signed-in CLI account and a pending project approval, despite successful Desktop sessions. Keep this distinction when interpreting results. The [negative cases](test/claude-check.test.mjs) run without Claude or its SDK installed.

The Desktop host retained synthetic tool inputs and outputs in its session history. No prompt history, raw results, account identifiers, credentials or local installation paths from that run are included here. Before any real mail use, evaluate host retention, installed hooks and what could reach the model.

### Bridge 3.27.2 source compatibility

[Proton Bridge 3.27.2](https://github.com/ProtonMail/proton-bridge/blob/v3.27.2/go.mod) pins Gluon at `7e800978ab4a`. Its [certificate generator](https://github.com/ProtonMail/proton-bridge/blob/v3.27.2/internal/certs/tls.go) includes the loopback IP. The fixture exercises the [EXAMINE response layout](https://github.com/ProtonMail/gluon/blob/7e800978ab4a9942829eb6116e33ea0278c03e91/internal/session/handle_examine.go) and the [SEARCH warning](https://github.com/ProtonMail/gluon/blob/7e800978ab4a9942829eb6116e33ea0278c03e91/internal/session/handle_search.go) described in [RFC 5530](https://www.rfc-editor.org/rfc/rfc5530.html#section-3). A successful tagged search with `EXPUNGEISSUED` previously passed the parser. The inspector now rejects any unhandled bracketed SEARCH response code. An uncertain inventory cannot advance the checkpoint.

The test collector now plans a bounded interval on the authenticated connection. A normal poll uses one login and two EXAMINE operations, down from two logins and three EXAMINE operations. It skips SEARCH for zero-width ranges and empty folders, even when old UIDs have gaps. This reduces protocol work in the fixture. The [Gluon search implementation](https://github.com/ProtonMail/gluon/blob/7e800978ab4a9942829eb6116e33ea0278c03e91/internal/state/mailbox_search.go) still visits the folder snapshot for a UID search. A cap of 250 limits the returned range and does not limit the server to examining 250 messages. Measure real polling and initial import costs before scheduling a large folder. These checks use upstream source and synthetic traffic. They establish no trust in an installed certificate and no live throughput figure.

## Original component benchmark and limits

[Benchmark](scripts/benchmark.mjs) uses five warm-up batches followed by 21 measured batches of eight operations each. Order rotates. Values below are one run on synthetic in-memory records. Bytes are summed UTF-8 JSON fields, excluding array punctuation. They do not measure network payload, peak memory, IMAP speed or total time in an AI client.

| Records | Count fields | List fields | Filtered scan | Repopulate from listed headers | Repeated lookup |
|---:|---:|---:|---:|---:|---:|
| 25 | 1,491 B | 3,067 B | 0.081 ms | 0.039 ms | 0.006 ms |
| 250 | 15,142 B | 31,134 B | 1.177 ms | 0.576 ms | 0.049 ms |

At 250 records the reduced count projection used about 51% fewer bytes. A repeated lookup uses only the approved headers already listed. It excludes both the initial listing and population cost. For this workload the in-memory collection is sufficient to explore repeated queries. Its scans are linear. The fixture enumerates selected UIDs before projecting requested fields. Session history also validates scope membership, which the component timing excludes. An actual transport should read finite intervals against an independently captured UID upper bound and measure total bytes, runtime, cancellation and reconnect behavior.

## Readiness decisions

1. Preserve the smallest profile, current limits, one-use text grants, count-only notifications and owner-controlled approvals. The root application’s settings do not configure this package.
2. Validate the actual IMAP adapter and hosting environment on disposable data. Keep live access disabled if identity, certificate, coverage, secret isolation or policy enforcement remains uncertain.
3. Only after separate authorization, compare a selected folder with Proton and verify unread state. Deliberately approve individual text disclosure. Keep server credentials outside the model, command history, client JSON and synchronized directories.
4. Test monitoring and retained state with an explicit retention policy. Keep filters manual. Approve organization, new drafts and sending separately. Any uncertain real delivery would need reconciliation before another attempt.

The synthetic server has no live mailbox connection. The separate owner check uses one IMAP login. Agent sessions use a temporary local count service, with a validation login and a new read-only login per accepted call. Neither mode provides SMTP configuration, a public listener or an unattended daemon.
