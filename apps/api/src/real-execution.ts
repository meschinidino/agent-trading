import { VersionedTransaction } from "@solana/web3.js";
import { appendAudit, nowIso, type DB } from "./db.js";
import { config } from "./config.js";
import { err } from "./services.js";
import { executionRpc } from "./solana.js";
import { requireWalletProof, type WalletContext } from "./wallet-control.js";

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const CHECK_INTERVAL_MS = 30_000;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIG = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

export function base58(bytes: Uint8Array) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}

export function globalBlocker() {
  return { code: "ROUTE_POLICY_UNAVAILABLE", message: "Compras reales bloqueadas: ninguna ruta tiene una política de efectos auditada." };
}

export function refuseRealExecution(): never {
  const b = globalBlocker();
  throw err(b.code, b.message, 403);
}

export function rejectRealProposal(db: DB, context: WalletContext, address: unknown): never {
  requireWalletProof(db, context, address);
  return refuseRealExecution();
}

type Observation = { code: string | null; slot: number | null; fee_lamports: number | null; actual_in_atomic: string | null; actual_out_atomic: string | null };
const orderOf = (db: DB, cid: string) => db.prepare("SELECT o.*, s.code, s.slot AS observed_slot, s.fee_lamports AS observed_fee, s.actual_in_atomic, s.actual_out_atomic FROM orders o LEFT JOIN execution_observations s ON s.order_id=o.id WHERE o.confirmation_id=?").get(cid) as any;
function knownNetwork(order: any) {
  try { return JSON.parse(order?.route_snapshot ?? "null")?.preflight?.network === "mainnet-beta" ? "mainnet-beta" : null; }
  catch { return null; }
}

export function receiptOf(db: DB, c: any) {
  const order = orderOf(db, c.id);
  const ex = order ? db.prepare("SELECT * FROM executions WHERE order_id=? AND mode='real' ORDER BY rowid DESC LIMIT 1").get(order.id) as any : null;
  const candidate = order?.signature_intent ?? ex?.tx_signature;
  const txSignature = typeof candidate === "string" && SIG.test(candidate) ? candidate : null;
  const network = knownNetwork(order);
  const code = order?.code ?? c.error_code ?? null;
  const slot = order?.observed_slot ?? ex?.slot ?? null;
  const feeLamports = order?.observed_fee ?? ex?.fee_lamports ?? null;
  const finalized = slot !== null;
  const state = finalized
    ? code === "ONCHAIN_ERROR" ? "finalized_error" : "finalized_discrepancy"
    : order?.code === "BROADCAST_OBSERVED" ? "broadcast_observed"
    : candidate || ["submitted", "submitting", "executed"].includes(c.status) ? "outcome_unknown"
    : "not_sent";
  const status = state === "outcome_unknown" || state === "broadcast_observed" ? "pending" : state === "not_sent" ? c.status : "failed";
  return {
    id: c.id, status, mode: "real" as const, executionState: state,
    errorCode: code === "BROADCAST_OBSERVED" ? null : code ?? (finalized ? "UNVERIFIED_WIRE_POLICY" : null),
    txSignature, explorerUrl: txSignature && network ? "https://solscan.io/tx/" + txSignature : null,
    slot, feeLamports, actualInAtomic: order?.actual_in_atomic ?? null, actualOutAtomic: order?.actual_out_atomic ?? ex?.actual_out_atomic ?? null,
    minOutAtomic: c.min_out_atomic, finalized, network,
    canReconcile: !!order?.signature_intent && !!txSignature && !!network && !finalized && !!config.executionReconcileRpcUrl,
  };
}

export function realReservedAtomic(db: DB, userId?: string): bigint | null {
  const rows = db.prepare(`SELECT c.* FROM confirmations c WHERE c.mode='real'${userId ? " AND c.user_id=?" : ""}`).all(...(userId ? [userId] : [])) as any[];
  let total = 0n;
  for (const c of rows) {
    const receipt = receiptOf(db, c);
    if (!["outcome_unknown", "broadcast_observed", "finalized_discrepancy"].includes(receipt.executionState)) continue;
    if (typeof c.amount_in_atomic !== "string" || !/^\d{1,20}$/.test(c.amount_in_atomic) || BigInt(c.amount_in_atomic) <= 0n) return null;
    const principal = BigInt(c.amount_in_atomic);
    const seen = /^\d{1,20}$/.test(receipt.actualInAtomic ?? "") ? BigInt(receipt.actualInAtomic) : 0n;
    total += principal > seen ? principal : seen;
  }
  return total;
}

function inspectFinalizedObservation(db: DB, c: any, signature: string, response: any): Observation | null {
  if (!Number.isSafeInteger(response?.slot) || response.slot < 0 || !Number.isSafeInteger(response?.meta?.fee) || response.meta.fee < 0 ||
    !Object.hasOwn(response.meta, "err") || !Array.isArray(response.transaction) || response.transaction[1] !== "base64") return null;
  const q = db.prepare("SELECT transaction_b64 FROM quotes WHERE id=? AND user_id=?").get(c.quote_id, c.user_id) as { transaction_b64: string } | undefined;
  if (!q?.transaction_b64) return null;
  try {
    const signed = VersionedTransaction.deserialize(Buffer.from(response.transaction[0], "base64"));
    const original = VersionedTransaction.deserialize(Buffer.from(q.transaction_b64, "base64"));
    if (signed.version !== 0 || base58(signed.signatures[0]) !== signature ||
      !Buffer.from(signed.message.serialize()).equals(Buffer.from(original.message.serialize()))) return null;
  } catch { return null; }
  const base = { slot: response.slot, fee_lamports: response.meta.fee, actual_in_atomic: null, actual_out_atomic: null };
  if (response.meta.err !== null) return { ...base, code: "ONCHAIN_ERROR" };
  const wallet = db.prepare("SELECT solana_address FROM wallets WHERE id=? AND user_id=? AND mode='real'").get(c.wallet_id, c.user_id) as { solana_address: string } | undefined;
  if (!wallet) return { ...base, code: "UNVERIFIED_WIRE_POLICY" };
  const delta = (mint: string): bigint => {
    const sum = (rows: any[]): bigint => {
      if (!Array.isArray(rows)) throw new Error();
      return rows.filter((b) => b.owner === wallet.solana_address && b.mint === mint).reduce<bigint>((n, b) => {
        if (typeof b.uiTokenAmount?.amount !== "string" || !/^\d{1,20}$/.test(b.uiTokenAmount.amount)) throw new Error();
        return n + BigInt(b.uiTokenAmount.amount);
      }, 0n);
    };
    return sum(response.meta.postTokenBalances) - sum(response.meta.preTokenBalances);
  };
  try {
    const input = -delta(c.input_mint);
    const output = delta(c.output_mint);
    return { ...base, actual_in_atomic: input.toString(), actual_out_atomic: output.toString(),
      code: input !== BigInt(c.amount_in_atomic) ? "ONCHAIN_INPUT_MISMATCH" : output < BigInt(c.min_out_atomic) ? "MINOUT_BREACH" : "UNVERIFIED_WIRE_POLICY" };
  } catch { return { ...base, code: "UNVERIFIED_WIRE_POLICY" }; }
}

export async function reconcileReal(db: DB, confirmationId: string) {
  const c = db.prepare("SELECT * FROM confirmations WHERE id=?").get(confirmationId) as any;
  if (!c || c.mode !== "real") throw err("NOT_REAL", "La confirmación no es real", 409);
  const receipt = receiptOf(db, c);
  if (!receipt.canReconcile || !config.executionReconcileRpcUrl) return receipt;
  const order = orderOf(db, c.id);
  db.prepare("INSERT OR IGNORE INTO execution_observations(order_id) VALUES(?)").run(order.id);
  const now = Date.now();
  const claim = db.prepare("UPDATE execution_observations SET next_check_at=? WHERE order_id=? AND next_check_at<=? AND slot IS NULL")
    .run(now + CHECK_INTERVAL_MS, order.id, now);
  if (!claim.changes) return receipt;
  try {
    if (await executionRpc("getGenesisHash", []) !== MAINNET_GENESIS) return receipt;
    const response = await executionRpc("getTransaction", [receipt.txSignature, { encoding: "base64", maxSupportedTransactionVersion: 0, commitment: "finalized" }]);
    const obs = inspectFinalizedObservation(db, c, receipt.txSignature!, response);
    if (obs) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const changed = db.prepare("UPDATE execution_observations SET code=?,slot=?,fee_lamports=?,actual_in_atomic=?,actual_out_atomic=?,checked_at=? WHERE order_id=? AND slot IS NULL")
          .run(obs.code, obs.slot, obs.fee_lamports, obs.actual_in_atomic, obs.actual_out_atomic, nowIso(), order.id);
        if (changed.changes) appendAudit(db, c.id, c.user_id, "finalized_execution_observed", { ...obs, signature: receipt.txSignature, network: receipt.network });
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    } else if (response === null) {
      const st = await executionRpc("getSignatureStatuses", [[receipt.txSignature], { searchTransactionHistory: true }]);
      if (["processed", "confirmed", "finalized"].includes(st?.value?.[0]?.confirmationStatus)) {
        db.prepare("UPDATE execution_observations SET code='BROADCAST_OBSERVED',checked_at=? WHERE order_id=? AND slot IS NULL").run(nowIso(), order.id);
      }
    }
  } catch { return receiptOf(db, c); }
  return receiptOf(db, c);
}

export async function reconcileDue(db: DB) {
  if (!config.executionReconcileRpcUrl) return;
  const rows = db.prepare(`SELECT c.id FROM confirmations c JOIN orders o ON o.confirmation_id=c.id
    LEFT JOIN execution_observations s ON s.order_id=o.id
    WHERE c.mode='real' AND length(o.signature_intent) BETWEEN 80 AND 90
      AND o.signature_intent NOT GLOB '*[^1-9A-HJ-NP-Za-km-z]*'
      AND json_extract(CASE WHEN json_valid(o.route_snapshot) THEN o.route_snapshot ELSE '{}' END, '$.preflight.network')='mainnet-beta'
      AND COALESCE(s.next_check_at,0)<=? AND s.slot IS NULL
      AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.order_id=o.id AND e.slot IS NOT NULL)
    ORDER BY COALESCE(s.next_check_at,0), o.created_at LIMIT 5`).all(Date.now()) as { id: string }[];
  for (const r of rows) await reconcileReal(db, r.id);
}
