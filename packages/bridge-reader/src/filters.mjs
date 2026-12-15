// Offline subset of https://proton.me/support/sieve-advanced-custom-filters
// ("Getting started" and "Allof"). No interpreter, network, or activation path.
const systemNames = /^(?:all mail|inbox|sent|drafts?|archive|starred|spam|junk|trash|snoozed|scheduled|outbox|folders|labels|deleted messages)$/i;

function singleAddress(value) {
  if (typeof value !== "string" || value.length > 254) return false;
  const [local, domain, extra] = value.split("@");
  if (!domain || extra !== undefined || local.length > 64 ||
      !/^[A-Za-z0-9_+%-]+(?:\.[A-Za-z0-9_+%-]+)*$/.test(local)) return false;
  const parts = domain.split(".");
  return parts.length > 1 && /^[a-zA-Z]{2,63}$/.test(parts.at(-1)) &&
    parts.every(part => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(part));
}

function quote(value) {
  // Sieve quoted strings escape only backslash and double quote (RFC 5228 §2.4.2).
  return '"' + value.replace(/["\\]/g, "\\$&") + '"';
}

function fold(value) {
  return value.replace(/[A-Z]/g, ch => ch.toLowerCase());
}

// A name alone cannot tell fileinto whether it refers to a label or a folder.
// Normalize only to detect collisions. The accepted label must match literally.
function checkDestination(label, catalog) {
  if (catalog === undefined) return false;
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog) ||
      Reflect.ownKeys(catalog).length !== 2 ||
      !Object.hasOwn(catalog, "labels") || !Object.hasOwn(catalog, "folders") ||
      !Array.isArray(catalog.labels) || !Array.isArray(catalog.folders)) {
    throw new TypeError("The destination catalog needs labels and folders arrays.");
  }
  const key = label.toUpperCase();
  function conflicts(name) {
    if (typeof name !== "string" || !name.trim() || /[\x00-\x1f\x7f]/.test(name)) {
      throw new TypeError("Invalid destination catalog entry.");
    }
    return name.normalize("NFKC").trim().toUpperCase() === key;
  }
  let found = false;
  for (const name of catalog.labels) {
    if (!conflicts(name)) continue;
    if (name !== label || found) throw new TypeError("Ambiguous label or different case in the catalog.");
    found = true;
  }
  for (const name of catalog.folders) {
    if (conflicts(name)) throw new TypeError("A folder conflicts with this label.");
  }
  if (!found) throw new TypeError("The exact label must exist in the supplied catalog.");
  return true;
}

/** Preview an exact From address AND literal subject fragment on synthetic rows.
 * Return opaque handles in input order. The From header is not proof of identity.
 * Supplying {labels, folders} requires one unambiguous existing label.
 */
export function proposeFilter(rule, rows, catalog = undefined) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(rule)) ||
      Reflect.ownKeys(rule).length !== 3 ||
      !["from", "subjectContains", "label"].every(k => Object.hasOwn(rule, k))) {
    throw new TypeError("Unsupported or missing rule clause. Only from, subjectContains and label are accepted, and all three are required.");
  }
  const { from, subjectContains, label } = rule;
  if (!singleAddress(from)) throw new TypeError("Expected one plain ASCII sender address.");
  if (typeof subjectContains !== "string" || !/^[ -~]{1,120}$/.test(subjectContains) ||
      subjectContains !== subjectContains.trim() || /[{};]/.test(subjectContains)) {
    throw new TypeError("Use a nonblank printable ASCII subject fragment up to 120 characters without braces or semicolons.");
  }
  if (typeof label !== "string" || label.length > 50 ||
      !/^[A-Za-z][A-Za-z0-9_-]*(?: [A-Za-z0-9_-]+)*$/.test(label) || systemNames.test(label)) {
    throw new TypeError("Use a simple custom label beginning with a letter, up to 50 characters.");
  }

  const destinationChecked = checkDestination(label, catalog);
  if (!Array.isArray(rows)) throw new TypeError("Expected an array of sample messages.");
  const matches = [];
  const nonMatches = [];
  const examples = [];
  const handles = new Set();
  const sender = fold(from);
  const needle = fold(subjectContains);
  for (const row of rows) {
    const { handle, from: address, subject } = row ?? {};
    if (typeof handle !== "string" || !/^[A-Za-z0-9._:~-]{1,256}$/.test(handle) ||
        handles.has(handle) || !singleAddress(address) || typeof subject !== "string" ||
        /[\x00-\x1f\x7f]/.test(subject)) {
      throw new TypeError("Each sample needs a unique handle, one sender address and a single-line subject.");
    }
    handles.add(handle);
    const senderMatches = fold(address) === sender;
    const subjectMatches = fold(subject).includes(needle);
    const matched = senderMatches && subjectMatches;
    examples.push({ handle, senderMatches, subjectMatches, matched });
    (matched ? matches : nonMatches).push(handle);
  }
  const warnings = [
    destinationChecked
      ? "Only the supplied catalog was checked. Recheck the label and folder names in Proton Mail."
      : "Confirm the target already exists as a label. A folder with that name could move mail.",
    "This sample checks only ASCII case-insensitive header matches. Spoofed senders and unrelated subjects can match.",
    "Review matches, spam handling and other filters before saving manually in Proton Mail.",
  ];
  if (!matches.length) warnings.push("No positive example in this selection.");
  if (!nonMatches.length) warnings.push("No counterexample in this selection.");

  return {
    sieve: [
      'require "fileinto";',
      'if allof(address :is "from" ' + quote(from) + ",",
      '         header :contains "subject" ' + quote(subjectContains) + ") {",
      "    fileinto " + quote(label) + ";",
      "}",
      "",
    ].join("\n"),
    matches,
    nonMatches,
    positives: matches.slice(),
    counterexamples: nonMatches.slice(),
    examples,
    destinationChecked,
    partial: true,
    coverage: { scope: "selected-samples", examined: examples.length, complete: false },
    unsupported: ["Sender authentication", "Spam classification", "Other filter interactions", "Server-side validation or activation"],
    summary: "Apply the label " + quote(label) + " when From equals " + quote(from) +
      " and the subject contains " + quote(subjectContains) + ".",
    activation: "manual-only",
    applied: false,
    warnings,
  };
}
