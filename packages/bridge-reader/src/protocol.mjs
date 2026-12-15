// Shared stdio dispatcher. No resources, prompts, tasks, callbacks or outbound requests.
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_LINE = 64 * 1024;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => Object.keys(value).every(k => keys.includes(k));
const validId = id => Number.isSafeInteger(id) ||
  (typeof id === "string" && id.isWellFormed());
const error = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
const malformed = () => error(null, -32600, "Invalid request");

// Cap BEFORE buffering. After an overflow, discard through LF so the suffix
// cannot be interpreted as a fresh request. Decode only complete byte frames.
async function* frames(input) {
  const buffer = Buffer.alloc(MAX_LINE);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let used = 0;
  let dropping = false;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      if (!dropping) {
        if (used + end - start > MAX_LINE) {
          dropping = true;
          yield { failure: malformed() };
        } else {
          used += bytes.copy(buffer, used, start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping) {
        let frame;
        try {
          frame = { request: JSON.parse(decoder.decode(buffer.subarray(0, used))) };
        } catch {
          frame = { failure: error(null, -32700, "Parse error") };
        }
        yield frame;
      }
      dropping = false;
      used = 0;
      start = newline + 1;
    }
  }
  if (used && !dropping) yield { failure: malformed() };
}

// Reflect only fixed guidance derived from the requested operation. Neither
// exception text nor distinctions between unknown, foreign and stale IDs escape.
function guidance(name, args) {
  if (name === "proton_inbox_counts")
    return "Inbox counts unavailable. This tool accepts no arguments and requires an active owner session. Do not report zero, retry, look for credentials or try another connection.";
  if (name === "proton_search" || name === "proton_folders" || name === "proton_settings")
    return "Read-only request failed. Do not infer an empty result or a setting. Check the arguments and local connection. Never retry automatically.";
  if (name === "proton_read" && Object.hasOwn(args, "readOnly") && args.readOnly === true)
    return "Protected read failed. Keep readOnly=true. Do not infer message content. Never retry automatically.";
  // A normal body read can set the Seen flag. Treat new operations conservatively.
  if (name.startsWith("proton_"))
    return "Mail unavailable. Check the arguments and local connection. A change may already have occurred. Verify before acting and never retry automatically.";
  if (name === "mail_read_text" || name === "mail_extract")
    return "Read unavailable. A current handle and one-use owner selection are required. Check mail_status. Never retry automatically.";
  if (args.cursor || args.continuation)
    return "Page unavailable. Use one fresh cursor or continuation alone in its original session and tool. Check the remaining budget.";
  if (args.currentStart || args.days)
    return "Comparison unavailable. Check the calendar date, 1 to 31 days and remaining budget. Omit since and before.";
  if (args.since || args.before)
    return "Scan unavailable. Check valid calendar dates, UTC ISO timestamps, an increasing interval and the remaining budget.";
  if (name === "mail_filter_preview")
    return "Preview unavailable. Check current handles, printable ASCII input and an existing label with no folder conflict.";
  if (name === "mail_history")
    return "History unavailable. Check the session index, query and current scope with mail_status.";
  if (name === "mail_list" || name === "mail_count" || name === "mail_analyze")
    return "Scan unavailable. Check tool parameters and mail_status. Do not infer zero results.";
  return "Tool call failed. Check permitted arguments and session availability.";
}

function dispatcher(session) {
  let state = "new";
  const tools = session.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  const names = new Set(tools.map(tool => tool.name));
  return async request => {
    if (!object(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" ||
        !only(request, ["jsonrpc", "method", "params", "id"])) return malformed();

    const { id, method, params = {} } = request;
    const validParams = object(params) && (!Object.hasOwn(params, "_meta") || object(params._meta));
    if (!Object.hasOwn(request, "id")) {
      if (method === "notifications/initialized" && state === "waiting" &&
          validParams && only(params, ["_meta"])) state = "ready";
      return; // Never execute a tool or reply to a notification.
    }
    if (!validId(id)) return malformed();
    const ok = result => ({ jsonrpc: "2.0", id, result });
    const invalid = () => error(id, -32602, "Invalid parameters");
    if (!validParams) return invalid();
    if (method === "ping") return only(params, ["_meta"]) ? ok({}) : invalid();
    if (method === "initialize") {
      if (state !== "new") return error(id, -32600, "Already initialized");
      const { protocolVersion, capabilities, clientInfo } = params;
      if (!only(params, ["protocolVersion", "capabilities", "clientInfo", "_meta"]) ||
          typeof protocolVersion !== "string" || !protocolVersion || !object(capabilities) ||
          !object(clientInfo) || typeof clientInfo.name !== "string" ||
          typeof clientInfo.version !== "string") return invalid();
      state = "waiting";
      return ok({
        protocolVersion: VERSIONS.includes(protocolVersion) ? protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "bridge-reader", version: "0.2.0" },
      });
    }
    if (state !== "ready") return error(id, -32002, "Not initialized");
    if (method === "tools/list") return only(params, ["_meta"]) ? ok({ tools }) : invalid();
    if (method !== "tools/call") return error(id, -32601, "Method not found");
    const { name, arguments: args = {} } = params;
    if (!only(params, ["name", "arguments", "_meta"]) || !names.has(name) || !object(args)) return invalid();
    try {
      // Snapshot the session's authorized projection once for both channels.
      const text = JSON.stringify(await session.call(name, args));
      const structuredContent = JSON.parse(text);
      if (object(structuredContent)) return ok({ content: [{ type: "text", text }], structuredContent });
    } catch {
      // Session exceptions may contain private data. Never forward their details.
    }
    return ok({ isError: true, content: [{ type: "text", text: guidance(name, args) }] });
  };
}

/** One session per byte stream. Process sequentially to preserve session budgets. */
export async function serve({ input = process.stdin, output = process.stdout, session }) {
  const dispatch = dispatcher(session);
  const stop = () => input.destroy();
  output.on("error", stop);
  try {
    for await (const { request, failure } of frames(input)) {
      const response = failure ?? await dispatch(request);
      if (!response) continue;
      const line = JSON.stringify(response) + "\n";
      await new Promise((resolve, reject) => output.write(line, err => err ? reject(err) : resolve()));
    }
  } catch {
    throw new Error("Reader transport closed.");
  } finally {
    output.off("error", stop);
  }
}
