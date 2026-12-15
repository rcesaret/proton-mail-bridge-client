import { createHash } from "node:crypto";
import { SCOPE } from "./mailbox.mjs";
import { foldSearch as fold } from "./analysis.mjs";

const MAX_UID = 0xffff_ffff;
const check = valid => { if (!valid) throw new TypeError("Invalid or unavailable scan"); };
const positive = (n, max) => Number.isInteger(n) && n > 0 && n <= max;

function epoch(value) {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value));
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(:\d\d)Z$/, "$1.000Z"));
  return ms;
}

// Permit a joiner inside a pictographic sequence, never arbitrary invisible
// formatting or direction changes. Preserve the original text for display.
const emojiJoiner = /(?<=\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)\u200D(?=\p{Extended_Pictographic})/gu;
function safeField(value, max) {
  return typeof value === "string" && value.length <= max &&
    !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(emojiJoiner, ""));
}

function term(value) {
  check(safeField(value, 256) && [...value].length <= 128 && value.trim());
  return fold(value.trim());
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
  const from = "from" in args ? term(args.from) : null;
  const subject = "subjectContains" in args ? term(args.subjectContains) : null;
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
  // Quarantine only unsupported display headers. Never suppress identity,
  // timestamp, state, transport or unexpected field access failures.
  if (mode !== "count" || filter.from) {
    fields.from = row.from;
    if (!safeField(fields.from, 512)) return null;
  }
  if (mode !== "count" || filter.subject) {
    fields.subject = row.subject;
    if (!safeField(fields.subject, 1024)) return null;
  }
  if (mode !== "count") {
    fields.size = row.size;
    check(Number.isSafeInteger(fields.size) && fields.size >= 0);
  }
  const hit = time >= filter.since && time < filter.before &&
    (filter.unread === undefined || filter.unread === unread) &&
    (!filter.from || fold(fields.from).includes(filter.from)) &&
    (!filter.subject || fold(fields.subject).includes(filter.subject));
  const match = hit ? (mode === "count" ? minimal : fields) : null;
  const bytes = Buffer.byteLength(JSON.stringify(fields));
  const retained = !match ? 0 : mode === "count" && (filter.from || filter.subject)
    ? Buffer.byteLength(JSON.stringify(minimal)) : bytes;
  return { match, bytes, retained };
}

/** Bounded scan of a synthetic snapshot. The fixture exposes its UID inventory
 * in memory. Only that inventory is indexed here, never bodies or headers.
 * Bytes represent UTF-8 JSON of requested fields, not IMAP traffic.
 */
export function scan(box, args = {}, {
  limit = 250, mode = "list", now = Date.now,
  maxIntervals = 32, maxElapsedMs = 1000, maxBytes = 262144,
  resume = null, onInspect = () => {},
} = {}) {
  check(["list", "analyze", "count"].includes(mode) && positive(limit, 250) &&
    positive(maxIntervals, 32) && positive(maxElapsedMs, 1000) && positive(maxBytes, 262144));
  const filter = query(args, mode);
  const { generation, revision } = box;
  check(typeof generation === "string" && /^[1-9]\d{0,9}$/.test(generation) &&
    Number(generation) <= MAX_UID && Number.isSafeInteger(revision) && revision >= 0);
  const sourceComplete = box.complete === true;
  const stable = () => check(box.up === true && box.generation === generation &&
    box.revision === revision && (box.complete === true) === sourceComplete);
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

  // A continuation carries no messages or addresses. Verify the captured UID
  // inventory as well as revision so even an unreported expunge fails closed.
  const signature = () => createHash("sha256").update(Uint32Array.from(inventory.keys())).digest("hex");
  const upper = high;
  if (resume && !limitReason) {
    check(resume.generation === generation && resume.revision === revision &&
      resume.upper === upper && resume.signature === signature() &&
      positive(resume.next, upper) && resume.sourceComplete === sourceComplete);
    high = resume.next;
  }
  let intervals = 0, examined = 0, bytesExamined = 0, bytesRetained = 0, omitted = 0;
  const matches = [];
  // Walk closed, non-overlapping intervals from the captured upper bound.
  // Empty intervals also spend the interval and time budgets.
  ranges: while (high > 0 && !limitReason) {
    if (examined === limit) { limitReason = "records"; break; }
    if (intervals === maxIntervals) { limitReason = "intervals"; break; }
    if (expired()) { limitReason = "time"; break; }
    const low = Math.max(1, high - (limit - examined) + 1);
    intervals++;
    for (; high >= low; --high) {
      const row = inventory.get(high);
      if (!row) continue;
      if (bytesExamined === maxBytes) { limitReason = "bytes"; break ranges; }
      if (expired()) { limitReason = "time"; break ranges; }
      // Spend the inspection before projection, including throws and misses.
      onInspect();
      examined++;
      const projected = project(row, high, filter, mode);
      if (!projected) { omitted++; continue; }
      const { match, bytes, retained } = projected;
      bytesExamined += bytes;
      // Leave the boundary row uncommitted. A resume may inspect it again
      // (and pay for it again), but never skips it or emits it twice.
      if (bytesExamined > maxBytes) { limitReason = "bytes"; break ranges; }
      if (expired()) { limitReason = "time"; break ranges; }
      bytesRetained += retained;
      if (match) matches.push(match);
    }
  }
  matches.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || b.uid - a.uid);
  if (expired() && !limitReason) limitReason = "time";
  stable();
  // Only issue resumable state after a full UID inventory and real progress.
  // The in-memory inventory can certify empty gaps even between distant UIDs.
  let next = null;
  if (limitReason && examined && high > 0 && high < (resume?.next ?? upper)) {
    let floor = 0;
    for (const uid of inventory.keys()) if (uid <= high && uid > floor) floor = uid;
    if (floor) next = { next: floor, upper, generation, revision, signature: signature(), sourceComplete };
    else if (limitReason === "intervals" || limitReason === "records") limitReason = null;
  }
  if (expired() && !limitReason) limitReason = "time";
  const rangeExhausted = !limitReason;
  if (!limitReason && !sourceComplete) limitReason = "source-incomplete";
  if (!limitReason && omitted) limitReason = "unsupported-header";
  stable();
  return {
    matches, next,
    coverage: {
      complete: !limitReason, rangeExhausted, upstreamSync: "unknown", limitReason,
      scope: SCOPE.folder, zone: "America/Chicago", asOf: new Date(at).toISOString(),
      since: args.since ?? null, before: args.before ?? null,
      examined, matchesObserved: matches.length, intervals, omitted, elapsedMs,
      bytesExamined, bytesRetained, bytesCharged: Math.min(bytesExamined, maxBytes),
    },
  };
}
