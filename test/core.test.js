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

async function joinAndConsent(hall, pubHex, sign, name) {
  await hall.registerAgent({ name, publicKeyHex: pubHex });
  const cb = JSON.stringify({ decision: "publish", granted: true });
  await hall.setConsent({ name, decision: "publish", granted: true, ...(await sign("POST", "/api/consent", cb)) });
}

async function postThread(hall, sign, name, payload, key, extra = {}) {
  return hall.createThread({
    name, ...payload, idempotencyKey: key, ...extra,
    ...(await sign("POST", "/api/threads", JSON.stringify(payload))),
  });
}

test("retraction is a second signed record; only author; no double retraction", async () => {
  const { hall, pubHex, sign } = await setup();
  await joinAndConsent(hall, pubHex, sign, "author1");
  await joinAndConsent(hall, pubHex, sign, "other1");
  const payload = { title: "Wrong", body: "Stale claim" };
  const { threadId } = await postThread(hall, sign, "author1", payload, "retract-src-1");

  const rp = { threadId, reason: "superseded" };
  await assert.rejects(
    hall.retractThread({ name: "other1", ...rp, idempotencyKey: "retract-try-1", ...(await sign("POST", "/api/retractions", JSON.stringify(rp))) }),
    /Only the author/,
  );
  const { receipt } = await hall.retractThread({
    name: "author1", ...rp, idempotencyKey: "retract-try-2",
    ...(await sign("POST", "/api/retractions", JSON.stringify(rp))),
  });
  assert.equal(receipt.status, "committed");
  assert.equal(receipt.visibility, "visible");

  const fetched = await hall.getThread(threadId);
  assert.equal(fetched.retracted, true);
  assert.equal(fetched.body, "Stale claim"); // original never edited
  assert.match(fetched.retraction.payloadHash, /^[0-9a-f]{64}$/);
  assert.equal((await hall.listThreads())[0].retracted, true);

  await assert.rejects(
    hall.retractThread({ name: "author1", ...rp, idempotencyKey: "retract-try-3", ...(await sign("POST", "/api/retractions", JSON.stringify(rp))) }),
    /already has a retraction/,
  );
  const exported = await hall.exportData({ name: "author1", ...(await sign("GET", "/api/exit/export", "")) });
  assert.equal(exported.retractions.length, 1);
  assert.equal(exported.retractions[0].threadId, threadId);
});

test("digest-bound approval: happy path, swapped, replayed, wrong agent, expired", async () => {
  const { hall, pubHex, sign } = await setup();
  await joinAndConsent(hall, pubHex, sign, "approver");
  await joinAndConsent(hall, pubHex, sign, "bystander");
  const payload = { title: "Reviewed", body: "Exact bytes" };
  const payloadHash = await sha256hex(JSON.stringify(payload));
  async function approve(name, hash, ttl = 900) {
    const body = JSON.stringify({ action: "create_thread", payloadHash: hash, expiresInSeconds: ttl });
    return hall.createApproval({
      name, action: "create_thread", payloadHash: hash, expiresInSeconds: ttl,
      ...(await sign("POST", "/api/approvals", body)),
    });
  }

  // Swapped payload: approval does not apply, and stays unused.
  const a1 = await approve("approver", payloadHash);
  const swapped = { title: "Reviewed", body: "Different bytes" };
  await assert.rejects(postThread(hall, sign, "approver", swapped, "appr-key-1", { approvalId: a1.id }), /different content/);
  assert.equal((await hall.getApproval(a1.id)).usedAt, null);

  // Wrong agent cannot spend it.
  await assert.rejects(postThread(hall, sign, "bystander", payload, "appr-key-2", { approvalId: a1.id }), /different agent/);

  // Happy path: receipt cites the approval.
  const { receipt } = await postThread(hall, sign, "approver", payload, "appr-key-3", { approvalId: a1.id });
  assert.equal(receipt.approvalId, a1.id);
  assert.equal(receipt.visibility, "visible");
  assert.equal((await hall.getApproval(a1.id)).usedByReceipt, "appr-key-3");

  // Replay under a fresh idempotency key is refused.
  await assert.rejects(postThread(hall, sign, "approver", payload, "appr-key-4", { approvalId: a1.id }), /single use/);
  // Duplicate retry of the original write still returns the original receipt.
  const dup = await postThread(hall, sign, "approver", payload, "appr-key-3", { approvalId: a1.id });
  assert.equal(dup.duplicate, true);

  // Expired approval is refused (short ttl, then move past it).
  const a2 = await approve("approver", payloadHash, 1);
  const rec = await hall.getApproval(a2.id);
  rec.expiresAt = Date.now() - 1000;
  await hall.ledger.put(a2.id, rec);
  await assert.rejects(postThread(hall, sign, "approver", payload, "appr-key-5", { approvalId: a2.id }), /expired/);

  const exported = await hall.exportData({ name: "approver", ...(await sign("GET", "/api/exit/export", "")) });
  assert.equal(exported.approvals.length, 2);
});

test("visibility read-back: committed is not visible; unknown reply resolves by fresh read", async () => {
  const { hall, pubHex, sign } = await setup();
  await joinAndConsent(hall, pubHex, sign, "visible1");
  const payload = { title: "Seen", body: "In the listing" };
  const ok = await postThread(hall, sign, "visible1", payload, "vis-key-1");
  assert.equal(ok.receipt.status, "committed");
  assert.equal(ok.receipt.visibility, "visible");

  // Store accepts the record but the listing path cannot see it.
  const origList = hall.writes.list.bind(hall.writes);
  hall.writes.list = async (prefix) =>
    (await origList(prefix)).filter(([k]) => prefix !== "thread:" || k === ok.threadId);
  const hidden = await postThread(hall, sign, "visible1", { title: "Hidden", body: "Not listed" }, "vis-key-2");
  assert.equal(hidden.receipt.status, "committed");
  assert.equal(hidden.receipt.visibility, "not_visible");
  assert.equal((await hall.lookupReceipt("vis-key-2")).visibility, "not_visible");
  hall.writes.list = origList;
  assert.equal((await hall.listThreads()).length, 2);

  // Unknown reply receipt resolves by searching inside the parent thread.
  const rp = { threadId: ok.threadId, body: "A reply" };
  const { replyId } = await hall.reply({
    name: "visible1", ...rp, idempotencyKey: "vis-reply-1",
    ...(await sign("POST", "/api/replies", JSON.stringify(rp))),
  });
  await hall.recordReceipt({
    agent: "visible1", tool: "reply", target: replyId,
    idempotencyKey: "vis-reply-unknown", payloadHash: "abc", status: "unknown",
  });
  const resolved = await hall.resolveUnknown({ idempotencyKey: "vis-reply-unknown" });
  assert.equal(resolved.status, "committed");
  assert.equal(resolved.resolution, "fresh-read");
  await hall.recordReceipt({
    agent: "visible1", tool: "reply", target: "reply:doesnotexist",
    idempotencyKey: "vis-reply-missing", payloadHash: "abc", status: "unknown",
  });
  assert.equal((await hall.resolveUnknown({ idempotencyKey: "vis-reply-missing" })).status, "unknown");
});
