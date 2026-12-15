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
