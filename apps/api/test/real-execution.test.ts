import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.js";
import { config } from "../src/config.js";
import { id, nowIso, openDb, verifyAuditChain } from "../src/db.js";
import { base58, realReservedAtomic, reconcileDue } from "../src/real-execution.js";
import { USDC, REGISTRY } from "../src/registry.js";

const ORIGIN = "https://onda.test";
const key = generateKeyPairSync("ed25519");
const pubkey = new PublicKey(key.publicKey.export({ type: "spki", format: "der" }).subarray(-32));
const walletAddress = pubkey.toBase58();
const authSignature = (message: string) => sign(null, Buffer.from(message), key.privateKey).toString("base64");
const probe = globalThis.fetch;
let calls: string[] = [];
let rpc: Record<string, unknown>;
let app: Awaited<ReturnType<typeof buildApp>>["app"];
let db: Awaited<ReturnType<typeof buildApp>>["db"];
let base = "";
let dir = "";
let path = "";

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === "https://reconcile.onda.test") {
    const req = JSON.parse(String(init?.body));
    calls.push(req.method);
    if (!Object.hasOwn(rpc, req.method)) throw new Error("Unexpected RPC: " + req.method);
    return Response.json({ jsonrpc: "2.0", id: req.id, result: rpc[req.method] });
  }
  if (url.href.startsWith(base + "/") && base) return probe(input, init);
  calls.push(url.origin + url.pathname);
  throw new Error("Outbound network prohibited in execution tests");
};
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "onda-proof-"));
  path = join(dir, "data.sqlite");
  ({ app, db } = await buildApp(path));
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = "http://127.0.0.1:" + (app.server.address() as { port: number }).port;
  calls = [];
  rpc = { getGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", getTransaction: null, getSignatureStatuses: { value: [null] } };
  Object.assign(config, { executionEnabled: true, executionMode: "wallet", executionNetwork: "mainnet-beta", executionWalletOrigin: ORIGIN, executionWalletBindings: "", executionReconcileRpcUrl: "https://reconcile.onda.test" });
});
afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => { globalThis.fetch = probe; });

function user(existing?: string) {
  const userId = existing ?? id();
  if (!existing) db.prepare("INSERT INTO users VALUES(?,?,?,?)").run(userId, userId + "@onda.test", "!", nowIso());
  const sid = id(), csrf = id();
  db.prepare("INSERT INTO sessions VALUES(?,?,?,?,?)").run(sid, userId, csrf, new Date(Date.now() + 60_000).toISOString(), nowIso());
  const call = async (route: string, body?: unknown, { origin = ORIGIN, auth = true, withCsrf = true } = {}) => {
    const response = await fetch(base + route, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: {
      origin, "content-type": "application/json", ...(auth ? { cookie: "session=" + sid, ...(withCsrf ? { "x-csrf-token": csrf } : {}) } : { authorization: "Bearer token" }),
    } });
    return { status: response.status, body: await response.json() };
  };
  return { userId, sid, call };
}

const challengePath = "/api/v1/execution/wallet-challenge";
const proofPath = "/api/v1/execution/wallet-proof";
const proposalPath = "/api/v1/real/proposals";

describe("policy deny and proof of possession over HTTP", () => {
  it("a public wallet is not an account binding; requires correct session, origin, CSRF and proof before budget", async () => {
    const alice = user(), bob = user();
    config.executionWalletBindings = alice.userId + "=" + walletAddress;
    expect((await bob.call(proposalPath, { walletAddress })).body.error.code).toBe("WALLET_NOT_PROVISIONED");
    expect((await bob.call(challengePath, { walletAddress })).status).toBe(403);
    expect((await alice.call(challengePath, { walletAddress }, { origin: "https://other.test" })).body.error.code).toBe("WALLET_ORIGIN_INVALID");
    expect((await alice.call(challengePath, { walletAddress }, { withCsrf: false })).status).toBe(403);
    expect((await alice.call(challengePath, { walletAddress }, { auth: false })).status).toBe(401);
    expect((await alice.call(proposalPath, { walletAddress })).body.error.code).toBe("WALLET_PROOF_REQUIRED");

    const challenge = await alice.call(challengePath, { walletAddress });
    expect(challenge.body.message).toContain("does not authorize any transaction");
    expect(challenge.body.message).not.toContain(alice.sid);
    const payload = { walletAddress, signature: authSignature(challenge.body.message) };
    expect((await user(alice.userId).call(proofPath, payload)).body.error.code).toBe("WALLET_CHALLENGE_INVALID");
    expect((await alice.call(proofPath, { ...payload, signature: authSignature(challenge.body.message + "!") })).body.error.code).toBe("WALLET_PROOF_INVALID");
    expect((await alice.call(proofPath, payload)).status).toBe(200);
    expect((await alice.call(proofPath, payload)).body.error.code).toBe("WALLET_CHALLENGE_INVALID");

    expect((await alice.call(proposalPath, { walletAddress })).body.error.code).toBe("ROUTE_POLICY_UNAVAILABLE");
    expect((await alice.call("/api/v1/chat/message", { message: "Invertí 10 USD en Apple", execution: "real", walletAddress })).body.error.code).toBe("ROUTE_POLICY_UNAVAILABLE");
    expect((await alice.call("/health")).body).toMatchObject({ executionEnabled: false, executionMode: "paper" });
    expect((await alice.call("/api/v1/execution/status")).body).toMatchObject({ available: false, enabled: false, reservedAtomic: "0" });
    expect(calls).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM quotes").get()?.n).toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM wallets").get()?.n).toBe(0);
    expect(verifyAuditChain(db)).toBe(true);
  });

  it("rejects challenges across network changes, expiry, replacement, and revoked provision", async () => {
    const u = user();
    config.executionWalletBindings = u.userId + "=" + walletAddress;
    const a = await u.call(challengePath, { walletAddress });
    const b = await u.call(challengePath, { walletAddress });
    const raw = (x: any) => ({ walletAddress, signature: authSignature(x.body.message) });
    expect((await u.call(proofPath, raw(a))).body.error.code).toBe("WALLET_PROOF_INVALID");
    config.executionNetwork = "devnet";
    expect((await u.call(proofPath, raw(b))).body.error.code).toBe("WALLET_CHALLENGE_INVALID");
    config.executionNetwork = "mainnet-beta";
    db.prepare("UPDATE wallet_control SET expires_at=0").run();
    expect((await u.call(proofPath, raw(b))).body.error.code).toBe("WALLET_CHALLENGE_INVALID");
    const c = await u.call(challengePath, { walletAddress });
    expect((await u.call(proofPath, raw(c))).status).toBe(200);
    db.prepare("UPDATE wallet_control SET verified_until=0").run();
    expect((await u.call(proposalPath, { walletAddress })).body.error.code).toBe("WALLET_PROOF_REQUIRED");
    config.executionWalletBindings = "";
    expect((await u.call(proposalPath, { walletAddress })).body.error.code).toBe("WALLET_NOT_PROVISIONED");
    expect(calls).toEqual([]);
  });

  it("legacy confirmation endpoints do not hand bytes to a wallet or submit even when owned", async () => {
    const u = user(); const old = legacy(u.userId, "awaiting_signature");
    const url = "/api/v1/confirmations/" + old.cid;
    for (const suffix of ["present", "confirm", "submit"]) {
      const r = await u.call(url + "/" + suffix, {});
      expect(r.body).toMatchObject({ error: { code: "ROUTE_POLICY_UNAVAILABLE" } });
      expect(r.body.transaction).toBeUndefined();
    }
    expect((await user().call(url + "/submit", {})).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

// Nothing here represents a Jupiter swap. An empty v0 message is used only to test byte identity
// in the read-only legacy receipt observer. There are no manufactured SPL credits or successful fills.
function legacy(userId: string, status = "submitted") {
  const cid = id(), orderId = id(), quoteId = id(), wid = id();
  const at = "2026-01-01T00:00:00.000Z";
  const message = new TransactionMessage({ payerKey: pubkey, recentBlockhash: new PublicKey(Buffer.alloc(32, 6)).toBase58(), instructions: [] }).compileToV0Message();
  const unsigned = new VersionedTransaction(message);
  const signed = new VersionedTransaction(message);
  signed.addSignature(pubkey, sign(null, signed.message.serialize(), key.privateKey));
  const signature = base58(signed.signatures[0]);
  db.prepare("INSERT INTO wallets VALUES(?,?,?,?,?,?)").run(wid, userId, "user-wallet", "real", walletAddress, at);
  db.prepare("INSERT INTO quotes VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(quoteId, userId, wid, USDC.mint, REGISTRY[0].mint, "12000000", "500", "490", 50, 0.1, "request", Buffer.from(unsigned.serialize()).toString("base64"), at, at, at);
  db.prepare(`INSERT INTO confirmations(id,user_id,wallet_id,quote_id,mode,status,raw_intent,llm_summary,input_mint,output_mint,symbol,side,amount_in_atomic,quoted_out_atomic,min_out_atomic,slippage_bps,price_impact_pct,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(cid, userId, wid, quoteId, "real", status, "", "", USDC.mint, REGISTRY[0].mint, REGISTRY[0].symbol, "buy", "12000000", "500", "490", 50, 0.1, at);
  db.prepare("INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)").run(orderId, cid, "jupiter", "request", status === "awaiting_signature" ? null : signature, JSON.stringify({ preflight: { network: "mainnet-beta" } }), "pending", at);
  return { cid, orderId, signature, tx: [Buffer.from(signed.serialize()).toString("base64"), "base64"] };
}

describe("legacy observations: no sends, truthful receipts and durable holds", () => {
  it("does not release an expired, unknown attempt; retains it beyond the newest 50, including after reopening the database", async () => {
    const u = user(); const old = legacy(u.userId);
    for (let i = 0; i < 52; i++) {
      db.prepare(`INSERT INTO confirmations(id,user_id,wallet_id,quote_id,mode,status,raw_intent,llm_summary,input_mint,output_mint,symbol,side,amount_in_atomic,quoted_out_atomic,min_out_atomic,slippage_bps,price_impact_pct,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id(),u.userId,"paper",id(),"paper","executed","","",USDC.mint,REGISTRY[0].mint,"SPYx","buy","1","1","1",50,0,nowIso());
    }
    const result = await u.call("/api/v1/transactions");
    expect(result.body.items).toHaveLength(51);
    expect(result.body.items[0]).toMatchObject({ id: old.cid, executionState: "outcome_unknown", finalized: false });
    await reconcileDue(db);
    expect(calls).toEqual(["getGenesisHash", "getTransaction", "getSignatureStatuses"]);
    const reopened = openDb(path);
    try {
      expect(realReservedAtomic(reopened, u.userId)).toBe(12000000n);
      await reconcileDue(reopened);
      expect(calls).toHaveLength(3);
      reopened.prepare("UPDATE confirmations SET amount_in_atomic='invalid' WHERE id=?").run(old.cid);
      expect(realReservedAtomic(reopened)).toBeNull();
    } finally { reopened.close(); }
  });

  it("separates network observation from finality and persists finalized on-chain error with fees", async () => {
    const u = user(); const old = legacy(u.userId);
    rpc.getSignatureStatuses = { value: [{ confirmationStatus: "confirmed", err: { InstructionError: [0, "Invalid"] } }] };
    const url = "/api/v1/confirmations/" + old.cid;
    expect((await u.call(url + "/reconcile", {})).body).toMatchObject({ executionState: "broadcast_observed", finalized: false });
    expect(realReservedAtomic(db)).toBe(12000000n);
    db.prepare("UPDATE execution_observations SET next_check_at=0 WHERE order_id=?").run(old.orderId);
    rpc.getTransaction = { transaction: old.tx, slot: 12, meta: { fee: 5000, err: { InstructionError: [0, "Invalid"] } } };
    await Promise.all([u.call(url + "/reconcile", {}), u.call(url + "/reconcile", {})]);
    expect((await u.call(url)).body).toMatchObject({ executionState: "finalized_error", finalized: true, feeLamports: 5000, slot: 12, errorCode: "ONCHAIN_ERROR" });
    expect(realReservedAtomic(db)).toBe(0n);
    expect(db.prepare("SELECT count(*) AS n FROM audit_log WHERE event='finalized_execution_observed'").get()?.n).toBe(1);
    expect(verifyAuditChain(db)).toBe(true);
  });

  it("does not credit a final record without matching bytes, nor promote a legacy record to success", async () => {
    const u = user(); const old = legacy(u.userId);
    const url = "/api/v1/confirmations/" + old.cid;
    rpc.getGenesisHash = "wrong";
    expect((await u.call(url + "/reconcile", {})).body.executionState).toBe("outcome_unknown");
    expect(calls).toEqual(["getGenesisHash"]);
    db.prepare("UPDATE execution_observations SET next_check_at=0").run();
    rpc.getGenesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    rpc.getTransaction = { transaction: ["AA==", "base64"], slot: 12, meta: { fee: 5000, err: null } };
    expect((await u.call(url + "/reconcile", {})).body.executionState).toBe("outcome_unknown");
    db.prepare("UPDATE execution_observations SET next_check_at=0").run();
    rpc.getTransaction = { transaction: old.tx, slot: 12, meta: { fee: 5000, err: null, preTokenBalances: [], postTokenBalances: [] } };
    expect((await u.call(url + "/reconcile", {})).body).toMatchObject({ executionState: "finalized_discrepancy", finalized: true, errorCode: "ONCHAIN_INPUT_MISMATCH", actualInAtomic: "0" });
    expect((await u.call("/api/v1/transactions")).body.items[0].status).toBe("failed");
    expect(realReservedAtomic(db)).toBe(12000000n);
    expect(calls.every((method) => ["getGenesisHash", "getTransaction"].includes(method))).toBe(true);
  });
});
