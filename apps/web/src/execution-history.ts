export type ReceiptState = "not_sent" | "outcome_unknown" | "broadcast_observed" | "finalized_error" | "finalized_discrepancy";

export async function refreshAccountViews<Portfolio, Item>(
  loadPortfolio: () => Promise<Portfolio>,
  loadHistory: () => Promise<{ items?: Item[] }>,
  showPortfolio: (portfolio: Portfolio) => void,
  showHistory: (items: Item[]) => void,
) {
  await Promise.allSettled([
    loadPortfolio().then(showPortfolio),
    loadHistory().then(({ items }) => showHistory(items ?? [])),
  ]);
}

export function executionCopy(state: ReceiptState, en: boolean): [string, string] {
  switch (state) {
    case "outcome_unknown": return en
      ? ["Outcome unknown", "A signature or submission attempt was recorded. That does not prove broadcast. Do not submit again."]
      : ["Resultado desconocido", "Hay una firma o un intento registrado. Eso no prueba el envío. No vuelvas a enviar."];
    case "broadcast_observed": return en
      ? ["Seen on network · not reconciled", "Network activity was observed, but there is no verified final receipt. Do not submit again."]
      : ["Vista en la red · sin conciliar", "Se observó actividad en la red, pero no hay recibo final verificado. No vuelvas a enviar."];
    case "finalized_error": return en
      ? ["Finalized with an error", "The transaction failed on-chain. A network fee may have been charged."]
      : ["Finalizada con error", "La transacción falló on-chain. Pudo cobrarse una comisión de red."];
    case "finalized_discrepancy": return en
      ? ["Finalized · review required", "On-chain activity was recorded, but the trade cannot be validated. Check the transaction; do not submit again."]
      : ["Finalizada · requiere revisión", "Hay actividad registrada on-chain, pero no se puede validar la compra. Revisá la transacción; no vuelvas a enviar."];
    case "not_sent": return en
      ? ["No submission recorded", "Real purchases are disabled. Onda will not send this order."]
      : ["Sin envío registrado", "Las compras reales están deshabilitadas. Onda no va a enviar esta orden."];
  }
}
