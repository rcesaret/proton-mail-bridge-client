// Independent IMAP protocol contract. Exercises real loopback sockets against
// the upstream fake Bridge. No production transport or live account is used.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import test from "node:test";
import tls from "node:tls";
import { createMessage, startFakeBridge } from "../../../test/helpers/fake-bridge.mjs";

const host = "127.0.0.1";
const login = 'LOGIN "fixture@example.invalid" "synthetic-only"';

// Avoid the upstream helper's on-disk private key. Git for Windows includes
// native OpenSSL as well as an MSYS executable that can require IPC privileges.
function certificate() {
  const native = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "mingw64", "bin", "openssl.exe");
  const openssl = process.platform === "win32" && existsSync(native) ? native : "openssl";
  const pem = execFileSync(openssl, [
    "req", "-config", "-", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "-",
    "-days", "1", "-subj", "/CN=loopback.invalid", "-addext", "subjectAltName=IP:127.0.0.1",
  ], { input: "[req]\ndistinguished_name=dn\n[dn]\n", encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });
  const split = pem.indexOf("-----BEGIN CERTIFICATE-----");
  assert.ok(split > 0, "OpenSSL must return the synthetic key and certificate in memory");
  return { key: pem.slice(0, split), cert: pem.slice(split) };
}

// Deliberately limited to these fixed test responses. The fake server emits
// FETCH literals in multiple writes, so never assume one packet per response.
async function response(socket, end) {
  let text = "";
  while (!end.test(text)) {
    const [chunk] = await once(socket, "data", { signal: AbortSignal.timeout(3000) });
    text += chunk.toString("latin1");
    assert.ok(text.length < 16384, "unexpectedly large fixture response");
  }
  return text;
}

async function command(socket, tag, line) {
  const result = response(socket, new RegExp("(?:^|\\r\\n)" + tag + " (?:OK|NO|BAD) [^\\r\\n]*\\r\\n$"));
  socket.write(tag + " " + line + "\r\n");
  const text = await result;
  assert.match(text, new RegExp("(?:^|\\r\\n)" + tag + " OK "));
  return text;
}

async function fixture(t, trustServer) {
  const server = certificate();
  const ca = trustServer ? server.cert : certificate().cert;
  const messages = [
    createMessage(41, { body: "Synthetic unread message\r\n", flags: ["\\Flagged"] }),
    createMessage(73, { body: "Unselected decoy\r\n", flags: ["\\Seen"] }),
  ];
  const bridge = await startFakeBridge({
    accounts: { "fixture@example.invalid": "synthetic-only" },
    mode: "starttls", certificate: server,
    folders: { INBOX: { uidValidity: 101, messages } },
  });
  t.after(() => bridge.close());
  const plain = net.connect({ host, port: bridge.port });
  t.after(() => { plain.destroy(); });
  assert.match(await response(plain, /\r\n$/), /^\* OK .* STARTTLS\]/);
  await command(plain, "a", "STARTTLS");
  const secure = tls.connect({ socket: plain, host, ca, rejectUnauthorized: true, minVersion: "TLSv1.2" });
  t.after(() => { secure.destroy(); });
  return { bridge, secure, messages };
}

test("independent IMAP contract: STARTTLS, EXAMINE and UID PEEK preserve flags", async (t) => {
  const { bridge, secure, messages } = await fixture(t, true);
  await once(secure, "secureConnect", { signal: AbortSignal.timeout(3000) });
  assert.equal(secure.authorized, true);
  const before = structuredClone(bridge.folders);
  await command(secure, "b", login);
  assert.equal(bridge.state.logins, 1);
  const examined = await command(secure, "c", "EXAMINE INBOX");
  assert.match(examined, /\[UIDVALIDITY 101\]/);
  assert.match(examined, /c OK \[READ-ONLY\]/);
  assert.match(await command(secure, "d", "UID SEARCH UNSEEN"), /^\* SEARCH 41\r\n/);
  const fetch = await command(secure, "e", "UID FETCH 41 (UID FLAGS BODY.PEEK[])");
  assert.ok(fetch.includes("UID 41 FLAGS (\\Flagged) BODY[] {" + messages[0].source.length + "}\r\n"));
  assert.ok(fetch.includes(messages[0].source.toString("latin1")));
  assert.doesNotMatch(fetch, /Unselected decoy/);
  assert.match(await command(secure, "f", "UID SEARCH UNSEEN"), /^\* SEARCH 41\r\n/);
  await command(secure, "g", "LOGOUT");
  // The fixture does not simulate a Seen side effect for plain BODY[].
  // Check the exact verbs and PEEK spelling as well as the final mailbox.
  assert.deepEqual(bridge.state.commands, [
    "STARTTLS", login, "EXAMINE INBOX", "UID SEARCH UNSEEN",
    "UID FETCH 41 (UID FLAGS BODY.PEEK[])", "UID SEARCH UNSEEN", "LOGOUT",
  ]);
  assert.deepEqual(structuredClone(bridge.folders), before);
});

test("independent IMAP contract: an unrelated CA fails before LOGIN", async (t) => {
  const { bridge, secure } = await fixture(t, false);
  await assert.rejects(once(secure, "secureConnect", { signal: AbortSignal.timeout(3000) }),
    { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  assert.equal(bridge.state.logins, 0);
  assert.deepEqual(bridge.state.commands, ["STARTTLS"]);
});
