import assert from "node:assert/strict";
import test from "node:test";
import { fixture, message } from "../src/mailbox.mjs";
import { scan } from "../src/scan.mjs";

function forbid(row, ...fields) {
  for (const key of fields) Object.defineProperty(row, key, {
    get() { assert.fail("Unexpected access to " + key); },
  });
  return row;
}

test("count reads only requested filter columns and returns no header values or raw query", () => {
  for (const query of [{}, { unread: false }, { from: "PRIVATE" }, { subjectContains: "ME\u0301XICO" }]) {
    const row = message(77777777, { from: "private@example.org", subject: "México", unread: false });
    forbid(row, "text", "size", "headers", "labels");
    if (!query.from) forbid(row, "from");
    if (!query.subjectContains) forbid(row, "subject");
    const { matches, coverage } = scan(fixture([row]), query, { mode: "count" });
    assert.deepEqual(matches, [{ uid: row.uid, receivedAt: row.receivedAt, unread: false }]);
    assert.equal(coverage.matchesObserved, 1);
    assert.doesNotMatch(JSON.stringify(coverage), /77777777|uid|PRIVATE|méxico|ME\u0301XICO|@|subject|unread/i);
  }
});

test("list and analyze project the same sorted headers, with half-open millisecond boundaries", () => {
  const since = "2024-02-29T00:00:00.123Z";
  const before = "2024-03-01T00:00:00Z";
  const box = fixture([
    message(88, { receivedAt: since }), message(89, { receivedAt: since }),
    message(90, { receivedAt: "2024-02-29T00:00:00.122Z" }),
    message(91, { receivedAt: before }), message(92, { receivedAt: since, unread: false }),
    message(1, { receivedAt: "2024-02-29T22:00:00Z" }),
    message(1, { account: "other" }), message(1, { folder: "review" }),
  ]);
  for (const row of box.rows) forbid(row, "text", "headers", "attachment", "labels");
  for (const mode of ["list", "analyze", "count"]) {
    const { matches, coverage } = scan(box, { since, before, unread: true }, { mode, now: () => 0 });
    assert.deepEqual(matches.map(row => row.uid), [1, 89, 88]);
    if (mode !== "count") {
      assert.deepEqual(Object.keys(matches[0]).sort(), ["from", "receivedAt", "size", "subject", "uid", "unread"]);
    }
    assert.deepEqual([coverage.scope, coverage.asOf, coverage.since, coverage.before, coverage.zone],
      ["Review", "1970-01-01T00:00:00.000Z", since, before, "America/Chicago"]);
    assert.deepEqual([coverage.complete, coverage.limitReason, coverage.examined, coverage.matchesObserved],
      [true, null, 6, 3]);
    assert.equal(coverage.upstreamSync, "unknown");
  }
  assert.deepEqual(box.trace, ["headers", "headers", "headers"]);
});

test("record cap applies to misses and does not inspect older headers or depend on page size", () => {
  const rows = Array.from({ length: 251 }, (_, i) => message(i + 1));
  forbid(rows[0], "from", "subject", "size", "receivedAt", "unread");
  const box = fixture(rows);
  for (const args of [{ limit: 1 }, { subjectContains: "absent" }]) {
    const { matches, coverage } = scan(box, args, { limit: 250 });
    assert.equal(coverage.complete, false);
    assert.equal(coverage.limitReason, "records");
    assert.equal(coverage.examined, 250);
    assert.equal(matches.length, args.limit ? 250 : 0);
    assert.equal(coverage.matchesObserved, matches.length);
    if (matches.length) assert.deepEqual([matches[0].uid, matches.at(-1).uid], [251, 2]);
  }
  assert.equal(scan(fixture(rows.slice(1).map((_, i) => message(i + 1)))).coverage.complete, true);
});

test("finite descending intervals include endpoints once and bound sparse scans", () => {
  const largest = 0xffff_ffff;
  const box = fixture([message(largest), message(largest - 3), message(largest - 4), message(largest - 5),
    forbid(message(largest - 6), "receivedAt"), forbid(message(1), "receivedAt")]);
  const { matches, coverage } = scan(box, {}, { limit: 4, maxIntervals: 2 });
  assert.deepEqual(matches.map(r => r.uid), [largest, largest - 3, largest - 4, largest - 5]);
  assert.equal(coverage.intervals, 2);
  assert.equal(coverage.complete, false);
  const sparse = scan(fixture([message(largest), forbid(message(1), "receivedAt")]), {});
  assert.equal(sparse.coverage.limitReason, "intervals");
  assert.equal(sparse.coverage.intervals, 32);
  assert.equal(sparse.coverage.examined, 1);
  assert.equal(sparse.coverage.rangeExhausted, false);
});

test("empty, incomplete, and disconnected sources cannot be mistaken for each other", () => {
  const box = fixture([]);
  const { coverage } = scan(box);
  assert.deepEqual([coverage.complete, coverage.examined, coverage.intervals], [true, 0, 0]);
  for (const signal of [false, undefined, "true"]) {
    box.complete = signal;
    const result = scan(box).coverage;
    assert.deepEqual([result.complete, result.limitReason], [false, "source-incomplete"]);
  }
  box.up = false;
  assert.throws(() => scan(box));
});

test("time and byte limits are independent of hits and cannot skip an expensive row", () => {
  const row = message(2, { subject: "ñ".repeat(200) });
  const box = fixture([row, forbid(message(1), "receivedAt")]);
  const capped = scan(box, { subjectContains: "absent" }, { maxBytes: 128 }).coverage;
  assert.deepEqual([capped.examined, capped.matchesObserved, capped.bytesCharged, capped.bytesRetained,
    capped.limitReason], [1, 0, 128, 0, "bytes"]);
  const full = scan(fixture([row])).matches[0];
  assert.equal(capped.bytesExamined, Buffer.byteLength(JSON.stringify(full)));
  assert.ok(capped.bytesExamined > capped.bytesCharged);
  const narrow = scan(fixture([row]), {}, { mode: "count", maxBytes: 128 });
  assert.equal(narrow.coverage.complete, true);
  assert.ok(narrow.coverage.bytesExamined < 128);
  const exact = scan(box, {}, { mode: "count", maxBytes: narrow.coverage.bytesExamined });
  assert.deepEqual([exact.coverage.examined, exact.coverage.limitReason], [1, "bytes"]);
  let time = 0;
  const timed = scan(box, {}, { maxElapsedMs: 10, now: () => (time += 11) });
  assert.deepEqual([timed.coverage.limitReason, timed.coverage.complete, timed.matches], ["time", false, []]);
  assert.throws(() => scan(box, {}, { now: () => --time }));
});

test("rejects invalid timestamps, malformed state and identity ambiguity even for misses", () => {
  for (const invalid of ["2023-02-29T12:00:00Z", "2026-01-10T24:00:00Z", "2026-01-10",
    "2026-01-10T12:00:00.12Z", "2026-01-10T12:00:00+00:00", null, 0]) {
    assert.throws(() => scan(fixture(), { since: invalid }));
    assert.throws(() => scan(fixture([message(1, { receivedAt: invalid })]), { unread: false }, { mode: "count" }));
  }
  for (const fields of [{ unread: 1 }, { size: -1 }, { uid: 0 }, { uid: 2 ** 32 }, { uid: 1.5 }]) {
    assert.throws(() => scan(fixture([message(1, fields)]), { from: "absent" }));
  }
  assert.throws(() => scan(fixture([message(1), message(1)])));
  const box = fixture();
  box.selected = () => [message(1, { folder: "Hidden" })];
  assert.throws(() => scan(box));
  for (const field of ["generation", "revision", "up"]) {
    const changing = fixture([message(1)]);
    Object.defineProperty(changing.rows[0], "subject", {
      get() { changing[field] = field === "up" ? false : 12; return "subject"; },
    });
    assert.throws(() => scan(changing));
  }
});

test("display-only failures isolate one record without claiming complete results", () => {
  const family = "👨‍👩‍👧";
  const joined = "👩🏽‍🎓";
  const rows = [
    message(1, { subject: family }), message(2, { subject: joined }),
    message(3, { subject: "bad\nline" }), message(4, { subject: "a".repeat(1025) }),
    message(5, { from: "bad\u202e" }), message(6, { subject: "bad\u200djoiner" }),
  ];
  for (const mode of ["list", "analyze"]) {
    const {coverage, matches} = scan(fixture(rows), {}, {mode});
    assert.deepEqual(matches.map(m=>m.subject), [joined, family]);
    assert.deepEqual([coverage.complete, coverage.rangeExhausted, coverage.limitReason,
      coverage.examined, coverage.omitted], [false,true,"unsupported-header",6,4]);
    const miss = scan(fixture(rows), {from: "absent"}, {mode});
    assert.equal(miss.coverage.omitted, 4);
    assert.deepEqual(miss.matches, []);
  }
  const filtered = scan(fixture(rows), {subjectContains: " " + family + " "}, {mode:"count"});
  assert.deepEqual(filtered.matches.map(r => r.uid), [1]);
  assert.equal(filtered.coverage.omitted, 3);
  assert.equal(filtered.coverage.bytesRetained, Buffer.byteLength(JSON.stringify(filtered.matches[0])));
  const count = scan(fixture(rows), {}, {mode:"count"});
  assert.equal(count.coverage.complete, true);
  assert.equal(count.matches.length, 6);
  for (const q of ["\u200d", "\u202e", " ", "a\nb"]) assert.throws(()=>scan(fixture(rows), {subjectContains:q}));
});

test("invalid query parameters and over-budget options fail before scanning", () => {
  const box = fixture();
  const date = "2026-01-10T00:00:00Z";
  for (const args of [{ unread: 1 }, { from: "" }, { subjectContains: "a".repeat(129) }, { since: date, before: date },
    { folder: "other" }, { from: undefined }, { since: date, before: "2025-01-01T00:00:00Z" }]) {
    assert.throws(() => scan(box, args));
  }
  for (const options of [{ mode: "raw" }, { limit: 251 }, { limit: 0 }, { maxElapsedMs: Infinity },
    { maxBytes: -1 }, { maxIntervals: 33 }]) assert.throws(() => scan(box, {}, options));
  assert.deepEqual(box.trace, []);
});
