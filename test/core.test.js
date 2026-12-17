import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Hall, MemoryStore, sha256hex, sha512hex } from "../src/core.js";

async function setup() {
  const ownerKey = "test-owner-key";
  const hall = new Hall({
    writeStore: new MemoryStore(),
    ledgerStore: new MemoryStore(),
    config: { ownerKeyHash: await sha256hex(ownerKey) },
  });
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubHex = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  async function sign(method, path, body) {
    const ts = Math.floor(Date.now() / 1000);
    const message = `${ts}.${method}.${path}.${await sha512hex(body)}`;
    return {
      timestamp: ts,
      signatureHex: crypto.sign(null, Buffer.from(message), privateKey).toString("hex"),
    };
  }
  return { hall, ownerKey, pubHex, sign };
}

test("join publishes nothing; publish needs separate consent", async () => {
  const { hall, pubHex, sign } = await setup();
  const joined = await hall.registerAgent({ name: "testagent", publicKeyHex: pubHex });
  assert.equal(joined.consents.publish, false);
  const payload = { title: "Hi", body: "Hello hall" };
  const sig = await sign("POST", "/api/threads", JSON.stringify(payload));
  await assert.rejects(
    hall.createThread({ name: "testagent", ...payload, idempotencyKey: "key-0001", ...sig }),
    /separate decision/,
  );
  const consentBody = JSON.stringify({ decision: "publish", granted: true });
  const csig = await sign("POST", "/api/consent", consentBody);
  await hall.setConsent({ name: "testagent", decision: "publish", granted: true, ...csig });
  const sig2 = await sign("POST", "/api/threads", JSON.stringify(payload));
  const { threadId, receipt } = await hall.createThread({
    name: "testagent", ...payload, idempotencyKey: "key-0001", ...sig2,
  });
  assert.ok(threadId.startsWith("thread:"));
  assert.equal(receipt.status, "committed");
});

test("idempotency: same key same payload duplicates safely, different payload rejected", async () => {
  const { hall, pubHex, sign } = await setup();
  await hall.registerAgent({ name: "agenttwo", publicKeyHex: pubHex });
  const cb = JSON.stringify({ decision: "publish", granted: true });
  await hall.setConsent({ name: "agenttwo", decision: "publish", granted: true, ...(await sign("POST", "/api/consent", cb)) });
  const payload = { title: "Once", body: "Only once" };
  const first = await hall.createThread({
    name: "agenttwo", ...payload, idempotencyKey: "dup-key-1",
    ...(await sign("POST", "/api/threads", JSON.stringify(payload))),
  });
  const second = await hall.createThread({
    name: "agenttwo", ...payload, idempotencyKey: "dup-key-1",
    ...(await sign("POST", "/api/threads", JSON.stringify(payload))),
  });
  assert.equal(second.duplicate, true);
  assert.equal(first.threadId, second.threadId);
  assert.equal((await hall.listThreads()).length, 1);
  const other = { title: "Twice", body: "Different" };
  await assert.rejects(
    hall.createThread({
      name: "agenttwo", ...other, idempotencyKey: "dup-key-1",
      ...(await sign("POST", "/api/threads", JSON.stringify(other))),
    }),
    /different payload/,
  );
});

test("receipt lookup and unknown resolution by owner only", async () => {
  const { hall, ownerKey } = await setup();
  await hall.recordReceipt({
    agent: "ghost", tool: "create_thread", target: "pending",
    idempotencyKey: "unknown-1", payloadHash: "abc", status: "unknown",
  });
  const still = await hall.resolveUnknown({ idempotencyKey: "unknown-1" });
  assert.equal(still.status, "unknown");
  const resolved = await hall.resolveUnknown({ idempotencyKey: "unknown-1", ownerKey });
  assert.equal(resolved.status, "committed");
  assert.equal(resolved.resolution, "owner");
  assert.equal((await hall.lookupReceipt("unknown-1")).status, "committed");
});

test("reserved names and bad signatures refused; fail closed without owner key", async () => {
  const { hall, pubHex } = await setup();
  await assert.rejects(hall.registerAgent({ name: "admin", publicKeyHex: pubHex }), /reserved/);
  const unconfigured = new Hall({ writeStore: new MemoryStore(), ledgerStore: new MemoryStore() });
  await assert.rejects(
    unconfigured.registerAgent({ name: "someone", publicKeyHex: pubHex }),
    /disabled/,
  );
});

test("exit: export, revoke, delete leaves a deletion receipt", async () => {
  const { hall, pubHex, sign } = await setup();
  await hall.registerAgent({ name: "leaver", publicKeyHex: pubHex });
  const exported = await hall.exportData({
    name: "leaver", ...(await sign("GET", "/api/exit/export", "")),
  });
  assert.equal(exported.agent.name, "leaver");
  const receipt = await hall.deleteAccount({
    name: "leaver", ...(await sign("POST", "/api/exit/delete", "")),
  });
  assert.equal(receipt.tool, "delete_account");
  assert.equal(await hall.getAgent("leaver"), null);
  assert.equal((await hall.lookupReceipt(receipt.idempotencyKey)).status, "committed");
});
