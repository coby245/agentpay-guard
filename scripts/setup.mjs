// Create (or load) testnet wallets, fund via Friendbot, print public info only.
import { loadWallets, getBalanceXLM } from '../src/stellar.mjs';
import { store } from '../src/store.mjs';
import { currentPolicy } from '../src/agent.mjs';

const { agent, merchant } = await loadWallets();
if (!store.policy(null)) store.savePolicy(currentPolicy(merchant.publicKey()));
console.log('Agent wallet (testnet):   ', agent.publicKey(), await getBalanceXLM(agent.publicKey()), 'XLM');
console.log('Merchant wallet (testnet):', merchant.publicKey(), await getBalanceXLM(merchant.publicKey()), 'XLM');
console.log('Policy:', JSON.stringify(currentPolicy(merchant.publicKey())));
console.log('Secrets are in .env (gitignored). Run: npm start');
