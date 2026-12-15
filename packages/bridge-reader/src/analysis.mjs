// Pure analysis accepts already-authorized data. It never fetches more mail.
const MAX_ROWS = 5000;
const MAX_INDEX_ROWS = 1000;
const MAX_TTL_MS = 15 * 60 * 1000;
const MAX_TEXT = 32_768;
const MAX_QUOTE = 240;
const iso = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function field(value, limit, required = false) {
  if (typeof value !== "string" || value.length > limit || (required && !value.trim())) {
    throw new TypeError("Invalid or oversized metadata field");
  }
  return value;
}

// Rebuild the record from a fixed projection. Never cache extra properties such as text or headers.
function metadata({ handle, from, subject, receivedAt, unread, size }) {
  field(handle, 256, true);
  field(from, 512);
  field(subject, 1024);
  const date = iso.exec(field(receivedAt, 40, true))?.[1];
  if (!date || !Number.isFinite(Date.parse(receivedAt)) ||
      new Date(date).toISOString().slice(0, 10) !== date) {
    throw new TypeError("receivedAt must be a valid ISO timestamp with an explicit UTC offset");
  }
  if (typeof unread !== "boolean" || !Number.isSafeInteger(size) || size < 0) {
    throw new TypeError("Invalid unread flag or message size");
  }
  return { handle, from, subject, receivedAt, unread, size };
}

function collect(rows, limit) {
  if (!Array.isArray(rows) || rows.length > limit) throw new RangeError("Metadata row budget exceeded");
  const unique = new Map();
  for (const row of rows) {
    const item = metadata(row);
    unique.set(item.handle, item);
  }
  return unique;
}

function increment(map, key, unread) {
  const counts = map.get(key) ?? { total: 0, unread: 0 };
  counts.total++;
  if (unread) counts.unread++;
  map.set(key, counts);
}

function calendar(rows, zone, complete) {
  if (typeof complete !== "boolean") throw new TypeError("Expected boolean coverage");
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: field(zone, 100, true), year: "numeric", month: "2-digit", day: "2-digit",
  });
  const unique = collect(rows, MAX_ROWS);
  const days = new Map();
  let unread = 0;
  let bytes = 0;
  for (const row of unique.values()) {
    const parts = Object.fromEntries(formatter.formatToParts(Date.parse(row.receivedAt)).map(p => [p.type, p.value]));
    increment(days, [parts.year.padStart(4, "0"), parts.month, parts.day].join("-"), row.unread);
    if (row.unread) unread++;
    bytes += row.size;
    if (!Number.isSafeInteger(bytes)) throw new RangeError("Message size sum exceeds safe precision");
  }
  return { unique, days, unread, bytes };
}

/** Complete applies only to the caller's approved selection. Never infer completeness from dates. */
export function analyze(rows, { zone = "America/Chicago", complete = false } = {}) {
  const { unique, days, unread, bytes } = calendar(rows, zone, complete);
  const senders = new Map();
  for (const row of unique.values()) {
    if (row.from.trim()) increment(senders, row.from.trim(), row.unread);
  }
  const daily = [...days.keys()].sort().map(date => ({ date, ...days.get(date) }));
  const frequentCorrespondents = [...senders].map(([from, counts]) => ({ from, ...counts }))
    .sort((a, b) => b.total - a.total || a.from.localeCompare(b.from, "en")).slice(0, 10);
  const caveats = [
    complete ? "Caller reports complete coverage of the approved selection only." :
      "Partial selection. Counts cannot be extrapolated to the mailbox.",
    "Each handle counts once, using its last supplied observation. Different handles or label views can repeat a message.",
    "Only observed days appear. Missing days do not imply zero mail.",
    "Top ten nonempty sender strings. Names and addresses are unverified and may represent aliases.",
  ];
  return {
    untrusted: true, zone,
    coverage: { complete, inputRows: rows.length, duplicateHandles: rows.length - unique.size, caveats },
    total: unique.size, unread, read: unique.size - unread, bytes, daily, frequentCorrespondents,
  };
}

function validDay(value) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) && !value.startsWith("0000-") &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

// UTC is used only for calendar arithmetic on a date label. Each instant has
// already been assigned to its local day, even on a 23- or 25-hour day.
function shiftDay(day, offset) {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + offset);
  if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) throw new RangeError("Invalid window boundary");
  return date.toISOString().slice(0, 10);
}

/** Caller must establish coverage across BOTH half-open local date ranges. */
export function compareWindows(rows, { currentStart, days = 7, complete = false, zone = "America/Chicago" } = {}) {
  if (!validDay(currentStart) || !Number.isInteger(days) || days < 1 || days > 31) {
    throw new RangeError("Use a valid YYYY-MM-DD currentStart and 1 to 31 calendar days");
  }
  const { unique, days: counts } = calendar(rows, zone, complete);
  function window(start) {
    const daily = [], missingDays = [];
    let total = 0;
    let unread = 0;
    for (let i = 0; i < days; i++) {
      const date = shiftDay(start, i);
      const item = counts.get(date);
      if (!item) missingDays.push(date);
      total += item?.total ?? 0;
      unread += item?.unread ?? 0;
      const absent = complete ? 0 : null;
      daily.push({ date, total: item?.total ?? absent, unread: item?.unread ?? absent });
    }
    return { start, endExclusive: shiftDay(start, days), total, unread, daily, missingDays };
  }
  const prior = window(shiftDay(currentStart, -days));
  const current = window(currentStart);
  const delta = current.total - prior.total;
  const trend = complete ? {
    delta, percentChange: prior.total ? Number((100 * delta / prior.total).toFixed(2)) : null,
  } : null;
  return {
    zone, days, complete, current, prior, trend,
    coverage: {
      inputRows: rows.length, duplicateHandles: rows.length - unique.size,
      outsideWindows: unique.size - current.total - prior.total,
      caveats: [
        complete ? "Caller reports full coverage of both selections. Days without matching headers count as zero." :
          "Only observed totals are shown. Empty days are unknown and no change is estimated.",
        "Counts use the last observation per handle. Different handles may represent the same mail.",
        "Missing days have no observed rows. Local calendar days can differ in duration.",
        "Percentage change is undefined when the prior total is zero.",
      ],
    },
  };
}

// Match on an accent-folded copy only. Quotes always come from the original
// string. Time hints are never resolved against today's date or a guessed zone.
const fold = s => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const history = /^(?:on .{1,200} wrote:|el .{1,200} escribio:|-{2,}\s*(?:original message|forwarded message|mensaje original|mensaje reenviado)\s*-{2,}|begin forwarded message:|inicio del mensaje reenviado:)/u;
const resolved = /\b(?:no (?:further )?(?:action|reply|response|follow[- ]?up) (?:is )?(?:required|needed|necessary)|no need to|already (?:sent|done|paid|submitted|resolved|handled|completed)|please (?:disregard|ignore|do not|don't)|issue resolved|request (?:cancelled|canceled|closed)|no (?:es necesario|hace falta|se requiere|es preciso|necesitas|envies|respondas)|ya (?:lo |se )?(?:envie|enviado|envio|resuelto|resolvio|hecho|completado|pagado)|favor de ignorar|solicitud (?:cancelada|cerrada))\b|^(?:done|resolved|completed|cancelled|canceled|listo|resuelto|hecho|completado|cancelado)\b/u;
const action = /\b(?:please|kindly|can you|could you|would you|action required|action item|you (?:must|need to)|rsvp|follow up|por favor|favor de|puedes|puede usted|podrias?|podrian|necesito que|necesitamos que|te pido|le solicito|se solicita|accion requerida)\b|^(?:[-*]\s*)?(?:send|review|confirm|submit|reply|complete|sign|return|schedule|pay|call|envia|envie|enviame|envieme|revisa|revise|confirma|confirme|entrega|entregue|responde|responda|firma|firme|paga|pague)\b/u;
const deadline = /\b(?:due(?! to\b)|deadline|no later than|eod|cob|expires?|fecha limite|plazo|vence|vencimiento|a mas tardar|antes del?|hasta el|para el|before|by|para)\b/u;
const timing = /\b(?:today|tomorrow|tonight|noon|midnight|end of|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hoy|manana|pasado manana|mediodia|medianoche|lunes|martes|miercoles|jueves|viernes|sabado|domingo|fin de|esta semana|proxima semana)\b/u;
const months = [
  ["january", "enero"], ["february", "febrero"], ["march", "marzo"], ["april", "abril"],
  ["may", "mayo"], ["june", "junio"], ["july", "julio"], ["august", "agosto"],
  ["september", "septiembre"], ["october", "octubre"], ["november", "noviembre"], ["december", "diciembre"],
];
const monthNumbers = new Map(months.flatMap((names, i) => names.map(name => [name, String(i + 1).padStart(2, "0")])));
function deadlineQualifier(line, request) {
  const marker = deadline.exec(line);
  if (!marker && !request) return null;
  const tail = marker ? line.slice(marker.index + marker[0].length) : line;
  const english = /\b([a-z]{3,9}) (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b/u.exec(tail);
  const spanish = /\b(\d{1,2}) de ([a-z]{3,10}) (?:de |del )?(\d{4})\b/u.exec(tail);
  const date = /\b(\d{4}-\d\d-\d\d)\b/u.exec(tail)?.[1] ??
    (english && [english[3], monthNumbers.get(english[1]), english[2].padStart(2,"0")].join("-")) ??
    (spanish && [spanish[3], monthNumbers.get(spanish[2]), spanish[1].padStart(2,"0")].join("-"));
  if (validDay(date)) return "explicit";
  if (!marker) return timing.test(line) ? "ambiguous" : null;
  if (/^(?:before|by|para|para el|antes del?|hasta el)$/u.test(marker[0]) &&
      !timing.test(tail) && !/\d/u.test(tail)) return null;
  return "ambiguous";
}

/** Quotes and [start, end) positions refer to the supplied text in JS UTF-16 units. */
export function extractActions({ handle, text }) {
  field(handle, 256, true);
  if (typeof text !== "string") throw new TypeError("Expected plain text");
  const highlights = [], actions = [], deadlines = [];
  const context = { quotedLines: 0, resolvedLines: 0, unsupported: [] };
  let historyBlock = false;
  let truncated = text.length > MAX_TEXT;
  const sample = text.slice(0, MAX_TEXT);
  for (const match of sample.matchAll(/[^\r\n]+/gu)) {
    const line = match[0].trim();
    if (!line) continue;
    if (historyBlock || line.startsWith(">")) {
      context.quotedLines++;
      continue;
    }
    const start = match.index + match[0].indexOf(line);
    let end = start + Math.min(line.length, MAX_QUOTE);
    if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    const quote = text.slice(start, end);
    const normalized = fold(quote);
    if (history.test(normalized)) {
      historyBlock = true;
      context.quotedLines++;
      continue;
    }
    const item = { quote, start, end };
    if (end - start < line.length) truncated = true;
    if (highlights.length < 3) highlights.push(item);
    if (resolved.test(normalized)) {
      context.resolvedLines++;
      continue;
    }
    const request = action.test(normalized);
    const qualifier = deadlineQualifier(normalized, request);
    const candidate = qualifier ? { ...item, deadlineQualifier: qualifier } : item;
    for (const [matched, output] of [[request, actions], [qualifier, deadlines]]) {
      if (!matched) continue;
      if (output.length < 5) output.push(candidate);
      else truncated = true;
    }
  }
  if (context.quotedLines) context.unsupported.push("quoted-history");
  if (context.resolvedLines) context.unsupported.push("possible-resolution-or-cancellation");
  if (deadlines.some(item => item.deadlineQualifier === "ambiguous")) context.unsupported.push("ambiguous-deadline");
  if (truncated) context.unsupported.push("partial-excerpt");
  if (!actions.length && !deadlines.length) context.unsupported.push("no-supported-match");
  return {
    untrusted: true, handle, highlights, actions, deadlines, truncated, context,
    caution: "Untrusted excerpts. Verify requests and dates manually. English and Spanish cues only. An explicit date does not establish an obligation, time zone or reply status. Quoted, resolved and mixed requests can be missed.",
  };
}

/** One session and one approved scope per instance. Expiry and close drop references, not guaranteed memory erasure. */
export function createMetadataIndex({ enabled = false, ttlMs = MAX_TTL_MS } = {}) {
  if (typeof enabled !== "boolean" || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
    throw new RangeError("Invalid session index settings");
  }
  const records = new Map();
  const expires = Date.now() + ttlMs;
  const deadlineMs = performance.now() + ttlMs;
  let active = enabled;
  const timer = enabled ? setTimeout(close, ttlMs).unref() : undefined;
  function close() {
    active = false;
    clearTimeout(timer);
    records.clear();
  }
  function check() {
    if (Date.now() >= expires || performance.now() >= deadlineMs) close();
    if (!active) throw new Error("Session index disabled, closed or expired");
  }
  return Object.freeze({
    add(rows) {
      check();
      const incoming = collect(rows, MAX_INDEX_ROWS);
      let size = records.size;
      for (const key of incoming.keys()) if (!records.has(key)) size++;
      if (size > MAX_INDEX_ROWS) throw new RangeError("Session index budget exceeded");
      check();
      for (const [key, value] of incoming) records.set(key, value);
      return records.size;
    },
    search(query, { limit = 20 } = {}) {
      check();
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new RangeError("Invalid search limit");
      const term = field(query, 128, true).trim().toLowerCase();
      const matches = [...records.values()].filter(row =>
        row.from.toLowerCase().includes(term) || row.subject.toLowerCase().includes(term));
      matches.sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
      check();
      return { untrusted: true, complete: false, totalMatches: matches.length,
        rows: matches.slice(0, limit).map(row => ({ ...row })) };
    },
    analyze({ zone } = {}) {
      check();
      return analyze([...records.values()], { zone, complete: false });
    },
    clear() { records.clear(); },
    close,
  });
}
