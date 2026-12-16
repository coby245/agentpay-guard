//! AgentPay Guard — on-chain allowance for an AI agent (Soroban).
//!
//! The owner funds this contract (a vault) and sets hard limits:
//! a per-transaction cap, a daily cap (UTC day window from ledger
//! timestamp), a merchant allowlist, and optional per-merchant daily
//! sub-caps inside the global caps. The agent can only move money
//! by calling `spend`, and the chain itself rejects anything outside
//! the allowance — even if the agent's host or prompt is compromised.
//! The owner can pause, change limits, rotate/revoke the agent and
//! withdraw remaining funds at any time. Every spend emits an event
//! for audit.
#![no_std]

use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Bytes,
    BytesN, Env,
};

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    Owner,
    Agent,
    Token,
    PerTxCap,
    DailyCap,
    Paused,
    /// (day_index, spent_that_day)
    Spent,
    Merchant(Address),
    /// Per-merchant daily sub-cap in stroops; absent/0 = no sub-cap,
    /// only the global per-tx/daily caps apply.
    MerchantCap(Address),
    /// (day_index, spent_that_day) for one merchant.
    MerchantSpent(Address),
    /// Intent-bound invoice, keyed by its on-chain invoice id (sha256).
    Invoice(BytesN<32>),
    /// When true, direct `spend` is rejected; only mandate-bound
    /// invoices can move funds.
    InvoiceOnly,
    /// Owner-registered buyer mandate, keyed by mandate id (sha256).
    Mandate(BytesN<32>),
}

/// A merchant-issued, intent-bound invoice. The agent may only pay
/// exactly this merchant, exactly this amount, before `expiry_ledger`,
/// and only once — the contract stores the invoice and marks it used.
#[derive(Clone)]
#[contracttype]
pub struct Invoice {
    pub merchant: Address,
    pub amount: i128,
    pub purpose_hash: BytesN<32>,
    pub expiry_ledger: u32,
    pub used: bool,
    /// Buyer mandate this invoice claims against.
    pub mandate_id: BytesN<32>,
}

/// An on-chain purchase mandate registered by the owner (buyer):
/// the agent may only pay invoices from `merchant`, for exactly this
/// `purpose_hash`, up to `max_amount` in total, before `expiry_ledger`.
/// This binds purpose to buyer authority — a merchant (or an injected
/// agent) cannot invent a purpose the buyer never approved.
#[derive(Clone)]
#[contracttype]
pub struct Mandate {
    pub merchant: Address,
    pub purpose_hash: BytesN<32>,
    pub max_amount: i128,
    pub spent: i128,
    pub expiry_ledger: u32,
    pub revoked: bool,
}

#[derive(Clone)]
#[contracttype]
pub struct GuardState {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub per_tx_cap: i128,
    pub daily_cap: i128,
    pub spent_today: i128,
    pub remaining_today: i128,
    pub balance: i128,
    pub paused: bool,
    pub invoice_only: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Paused = 3,
    InvalidAmount = 4,
    MerchantNotAllowed = 5,
    PerTxCapExceeded = 6,
    DailyCapExceeded = 7,
    InsufficientBalance = 8,
    MerchantCapExceeded = 9,
    InvoiceAlreadyUsed = 10,
    InvoiceExpired = 11,
    InvoiceMismatch = 12,
    InvoiceAlreadyRegistered = 13,
    InvoiceNotFound = 14,
    MandateNotFound = 15,
    MandateMismatch = 16,
    MandateExpired = 17,
    MandateExceeded = 18,
    MandateRevoked = 19,
    MandateAlreadyRegistered = 20,
    InvoiceOnlyMode = 21,
}

#[contract]
pub struct AllowanceGuard;

#[contractimpl]
impl AllowanceGuard {
    /// Constructor: owner/agent/token/caps are set atomically at
    /// contract creation, so there is no uninitialized window for a
    /// front-runner to claim ownership between deploy and initialize.
    pub fn __constructor(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        per_tx_cap: i128,
        daily_cap: i128,
        invoice_only: bool,
    ) {
        if per_tx_cap <= 0 || daily_cap <= 0 {
            panic!("caps must be positive");
        }
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Agent, &agent);
        s.set(&DataKey::Token, &token);
        s.set(&DataKey::PerTxCap, &per_tx_cap);
        s.set(&DataKey::DailyCap, &daily_cap);
        s.set(&DataKey::Paused, &false);
        s.set(&DataKey::InvoiceOnly, &invoice_only);
        s.set(&DataKey::Spent, &(0u64, 0i128));
        env.events()
            .publish((symbol_short!("init"), owner), (agent, per_tx_cap, daily_cap));
    }

    /// Owner (or anyone) tops up the agent's allowance vault.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<(), Error> {
        Self::require_init(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        from.require_auth();
        let token_addr: Address = env.storage().instance().get(&DataKey::Token).unwrap();
        token::Client::new(&env, &token_addr).transfer(
            &from,
            &env.current_contract_address(),
            &amount,
        );
        env.events()
            .publish((symbol_short!("deposit"), from), amount);
        Ok(())
    }

    /// Direct agent payment. Rejected with `InvoiceOnlyMode` when the
    /// vault is invoice-only (v4 default): funds may then only move by
    /// paying a mandate-bound invoice via `spend_invoice`.
    pub fn spend(env: Env, merchant: Address, amount: i128) -> Result<i128, Error> {
        Self::require_init(&env)?;
        if env
            .storage()
            .instance()
            .get::<_, bool>(&DataKey::InvoiceOnly)
            .unwrap_or(true)
        {
            return Err(Error::InvoiceOnlyMode);
        }
        Self::spend_inner(&env, merchant, amount)
    }

    /// Owner toggles invoice-only mode.
    pub fn set_invoice_only(env: Env, invoice_only: bool) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage()
            .instance()
            .set(&DataKey::InvoiceOnly, &invoice_only);
        env.events()
            .publish((symbol_short!("inv_only"),), invoice_only);
        Ok(())
    }

    pub fn is_invoice_only(env: Env) -> bool {
        env.storage()
            .instance()
            .get::<_, bool>(&DataKey::InvoiceOnly)
            .unwrap_or(true)
    }

    /// Owner (buyer) registers a purchase mandate on-chain. Only
    /// invoices matching this merchant + purpose, within the remaining
    /// mandate budget and expiry, can ever be paid from the vault.
    pub fn register_mandate(
        env: Env,
        merchant: Address,
        purpose_hash: BytesN<32>,
        max_amount: i128,
        expiry_ledger: u32,
        nonce: u64,
    ) -> Result<BytesN<32>, Error> {
        let owner = Self::require_owner(&env)?;
        let s = env.storage().instance();
        if max_amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if !s
            .get::<_, bool>(&DataKey::Merchant(merchant.clone()))
            .unwrap_or(false)
        {
            return Err(Error::MerchantNotAllowed);
        }
        if expiry_ledger <= env.ledger().sequence() {
            return Err(Error::MandateExpired);
        }
        let mut preimage = Bytes::new(&env);
        preimage.append(&Bytes::from_slice(&env, b"agentpay-mandate"));
        preimage.append(&owner.to_xdr(&env));
        preimage.append(&merchant.clone().to_xdr(&env));
        preimage.append(&Bytes::from_array(&env, &purpose_hash.to_array()));
        preimage.append(&max_amount.to_xdr(&env));
        preimage.append(&expiry_ledger.to_xdr(&env));
        preimage.append(&nonce.to_xdr(&env));
        preimage.append(&env.current_contract_address().to_xdr(&env));
        let mandate_id: BytesN<32> = env.crypto().sha256(&preimage).into();
        if s.has(&DataKey::Mandate(mandate_id.clone())) {
            return Err(Error::MandateAlreadyRegistered);
        }
        s.set(
            &DataKey::Mandate(mandate_id.clone()),
            &Mandate {
                merchant: merchant.clone(),
                purpose_hash,
                max_amount,
                spent: 0,
                expiry_ledger,
                revoked: false,
            },
        );
        env.events().publish(
            (symbol_short!("mandate"), merchant),
            (mandate_id.clone(), max_amount, expiry_ledger),
        );
        Ok(mandate_id)
    }

    /// Owner revokes a mandate: no further invoices against it can be
    /// registered or paid.
    pub fn revoke_mandate(env: Env, mandate_id: BytesN<32>) -> Result<(), Error> {
        Self::require_owner(&env)?;
        let s = env.storage().instance();
        let mut mandate: Mandate = s
            .get(&DataKey::Mandate(mandate_id.clone()))
            .ok_or(Error::MandateNotFound)?;
        mandate.revoked = true;
        s.set(&DataKey::Mandate(mandate_id.clone()), &mandate);
        env.events()
            .publish((symbol_short!("mrevoke"),), mandate_id);
        Ok(())
    }

    pub fn get_mandate(env: Env, mandate_id: BytesN<32>) -> Option<Mandate> {
        env.storage().instance().get(&DataKey::Mandate(mandate_id))
    }

    fn load_live_mandate(env: &Env, mandate_id: &BytesN<32>) -> Result<Mandate, Error> {
        let mandate: Mandate = env
            .storage()
            .instance()
            .get(&DataKey::Mandate(mandate_id.clone()))
            .ok_or(Error::MandateNotFound)?;
        if mandate.revoked {
            return Err(Error::MandateRevoked);
        }
        if env.ledger().sequence() > mandate.expiry_ledger {
            return Err(Error::MandateExpired);
        }
        Ok(mandate)
    }

    fn spend_inner(env: &Env, merchant: Address, amount: i128) -> Result<i128, Error> {
        Self::require_init(env)?;
        let s = env.storage().instance();
        let agent: Address = s.get(&DataKey::Agent).unwrap();
        agent.require_auth();

        if s.get::<_, bool>(&DataKey::Paused).unwrap_or(false) {
            return Err(Error::Paused);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if !s
            .get::<_, bool>(&DataKey::Merchant(merchant.clone()))
            .unwrap_or(false)
        {
            return Err(Error::MerchantNotAllowed);
        }
        let per_tx_cap: i128 = s.get(&DataKey::PerTxCap).unwrap();
        if amount > per_tx_cap {
            return Err(Error::PerTxCapExceeded);
        }
        let daily_cap: i128 = s.get(&DataKey::DailyCap).unwrap();
        let today = env.ledger().timestamp() / 86_400;
        let (day, spent) = s.get::<_, (u64, i128)>(&DataKey::Spent).unwrap_or((0, 0));
        let spent_today = if day == today { spent } else { 0 };
        if spent_today + amount > daily_cap {
            return Err(Error::DailyCapExceeded);
        }
        // Per-merchant daily sub-cap (0/absent = none). Tracked for
        // every merchant, so a cap set mid-day counts earlier spends.
        let merchant_cap: i128 = s
            .get(&DataKey::MerchantCap(merchant.clone()))
            .unwrap_or(0);
        let (m_day, m_spent) = s
            .get::<_, (u64, i128)>(&DataKey::MerchantSpent(merchant.clone()))
            .unwrap_or((0, 0));
        let merchant_spent_today = if m_day == today { m_spent } else { 0 };
        if merchant_cap > 0 && merchant_spent_today + amount > merchant_cap {
            return Err(Error::MerchantCapExceeded);
        }
        let token_addr: Address = s.get(&DataKey::Token).unwrap();
        let token_client = token::Client::new(&env, &token_addr);
        if token_client.balance(&env.current_contract_address()) < amount {
            return Err(Error::InsufficientBalance);
        }

        let new_spent = spent_today + amount;
        s.set(&DataKey::Spent, &(today, new_spent));
        s.set(
            &DataKey::MerchantSpent(merchant.clone()),
            &(today, merchant_spent_today + amount),
        );
        token_client.transfer(&env.current_contract_address(), &merchant, &amount);
        env.events().publish(
            (symbol_short!("spend"), agent, merchant),
            (amount, new_spent, daily_cap - new_spent),
        );
        Ok(daily_cap - new_spent)
    }


    /// Merchant issues an intent-bound invoice on-chain against an
    /// owner-registered buyer mandate. Only an allowlisted merchant can
    /// register, it must authorize the call, and the invoice must match
    /// the mandate's merchant + purpose, fit its remaining budget and
    /// expire no later than the mandate. A merchant cannot invent a
    /// purpose or amount the buyer never mandated. Returns invoice id.
    pub fn register_invoice(
        env: Env,
        merchant: Address,
        amount: i128,
        purpose_hash: BytesN<32>,
        expiry_ledger: u32,
        nonce: u64,
        mandate_id: BytesN<32>,
    ) -> Result<BytesN<32>, Error> {
        Self::require_init(&env)?;
        merchant.require_auth();
        let s = env.storage().instance();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        if !s
            .get::<_, bool>(&DataKey::Merchant(merchant.clone()))
            .unwrap_or(false)
        {
            return Err(Error::MerchantNotAllowed);
        }
        if expiry_ledger <= env.ledger().sequence() {
            return Err(Error::InvoiceExpired);
        }
        let mandate = Self::load_live_mandate(&env, &mandate_id)?;
        if mandate.merchant != merchant || mandate.purpose_hash != purpose_hash {
            return Err(Error::MandateMismatch);
        }
        if expiry_ledger > mandate.expiry_ledger {
            return Err(Error::MandateMismatch);
        }
        if mandate.spent + amount > mandate.max_amount {
            return Err(Error::MandateExceeded);
        }
        let mut preimage = Bytes::new(&env);
        preimage.append(&merchant.clone().to_xdr(&env));
        preimage.append(&amount.to_xdr(&env));
        preimage.append(&Bytes::from_array(&env, &purpose_hash.to_array()));
        preimage.append(&expiry_ledger.to_xdr(&env));
        preimage.append(&nonce.to_xdr(&env));
        preimage.append(&Bytes::from_array(&env, &mandate_id.to_array()));
        preimage.append(&env.current_contract_address().to_xdr(&env));
        let invoice_id: BytesN<32> = env.crypto().sha256(&preimage).into();
        if s.has(&DataKey::Invoice(invoice_id.clone())) {
            return Err(Error::InvoiceAlreadyRegistered);
        }
        s.set(
            &DataKey::Invoice(invoice_id.clone()),
            &Invoice {
                merchant: merchant.clone(),
                amount,
                purpose_hash,
                expiry_ledger,
                used: false,
                mandate_id,
            },
        );
        env.events().publish(
            (symbol_short!("invoice"), merchant),
            (invoice_id.clone(), amount, expiry_ledger),
        );
        Ok(invoice_id)
    }

    /// Agent pays exactly one registered invoice. Merchant and amount
    /// must match the registered intent, the invoice must be unexpired
    /// and unused, and all allowance caps still apply. The invoice is
    /// marked used on-chain before funds move, so replay is rejected
    /// by the contract itself.
    pub fn spend_invoice(
        env: Env,
        invoice_id: BytesN<32>,
        merchant: Address,
        amount: i128,
    ) -> Result<i128, Error> {
        Self::require_init(&env)?;
        let s = env.storage().instance();
        let mut invoice: Invoice = s
            .get(&DataKey::Invoice(invoice_id.clone()))
            .ok_or(Error::InvoiceNotFound)?;
        if invoice.used {
            return Err(Error::InvoiceAlreadyUsed);
        }
        if env.ledger().sequence() > invoice.expiry_ledger {
            return Err(Error::InvoiceExpired);
        }
        if invoice.merchant != merchant || invoice.amount != amount {
            return Err(Error::InvoiceMismatch);
        }
        // The buyer mandate must still be live and have budget left:
        // cumulative spend against one mandate can never exceed its max,
        // even across many individually-valid invoices.
        let mut mandate = Self::load_live_mandate(&env, &invoice.mandate_id)?;
        if mandate.merchant != merchant || mandate.purpose_hash != invoice.purpose_hash {
            return Err(Error::MandateMismatch);
        }
        if mandate.spent + amount > mandate.max_amount {
            return Err(Error::MandateExceeded);
        }
        // Mark used + debit the mandate first; if the spend checks below
        // fail the whole transaction reverts, so this cannot burn a
        // valid invoice or mandate budget.
        invoice.used = true;
        s.set(&DataKey::Invoice(invoice_id.clone()), &invoice);
        mandate.spent += amount;
        s.set(&DataKey::Mandate(invoice.mandate_id.clone()), &mandate);
        let remaining = Self::spend_inner(&env, merchant.clone(), amount)?;
        env.events().publish(
            (symbol_short!("inv_paid"), merchant),
            (invoice_id, amount),
        );
        Ok(remaining)
    }

    /// Read a registered invoice (None if unknown id).
    pub fn get_invoice(env: Env, invoice_id: BytesN<32>) -> Option<Invoice> {
        env.storage().instance().get(&DataKey::Invoice(invoice_id))
    }

    // ---- Owner controls -------------------------------------------------

    pub fn set_allowance(env: Env, per_tx_cap: i128, daily_cap: i128) -> Result<(), Error> {
        Self::require_owner(&env)?;
        if per_tx_cap <= 0 || daily_cap <= 0 {
            return Err(Error::InvalidAmount);
        }
        let s = env.storage().instance();
        s.set(&DataKey::PerTxCap, &per_tx_cap);
        s.set(&DataKey::DailyCap, &daily_cap);
        env.events()
            .publish((symbol_short!("limits"),), (per_tx_cap, daily_cap));
        Ok(())
    }

    /// Rotate or revoke the agent (revoke = point it at a dead address
    /// and/or pause). Only the stored agent can call `spend`.
    pub fn set_agent(env: Env, agent: Address) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage().instance().set(&DataKey::Agent, &agent);
        env.events().publish((symbol_short!("agent"),), agent);
        Ok(())
    }

    pub fn add_merchant(env: Env, merchant: Address) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage()
            .instance()
            .set(&DataKey::Merchant(merchant.clone()), &true);
        env.events()
            .publish((symbol_short!("allow"),), merchant);
        Ok(())
    }

    pub fn remove_merchant(env: Env, merchant: Address) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage()
            .instance()
            .set(&DataKey::Merchant(merchant.clone()), &false);
        env.events()
            .publish((symbol_short!("deny"),), merchant);
        Ok(())
    }

    /// Set (or clear, with `cap == 0`) one merchant's daily sub-cap.
    /// The sub-cap sits inside the global caps: a spend must satisfy
    /// per-tx, global daily, and this merchant's sub-cap. Clearing
    /// does not erase today's tracked spend for the merchant.
    pub fn set_merchant_cap(env: Env, merchant: Address, cap: i128) -> Result<(), Error> {
        Self::require_owner(&env)?;
        if cap < 0 {
            return Err(Error::InvalidAmount);
        }
        let s = env.storage().instance();
        if cap == 0 {
            s.remove(&DataKey::MerchantCap(merchant.clone()));
        } else {
            s.set(&DataKey::MerchantCap(merchant.clone()), &cap);
        }
        env.events()
            .publish((symbol_short!("mcap"), merchant), cap);
        Ok(())
    }

    /// Allowlist a merchant and set its daily sub-cap in one call
    /// (`cap == 0` = allowlisted with no sub-cap).
    pub fn add_merchant_with_cap(
        env: Env,
        merchant: Address,
        cap: i128,
    ) -> Result<(), Error> {
        Self::require_owner(&env)?;
        if cap < 0 {
            return Err(Error::InvalidAmount);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Merchant(merchant.clone()), &true);
        if cap == 0 {
            s.remove(&DataKey::MerchantCap(merchant.clone()));
        } else {
            s.set(&DataKey::MerchantCap(merchant.clone()), &cap);
        }
        env.events()
            .publish((symbol_short!("allow"),), merchant.clone());
        env.events()
            .publish((symbol_short!("mcap"), merchant), cap);
        Ok(())
    }

    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage().instance().set(&DataKey::Paused, &paused);
        env.events().publish((symbol_short!("paused"),), paused);
        Ok(())
    }

    pub fn withdraw(env: Env, to: Address, amount: i128) -> Result<(), Error> {
        let owner = Self::require_owner(&env)?;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let token_addr: Address = env.storage().instance().get(&DataKey::Token).unwrap();
        token::Client::new(&env, &token_addr).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        env.events()
            .publish((symbol_short!("withdraw"), owner), (to, amount));
        Ok(())
    }

    // ---- Views ----------------------------------------------------------

    pub fn is_allowed(env: Env, merchant: Address) -> bool {
        env.storage()
            .instance()
            .get::<_, bool>(&DataKey::Merchant(merchant))
            .unwrap_or(false)
    }

    /// Merchant's daily sub-cap; 0 = no sub-cap (global caps only).
    pub fn get_merchant_cap(env: Env, merchant: Address) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::MerchantCap(merchant))
            .unwrap_or(0)
    }

    /// Amount already spent to this merchant in the current UTC day.
    pub fn get_merchant_spent_today(env: Env, merchant: Address) -> i128 {
        let today = env.ledger().timestamp() / 86_400;
        let (day, spent) = env
            .storage()
            .instance()
            .get::<_, (u64, i128)>(&DataKey::MerchantSpent(merchant))
            .unwrap_or((0, 0));
        if day == today {
            spent
        } else {
            0
        }
    }

    pub fn get_state(env: Env) -> Result<GuardState, Error> {
        Self::require_init(&env)?;
        let s = env.storage().instance();
        let token_addr: Address = s.get(&DataKey::Token).unwrap();
        let daily_cap: i128 = s.get(&DataKey::DailyCap).unwrap();
        let today = env.ledger().timestamp() / 86_400;
        let (day, spent) = s.get::<_, (u64, i128)>(&DataKey::Spent).unwrap_or((0, 0));
        let spent_today = if day == today { spent } else { 0 };
        Ok(GuardState {
            owner: s.get(&DataKey::Owner).unwrap(),
            agent: s.get(&DataKey::Agent).unwrap(),
            token: token_addr.clone(),
            per_tx_cap: s.get(&DataKey::PerTxCap).unwrap(),
            daily_cap,
            spent_today,
            remaining_today: daily_cap - spent_today,
            balance: token::Client::new(&env, &token_addr)
                .balance(&env.current_contract_address()),
            paused: s.get(&DataKey::Paused).unwrap_or(false),
            invoice_only: s.get(&DataKey::InvoiceOnly).unwrap_or(true),
        })
    }

    fn require_init(env: &Env) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Owner) {
            Ok(())
        } else {
            Err(Error::NotInitialized)
        }
    }

    fn require_owner(env: &Env) -> Result<Address, Error> {
        Self::require_init(env)?;
        let owner: Address = env.storage().instance().get(&DataKey::Owner).unwrap();
        owner.require_auth();
        Ok(owner)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger as _};
    use soroban_sdk::token::{StellarAssetClient, TokenClient};

    const XLM: i128 = 10_000_000; // stroops

    fn setup() -> (
        Env,
        AllowanceGuardClient<'static>,
        Address, // owner
        Address, // agent
        Address, // merchant
        Address, // token
    ) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_800_000_000);
        let owner = Address::generate(&env);
        let agent = Address::generate(&env);
        let merchant = Address::generate(&env);
        let token_id = env.register_stellar_asset_contract_v2(owner.clone()).address();
        StellarAssetClient::new(&env, &token_id).mint(&owner, &(1_000 * XLM));
        // Legacy-mode setup (invoice_only=false) for cap/allowlist tests;
        // v4 deployments pass invoice_only=true (see dedicated tests).
        let contract_id = env.register(
            AllowanceGuard,
            (owner.clone(), agent.clone(), token_id.clone(), 10 * XLM, 25 * XLM, false),
        );
        let client = AllowanceGuardClient::new(&env, &contract_id);
        client.add_merchant(&merchant);
        client.deposit(&owner, &(100 * XLM));
        (env, client, owner, agent, merchant, token_id)
    }

    #[test]
    fn spend_within_allowance_pays_merchant() {
        let (env, client, _owner, _agent, merchant, token_id) = setup();
        let remaining = client.spend(&merchant, &(2 * XLM));
        assert_eq!(remaining, 23 * XLM);
        assert_eq!(TokenClient::new(&env, &token_id).balance(&merchant), 2 * XLM);
        let state = client.get_state();
        assert_eq!(state.spent_today, 2 * XLM);
        assert_eq!(state.balance, 98 * XLM);
        assert!(!state.paused);
    }

    #[test]
    fn oversized_spend_is_rejected_by_contract() {
        let (_env, client, _o, _a, merchant, _t) = setup();
        let err = client.try_spend(&merchant, &(50 * XLM)).unwrap_err();
        assert_eq!(err, Ok(Error::PerTxCapExceeded));
    }

    #[test]
    fn stranger_merchant_is_rejected() {
        let (env, client, _o, _a, _m, _t) = setup();
        let stranger = Address::generate(&env);
        let err = client.try_spend(&stranger, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::MerchantNotAllowed));
    }

    #[test]
    fn daily_cap_is_enforced_and_resets_next_day() {
        let (env, client, _o, _a, merchant, _t) = setup();
        client.spend(&merchant, &(10 * XLM));
        client.spend(&merchant, &(10 * XLM));
        let err = client.try_spend(&merchant, &(10 * XLM)).unwrap_err();
        assert_eq!(err, Ok(Error::DailyCapExceeded));
        // Next UTC day: allowance refills.
        env.ledger().set_timestamp(1_800_000_000 + 86_400);
        assert_eq!(client.spend(&merchant, &(10 * XLM)), 15 * XLM);
    }

    #[test]
    fn pause_and_revoke_block_the_agent() {
        let (_env, client, _o, _a, merchant, _t) = setup();
        client.set_paused(&true);
        let err = client.try_spend(&merchant, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::Paused));
        client.set_paused(&false);
        client.remove_merchant(&merchant);
        let err = client.try_spend(&merchant, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::MerchantNotAllowed));
    }

    #[test]
    fn owner_can_withdraw_and_constructor_sets_owner_atomically() {
        let (_env, client, owner, agent, _m, token_id) = setup();
        client.withdraw(&owner, &(40 * XLM));
        let state = client.get_state();
        assert_eq!(state.balance, 60 * XLM);
        // Owner/agent/token come from the constructor: there is no
        // initialize step a front-runner could race after deploy.
        assert_eq!(state.owner, owner);
        assert_eq!(state.agent, agent);
        assert_eq!(state.token, token_id);
    }

    #[test]
    fn merchant_sub_cap_blocks_even_when_global_allowance_remains() {
        // Global: 10 XLM/tx, 25 XLM/day. This merchant: 3 XLM/day.
        let (_env, client, _o, _a, merchant, _t) = setup();
        client.set_merchant_cap(&merchant, &(3 * XLM));
        assert_eq!(client.get_merchant_cap(&merchant), 3 * XLM);
        client.spend(&merchant, &(2 * XLM));
        assert_eq!(client.get_merchant_spent_today(&merchant), 2 * XLM);
        // 2 + 2 > 3 sub-cap, although global spent (2) + 2 << 25.
        let err = client.try_spend(&merchant, &(2 * XLM)).unwrap_err();
        assert_eq!(err, Ok(Error::MerchantCapExceeded));
        // Exactly up to the sub-cap is fine; one stroop over is not.
        client.spend(&merchant, &XLM);
        assert_eq!(client.get_merchant_spent_today(&merchant), 3 * XLM);
        assert_eq!(client.get_state().spent_today, 3 * XLM);
        let err = client.try_spend(&merchant, &1).unwrap_err();
        assert_eq!(err, Ok(Error::MerchantCapExceeded));
    }

    #[test]
    fn merchant_sub_cap_resets_next_day() {
        let (env, client, _o, _a, merchant, _t) = setup();
        client.set_merchant_cap(&merchant, &(3 * XLM));
        client.spend(&merchant, &(3 * XLM));
        let err = client.try_spend(&merchant, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::MerchantCapExceeded));
        env.ledger().set_timestamp(1_800_000_000 + 86_400);
        assert_eq!(client.get_merchant_spent_today(&merchant), 0);
        client.spend(&merchant, &(3 * XLM));
        assert_eq!(client.get_merchant_spent_today(&merchant), 3 * XLM);
    }

    #[test]
    fn merchant_without_sub_cap_spends_under_global_caps_only() {
        let (_env, client, _o, _a, merchant, _t) = setup();
        assert_eq!(client.get_merchant_cap(&merchant), 0);
        client.spend(&merchant, &(10 * XLM));
        client.spend(&merchant, &(10 * XLM));
        // Spend is still tracked per merchant even without a sub-cap.
        assert_eq!(client.get_merchant_spent_today(&merchant), 20 * XLM);
    }

    #[test]
    fn setting_sub_cap_to_zero_removes_the_limit() {
        let (_env, client, _o, _a, merchant, _t) = setup();
        client.set_merchant_cap(&merchant, &(2 * XLM));
        client.spend(&merchant, &(2 * XLM));
        let err = client.try_spend(&merchant, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::MerchantCapExceeded));
        client.set_merchant_cap(&merchant, &0);
        assert_eq!(client.get_merchant_cap(&merchant), 0);
        client.spend(&merchant, &(5 * XLM));
        assert_eq!(client.get_merchant_spent_today(&merchant), 7 * XLM);
    }

    #[test]
    fn add_merchant_with_cap_allowlists_and_caps() {
        let (env, client, _o, _a, _m, _t) = setup();
        let merchant2 = Address::generate(&env);
        client.add_merchant_with_cap(&merchant2, &(4 * XLM));
        assert!(client.is_allowed(&merchant2));
        assert_eq!(client.get_merchant_cap(&merchant2), 4 * XLM);
        client.spend(&merchant2, &(4 * XLM));
        let err = client.try_spend(&merchant2, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::MerchantCapExceeded));
        // Negative caps are rejected by both owner entry points.
        let err = client
            .try_set_merchant_cap(&merchant2, &-XLM)
            .unwrap_err();
        assert_eq!(err, Ok(Error::InvalidAmount));
        let err = client
            .try_add_merchant_with_cap(&merchant2, &-XLM)
            .unwrap_err();
        assert_eq!(err, Ok(Error::InvalidAmount));
    }
    fn purpose(env: &Env) -> BytesN<32> {
        BytesN::from_array(env, &[7u8; 32])
    }

    /// Register a generous buyer mandate, then a merchant invoice
    /// against it (the only way invoices can exist in v4).
    fn reg_invoice(
        env: &Env,
        client: &AllowanceGuardClient<'static>,
        merchant: &Address,
        amount: i128,
        expiry: u32,
        nonce: u64,
    ) -> BytesN<32> {
        let mandate_id = client.register_mandate(
            merchant,
            &purpose(env),
            &(100 * XLM),
            &(expiry + 1_000),
            &nonce,
        );
        client.register_invoice(merchant, &amount, &purpose(env), &expiry, &nonce, &mandate_id)
    }

    #[test]
    fn invoice_bound_spend_pays_exactly_once() {
        let (env, client, _o, _a, merchant, token_id) = setup();
        let expiry = env.ledger().sequence() + 100;
        let id = reg_invoice(&env, &client, &merchant, 2 * XLM, expiry, 42);
        let stored = client.get_invoice(&id).unwrap();
        assert_eq!(stored.merchant, merchant);
        assert_eq!(stored.amount, 2 * XLM);
        assert!(!stored.used);
        let remaining = client.spend_invoice(&id, &merchant, &(2 * XLM));
        assert_eq!(remaining, 23 * XLM);
        assert_eq!(TokenClient::new(&env, &token_id).balance(&merchant), 2 * XLM);
        assert!(client.get_invoice(&id).unwrap().used);
        // Replay of the same invoice is rejected on-chain.
        let err = client.try_spend_invoice(&id, &merchant, &(2 * XLM)).unwrap_err();
        assert_eq!(err, Ok(Error::InvoiceAlreadyUsed));
    }

    #[test]
    fn invoice_amount_or_merchant_tampering_is_rejected() {
        let (env, client, _o, _a, merchant, _t) = setup();
        let expiry = env.ledger().sequence() + 100;
        let id = reg_invoice(&env, &client, &merchant, 2 * XLM, expiry, 43);
        // Agent (or an injector) tries to pay a different amount.
        let err = client.try_spend_invoice(&id, &merchant, &(9 * XLM)).unwrap_err();
        assert_eq!(err, Ok(Error::InvoiceMismatch));
        // Or redirect the same invoice to a stranger.
        let stranger = Address::generate(&env);
        let err = client.try_spend_invoice(&id, &stranger, &(2 * XLM)).unwrap_err();
        assert_eq!(err, Ok(Error::InvoiceMismatch));
        // Failed attempts do not burn the invoice.
        assert!(!client.get_invoice(&id).unwrap().used);
        client.spend_invoice(&id, &merchant, &(2 * XLM));
    }

    #[test]
    fn expired_and_unknown_invoices_are_rejected() {
        let (env, client, _o, _a, merchant, _t) = setup();
        let expiry = env.ledger().sequence() + 5;
        let id = reg_invoice(&env, &client, &merchant, XLM, expiry, 44);
        env.ledger().set_sequence_number(expiry + 1);
        let err = client.try_spend_invoice(&id, &merchant, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::InvoiceExpired));
        let unknown = BytesN::from_array(&env, &[9u8; 32]);
        let err = client.try_spend_invoice(&unknown, &merchant, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::InvoiceNotFound));
        // Registering an already-expired invoice is rejected too.
        let mandate_id = client.register_mandate(
            &merchant, &purpose(&env), &(100 * XLM), &(expiry + 1_000), &45,
        );
        let err = client
            .try_register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &45, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::InvoiceExpired));
    }

    #[test]
    fn invoice_registration_is_merchant_bound_and_unique() {
        let (env, client, _o, _a, merchant, _t) = setup();
        let expiry = env.ledger().sequence() + 100;
        // A non-allowlisted stranger cannot issue invoices.
        let stranger = Address::generate(&env);
        let mandate_id = client.register_mandate(
            &merchant, &purpose(&env), &(100 * XLM), &(expiry + 1_000), &46,
        );
        let err = client
            .try_register_invoice(&stranger, &XLM, &purpose(&env), &expiry, &46, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MerchantNotAllowed));
        // Same intent + nonce + mandate cannot be registered twice.
        client.register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &47, &mandate_id);
        let err = client
            .try_register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &47, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::InvoiceAlreadyRegistered));
    }

    #[test]
    fn invoice_spend_still_obeys_caps() {
        let (env, client, _o, _a, merchant, _t) = setup();
        client.set_merchant_cap(&merchant, &(3 * XLM));
        let expiry = env.ledger().sequence() + 100;
        let id = reg_invoice(&env, &client, &merchant, 5 * XLM, expiry, 48);
        // Invoice is valid intent, but 5 > 3 XLM merchant sub-cap.
        let err = client.try_spend_invoice(&id, &merchant, &(5 * XLM)).unwrap_err();
        assert_eq!(err, Ok(Error::MerchantCapExceeded));
        assert!(!client.get_invoice(&id).unwrap().used);
    }
    #[test]
    fn invoice_only_mode_rejects_direct_spend_but_pays_mandate_invoice() {
        let (env, client, _o, _a, merchant, token_id) = setup();
        client.set_invoice_only(&true);
        assert!(client.is_invoice_only());
        assert!(client.get_state().invoice_only);
        // The v3 bypass is closed: direct spend never moves funds.
        let err = client.try_spend(&merchant, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::InvoiceOnlyMode));
        assert_eq!(TokenClient::new(&env, &token_id).balance(&merchant), 0);
        // Mandate-bound invoice still pays, caps still stack.
        let expiry = env.ledger().sequence() + 100;
        let id = reg_invoice(&env, &client, &merchant, 2 * XLM, expiry, 60);
        assert_eq!(client.spend_invoice(&id, &merchant, &(2 * XLM)), 23 * XLM);
        assert_eq!(TokenClient::new(&env, &token_id).balance(&merchant), 2 * XLM);
        // Owner can turn it back off (explicit, on-chain, auditable).
        client.set_invoice_only(&false);
        client.spend(&merchant, &XLM);
    }

    #[test]
    fn merchant_cannot_issue_invoice_outside_buyer_mandate() {
        let (env, client, _o, _a, merchant, _t) = setup();
        client.set_invoice_only(&true);
        let expiry = env.ledger().sequence() + 100;
        // Buyer mandated: this merchant, purpose [7;32], max 3 XLM.
        let mandate_id = client.register_mandate(
            &merchant, &purpose(&env), &(3 * XLM), &(expiry + 100), &61,
        );
        // Invented purpose -> mismatch.
        let fake_purpose = BytesN::from_array(&env, &[8u8; 32]);
        let err = client
            .try_register_invoice(&merchant, &XLM, &fake_purpose, &expiry, &62, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MandateMismatch));
        // Amount above mandate max -> exceeded.
        let err = client
            .try_register_invoice(&merchant, &(4 * XLM), &purpose(&env), &expiry, &63, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MandateExceeded));
        // Invoice expiring after the mandate -> mismatch.
        let err = client
            .try_register_invoice(&merchant, &XLM, &purpose(&env), &(expiry + 101), &64, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MandateMismatch));
        // Unknown mandate -> not found.
        let unknown = BytesN::from_array(&env, &[3u8; 32]);
        let err = client
            .try_register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &65, &unknown)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MandateNotFound));
        // Mandate for a different (allowlisted) merchant -> mismatch.
        let merchant2 = Address::generate(&env);
        client.add_merchant(&merchant2);
        let err = client
            .try_register_invoice(&merchant2, &XLM, &purpose(&env), &expiry, &66, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MandateMismatch));
    }

    #[test]
    fn mandate_budget_is_cumulative_across_invoices() {
        let (env, client, _o, _a, merchant, _t) = setup();
        client.set_invoice_only(&true);
        let expiry = env.ledger().sequence() + 100;
        let mandate_id = client.register_mandate(
            &merchant, &purpose(&env), &(3 * XLM), &(expiry + 100), &70,
        );
        // Two invoices, each individually within the 3 XLM mandate.
        let id1 = client.register_invoice(&merchant, &(2 * XLM), &purpose(&env), &expiry, &71, &mandate_id);
        let id2 = client.register_invoice(&merchant, &(2 * XLM), &purpose(&env), &expiry, &72, &mandate_id);
        client.spend_invoice(&id1, &merchant, &(2 * XLM));
        assert_eq!(client.get_mandate(&mandate_id).unwrap().spent, 2 * XLM);
        // Second would take cumulative mandate spend to 4 > 3: rejected,
        // and neither the invoice nor the mandate budget is burned.
        let err = client.try_spend_invoice(&id2, &merchant, &(2 * XLM)).unwrap_err();
        assert_eq!(err, Ok(Error::MandateExceeded));
        assert!(!client.get_invoice(&id2).unwrap().used);
        assert_eq!(client.get_mandate(&mandate_id).unwrap().spent, 2 * XLM);
    }

    #[test]
    fn revoked_or_expired_mandate_blocks_registration_and_payment() {
        let (env, client, _o, _a, merchant, _t) = setup();
        client.set_invoice_only(&true);
        let expiry = env.ledger().sequence() + 50;
        let mandate_id = client.register_mandate(
            &merchant, &purpose(&env), &(10 * XLM), &expiry, &80,
        );
        let id = client.register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &81, &mandate_id);
        client.revoke_mandate(&mandate_id);
        // Payment against a revoked mandate is rejected...
        let err = client.try_spend_invoice(&id, &merchant, &XLM).unwrap_err();
        assert_eq!(err, Ok(Error::MandateRevoked));
        // ...and so is registering a fresh invoice against it.
        let err = client
            .try_register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &82, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MandateRevoked));
        // Expiry: mandate dies before payment.
        let mandate2 = client.register_mandate(
            &merchant, &purpose(&env), &(10 * XLM), &expiry, &83,
        );
        let id2 = client.register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &84, &mandate2);
        env.ledger().set_sequence_number(expiry + 1);
        let err = client.try_spend_invoice(&id2, &merchant, &XLM).unwrap_err();
        // Invoice expiry is checked first; both are dead either way.
        assert_eq!(err, Ok(Error::InvoiceExpired));
        // Duplicate mandate registration is rejected.
        client.register_mandate(&merchant, &purpose(&env), &(10 * XLM), &(expiry + 500), &85);
        let err = client
            .try_register_mandate(&merchant, &purpose(&env), &(10 * XLM), &(expiry + 500), &85)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MandateAlreadyRegistered));
    }
}
