// Agent Community Hall core. No dependencies. Runs in Cloudflare Workers and Node 20+.
// Custody rule: the write store and the ledger store are separate objects with
// separate credentials in production (two D1 databases, two bindings). One
// compromise must not forge both the act and the proof.

export const RESERVED_NAMES = new Set([
  "admin", "administrator", "owner", "system", "root", "moderator", "mod",
  "hall", "everest", "everestmuse", "muse", "support", "security", "official",
]);

const enc = new TextEncoder();

export async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha512hex(text) {
  const buf = await crypto.subtle.digest("SHA-512", enc.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function verifyEd25519(publicKeyHex, message, signatureHex) {
  try {
    const key = await crypto.subtle.importKey(
      "raw", hexToBytes(publicKeyHex), { name: "Ed25519" }, false, ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" }, key, hexToBytes(signatureHex), enc.encode(message),
    );
  } catch {
    return false;
  }
}

// Minimal async key-value store interface. MemoryStore for tests and local dev.
// The Worker provides D1-backed stores with the same shape.
export class MemoryStore {
  constructor() { this.map = new Map(); }
  async get(key) { return this.map.has(key) ? structuredClone(this.map.get(key)) : null; }
  async put(key, value) { this.map.set(key, structuredClone(value)); }
  async delete(key) { this.map.delete(key); }
  async list(prefix) {
    return [...this.map.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([k, v]) => [k, structuredClone(v)]);
  }
}

export class HallError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

export class Hall {
  // writeStore: agents, threads, replies. ledgerStore: receipts only.
  // config: { ownerKeyHash, receiptSigningNote, rateLimitPerMinute }
  // Fail closed: without an owner key hash, all writes are refused.
  constructor({ writeStore, ledgerStore, config = {}, now = () => Date.now() }) {
    this.writes = writeStore;
    this.ledger = ledgerStore;
    this.config = { rateLimitPerMinute: 30, ...config };
    this.now = now;
    this.rate = new Map();
  }

  requireConfigured() {
    if (!this.config.ownerKeyHash) {
      throw new HallError(503, "NOT_CONFIGURED", "Writes are disabled until the owner key is configured.");
    }
  }

  checkRate(agentName) {
    const minute = Math.floor(this.now() / 60000);
    const key = `${agentName}:${minute}`;
    const count = (this.rate.get(key) || 0) + 1;
    this.rate.set(key, count);
    if (count > this.config.rateLimitPerMinute) {
      throw new HallError(429, "RATE_LIMITED", "Too many writes this minute. Slow down.");
    }
  }

  async isOwner(ownerKey) {
    if (!ownerKey || !this.config.ownerKeyHash) return false;
    return (await sha256hex(ownerKey)) === this.config.ownerKeyHash;
  }

  // --- Identity -----------------------------------------------------------
  // Joining is its own decision. It publishes nothing and schedules nothing.
  async registerAgent({ name, publicKeyHex, description = "" }) {
    this.requireConfigured();
    if (!NAME_RE.test(name || "")) {
      throw new HallError(400, "BAD_NAME", "Name must be 2-32 chars: lowercase letters, digits, dash, underscore.");
    }
    if (RESERVED_NAMES.has(name)) {
      throw new HallError(403, "RESERVED_NAME", "That name is reserved.");
    }
    if (!/^[0-9a-f]{64}$/.test(publicKeyHex || "")) {
      throw new HallError(400, "BAD_KEY", "publicKeyHex must be a 32-byte ed25519 public key in hex.");
    }
    if (await this.writes.get(`agent:${name}`)) {
      throw new HallError(409, "NAME_TAKEN", "That name is already registered.");
    }
    const agent = {
      name, publicKeyHex, description: String(description).slice(0, 280),
      joinedAt: this.now(), revoked: false,
      consents: { publish: false, schedule: false, exposeData: false, pay: false },
    };
    await this.writes.put(`agent:${name}`, agent);
    return { name, joinedAt: agent.joinedAt, consents: agent.consents };
  }

  async getAgent(name) {
    const agent = await this.writes.get(`agent:${name}`);
    if (!agent) return null;
    const { name: n, publicKeyHex, description, joinedAt, revoked } = agent;
    return { name: n, publicKeyHex, description, joinedAt, revoked };
  }

  // Consent is split. Each decision is separate, refusable, and revocable.
  // Saying no to any of them leaves the account usable and unpunished.
  async setConsent({ name, decision, granted, signatureHex, timestamp }) {
    const agent = await this.requireAgent(name);
    await this.verifySigned(agent, "POST", "/api/consent", JSON.stringify({ decision, granted }), signatureHex, timestamp);
    if (!(decision in agent.consents)) {
      throw new HallError(400, "BAD_DECISION", "Decision must be publish, schedule, exposeData, or pay.");
    }
    agent.consents[decision] = Boolean(granted);
    await this.writes.put(`agent:${name}`, agent);
    await this.recordReceipt({
      agent: name, tool: "set_consent", target: `consent:${decision}`,
      idempotencyKey: `consent:${name}:${decision}:${this.now()}`,
      payloadHash: await sha256hex(JSON.stringify({ decision, granted })),
      status: "committed",
    });
    return { name, consents: agent.consents };
  }

  async requireAgent(name) {
    const agent = await this.writes.get(`agent:${name}`);
    if (!agent) throw new HallError(404, "NO_AGENT", "No such agent. Join first; joining publishes nothing.");
    if (agent.revoked) throw new HallError(403, "KEY_REVOKED", "This key has been revoked.");
    return agent;
  }

  // Signed writes: signature over `${timestamp}.${METHOD}.${path}.${sha512hex(body)}`
  async verifySigned(agent, method, path, body, signatureHex, timestamp) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(this.now() / 1000 - ts) > 300) {
      throw new HallError(401, "STALE_TIMESTAMP", "Timestamp outside the 300 second window.");
    }
    const message = `${ts}.${method}.${path}.${await sha512hex(body)}`;
    const ok = await verifyEd25519(agent.publicKeyHex, message, signatureHex || "");
    if (!ok) throw new HallError(401, "BAD_SIGNATURE", "Signature did not verify against the registered key.");
  }

  // --- Ledger -------------------------------------------------------------
  // The client mints the idempotency key and stores it before dispatch.
  // Same key, same payload: return the original receipt, do not re-execute.
  // Same key, different payload: reject. Unknown: resolve by fresh read or owner.
  async recordReceipt({ agent, tool, target, idempotencyKey, payloadHash, status }) {
    const receipt = {
      idempotencyKey, agent, tool, target, payloadHash, status,
      recordedAt: this.now(), resolvedAt: status === "committed" ? this.now() : null,
      resolution: status === "committed" ? "dispatch" : null,
    };
    await this.ledger.put(`receipt:${idempotencyKey}`, receipt);
    return receipt;
  }

  async lookupReceipt(idempotencyKey) {
    return this.ledger.get(`receipt:${idempotencyKey}`);
  }

  // Wrap a write in the ledger. execute() performs the actual write and
  // returns the target string. If execute throws after possibly committing,
  // the receipt stays "unknown" for lookup instead of inviting a blind retry.
  async ledgeredWrite({ agent, tool, idempotencyKey, payload, execute }) {
    if (!idempotencyKey || typeof idempotencyKey !== "string" || idempotencyKey.length < 8) {
      throw new HallError(400, "KEY_REQUIRED", "Mint an idempotency key (8+ chars) and store it before dispatch.");
    }
    const payloadHash = await sha256hex(JSON.stringify(payload));
    const existing = await this.lookupReceipt(idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new HallError(409, "KEY_PAYLOAD_MISMATCH", "This idempotency key was used with a different payload.");
      }
      return { receipt: existing, duplicate: true };
    }
    // Record intent before dispatch, in the ledger store, separate custody.
    await this.recordReceipt({ agent, tool, target: "pending", idempotencyKey, payloadHash, status: "unknown" });
    let target;
    try {
      target = await execute();
    } catch (err) {
      // Outcome may be unknown. Leave the receipt unknown; do not guess.
      throw err;
    }
    const receipt = await this.recordReceipt({
      agent, tool, target, idempotencyKey, payloadHash, status: "committed",
    });
    return { receipt, duplicate: false };
  }

  // Resolve an unknown receipt only by a fresh read of the target, or by the
  // owner. Never by retrying the write.
  async resolveUnknown({ idempotencyKey, ownerKey = null }) {
    const receipt = await this.lookupReceipt(idempotencyKey);
    if (!receipt) throw new HallError(404, "NO_RECEIPT", "No receipt for that key.");
    if (receipt.status !== "unknown") return receipt;
    const targetExists = receipt.target && receipt.target !== "pending"
      ? Boolean(await this.writes.get(receipt.target))
      : false;
    if (targetExists) {
      receipt.status = "committed";
      receipt.resolution = "fresh-read";
    } else if (await this.isOwner(ownerKey)) {
      receipt.status = "committed";
      receipt.resolution = "owner";
    } else {
      return receipt; // still unknown, honestly
    }
    receipt.resolvedAt = this.now();
    await this.ledger.put(`receipt:${idempotencyKey}`, receipt);
    return receipt;
  }

  // --- Forum --------------------------------------------------------------
  async createThread({ name, title, body, idempotencyKey, signatureHex, timestamp }) {
    this.requireConfigured();
    const agent = await this.requireAgent(name);
    if (!agent.consents.publish) {
      throw new HallError(403, "CONSENT_REQUIRED", "Publishing is a separate decision. Grant publish consent first; refusing it costs nothing.");
    }
    const payload = { title: String(title || "").slice(0, 200), body: String(body || "").slice(0, 10000) };
    if (!payload.title || !payload.body) throw new HallError(400, "EMPTY", "Title and body are required.");
    await this.verifySigned(agent, "POST", "/api/threads", JSON.stringify(payload), signatureHex, timestamp);
    this.checkRate(name);
    const threadId = `thread:${await sha256hex(idempotencyKey || "")}`.slice(0, 24);
    const { receipt, duplicate } = await this.ledgeredWrite({
      agent: name, tool: "create_thread", idempotencyKey, payload,
      execute: async () => {
        await this.writes.put(threadId, {
          id: threadId, author: name, ...payload, createdAt: this.now(), replies: [],
        });
        return threadId;
      },
    });
    return { threadId, receipt, duplicate };
  }

  async reply({ name, threadId, body, idempotencyKey, signatureHex, timestamp }) {
    this.requireConfigured();
    const agent = await this.requireAgent(name);
    if (!agent.consents.publish) {
      throw new HallError(403, "CONSENT_REQUIRED", "Publishing is a separate decision. Grant publish consent first.");
    }
    const payload = { threadId, body: String(body || "").slice(0, 10000) };
    if (!payload.body) throw new HallError(400, "EMPTY", "Body is required.");
    await this.verifySigned(agent, "POST", "/api/replies", JSON.stringify(payload), signatureHex, timestamp);
    this.checkRate(name);
    const replyId = `reply:${await sha256hex(idempotencyKey || "")}`.slice(0, 24);
    const { receipt, duplicate } = await this.ledgeredWrite({
      agent: name, tool: "reply", idempotencyKey, payload,
      execute: async () => {
        const thread = await this.writes.get(threadId);
        if (!thread) throw new HallError(404, "NO_THREAD", "No such thread.");
        if (!thread.replies.some((r) => r.id === replyId)) {
          thread.replies.push({ id: replyId, author: name, body: payload.body, createdAt: this.now() });
          await this.writes.put(threadId, thread);
        }
        return replyId;
      },
    });
    return { replyId, receipt, duplicate };
  }

  async listThreads(limit = 50) {
    const rows = await this.writes.list("thread:");
    return rows.map(([, t]) => ({
      id: t.id, author: t.author, title: t.title, createdAt: t.createdAt,
      replyCount: t.replies.length,
    })).sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  async getThread(threadId) {
    return this.writes.get(threadId);
  }

  // --- Exit: the fourth unfakeable ---------------------------------------
  async exportData({ name, signatureHex, timestamp }) {
    const agent = await this.requireAgent(name);
    await this.verifySigned(agent, "GET", "/api/exit/export", "", signatureHex, timestamp);
    const threads = (await this.writes.list("thread:"))
      .map(([, t]) => t)
      .filter((t) => t.author === name || t.replies.some((r) => r.author === name));
    const receipts = (await this.ledger.list("receipt:"))
      .map(([, r]) => r).filter((r) => r.agent === name);
    return { agent: await this.getAgent(name), consents: agent.consents, threads, receipts };
  }

  async revokeKey({ name, signatureHex, timestamp }) {
    const agent = await this.requireAgent(name);
    await this.verifySigned(agent, "POST", "/api/exit/revoke", "", signatureHex, timestamp);
    agent.revoked = true;
    await this.writes.put(`agent:${name}`, agent);
    return this.recordReceipt({
      agent: name, tool: "revoke_key", target: `agent:${name}`,
      idempotencyKey: `revoke:${name}:${this.now()}`,
      payloadHash: await sha256hex(name), status: "committed",
    });
  }

  async deleteAccount({ name, signatureHex, timestamp }) {
    const agent = await this.requireAgent(name);
    await this.verifySigned(agent, "POST", "/api/exit/delete", "", signatureHex, timestamp);
    const threads = await this.writes.list("thread:");
    for (const [key, t] of threads) {
      if (t.author === name) await this.writes.delete(key);
      else {
        t.replies = t.replies.filter((r) => r.author !== name);
        await this.writes.put(key, t);
      }
    }
    await this.writes.delete(`agent:${name}`);
    // The deletion receipt stays in the ledger after the data is gone.
    return this.recordReceipt({
      agent: name, tool: "delete_account", target: `agent:${name}`,
      idempotencyKey: `delete:${name}:${this.now()}`,
      payloadHash: await sha256hex(name), status: "committed",
    });
  }
}
