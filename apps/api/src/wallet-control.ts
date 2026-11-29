import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { appendAudit, type DB } from "./db.js";
import { config } from "./config.js";
import { err } from "./services.js";

const CHALLENGE_MS = 120_000;
const PROOF_MS = 15 * 60_000;
export type WalletContext = { userId: string; sessionId: string; origin: unknown };

function sessionHash(c: WalletContext) {
  return createHash("sha256").update(c.sessionId).digest("hex");
}

function provisioned(db: DB, context: WalletContext, address: unknown) {
  const user = db.prepare("SELECT 1 FROM users WHERE id=? AND NOT EXISTS (SELECT 1 FROM demo_users WHERE user_id=?)").get(context.userId, context.userId);
  if (!user || typeof address !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw err("WALLET_NOT_PROVISIONED", "Wallet no provisionada para esta cuenta", 403);
  try {
    const key = new PublicKey(address);
    if (key.toBase58() !== address || !PublicKey.isOnCurve(key.toBytes())) throw new Error();
  } catch { throw err("WALLET_NOT_PROVISIONED", "Wallet no provisionada para esta cuenta", 403); }
  const bindings = new Map<string, string>();
  for (const pair of config.executionWalletBindings.split(",").filter(Boolean)) {
    const [userId, wallet, extra] = pair.trim().split("=");
    if (!/^[0-9a-f-]{36}$/.test(userId) || !wallet || extra !== undefined || bindings.has(userId) || [...bindings.values()].includes(wallet)) {
      throw err("WALLET_BINDINGS_INVALID", "Provisión de wallets inválida", 503);
    }
    bindings.set(userId, wallet);
  }
  if (bindings.get(context.userId) !== address) throw err("WALLET_NOT_PROVISIONED", "Wallet no provisionada para esta cuenta", 403);
  const origin = config.executionWalletOrigin;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.origin !== origin || context.origin !== origin) throw new Error();
  } catch { throw err("WALLET_ORIGIN_INVALID", "Origen de wallet no autorizado", 403); }
  const network = config.executionNetwork;
  if (network !== "mainnet-beta" && network !== "devnet") throw err("NETWORK_INVALID", "Red de wallet inválida", 403);
  return { address, origin, network, hash: sessionHash(context) };
}

export function createWalletChallenge(db: DB, context: WalletContext, address: unknown) {
  const p = provisioned(db, context, address);
  const expires = Date.now() + CHALLENGE_MS;
  const message = [
    "Onda wallet ownership verification",
    "This message proves wallet control. It does not authorize any transaction.",
    "Origin: " + p.origin, "Network: " + p.network, "Wallet: " + p.address,
    "Onda account: " + context.userId, "Session binding: " + p.hash,
    "Nonce: " + randomBytes(24).toString("hex"), "Expires: " + new Date(expires).toISOString(),
  ].join("\n");
  db.prepare("DELETE FROM wallet_control WHERE expires_at<=? AND (verified_until IS NULL OR verified_until<=?)").run(Date.now(), Date.now());
  db.prepare("INSERT OR REPLACE INTO wallet_control VALUES(?,?,?,?,?,?,?,NULL)").run(p.hash, context.userId, p.address, p.origin, p.network, message, expires);
  return { message, expiresAt: new Date(expires).toISOString() };
}

export function verifyWalletChallenge(db: DB, context: WalletContext, address: unknown, signature: unknown) {
  const p = provisioned(db, context, address);
  const old = db.prepare("SELECT message, expires_at FROM wallet_control WHERE session_hash=? AND user_id=? AND address=? AND origin=? AND network=? AND verified_until IS NULL")
    .get(p.hash, context.userId, p.address, p.origin, p.network) as { message: string; expires_at: number } | undefined;
  if (!old || old.expires_at <= Date.now()) throw err("WALLET_CHALLENGE_INVALID", "El desafío ya se usó o venció", 409);
  const raw = typeof signature === "string" && /^[A-Za-z0-9+/]{86}==$/.test(signature) ? Buffer.from(signature, "base64") : null;
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), new PublicKey(p.address).toBuffer()]);
  if (!raw || raw.toString("base64") !== signature || !verify(null, Buffer.from(old.message), createPublicKey({ key: der, format: "der", type: "spki" }), raw)) throw err("WALLET_PROOF_INVALID", "Firma de control inválida", 403);
  const until = Date.now() + PROOF_MS;
  const claim = db.prepare("UPDATE wallet_control SET verified_until=? WHERE session_hash=? AND message=? AND verified_until IS NULL AND expires_at>?").run(until, p.hash, old.message, Date.now());
  if (!claim.changes) throw err("WALLET_CHALLENGE_INVALID", "El desafío ya se usó o venció", 409);
  appendAudit(db, null, context.userId, "wallet_control_verified", { network: p.network, address: p.address, origin: p.origin });
  return { verifiedUntil: new Date(until).toISOString() };
}

export function requireWalletProof(db: DB, context: WalletContext, address: unknown) {
  const p = provisioned(db, context, address);
  if (!db.prepare("SELECT 1 FROM wallet_control WHERE session_hash=? AND user_id=? AND address=? AND origin=? AND network=? AND verified_until>?")
    .get(p.hash, context.userId, p.address, p.origin, p.network, Date.now())) throw err("WALLET_PROOF_REQUIRED", "Verificá el control de la wallet", 403);
}
