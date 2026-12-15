// Synthetic reader only. No resources, prompts, tasks, callbacks or outbound requests.
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_LINE = 64 * 1024;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, keys) => Object.keys(value).every(k => keys.includes(k));
const validId = id => Number.isSafeInteger(id) ||
  (typeof id === "string" && /^[\x21-\x7e]{1,128}$/.test(id));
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
        serverInfo: { name: "bridge-reader", version: "0.1.0" },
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
    return ok({ isError: true, content: [{ type: "text", text: "Tool call failed." }] });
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
