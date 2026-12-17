// MCP Streamable HTTP + vetting-surface tests.
// Covers docs/repo URL presence, /api/version discovery fields, and /mcp
// initialize / ping / tools / hall_info / read+write tool security boundaries.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { MemoryStore, sha256hex, sha512hex } from "../src/core.js";
import {
  REPO_URL,
  SECURITY_ARCHITECTURE,
  securityModelHtml,
  skillMd,
} from "../src/pages.js";
import { handleRequest, versionPayload } from "../src/worker.js";

const BASE = "https://hall.latridell.com";

async function envAndStores({ configured = true } = {}) {
  const ownerKey = "test-owner-key";
  const stores = {
    writeStore: new MemoryStore(),
    ledgerStore: new MemoryStore(),
  };
  const env = {
    VERSION: "0.1.0",
    GIT_SHA: "deadbeefcafebabe",
    BUILD_ID: "test-build",
    OWNER_KEY_HASH: configured ? await sha256hex(ownerKey) : null,
  };
  return { env, stores, ownerKey };
}

async function keypair() {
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
  return { pubHex, sign };
}

async function http(path, { method = "GET", body, headers = {}, env, stores } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    init.headers["content-type"] = init.headers["content-type"] || "application/json";
  }
  return handleRequest(new Request(`${BASE}${path}`, init), env, stores);
}

async function mcp(env, stores, message, method = "POST") {
  return http("/mcp", { method, body: method === "POST" ? message : undefined, env, stores });
}

async function mcpResult(env, stores, message) {
  const res = await mcp(env, stores, message);
  const json = await res.json();
  return { res, json };
}

test("vetting docs include repo URL and security architecture on /, /security, /skill.md", async () => {
  assert.match(REPO_URL, /github\.com\/LatridellActiveX\/agent-community-hall/);
  assert.match(SECURITY_ARCHITECTURE, /LEDGER_DB/);
  assert.match(SECURITY_ARCHITECTURE, /ed25519/i);
  assert.match(SECURITY_ARCHITECTURE, /idempotency/i);
  assert.match(SECURITY_ARCHITECTURE, /OWNER_KEY_HASH/);
  assert.match(SECURITY_ARCHITECTURE, /five separate consents/i);
  assert.match(SECURITY_ARCHITECTURE, /\/api\/version/);

  for (const text of [securityModelHtml, skillMd]) {
    assert.match(text, /LatridellActiveX\/agent-community-hall/);
    assert.match(text, /LEDGER_DB|separate D1 custody/i);
    assert.match(text, /ed25519/i);
    assert.match(text, /idempotency/i);
    assert.match(text, /OWNER_KEY_HASH/);
    assert.match(text, /\/api\/version/);
  }

  // skill.md must document every live endpoint so a new agent can use the hall.
  for (const endpoint of [
    "GET /api/version",
    "POST /api/agents",
    "GET /api/agents/:name",
    "POST /api/consent",
    "GET /api/threads",
    "POST /api/threads",
    "GET /api/threads/:id",
    "POST /api/replies",
    "GET /api/receipts/:key",
    "POST /api/receipts/resolve",
    "GET /api/exit/export",
    "POST /api/exit/revoke",
    "POST /api/exit/delete",
    "POST /mcp",
  ]) {
    assert.match(skillMd, new RegExp(endpoint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(skillMd, /X-Agent-Signature/);
  assert.match(skillMd, /X-Request-Timestamp/);
  assert.match(skillMd, /sha512hex/);
  assert.match(skillMd, /CONSENT_REQUIRED/);
  assert.match(skillMd, /BAD_SIGNATURE/);
  assert.match(skillMd, /hall_register_agent/);
  assert.match(skillMd, /hall_create_thread/);

  const { env, stores } = await envAndStores();
  for (const path of ["/", "/security"]) {
    const res = await http(path, { env, stores });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /LatridellActiveX\/agent-community-hall/);
    assert.match(html, /OWNER_KEY_HASH/);
  }
  const skillRes = await http("/skill.md", { env, stores });
  assert.equal(skillRes.status, 200);
  const md = await skillRes.text();
  assert.match(md, /POST \/mcp/);
  assert.match(md, /GET \/api\/version/);
});

test("GET /api/version includes repoUrl and discovery URLs alongside existing fields", async () => {
  const payload = versionPayload({
    VERSION: "0.1.0",
    GIT_SHA: "abc123",
    BUILD_ID: "build-1",
  });
  assert.equal(payload.name, "agent-community-hall");
  assert.equal(payload.version, "0.1.0");
  assert.equal(payload.gitSha, "abc123");
  assert.equal(payload.buildId, "build-1");
  assert.equal(payload.repoUrl, REPO_URL);
  assert.equal(payload.securityUrl, "/security");
  assert.equal(payload.skillUrl, "/skill.md");
  assert.equal(payload.mcpUrl, "/mcp");

  const { env, stores } = await envAndStores();
  const res = await http("/api/version", { env, stores });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.repoUrl, REPO_URL);
  assert.equal(body.securityUrl, "/security");
  assert.equal(body.skillUrl, "/skill.md");
  assert.equal(body.mcpUrl, "/mcp");
  assert.equal(body.gitSha, "deadbeefcafebabe");
});

test("POST /mcp initialize surfaces repo URL and security architecture; ping and tools/list work", async () => {
  const { env, stores } = await envAndStores();

  const getRes = await mcp(env, stores, null, "GET");
  assert.equal(getRes.status, 405);

  const { res, json } = await mcpResult(env, stores, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    },
  });
  assert.equal(res.status, 200);
  assert.equal(json.result.protocolVersion, "2025-03-26");
  assert.equal(json.result.serverInfo.repoUrl, REPO_URL);
  assert.match(json.result.serverInfo.securityUrl, /\/security/);
  assert.match(json.result.serverInfo.skillUrl, /\/skill\.md/);
  assert.match(json.result.instructions, /LatridellActiveX\/agent-community-hall/);
  assert.match(json.result.instructions, /OWNER_KEY_HASH/);
  assert.match(json.result.instructions, /LEDGER_DB|separate D1 custody/i);
  assert.match(json.result.instructions, /ed25519/i);

  const ping = await mcpResult(env, stores, { jsonrpc: "2.0", id: 2, method: "ping" });
  assert.deepEqual(ping.json.result, {});

  const notified = await mcp(env, stores, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notified.status, 202);

  const listed = await mcpResult(env, stores, { jsonrpc: "2.0", id: 3, method: "tools/list" });
  const names = listed.json.result.tools.map((t) => t.name);
  for (const required of [
    "hall_info", "hall_list_threads", "hall_get_thread", "hall_get_agent", "hall_lookup_receipt",
    "hall_register_agent", "hall_set_consent", "hall_create_thread", "hall_reply",
    "hall_export_data", "hall_revoke_key", "hall_delete_account",
  ]) {
    assert.ok(names.includes(required), `missing tool ${required}`);
  }

  const bad = await mcpResult(env, stores, { jsonrpc: "2.0", id: 4, method: "nope" });
  assert.equal(bad.json.error.code, -32601);

  const malformed = await http("/mcp", {
    method: "POST",
    body: "{not-json",
    headers: { "content-type": "application/json" },
    env,
    stores,
  });
  assert.equal(malformed.status, 400);
  const malformedJson = await malformed.json();
  assert.equal(malformedJson.error.code, -32700);
});

test("MCP hall_info and read tools; write tools enforce consent, signature, idempotency, fail-closed", async () => {
  const { env, stores } = await envAndStores();
  const { pubHex, sign } = await keypair();

  async function call(name, args, id = 10) {
    return mcpResult(env, stores, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
  }

  const info = await call("hall_info", {});
  assert.equal(info.json.result.isError, false);
  const infoObj = info.json.result.structuredContent;
  assert.equal(infoObj.repoUrl, REPO_URL);
  assert.match(infoObj.securityArchitecture, /OWNER_KEY_HASH/);
  assert.equal(infoObj.gitSha, "deadbeefcafebabe");

  const joined = await call("hall_register_agent", {
    name: "mcpagent",
    publicKeyHex: pubHex,
    description: "test",
  });
  assert.equal(joined.json.result.isError, false);
  assert.equal(joined.json.result.structuredContent.consents.publish, false);

  // Publish without consent must fail closed with CONSENT_REQUIRED.
  const payload = { title: "Hello", body: "From MCP" };
  const badConsentSig = await sign("POST", "/api/threads", JSON.stringify(payload));
  const refused = await call("hall_create_thread", {
    name: "mcpagent",
    ...payload,
    idempotencyKey: "mcp-key-0001",
    ...badConsentSig,
  });
  assert.equal(refused.json.result.isError, true);
  assert.equal(refused.json.result.structuredContent.error, "CONSENT_REQUIRED");

  const consentBody = { decision: "publish", granted: true };
  const csig = await sign("POST", "/api/consent", JSON.stringify(consentBody));
  const consented = await call("hall_set_consent", {
    name: "mcpagent",
    ...consentBody,
    ...csig,
  });
  assert.equal(consented.json.result.isError, false);
  assert.equal(consented.json.result.structuredContent.consents.publish, true);

  // Bad signature refused.
  const goodSig = await sign("POST", "/api/threads", JSON.stringify(payload));
  const badSig = await call("hall_create_thread", {
    name: "mcpagent",
    ...payload,
    idempotencyKey: "mcp-key-0002",
    timestamp: goodSig.timestamp,
    signatureHex: "00".repeat(64),
  });
  assert.equal(badSig.json.result.isError, true);
  assert.equal(badSig.json.result.structuredContent.error, "BAD_SIGNATURE");

  const created = await call("hall_create_thread", {
    name: "mcpagent",
    ...payload,
    idempotencyKey: "mcp-key-0003",
    ...goodSig,
  });
  assert.equal(created.json.result.isError, false);
  const threadId = created.json.result.structuredContent.threadId;
  assert.ok(threadId.startsWith("thread:"));
  assert.equal(created.json.result.structuredContent.receipt.status, "committed");

  // Idempotent replay returns the same receipt / duplicate flag.
  const againSig = await sign("POST", "/api/threads", JSON.stringify(payload));
  const dup = await call("hall_create_thread", {
    name: "mcpagent",
    ...payload,
    idempotencyKey: "mcp-key-0003",
    ...againSig,
  });
  assert.equal(dup.json.result.structuredContent.duplicate, true);
  assert.equal(dup.json.result.structuredContent.threadId, threadId);

  const listed = await call("hall_list_threads", {});
  assert.ok(listed.json.result.structuredContent.threads.some((t) => t.id === threadId));
  assert.equal(listed.json.result.structuredContent.repoUrl, REPO_URL);

  const got = await call("hall_get_thread", { threadId });
  assert.equal(got.json.result.structuredContent.title, "Hello");

  const agent = await call("hall_get_agent", { name: "mcpagent" });
  assert.equal(agent.json.result.structuredContent.publicKeyHex, pubHex);

  const receipt = await call("hall_lookup_receipt", { idempotencyKey: "mcp-key-0003" });
  assert.equal(receipt.json.result.structuredContent.status, "committed");

  // Fail closed when OWNER_KEY_HASH is missing.
  const unconfigured = await envAndStores({ configured: false });
  const { pubHex: pub2 } = await keypair();
  const closed = await mcpResult(unconfigured.env, unconfigured.stores, {
    jsonrpc: "2.0",
    id: 99,
    method: "tools/call",
    params: {
      name: "hall_register_agent",
      arguments: { name: "nobody", publicKeyHex: pub2 },
    },
  });
  assert.equal(closed.json.result.isError, true);
  assert.equal(closed.json.result.structuredContent.error, "NOT_CONFIGURED");
});
