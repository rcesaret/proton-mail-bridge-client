import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { serve } from "../src/protocol.mjs";

const descriptor = { name: "sample", description: "Fixture.", inputSchema: { type: "object" } };
const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
const hello = (protocolVersion = "2025-11-25") => rpc(0, "initialize", {
  protocolVersion, capabilities: {}, clientInfo: { name: "fixture", version: "1" },
});
const ready = rpc(undefined, "notifications/initialized");
const invoke = (id, args = {}) => rpc(id, "tools/call", { name: "sample", arguments: args });
const line = message => Buffer.from(JSON.stringify(message) + "\n");

async function exchange(messages, call = () => ({})) {
  const chunks = messages.map(m => Buffer.isBuffer(m) ? m : line(m));
  let wire = "";
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _, done) { wire += chunk.toString(); setImmediate(done); },
  });
  const session = { tools: [{ ...descriptor, internal: "PRIVATE" }], call };
  await serve({ input: Readable.from(chunks), output, session });
  assert.doesNotMatch(wire, /PRIVATE/);
  if (!wire) return [];
  assert.ok(wire.endsWith("\n"));
  const responses = wire.slice(0, -1).split("\n").map(s => JSON.parse(s));
  assert.ok(responses.every(m => m.jsonrpc === "2.0" && "id" in m));
  return responses;
}

test("negotiates versions and publishes only the advertised tool descriptors", async () => {
  for (const version of ["2025-11-25", "2025-06-18", "unknown"]) {
    const [init, list, ping] = await exchange([hello(version), ready, rpc(1, "tools/list"), rpc("p", "ping")]);
    assert.equal(init.id, 0);
    assert.equal(init.result.protocolVersion, version === "unknown" ? "2025-11-25" : version);
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.deepEqual(list.result, { tools: [descriptor] });
    assert.deepEqual(ping, { jsonrpc: "2.0", id: "p", result: {} });
  }
});

test("requires both handshake stages, ignores notifications, rejects repeat initialization", async () => {
  const calls = [];
  const responses = await exchange([
    ready, rpc(1, "ping"), invoke(2), rpc(3, "initialize", {}), hello(), invoke(4),
    rpc(5, "notifications/initialized"), rpc(6, "tools/list"), ready, hello(), invoke(undefined),
    rpc(undefined, "notifications/cancelled", { requestId: 8 }), invoke(7),
  ], (...args) => { calls.push(args); return { ok: true }; });
  assert.deepEqual(responses.map(m => m.id), [1, 2, 3, 0, 4, 5, 6, 0, 7]);
  assert.deepEqual(responses.filter(m => m.error).map(m => m.id), [2, 3, 4, 5, 6, 0]);
  assert.deepEqual(calls, [["sample", {}]]);
});

test("decodes fragmented UTF-8, CRLF and coalesced requests in order with one projection", async () => {
  const message = invoke("first", { query: "México\nJosé" });
  message.params._meta = { progressToken: "PRIVATE" };
  const bytes = Buffer.concat([line(message), line(rpc(2, "tools/call", { name: "sample" }))]);
  const cut = bytes.indexOf(0xc3) + 1;
  const calls = [];
  const [, a, b] = await exchange([
    hello(), Buffer.from(JSON.stringify(ready) + "\r\n"), bytes.subarray(0, cut), bytes.subarray(cut),
  ], async (name, args) => {
    calls.push([name, args]);
    await new Promise(resolve => setImmediate(resolve));
    return { value: args.query ?? "empty", order: calls.length };
  });
  assert.deepEqual(calls, [["sample", { query: "México\nJosé" }], ["sample", {}]]);
  assert.deepEqual(a.result.structuredContent, { value: "México\nJosé", order: 1 });
  assert.deepEqual(b.result.structuredContent, { value: "empty", order: 2 });
  for (const { result } of [a, b]) {
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    assert.deepEqual(Object.keys(result).sort(), ["content", "structuredContent"]);
  }
});

test("rejects invalid envelopes and unadvertised calls without dispatch or echo", async () => {
  let calls = 0;
  const bad = [
    null, [invoke(1)], { ...invoke(1), jsonrpc: "1.0" }, { ...invoke(2), result: "PRIVATE" },
    ...[null, true, [], {}, 2.2, 2 ** 54, "\ud800"].map(id => invoke(id)),
    rpc(3, "resources/list"), rpc(4, "tools/list", { cursor: "PRIVATE" }),
    rpc(5, "tools/call", { name: "constructor" }), rpc(6, "tools/call", { name: "PRIVATE" }),
    rpc(7, "tools/call", { name: "sample", task: {} }), invoke(8, null), invoke(9, []), invoke(10, "PRIVATE"),
  ];
  const [, ...responses] = await exchange([hello(), ready, ...bad], () => { calls++; return {}; });
  assert.equal(calls, 0);
  assert.equal(responses.length, bad.length);
  assert.ok(responses.every(m => Number.isInteger(m.error.code) && !m.result));
});

test("invalid UTF-8, malformed JSON, oversized and unfinished frames cannot inject calls", async () => {
  let calls = 0;
  const frames = [
    Buffer.from('{"PRIVATE":\n'), Buffer.from([0x22, 0xff, 0x22, 10]),
    Buffer.alloc(65536, 32), line(invoke(1)), Buffer.concat([Buffer.alloc(131072, 32), line(invoke(2)), line(rpc(3, "ping"))]),
    line(invoke(4)).subarray(0, -1),
  ];
  const [, ...responses] = await exchange([hello(), ready, ...frames], () => { calls++; return {}; });
  assert.equal(calls, 0);
  assert.equal(responses.filter(m => m.error && m.id === null).length, 5);
  assert.deepEqual(responses.filter(m => m.result).map(m => m.id), [3]);
});

test("redacts sync and async failures and malformed session results without ending the stream", async () => {
  let n = 0;
  const [, ...responses] = await exchange([hello(), ready, ...[1, 2, 3, 4, 5].map(id => invoke(id))], () => {
    switch (++n) {
      case 1: throw new Error("PRIVATE");
      case 2: return Promise.reject(Object.assign(new Error("PRIVATE"), { code: "PRIVATE" }));
      case 3: return ["PRIVATE"];
      case 4: return { n: 1n, value: "PRIVATE" };
      default: return { recovered: true };
    }
  });
  assert.ok(responses.slice(0, 4).every(m => m.result.isError && !m.result.structuredContent));
  assert.equal(responses[4].result.structuredContent.recovered, true);
});

test("broken pipes and input errors stop processing without exposing stream details", async () => {
  const session = { tools: [descriptor], call: assert.fail };
  const input = Readable.from([line(hello()), line(ready), line(invoke(1))]);
  const output = new Writable({ write(_, __, done) { done(new Error("PRIVATE")); } });
  const clean = { message: "Reader transport closed." };
  await assert.rejects(serve({ input, output, session }), clean);
  const broken = new Readable({ read() { this.destroy(new Error("PRIVATE")); } });
  await assert.rejects(serve({ input: broken, output, session }), clean);
  assert.equal(output.listenerCount("error"), 0);
});

test("JSON-RPC IDs are correlated even with Unicode, whitespace or an empty string", async () => {
  const ids = ["", "client 42", "méxico", "line\nbreak", "x".repeat(900), -1];
  const replies = await exchange(ids.map(id => rpc(id, "ping")));
  assert.deepEqual(replies.map(m => m.id), ids);
  assert.ok(replies.every(m => m.result && !m.error));
});
