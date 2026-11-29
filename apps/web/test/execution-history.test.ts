import assert from "node:assert/strict";
import { test } from "node:test";
import { executionCopy, refreshAccountViews } from "../src/execution-history.ts";

test("history renders before an unrelated pending portfolio request settles, and survives failure", async () => {
  const portfolio = Promise.withResolvers<never>();
  const rendered = Promise.withResolvers<unknown>();
  const items = [{ id: "legacy", mode: "real", executionState: "outcome_unknown" }];
  let portfolioRenders = 0;
  const refresh = refreshAccountViews(
    () => portfolio.promise,
    async () => ({ items }),
    () => { portfolioRenders++; },
    (history) => rendered.resolve(history),
  );
  try {
    await Promise.resolve();
    assert.equal(await Promise.race([rendered.promise, Promise.resolve(null)]), items);
  } finally {
    portfolio.reject(new Error("Portfolio unavailable"));
    await refresh;
  }
  assert.equal(portfolioRenders, 0);
});

test("ES/EN distinguish unknown, observed, finalized error and finalized discrepancy", () => {
  for (const en of [true, false]) {
    const unknown = executionCopy("outcome_unknown", en);
    const seen = executionCopy("broadcast_observed", en);
    const error = executionCopy("finalized_error", en);
    const discrepancy = executionCopy("finalized_discrepancy", en);
    assert.equal(new Set([unknown[0], seen[0], error[0], discrepancy[0]]).size, 4);
    assert.match(unknown.join(" "), /does not prove broadcast|no prueba el envío/);
    assert.match(seen.join(" "), /not reconciled|sin conciliar/);
    assert.match(error.join(" "), /fee may have been charged|Pudo cobrarse/);
    assert.match(discrepancy.join(" "), /cannot be validated|no se puede validar/);
    for (const copy of [unknown, seen, discrepancy]) assert.match(copy[1], /Do not submit again|no vuelvas a enviar/i);
  }
});
