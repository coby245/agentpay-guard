import {
  COMMITMENT_VERSION, normalizePurchaseDescriptor,
} from '../sdk/purchase-commitment.mjs';

// Sample service templates. The buyer supplies each merchant's address and origin.
const services = [
  {
    merchantName: 'Market data provider',
    sku: 'premium-market-signal',
    path: '/api/merchant/data',
    priceXLM: 1.5,
    amountBoundStroops: '30000000',
  },
  {
    merchantName: 'Soroban risk analytics provider',
    sku: 'soroban-contract-risk-score',
    path: '/api/risk/score',
    priceXLM: 2.0,
    amountBoundStroops: '40000000',
  },
  {
    merchantName: 'Maritime logistics provider',
    sku: 'maritime-eta-feed',
    path: '/api/logistics/eta',
    priceXLM: 1.0,
    amountBoundStroops: '20000000',
  },
].map((service) => Object.freeze(service));

export function listCatalogServices() {
  return [...services];
}

export function getCatalogService(sku) {
  return services.find((service) => service.sku === sku);
}

/** Build the normalized Stellar Testnet descriptor for a catalog GET request. */
export function buildServiceCommitment({ sku, merchant, asset, expiryLedger, query, origin }) {
  const service = getCatalogService(sku);
  if (!service) throw new RangeError(`unknown catalog SKU: ${sku}`);
  const parsedOrigin = new URL(origin);
  if (!['http:', 'https:'].includes(parsedOrigin.protocol) ||
      parsedOrigin.username || parsedOrigin.password ||
      parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash) {
    throw new TypeError('catalog origin must be an HTTP(S) origin without credentials, path, query, or fragment');
  }
  return normalizePurchaseDescriptor({
    version: COMMITMENT_VERSION,
    network: 'stellar:testnet',
    asset,
    merchant,
    method: 'GET',
    origin: parsedOrigin.origin,
    path: service.path,
    query,
    sku: service.sku,
    amountBoundStroops: service.amountBoundStroops,
    expiryLedger,
  });
}
