import { SCOPE } from "./mailbox.mjs";

const MAX_UID = 0xffff_ffff;
const check = valid => { if (!valid) throw new TypeError("Invalid or unavailable scan"); };
const positive = (n, max) => Number.isInteger(n) && n > 0 && n <= max;
const fold = value => value.normalize("NFC").toLowerCase();

function epoch(value) {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value));
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(:\d\d)Z$/, "$1.000Z"));
  return ms;
}

function field(value, max) {
  check(typeof value === "string" && value.length <= max && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value));
  return value;
}

function query(args, mode) {
  const keys = ["since", "before", "unread", "from", "subjectContains"];
  if (mode === "list") keys.push("limit"); // Page size is independent of scan limits.
  check(args && Object.getPrototypeOf(args) === Object.prototype &&
    Reflect.ownKeys(args).every(k => keys.includes(k) && args[k] !== undefined));
  if ("limit" in args) check(positive(args.limit, 25));
  if ("unread" in args) check(typeof args.unread === "boolean");
  const since = "since" in args ? epoch(args.since) : -Infinity;
  const before = "before" in args ? epoch(args.before) : Infinity;
  check(since < before);
  const from = "from" in args ? fold(field(args.from, 128)) : null;
  const subject = "subjectContains" in args ? fold(field(args.subjectContains, 128)) : null;
  check(from !== "" && subject !== "");
  return { since, before, from, subject, unread: args.unread };
}

// Project only the fields needed for this operation. In count mode, optional
// filter fields are temporary and never enter the array of matching records.
function project(row, uid, filter, mode) {
  const { receivedAt, unread } = row;
  const time = epoch(receivedAt);
  check(typeof unread === "boolean");
  const minimal = { uid, receivedAt, unread };
  const fields = { ...minimal };
  if (mode !== "count" || filter.from) fields.from = field(row.from, 512);
  if (mode !== "count" || filter.subject) fields.subject = field(row.subject, 1024);
  if (mode !== "count") {
    fields.size = row.size;
    check(Number.isSafeInteger(fields.size) && fields.size >= 0);
  }
  const hit = time >= filter.since && time < filter.before &&
    (filter.unread === undefined || filter.unread === unread) &&
    (!filter.from || fold(fields.from).includes(filter.from)) &&
    (!filter.subject || fold(fields.subject).includes(filter.subject));
  return {
    match: hit ? (mode === "count" ? minimal : fields) : null,
    bytes: Buffer.byteLength(JSON.stringify(fields)),
  };
}

/** Bounded scan of a synthetic snapshot. The fixture exposes its UID inventory
 * in memory. Only that inventory is indexed here, never bodies or headers.
 * Bytes represent UTF-8 JSON of requested fields, not IMAP traffic.
 */
export function scan(box, args = {}, {
  limit = 250, mode = "list", now = Date.now,
  maxIntervals = 32, maxElapsedMs = 1000, maxBytes = 262144,
} = {}) {
  check(["list", "analyze", "count"].includes(mode) && positive(limit, 250) &&
    positive(maxIntervals, 32) && positive(maxElapsedMs, 1000) && positive(maxBytes, 262144));
  const filter = query(args, mode);
  const { generation, revision } = box;
  check(typeof generation === "string" && /^[1-9]\d{0,9}$/.test(generation) &&
    Number(generation) <= MAX_UID && Number.isSafeInteger(revision) && revision >= 0);
  const stable = () => check(box.up === true && box.generation === generation && box.revision === revision);
  stable();
  const start = now();
  const monotonic = performance.now();
  let at = start;
  let elapsedMs = 0;
  const expired = () => {
    const time = now();
    stable();
    check(Number.isSafeInteger(time) && time >= at);
    at = time;
    elapsedMs = Math.floor(Math.max(time - start, performance.now() - monotonic));
    return elapsedMs >= maxElapsedMs;
  };

  box.trace.push("headers");
  const inventory = new Map();
  let high = 0;
  let limitReason = null;
  for (const row of box.selected()) {
    if (inventory.size % 128 === 0 && expired()) { limitReason = "time"; break; }
    check(row.account === SCOPE.account && row.folder === SCOPE.folder);
    const uid = row.uid;
    check(positive(uid, MAX_UID) && !inventory.has(uid));
    inventory.set(uid, row);
    high = Math.max(high, uid);
  }
  stable();

  let intervals = 0, examined = 0, bytesExamined = 0;
  const matches = [];
  // Walk closed, non-overlapping intervals from the captured upper bound.
  // Empty intervals also spend the interval and time budgets.
  ranges: while (high > 0 && !limitReason) {
    if (examined === limit) { limitReason = "records"; break; }
    if (intervals === maxIntervals) { limitReason = "intervals"; break; }
    if (expired()) { limitReason = "time"; break; }
    const low = Math.max(1, high - (limit - examined) + 1);
    intervals++;
    for (let uid = high; uid >= low; --uid) {
      const row = inventory.get(uid);
      if (!row) continue;
      if (bytesExamined === maxBytes) { limitReason = "bytes"; break ranges; }
      if (expired()) { limitReason = "time"; break ranges; }
      const { match, bytes } = project(row, uid, filter, mode);
      // Even a miss or a record that crosses a budget consumes one inspection.
      examined++;
      if (bytes > maxBytes - bytesExamined) {
        bytesExamined = maxBytes;
        limitReason = "bytes";
        break ranges;
      }
      bytesExamined += bytes;
      if (expired()) { limitReason = "time"; break ranges; }
      if (match) matches.push(match);
    }
    high = low - 1;
  }
  matches.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || b.uid - a.uid);
  if (expired() && !limitReason) limitReason = "time";
  stable();
  const rangeExhausted = !limitReason;
  if (!limitReason && box.complete !== true) limitReason = "source-incomplete";
  return {
    matches,
    coverage: {
      complete: !limitReason, rangeExhausted, upstreamSync: "unknown", limitReason,
      scope: SCOPE.folder, zone: "America/Chicago", asOf: new Date(at).toISOString(),
      since: args.since ?? null, before: args.before ?? null,
      examined, matchesObserved: matches.length, intervals, bytesExamined, elapsedMs,
    },
  };
}
