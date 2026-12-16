// x402 merchant: pay-per-call endpoint settled in real Circle USDC on Stellar testnet.
// Transport = x402 exact scheme (Coinbase testnet facilitator, fees sponsored).
// Policy (caps/allowlist) lives in the AgentPay Guard Soroban vault — see ../README.md.
import express from "express";
import { paymentMiddlewareFromConfig } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { fileURLToPath } from "node:url";

export const NETWORK = "stellar:testnet";
export const PRICE = "$0.01"; // USDC
export const PAY_TO =
  process.env.X402_PAY_TO ||
  "GCQ4WP3EC5KDXNWZRRBXV4PYBR6TPOSMLRIREZXWFTYTKKSCQCESAW6Q"; // merchant wallet, USDC trustline set
export const FACILITATOR_URL =
  process.env.X402_FACILITATOR_URL || "https://www.x402.org/facilitator";
export const ROUTE_PATH = "/api/premium-signal";

export function createMerchantApp({ price = PRICE, payTo = PAY_TO } = {}) {
  const app = express();
  app.get("/", (_, res) =>
    res.json({ route: ROUTE_PATH, price, network: NETWORK, payTo, facilitator: FACILITATOR_URL }),
  );
  app.use(
    paymentMiddlewareFromConfig(
      {
        [`GET ${ROUTE_PATH}`]: {
          accepts: { scheme: "exact", price, network: NETWORK, payTo },
          description: "Premium XLM market signal (AgentPay Guard x402 demo)",
        },
      },
      new HTTPFacilitatorClient({ url: FACILITATOR_URL }),
      [{ network: NETWORK, server: new ExactStellarScheme() }],
    ),
  );
  app.get(ROUTE_PATH, (_, res) =>
    res.json({
      signal: "XLM momentum: neutral-bullish",
      confidence: 0.62,
      paidVia: "x402 exact / USDC / stellar:testnet",
      servedAt: new Date().toISOString(),
    }),
  );
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.X402_PORT || 4030);
  createMerchantApp().listen(port, () =>
    console.log(`x402 merchant listening on http://localhost:${port}${ROUTE_PATH} (${PRICE} USDC, payTo ${PAY_TO})`),
  );
}
