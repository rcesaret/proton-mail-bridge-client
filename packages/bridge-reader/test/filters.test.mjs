import assert from "node:assert/strict";
import test from "node:test";
import { proposeFilter } from "../src/filters.mjs";

const rule = Object.freeze({ from: "lab+news@example.org", subjectContains: "report", label: "Lab Updates" });
const sample = Object.freeze({ handle: "msg-1", from: "Lab+News@EXAMPLE.ORG", subject: "Re: REPORT 4" });

test("renders one manual label proposal and evaluates both conditions without echoing messages", () => {
  const result = proposeFilter(rule, Object.freeze([
    sample,
    { ...sample, handle: "msg-2", from: "other@example.org" },
    { ...sample, handle: "msg-3", subject: "meeting" },
    { ...sample, handle: "msg-4", from: "lab+news@example.org.example" },
    { ...sample, handle: "msg-5", subject: "Unrelated reporting" },
  ]));
  assert.deepEqual(result.matches, ["msg-1", "msg-5"]); // literal substring, even a possible false positive
  assert.deepEqual(result.nonMatches, ["msg-2", "msg-3", "msg-4"]);
  assert.equal(result.sieve, 'require "fileinto";\n' +
    'if allof(address :is "from" "lab+news@example.org",\n' +
    '         header :contains "subject" "report") {\n' +
    '    fileinto "Lab Updates";\n}\n');
  assert.equal(result.activation, "manual-only");
  assert.equal(result.applied, false);
  assert.match(result.warnings.join(" "), /folder/);
  assert.doesNotMatch(JSON.stringify(result), /REPORT 4|Unrelated reporting|other@example/);
});

test("escapes quote and backslash, treating wildcard characters as literal text", () => {
  const subjectContains = 'Q? "A" \\*';
  const result = proposeFilter({ ...rule, subjectContains }, [
    { ...sample, subject: subjectContains },
    { ...sample, handle: "msg-2", subject: 'QA "A" \\match' },
  ]);
  assert.ok(result.sieve.includes('header :contains "subject" "Q? \\"A\\" \\\\*"'));
  assert.deepEqual(result.matches, ["msg-1"]);
  assert.deepEqual(result.nonMatches, ["msg-2"]);
  assert.deepEqual(proposeFilter(rule, []).matches, []);
});

test("rejects raw actions, broad or invalid conditions and injected script text", () => {
  for (const invalid of [
    null, {}, { label: "Lab" }, { ...rule, action: "discard" }, { ...rule, apply: true },
    ...["", "a.@test.org", "user@test..org", "a@b.org,c@d.org", 'a@b.org"; discard;', "a@b.org\n"]
      .map(from => ({ ...rule, from })),
    ...[null, "", "  ", "a".repeat(121), 'a"); discard; #', "a\nb", "a\rb", "a\x00", "a\u202e", "${name}"]
      .map(subjectContains => ({ ...rule, subjectContains })),
    ...[32, "", "trash", "SPAM", "Inbox", "All Mail", "123", "../Lab", "Labels/Lab", "a".repeat(51), 'Lab"; stop;', "Lab\n"]
      .map(label => ({ ...rule, label })),
  ]) assert.throws(() => proposeFilter(invalid, []), TypeError);
});

test("rejects ambiguous sample rows and duplicate handles without exposing data", () => {
  for (const rows of [null, {}, [null], [sample, sample], [{ ...sample, handle: "" }],
    [{ ...sample, from: "Name <lab@example.org>" }], [{ ...sample, subject: null }],
    [{ ...sample, subject: "Private\nSubject" }]]) {
    assert.throws(() => proposeFilter(rule, rows), error =>
      error instanceof TypeError && !/Private|example\.org/.test(error.message));
  }
});

const catalog = Object.freeze({
  labels: Object.freeze(["Review", "Followup", "Lab Updates"]),
  folders: Object.freeze(["Archive", "Inbox", "Review"]),
});

test("shows positive and negative examples with condition-level evidence and sample limits", () => {
  const rows = [
    sample,
    { ...sample, handle: "msg-2", from: "elsewhere@example.org" },
    { ...sample, handle: "msg-3", subject: "Another topic" },
  ];
  const preview = proposeFilter(rule, rows, catalog);
  assert.equal(preview.destinationChecked, true);
  assert.deepEqual(preview.positives, ["msg-1"]);
  assert.deepEqual(preview.counterexamples, ["msg-2", "msg-3"]);
  assert.deepEqual(preview.examples, [
    { handle: "msg-1", senderMatches: true, subjectMatches: true, matched: true },
    { handle: "msg-2", senderMatches: false, subjectMatches: true, matched: false },
    { handle: "msg-3", senderMatches: true, subjectMatches: false, matched: false },
  ]);
  assert.equal(preview.partial, true);
  assert.deepEqual(preview.coverage, { scope: "selected-samples", examined: 3, complete: false });
  assert.ok(preview.unsupported.includes("Sender authentication"));
  assert.equal(preview.applied, false);
  assert.equal(preview.sieve, proposeFilter(rule, rows).sieve);
  assert.doesNotMatch(JSON.stringify(preview), /Another topic|elsewhere@example/);
});

test("missing samples or catalog cannot be mistaken for verified coverage", () => {
  const result = proposeFilter(rule, []);
  assert.equal(result.destinationChecked, false);
  assert.equal(result.coverage.examined, 0);
  assert.match(result.warnings.join(" "), /No positive example/);
  assert.match(result.warnings.join(" "), /No counterexample/);
  assert.equal(proposeFilter({ ...rule, label: "Followup" }, [sample], catalog).destinationChecked, true);
});

test("requires an exact unique label and rejects ambiguous destinations", () => {
  assert.throws(() => proposeFilter({ ...rule, label: "Missing" }, [sample], catalog), /must exist/);
  assert.throws(() => proposeFilter({ ...rule, label: "Review" }, [sample], catalog), /folder conflicts/);
  assert.throws(() => proposeFilter({ ...rule, label: "followup" }, [sample], catalog), /different case/);
  for (const collision of ["Lab Updates", "lab updates", "LAB UPDATES", " Lab Updates ", "\uFF2Cab Updates"]) {
    assert.throws(() => proposeFilter(rule, [sample], { labels: [...catalog.labels, collision], folders: [] }), /Ambiguous/);
    assert.throws(() => proposeFilter(rule, [sample], { labels: catalog.labels, folders: [collision] }), /folder conflicts/);
  }
});

test("invalid catalogs and unsupported clauses refuse the full proposal", () => {
  for (const invalid of [null, {}, [], { labels: ["Lab Updates"] }, { ...catalog, folders: "Inbox" },
    { ...catalog, folders: [null] }, { ...catalog, labels: ["Lab Updates", ""] }, { ...catalog, folders: Array(2) }]) {
    assert.throws(() => proposeFilter(rule, [sample], invalid), /catalog/);
  }
  for (const extra of [{ subjectRegex: ".*" }, { except: "spam" }, { action: "forward" },
    { [Symbol("discard")]: true }]) {
    assert.throws(() => proposeFilter({ ...rule, ...extra }, [sample], catalog), /Unsupported/);
  }
  const inherited = Object.assign(Object.create({ delete: true }), rule);
  assert.throws(() => proposeFilter(inherited, [sample], catalog), /Unsupported/);
});
