// Pure analysis accepts already-authorized data. It never fetches more mail.
const MAX_ROWS = 5000;
const MAX_INDEX_ROWS = 1000;
const MAX_TTL_MS = 15 * 60 * 1000;
const MAX_TEXT = 32_768;
const MAX_QUOTE = 240;
// Share search semantics with the direct projection. Trim the query only.
export const foldSearch = value => value.normalize("NFC").toLowerCase();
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
  function localDay(instant) {
    const parts = Object.fromEntries(formatter.formatToParts(Date.parse(instant)).map(p => [p.type, p.value]));
    return [parts.year.padStart(4, "0"), parts.month, parts.day].join("-");
  }
  const unique = collect(rows, MAX_ROWS);
  const days = new Map();
  let unread = 0;
  let bytes = 0;
  for (const row of unique.values()) {
    increment(days, localDay(row.receivedAt), row.unread);
    if (row.unread) unread++;
    bytes += row.size;
    if (!Number.isSafeInteger(bytes)) throw new RangeError("Message size sum exceeds safe precision");
  }
  return { unique, days, unread, bytes, localDay };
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

/** Validate both half-open ranges before charging the session for a scan. */
export function validateWindow({ currentStart, days = 7 } = {}) {
  if (!validDay(currentStart) || !Number.isInteger(days) || days < 1 || days > 31) {
    throw new RangeError("Use a valid YYYY-MM-DD currentStart and 1 to 31 calendar days");
  }
  return { priorStart: shiftDay(currentStart, -days), endExclusive: shiftDay(currentStart, days) };
}

/** Compare only elapsed days in a selection certified by the caller. */
export function compareWindows(rows, {
  currentStart, days = 7, complete: scanComplete = false, zone = "America/Chicago", asOf = new Date().toISOString(),
} = {}) {
  const { priorStart, endExclusive } = validateWindow({ currentStart, days });
  if (!validDay(iso.exec(field(asOf, 40, true))?.[1]) || !Number.isFinite(Date.parse(asOf))) {
    throw new RangeError("Use an ISO observation time with an explicit UTC offset");
  }
  const { unique, days: counts, localDay } = calendar(rows, zone, scanComplete);
  const elapsed = localDay(asOf) >= endExclusive;
  const complete = scanComplete && elapsed;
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
  const prior = window(priorStart);
  const current = window(currentStart);
  const delta = current.total - prior.total;
  const trend = complete ? {
    delta, percentChange: prior.total ? Number((100 * delta / prior.total).toFixed(2)) : null,
  } : null;
  return {
    zone, days, complete, current, prior, trend,
    coverage: {
      asOf, scanComplete, elapsed,
      inputRows: rows.length, duplicateHandles: rows.length - unique.size,
      outsideWindows: unique.size - current.total - prior.total,
      caveats: [
        ...(!elapsed ? ["The comparison period has not ended at the observation time."] : []),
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
// Requests apply to the recipient. An informational cue or a promise by the
// sender cannot independently turn a date mention into an outstanding task.
const englishRequest = /\b(?:please(?! (?:note|be aware|be advised)\b)|kindly|(?:can|could|would|will) you|(?:i|we) (?:ask|request) (?:that )?you|(?:i|we) (?:need|require) (?:you to|your (?:approval|signature|response|confirmation|input))|action required|action item|you (?:must|need to|are required to)|rsvp)\b/u;
const spanishRequest = /\b(?:por favor(?!,? (?:ten|tenga|tengan) en cuenta\b)|favor de|puedes|puede usted|podrias?|podrian|necesito que|necesitamos que|(?:te|le|les) (?:pido|ruego|solicito)|debes|se solicita|accion requerida)\b|¿(?:me|nos) (?:(?:lo|la|los|las) )?(?:pasas|mandas|envias|confirmas|compartes|reenvias)\b/u;
const imperative = /^(?:[-*]\s*)?(?:follow[- ]up|send|review|confirm|submit|reply|complete|sign|return|schedule|pay|call|approve|upload|respond|envia|envie|enviame|envieme|revisa|revise|confirma|confirme|entrega|entregue|responde|responda|firma|firme|paga|pague|aprueba|apruebe|devuelve|completa)\b/u;
const deadline = /\b(?:due(?! to\b)|deadline|no later than|eod|cob|expires?|fecha limite|plazo|vence|vencimiento|a mas tardar)\b/u;
const preposition = /\b(?:antes del?|hasta|para el|before|by|until|para)\b/u;
const timing = /\b(?:today|tomorrow|tonight|noon|midnight|end of|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|hoy|manana|pasado manana|mediodia|medianoche|lunes|martes|miercoles|jueves|viernes|sabado|domingo|fin de|esta semana|proxima semana)\b/u;
const clock = /\b(?:\d{1,2}:\d\d|\d{1,2}\s*[ap]\.?m|(?:within|in|en|dentro de) (?:(?:the next|las? proximas?|los? proximos?) )?\d+ (?:hours?|days?|weeks?|horas?|dias?|semanas?))\b/u;
const datedReference = /\b(?:dated|published|written|sent|fechad[oa]|publicad[oa]|enviad[oa]|from (?:last )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|del (?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|\d{1,2} de))\b|['’]s (?:meeting|report|notes)\b/u;
const promise = /^(?:(?:i|we)(?:['’]ll| will| shall)|(?:yo |nosotros )?(?:enviare|enviaremos|hare|haremos|terminare|terminaremos|entregare|entregaremos|voy a|vamos a))\b/u;
const months = [
  ["january", "enero"], ["february", "febrero"], ["march", "marzo"], ["april", "abril"],
  ["may", "mayo"], ["june", "junio"], ["july", "julio"], ["august", "agosto"],
  ["september", "septiembre"], ["october", "octubre"], ["november", "noviembre"], ["december", "diciembre"],
];
const monthNumbers = new Map(months.flatMap((names, i) => names.map(name => [name, String(i + 1).padStart(2, "0")])));
function deadlineQualifier(line, request) {
  const strong = deadline.exec(line);
  const marker = strong ?? preposition.exec(line);
  if (!strong && ((!request && !marker) || promise.test(line))) return null;
  const tail = marker ? line.slice(marker.index + marker[0].length) : line;
  if (!strong && datedReference.test(tail)) return null;
  const english = /\b([a-z]{3,9}) (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b/u.exec(tail);
  const spanish = /\b(\d{1,2}) de ([a-z]{3,10}) (?:de |del )?(\d{4})\b/u.exec(tail);
  const date = /\b(\d{4}-\d\d-\d\d)\b/u.exec(tail)?.[1] ??
    (english && [english[3], monthNumbers.get(english[1]), english[2].padStart(2,"0")].join("-")) ??
    (spanish && [spanish[3], monthNumbers.get(spanish[2]), spanish[1].padStart(2,"0")].join("-"));
  if (validDay(date)) return "explicit";
  // Weak prepositions can introduce quantities, recipients or attribution.
  // A bare digit is insufficient evidence of time.
  const calendarHint = /\b\d{1,2}[-/]\d{1,2}\b/u.test(tail) ||
    monthNumbers.has(/\b([a-z]{3,10}) \d{1,2}\b/u.exec(tail)?.[1]) ||
    monthNumbers.has(/\b\d{1,2} de ([a-z]{3,10})\b/u.exec(tail)?.[1]);
  return strong || timing.test(tail) || clock.test(tail) || (marker && calendarHint) ? "ambiguous" : null;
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
  for (const match of sample.matchAll(/[^\r\n]+(?:\r\n?|\n)?|\r\n?|\n/gu)) {
    const line = match[0].trim();
    if (!line) {
      if (historyBlock === "prefixed") historyBlock = "gap";
      continue;
    }
    if (line.startsWith(">")) {
      if (historyBlock && historyBlock !== "opaque") historyBlock = "prefixed";
      context.quotedLines++;
      continue;
    }
    // Only a visibly prefixed quote followed by a blank line establishes a
    // plausible return to active text. Never guess the end of a forwarded block.
    if (historyBlock === "gap") historyBlock = false;
    if (historyBlock) {
      historyBlock = "opaque";
      context.quotedLines++;
      continue;
    }
    const heading = fold(line.slice(0, MAX_QUOTE));
    if (history.test(heading)) {
      historyBlock = /^(?:on |el )/u.test(heading) ? "attribution" : "opaque";
      context.quotedLines++;
      continue;
    }
    let offset = match.index + match[0].indexOf(line);
    let resolvedLine = false;
    for (const part of line.split(/(?<!\b[ap]\.m\.)(?<=[.!?;])(?=\s)/iu)) {
      const sentence = part.trim();
      const start = offset + part.indexOf(sentence);
      offset += part.length;
      if (!sentence) continue;
      let end = start + Math.min(sentence.length, MAX_QUOTE);
      if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
      if (end - start < sentence.length) truncated = true;
      const quote = text.slice(start, end);
      const item = { quote, start, end };
      if (highlights.length < 3) highlights.push(item);
      const normalized = fold(quote);
      if (resolved.test(normalized) || /\b(?:ignora|ignore|ignoren|descarta|descarte) (?:la|el|este|esta)\b/u.test(normalized)) {
        resolvedLine = true;
        continue;
      }
      const request = englishRequest.test(normalized) || spanishRequest.test(normalized) || imperative.test(normalized);
      const qualifier = deadlineQualifier(normalized, request);
      const candidate = qualifier ? { ...item, deadlineQualifier: qualifier } : item;
      for (const [matched, output] of [[request, actions], [qualifier, deadlines]]) {
        if (!matched) continue;
        if (output.length < 5) output.push(candidate);
        else truncated = true;
      }
    }
    if (resolvedLine) context.resolvedLines++;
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
      field(query, 256, true); // at most two UTF-16 code units per code point
      if (!query.isWellFormed() || [...query].length > 128) throw new TypeError("Invalid search field");
      const term = foldSearch(query.trim());
      const matches = [...records.values()].filter(row =>
        foldSearch(row.from).includes(term) || foldSearch(row.subject).includes(term));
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
