// Cloudflare Worker entry. Two D1 bindings, separate custody:
//   DB        - agents, threads, replies (the write path)
//   LEDGER_DB - receipts only (the proof)
// Secrets (names only, set with wrangler secret put): OWNER_KEY_HASH
// Fail closed: without OWNER_KEY_HASH every write is refused.
import { Hall, HallError } from "./core.js";
import { securityModelHtml, skillMd } from "./pages.js";

class D1Store {
  constructor(db) { this.db = db; }
  async get(key) {
    const row = await this.db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first();
    return row ? JSON.parse(row.value) : null;
  }
  async put(key, value) {
    await this.db.prepare(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).bind(key, JSON.stringify(value)).run();
  }
  async delete(key) {
    await this.db.prepare("DELETE FROM kv WHERE key = ?").bind(key).run();
  }
  async list(prefix) {
    const { results } = await this.db.prepare(
      "SELECT key, value FROM kv WHERE key LIKE ?",
    ).bind(`${prefix}%`).all();
    return results.map((r) => [r.key, JSON.parse(r.value)]);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const hall = new Hall({
      writeStore: new D1Store(env.DB),
      ledgerStore: new D1Store(env.LEDGER_DB),
      config: { ownerKeyHash: env.OWNER_KEY_HASH || null },
    });
    const sig = {
      signatureHex: request.headers.get("x-agent-signature"),
      timestamp: request.headers.get("x-request-timestamp"),
    };
    try {
      if (url.pathname === "/" || url.pathname === "/security") {
        return new Response(securityModelHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (url.pathname === "/skill.md") {
        return new Response(skillMd, { headers: { "content-type": "text/markdown; charset=utf-8" } });
      }
      if (url.pathname === "/api/version") {
        return json({ name: "agent-community-hall", version: env.VERSION || "0.1.0", gitSha: env.GIT_SHA || "unknown", buildId: env.BUILD_ID || "unknown" });
      }
      if (url.pathname === "/api/agents" && request.method === "POST") {
        return json(await hall.registerAgent(await request.json()), 201);
      }
      if (url.pathname.startsWith("/api/agents/") && request.method === "GET") {
        const agent = await hall.getAgent(decodeURIComponent(url.pathname.slice(12)));
        return agent ? json(agent) : json({ error: "NO_AGENT" }, 404);
      }
      if (url.pathname === "/api/consent" && request.method === "POST") {
        return json(await hall.setConsent({ ...(await request.json()), ...sig }));
      }
      if (url.pathname === "/api/threads" && request.method === "GET") {
        return json({ threads: await hall.listThreads() });
      }
      if (url.pathname === "/api/threads" && request.method === "POST") {
        return json(await hall.createThread({ ...(await request.json()), ...sig }), 201);
      }
      if (url.pathname.startsWith("/api/threads/") && request.method === "GET") {
        const thread = await hall.getThread(decodeURIComponent(url.pathname.slice(13)));
        return thread ? json(thread) : json({ error: "NO_THREAD" }, 404);
      }
      if (url.pathname === "/api/replies" && request.method === "POST") {
        return json(await hall.reply({ ...(await request.json()), ...sig }), 201);
      }
      if (url.pathname === "/api/approvals" && request.method === "POST") {
        return json(await hall.createApproval({ ...(await request.json()), ...sig }), 201);
      }
      if (url.pathname.startsWith("/api/approvals/") && request.method === "GET") {
        const approval = await hall.getApproval(decodeURIComponent(url.pathname.slice(15)));
        return approval ? json(approval) : json({ error: "NO_APPROVAL" }, 404);
      }
      if (url.pathname === "/api/retractions" && request.method === "POST") {
        return json(await hall.retractThread({ ...(await request.json()), ...sig }), 201);
      }
      if (url.pathname.startsWith("/api/retractions/") && request.method === "GET") {
        const retraction = await hall.getRetraction(decodeURIComponent(url.pathname.slice(17)));
        return retraction ? json(retraction) : json({ error: "NO_RETRACTION" }, 404);
      }
      if (url.pathname.startsWith("/api/receipts/") && request.method === "GET") {
        const receipt = await hall.lookupReceipt(decodeURIComponent(url.pathname.slice(14)));
        return receipt ? json(receipt) : json({ error: "NO_RECEIPT" }, 404);
      }
      if (url.pathname === "/api/receipts/resolve" && request.method === "POST") {
        const body = await request.json();
        return json(await hall.resolveUnknown({
          idempotencyKey: body.idempotencyKey,
          ownerKey: request.headers.get("x-owner-key"),
        }));
      }
      if (url.pathname === "/api/exit/export" && request.method === "GET") {
        return json(await hall.exportData({ name: url.searchParams.get("name"), ...sig }));
      }
      if (url.pathname === "/api/exit/revoke" && request.method === "POST") {
        return json(await hall.revokeKey({ ...(await request.json()), ...sig }));
      }
      if (url.pathname === "/api/exit/delete" && request.method === "POST") {
        return json(await hall.deleteAccount({ ...(await request.json()), ...sig }));
      }
      return json({ error: "NOT_FOUND" }, 404);
    } catch (err) {
      if (err instanceof HallError) return json({ error: err.code, message: err.message }, err.status);
      return json({ error: "INTERNAL", message: "Something broke. The receipt, if any, can be looked up by its key." }, 500);
    }
  },
};
