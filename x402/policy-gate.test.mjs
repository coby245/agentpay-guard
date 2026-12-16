// Unit tests for the pure policy evaluation (no network). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluatePolicy } from "./policy-gate.mjs";

const USDC = 10_000_000n;
const policy = {
  token: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  perTxCap: 5n * USDC,
  dailyCap: 10n * USDC,
  spentToday: 2n * USDC,
  remainingToday: 8n * USDC,
  balance: 8n * USDC,
  paused: false,
  merchantAllowed: true,
  merchantCap: 5n * USDC,
  merchantSpentToday: 2n * USDC,
};
const req = (amountStroops, extra = {}) => ({
  amountStroops,
  payTo: "GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q",
  asset: policy.token,
  network: "stellar:testnet",
  ...extra,
});

test("small payment to allowlisted merchant is allowed", () => {
  assert.equal(evaluatePolicy(policy, req(100_000n)).allowed, true);
});

test("over per-tx cap is blocked", () => {
  const r = evaluatePolicy(policy, req(6n * USDC));
  assert.equal(r.allowed, false);
  assert.match(r.reasons.join(), /per-tx cap/);
});

test("non-allowlisted merchant is blocked", () => {
  const r = evaluatePolicy({ ...policy, merchantAllowed: false }, req(100_000n));
  assert.equal(r.allowed, false);
  assert.match(r.reasons.join(), /allowlist/);
});

test("paused vault blocks everything", () => {
  assert.equal(evaluatePolicy({ ...policy, paused: true }, req(100_000n)).allowed, false);
});

test("wrong asset or network is blocked", () => {
  assert.equal(evaluatePolicy(policy, req(100_000n, { asset: "CXXX" })).allowed, false);
  assert.equal(evaluatePolicy(policy, req(100_000n, { network: "stellar:pubnet" })).allowed, false);
});

test("today's approved x402 payments count toward daily and sub-cap", () => {
  // vault spent 2, x402 already approved 2.99 today, merchant sub-cap 5:
  // another 0.02 would exceed the sub-cap even though vault state is stale.
  const r = evaluatePolicy(policy, req(200_000n, { approvedToday: 29_900_000n }));
  assert.equal(r.allowed, false);
  assert.match(r.reasons.join(), /sub-cap/);
});
