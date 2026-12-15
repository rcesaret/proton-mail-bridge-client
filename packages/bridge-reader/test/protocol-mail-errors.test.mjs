import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { serve } from "../src/protocol.mjs";

// Inject failures at the session boundary. No worker, credential store or mail server.
async function failure(name, args = {}) {
  const frames = [
    { id: 0, method: "initialize", params: {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
    } },
    { method: "notifications/initialized" },
    { id: 1, method: "tools/call", params: { name, arguments: args } },
  ];
  const input = Readable.from(frames.map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n"));
  let wire = "", attempts = 0;
  const output = new Writable({ write(chunk, _, done) { wire += chunk; done(); } });
  const session = {
    tools: [{ name, description: "Fixture", inputSchema: { type: "object" } }],
    call() { attempts++; throw new Error("PRIVATE_ERROR UIDVALIDITY changed"); },
  };
  await serve({ input, output, session });
  assert.equal(attempts, 1);
  assert.doesNotMatch(wire, /PRIVATE|UIDVALIDITY changed/);
  const [, { result }] = wire.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.equal(result.content.length, 1);
  return result.content[0].text;
}

test("failed read-only operations give no false change warning or inferred result", async () => {
  for (const name of ["proton_folders", "proton_settings", "proton_search"]) {
    const msg = await failure(name, name === "proton_search" ? { query: "PRIVATE_QUERY" } : {});
    assert.match(msg, /read-only/i);
    assert.match(msg, /do not infer/i);
    assert.match(msg, /never retry automatically/i);
    assert.doesNotMatch(msg, /change may|already have occurred/i);
  }
  assert.match(await failure("proton_inbox_counts"), /Do not report zero, retry/);
});

test("a protected body read must keep its safeguard even after failure", async () => {
  const msg = await failure("proton_read", { folder: "PRIVATE_FOLDER", uidValidity: 2, uid: 7, readOnly: true });
  assert.match(msg, /readOnly=true/);
  assert.match(msg, /never retry automatically/i);
  assert.doesNotMatch(msg, /change may|already have occurred/i);
});

test("an unguarded read or possible write retains the ambiguous outcome warning", async () => {
  const ambiguous = /change may already have occurred.*never retry automatically/i;
  for (const args of [{}, { readOnly: false }, { readOnly: "true" }, { readOnly: 1 }])
    assert.match(await failure("proton_read", args), ambiguous);
  for (const name of ["proton_organize", "proton_mailbox", "proton_purge", "proton_draft",
    "proton_send", "proton_configure", "proton_future_operation"]) {
    assert.match(await failure(name, { readOnly: true, body: "PRIVATE_BODY" }), ambiguous);
  }
});
