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

use soroban_sdk::auth::{Context, ContractContext, CustomAccountInterface};
use soroban_sdk::crypto::Hash;
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Bytes,
    BytesN, Env, TryFromVal, Vec,
};

const TTL_THRESHOLD_LEDGERS: u32 = 17_280; // ~1 day at 5s/ledger
const TTL_EXTEND_TO_LEDGERS: u32 = 518_400; // ~30 days at 5s/ledger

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
    Refunded(BytesN<32>),
    /// Optional 32-byte Ed25519 public key authorized by the owner to sign
    /// Soroban custom-account (`__check_auth`) SEP-41/x402 transfers against
    /// registered mandate invoices. Cleared automatically when `set_agent` rotates.
    AgentSigner,
}

/// Custom-account (`__check_auth`) proof attached to `SorobanAddressCredentials.signature`
/// when this vault settles a SEP-41 / x402 `token.transfer(vault, merchant, amount)` directly.
#[derive(Clone)]
#[contracttype]
pub struct X402AuthProof {
    pub invoice_id: BytesN<32>,
    pub signature: BytesN<64>,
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
    pub cancelled: bool,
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
    InvoiceUnpaid = 22,
    InvoiceAlreadyRefunded = 23,
    AgentSignerNotSet = 24,
    UnsupportedAuthContext = 25,
    InvoiceCancelled = 26,
    UnauthorizedCancel = 27,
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
        Self::extend_instance_ttl(&env);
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
        Self::extend_instance_ttl(&env);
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
        Self::extend_instance_ttl(&env);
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
        let p = env.storage().persistent();
        if p.has(&DataKey::Mandate(mandate_id.clone())) {
            return Err(Error::MandateAlreadyRegistered);
        }
        let mkey = DataKey::Mandate(mandate_id.clone());
        p.set(
            &mkey,
            &Mandate {
                merchant: merchant.clone(),
                purpose_hash,
                max_amount,
                spent: 0,
                expiry_ledger,
                revoked: false,
            },
        );
        Self::extend_persistent_ttl(&env, &mkey);
        Self::extend_instance_ttl(&env);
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
        let p = env.storage().persistent();
        let mkey = DataKey::Mandate(mandate_id.clone());
        let mut mandate: Mandate = p
            .get(&mkey)
            .ok_or(Error::MandateNotFound)?;
        mandate.revoked = true;
        p.set(&mkey, &mandate);
        Self::extend_persistent_ttl(&env, &mkey);
        Self::extend_instance_ttl(&env);
        env.events()
            .publish((symbol_short!("mrevoke"),), mandate_id);
        Ok(())
    }

    pub fn get_mandate(env: Env, mandate_id: BytesN<32>) -> Option<Mandate> {
        env.storage().persistent().get(&DataKey::Mandate(mandate_id))
    }

    fn load_live_mandate(env: &Env, mandate_id: &BytesN<32>) -> Result<Mandate, Error> {
        let mandate: Mandate = env
            .storage()
            .persistent()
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
        let new_spent = spent_today
            .checked_add(amount)
            .ok_or(Error::DailyCapExceeded)?;
        if new_spent > daily_cap {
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
        let new_merchant_spent = merchant_spent_today
            .checked_add(amount)
            .ok_or(Error::MerchantCapExceeded)?;
        if merchant_cap > 0 && new_merchant_spent > merchant_cap {
            return Err(Error::MerchantCapExceeded);
        }
        let token_addr: Address = s.get(&DataKey::Token).unwrap();
        let token_client = token::Client::new(&env, &token_addr);
        if token_client.balance(&env.current_contract_address()) < amount {
            return Err(Error::InsufficientBalance);
        }

        s.set(&DataKey::Spent, &(today, new_spent));
        s.set(
            &DataKey::MerchantSpent(merchant.clone()),
            &(today, new_merchant_spent),
        );
        token_client.transfer(&env.current_contract_address(), &merchant, &amount);
        Self::extend_instance_ttl(env);
        let remaining_after = if daily_cap > new_spent {
            daily_cap - new_spent
        } else {
            0
        };
        env.events().publish(
            (symbol_short!("spend"), agent, merchant),
            (amount, new_spent, remaining_after),
        );
        Ok(remaining_after)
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
        let projected_spent = mandate
            .spent
            .checked_add(amount)
            .ok_or(Error::MandateExceeded)?;
        if projected_spent > mandate.max_amount {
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
        let p = env.storage().persistent();
        let ikey = DataKey::Invoice(invoice_id.clone());
        if p.has(&ikey) {
            return Err(Error::InvoiceAlreadyRegistered);
        }
        let mkey = DataKey::Mandate(mandate_id.clone());
        p.set(
            &ikey,
            &Invoice {
                merchant: merchant.clone(),
                amount,
                purpose_hash,
                expiry_ledger,
                used: false,
                cancelled: false,
                mandate_id,
            },
        );
        Self::extend_persistent_ttl(&env, &ikey);
        Self::extend_persistent_ttl(&env, &mkey);
        Self::extend_instance_ttl(&env);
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
        let p = env.storage().persistent();
        let mut invoice: Invoice = p
            .get(&DataKey::Invoice(invoice_id.clone()))
            .ok_or(Error::InvoiceNotFound)?;
        if invoice.used {
            return Err(Error::InvoiceAlreadyUsed);
        }
        if invoice.cancelled {
            return Err(Error::InvoiceCancelled);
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
        let next_mandate_spent = mandate
            .spent
            .checked_add(amount)
            .ok_or(Error::MandateExceeded)?;
        if next_mandate_spent > mandate.max_amount {
            return Err(Error::MandateExceeded);
        }
        // Mark used + debit the mandate first; if the spend checks below
        // fail the whole transaction reverts, so this cannot burn a
        // valid invoice or mandate budget.
        let ikey = DataKey::Invoice(invoice_id.clone());
        let mkey = DataKey::Mandate(invoice.mandate_id.clone());
        invoice.used = true;
        p.set(&ikey, &invoice);
        mandate.spent = next_mandate_spent;
        p.set(&mkey, &mandate);
        Self::extend_persistent_ttl(&env, &ikey);
        Self::extend_persistent_ttl(&env, &mkey);
        let remaining = Self::spend_inner(&env, merchant.clone(), amount)?;
        env.events().publish(
            (symbol_short!("inv_paid"), merchant),
            (invoice_id, amount),
        );
        Ok(remaining)
    }

    /// Surgically cancel a single unpaid invoice (authorized by either the
    /// vault owner or the issuing merchant). Neutralizes a leaked or timed-out
    /// x402 `X402AuthProof` signature before settlement without pausing the
    /// vault or revoking the entire buyer mandate.
    pub fn cancel_invoice(
        env: Env,
        caller: Address,
        invoice_id: BytesN<32>,
    ) -> Result<(), Error> {
        Self::require_init(&env)?;
        caller.require_auth();
        let owner: Address = env
            .storage()
            .instance()
            .get(&DataKey::Owner)
            .ok_or(Error::NotInitialized)?;
        let p = env.storage().persistent();
        let ikey = DataKey::Invoice(invoice_id.clone());
        let mut invoice: Invoice = p.get(&ikey).ok_or(Error::InvoiceNotFound)?;
        if caller != owner && caller != invoice.merchant {
            return Err(Error::UnauthorizedCancel);
        }
        if invoice.used {
            return Err(Error::InvoiceAlreadyUsed);
        }
        if invoice.cancelled {
            return Err(Error::InvoiceCancelled);
        }
        invoice.cancelled = true;
        p.set(&ikey, &invoice);
        Self::extend_persistent_ttl(&env, &ikey);
        Self::extend_instance_ttl(&env);
        env.events()
            .publish((symbol_short!("inv_cncl"), caller), invoice_id);
        Ok(())
    }

    pub fn is_cancelled(env: Env, invoice_id: BytesN<32>) -> bool {
        env.storage()
            .persistent()
            .get::<_, Invoice>(&DataKey::Invoice(invoice_id))
            .map(|inv| inv.cancelled)
            .unwrap_or(false)
    }

    /// Permissionless TTL refresh for the vault instance and optional
    /// persistent mandate / invoice / refund records.
    pub fn bump_ttl(
        env: Env,
        mandate_id: Option<BytesN<32>>,
        invoice_id: Option<BytesN<32>>,
    ) -> Result<(), Error> {
        Self::require_init(&env)?;
        Self::extend_instance_ttl(&env);
        let p = env.storage().persistent();
        if let Some(mid) = mandate_id {
            let mkey = DataKey::Mandate(mid);
            if !p.has(&mkey) {
                return Err(Error::MandateNotFound);
            }
            Self::extend_persistent_ttl(&env, &mkey);
        }
        if let Some(iid) = invoice_id {
            let ikey = DataKey::Invoice(iid.clone());
            if !p.has(&ikey) {
                return Err(Error::InvoiceNotFound);
            }
            Self::extend_persistent_ttl(&env, &ikey);
            let rkey = DataKey::Refunded(iid);
            if p.has(&rkey) {
                Self::extend_persistent_ttl(&env, &rkey);
            }
        }
        Ok(())
    }

    /// Return the full payment to this vault, authorized by the paid merchant.
    /// Gross spending caps stay consumed and the original invoice stays used.
    pub fn refund_invoice(env: Env, invoice_id: BytesN<32>) -> Result<i128, Error> {
        Self::require_init(&env)?;
        let s = env.storage().instance();
        let p = env.storage().persistent();
        let invoice: Invoice = p
            .get(&DataKey::Invoice(invoice_id.clone()))
            .ok_or(Error::InvoiceNotFound)?;
        if !invoice.used {
            return Err(Error::InvoiceUnpaid);
        }
        let key = DataKey::Refunded(invoice_id.clone());
        if p.has(&key) {
            return Err(Error::InvoiceAlreadyRefunded);
        }
        invoice.merchant.require_auth();
        let asset: Address = s.get(&DataKey::Token).ok_or(Error::NotInitialized)?;
        p.set(&key, &true);
        Self::extend_persistent_ttl(&env, &key);
        Self::extend_persistent_ttl(&env, &DataKey::Invoice(invoice_id.clone()));
        Self::extend_instance_ttl(&env);
        token::Client::new(&env, &asset).transfer(
            &invoice.merchant, &env.current_contract_address(), &invoice.amount,
        );
        env.events().publish(
            (symbol_short!("refund"), invoice.merchant), (invoice_id, invoice.amount),
        );
        Ok(invoice.amount)
    }

    pub fn is_refunded(env: Env, invoice_id: BytesN<32>) -> bool {
        env.storage().persistent().has(&DataKey::Refunded(invoice_id))
    }

    /// Read a registered invoice (None if unknown id).
    pub fn get_invoice(env: Env, invoice_id: BytesN<32>) -> Option<Invoice> {
        env.storage().persistent().get(&DataKey::Invoice(invoice_id))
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
        Self::extend_instance_ttl(&env);
        env.events()
            .publish((symbol_short!("limits"),), (per_tx_cap, daily_cap));
        Ok(())
    }

    /// Rotate or revoke the agent (revoke = point it at a dead address
    /// and/or pause). Only the stored agent can call `spend`.
    /// Also clears any registered Ed25519 `AgentSigner` so a rotated key
    /// cannot retain custom-account (`__check_auth`) signing authority.
    pub fn set_agent(env: Env, agent: Address) -> Result<(), Error> {
        Self::require_owner(&env)?;
        let s = env.storage().instance();
        s.set(&DataKey::Agent, &agent);
        s.remove(&DataKey::AgentSigner);
        Self::extend_instance_ttl(&env);
        env.events().publish((symbol_short!("agent"),), agent);
        Ok(())
    }

    /// Owner registers the 32-byte Ed25519 public key allowed to sign
    /// Soroban custom-account (`__check_auth`) SEP-41 / x402 transfer
    /// authorizations on behalf of this vault. Every such transfer still
    /// requires a live buyer mandate and unused registered invoice.
    pub fn set_agent_signer(env: Env, agent_pubkey: BytesN<32>) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage()
            .instance()
            .set(&DataKey::AgentSigner, &agent_pubkey);
        Self::extend_instance_ttl(&env);
        env.events()
            .publish((symbol_short!("asigner"),), agent_pubkey);
        Ok(())
    }

    /// Owner clears the custom-account Ed25519 signer, immediately disabling
    /// `__check_auth` x402 transfers without pausing `spend_invoice`.
    pub fn clear_agent_signer(env: Env) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage().instance().remove(&DataKey::AgentSigner);
        Self::extend_instance_ttl(&env);
        env.events().publish((symbol_short!("csigner"),), true);
        Ok(())
    }

    pub fn get_agent_signer(env: Env) -> Option<BytesN<32>> {
        env.storage().instance().get(&DataKey::AgentSigner)
    }

    pub fn add_merchant(env: Env, merchant: Address) -> Result<(), Error> {
        Self::require_owner(&env)?;
        let s = env.storage().instance();
        s.set(&DataKey::Merchant(merchant.clone()), &true);
        // Pre-allocate the per-merchant daily counter slot at allowlist time (paid
        // once by the owner) so even the very first cold `__check_auth` x402
        // settlement causes zero `ContractInstance` byte growth (~20.4k stroops,
        // well below @x402/stellar's 50,000-stroop facilitator ceiling).
        if !s.has(&DataKey::MerchantSpent(merchant.clone())) {
            s.set(&DataKey::MerchantSpent(merchant.clone()), &(0u64, 0i128));
        }
        Self::extend_instance_ttl(&env);
        env.events()
            .publish((symbol_short!("allow"),), merchant);
        Ok(())
    }

    pub fn remove_merchant(env: Env, merchant: Address) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage()
            .instance()
            .set(&DataKey::Merchant(merchant.clone()), &false);
        Self::extend_instance_ttl(&env);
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
        Self::extend_instance_ttl(&env);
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
        if !s.has(&DataKey::MerchantSpent(merchant.clone())) {
            s.set(&DataKey::MerchantSpent(merchant.clone()), &(0u64, 0i128));
        }
        if cap == 0 {
            s.remove(&DataKey::MerchantCap(merchant.clone()));
        } else {
            s.set(&DataKey::MerchantCap(merchant.clone()), &cap);
        }
        Self::extend_instance_ttl(&env);
        env.events()
            .publish((symbol_short!("allow"),), merchant.clone());
        env.events()
            .publish((symbol_short!("mcap"), merchant), cap);
        Ok(())
    }

    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage().instance().set(&DataKey::Paused, &paused);
        Self::extend_instance_ttl(&env);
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
        Self::extend_instance_ttl(&env);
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
        let remaining_today = if daily_cap > spent_today {
            daily_cap - spent_today
        } else {
            0
        };
        Ok(GuardState {
            owner: s.get(&DataKey::Owner).unwrap(),
            agent: s.get(&DataKey::Agent).unwrap(),
            token: token_addr.clone(),
            per_tx_cap: s.get(&DataKey::PerTxCap).unwrap(),
            daily_cap,
            spent_today,
            remaining_today,
            balance: token::Client::new(&env, &token_addr)
                .balance(&env.current_contract_address()),
            paused: s.get(&DataKey::Paused).unwrap_or(false),
            invoice_only: s.get(&DataKey::InvoiceOnly).unwrap_or(true),
        })
    }

    fn extend_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_TO_LEDGERS);
    }

    fn extend_persistent_ttl(env: &Env, key: &DataKey) {
        env.storage()
            .persistent()
            .extend_ttl(key, TTL_THRESHOLD_LEDGERS, TTL_EXTEND_TO_LEDGERS);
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

    /// Shared on-chain invoice + mandate + allowance debit used by `__check_auth`
    /// so custom-account SEP-41 / x402 `token.transfer(vault, merchant, amount)`
    /// settlements enforce the exact same buyer mandate (merchant + canonical
    /// SKU/query commitment hash + cumulative budget), one-time invoice replay
    /// guard, merchant allowlist, and per-tx / daily / per-merchant caps.
    /// Does not emit a contract event or perform an inner transfer because the
    /// outer SEP-41 `transfer` executes and emits the sole transfer event
    /// required by standard x402 facilitators.
    fn authorize_invoice_transfer(
        env: &Env,
        invoice_id: &BytesN<32>,
        merchant: &Address,
        amount: i128,
    ) -> Result<(), Error> {
        let s = env.storage().instance();
        if s.get::<_, bool>(&DataKey::Paused).unwrap_or(false) {
            return Err(Error::Paused);
        }
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let p = env.storage().persistent();
        let mut invoice: Invoice = p
            .get(&DataKey::Invoice(invoice_id.clone()))
            .ok_or(Error::InvoiceNotFound)?;
        if invoice.used {
            return Err(Error::InvoiceAlreadyUsed);
        }
        if invoice.cancelled {
            return Err(Error::InvoiceCancelled);
        }
        if env.ledger().sequence() > invoice.expiry_ledger {
            return Err(Error::InvoiceExpired);
        }
        if &invoice.merchant != merchant || invoice.amount != amount {
            return Err(Error::InvoiceMismatch);
        }
        let mut mandate = Self::load_live_mandate(env, &invoice.mandate_id)?;
        if &mandate.merchant != merchant || mandate.purpose_hash != invoice.purpose_hash {
            return Err(Error::MandateMismatch);
        }
        let next_mandate_spent = mandate
            .spent
            .checked_add(amount)
            .ok_or(Error::MandateExceeded)?;
        if next_mandate_spent > mandate.max_amount {
            return Err(Error::MandateExceeded);
        }
        if !s
            .get::<_, bool>(&DataKey::Merchant(merchant.clone()))
            .unwrap_or(false)
        {
            return Err(Error::MerchantNotAllowed);
        }
        let per_tx_cap: i128 = s.get(&DataKey::PerTxCap).ok_or(Error::NotInitialized)?;
        if amount > per_tx_cap {
            return Err(Error::PerTxCapExceeded);
        }
        let daily_cap: i128 = s.get(&DataKey::DailyCap).ok_or(Error::NotInitialized)?;
        let today = env.ledger().timestamp() / 86_400;
        let (day, spent) = s.get::<_, (u64, i128)>(&DataKey::Spent).unwrap_or((0, 0));
        let spent_today = if day == today { spent } else { 0 };
        let new_spent = spent_today
            .checked_add(amount)
            .ok_or(Error::DailyCapExceeded)?;
        if new_spent > daily_cap {
            return Err(Error::DailyCapExceeded);
        }
        let merchant_cap: i128 = s
            .get(&DataKey::MerchantCap(merchant.clone()))
            .unwrap_or(0);
        let (m_day, m_spent) = s
            .get::<_, (u64, i128)>(&DataKey::MerchantSpent(merchant.clone()))
            .unwrap_or((0, 0));
        let merchant_spent_today = if m_day == today { m_spent } else { 0 };
        let new_merchant_spent = merchant_spent_today
            .checked_add(amount)
            .ok_or(Error::MerchantCapExceeded)?;
        if merchant_cap > 0 && new_merchant_spent > merchant_cap {
            return Err(Error::MerchantCapExceeded);
        }
        // Note: never call `token_addr.balance()` inside `__check_auth` because
        // `token_addr.transfer()` is already on the active Soroban call stack and
        // Soroban forbids contract re-entry; the outer SEP-41 `transfer` enforces
        // vault balance atomically right after `from.require_auth()` returns.

        invoice.used = true;
        p.set(&DataKey::Invoice(invoice_id.clone()), &invoice);
        mandate.spent = next_mandate_spent;
        p.set(&DataKey::Mandate(invoice.mandate_id), &mandate);
        s.set(&DataKey::Spent, &(today, new_spent));
        s.set(
            &DataKey::MerchantSpent(merchant.clone()),
            &(today, new_merchant_spent),
        );
        Ok(())
    }
}

#[contractimpl]
impl CustomAccountInterface for AllowanceGuard {
    type Signature = X402AuthProof;
    type Error = Error;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        proof: X402AuthProof,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Error> {
        Self::require_init(&env)?;
        let s = env.storage().instance();
        if s.get::<_, bool>(&DataKey::Paused).unwrap_or(false) {
            return Err(Error::Paused);
        }
        let agent_pubkey: BytesN<32> = s
            .get(&DataKey::AgentSigner)
            .ok_or(Error::AgentSignerNotSet)?;
        let mut signing_preimage = Bytes::from_slice(&env, b"agentpay-x402-v1");
        signing_preimage.append(&signature_payload.into());
        signing_preimage.append(&Bytes::from_array(&env, &proof.invoice_id.to_array()));
        let signing_digest: Bytes = env.crypto().sha256(&signing_preimage).into();
        env.crypto()
            .ed25519_verify(&agent_pubkey, &signing_digest, &proof.signature);

        if auth_contexts.len() != 1 {
            return Err(Error::UnsupportedAuthContext);
        }
        let token_addr: Address = s.get(&DataKey::Token).ok_or(Error::NotInitialized)?;
        let (merchant, amount) = match auth_contexts.get(0).unwrap() {
            Context::Contract(ContractContext {
                contract,
                fn_name,
                args,
            }) => {
                if contract != token_addr
                    || fn_name != symbol_short!("transfer")
                    || args.len() != 3
                {
                    return Err(Error::UnsupportedAuthContext);
                }
                let from = Address::try_from_val(&env, &args.get(0).unwrap())
                    .map_err(|_| Error::UnsupportedAuthContext)?;
                if from != env.current_contract_address() {
                    return Err(Error::UnsupportedAuthContext);
                }
                let to = Address::try_from_val(&env, &args.get(1).unwrap())
                    .map_err(|_| Error::UnsupportedAuthContext)?;
                let amt = i128::try_from_val(&env, &args.get(2).unwrap())
                    .map_err(|_| Error::UnsupportedAuthContext)?;
                (to, amt)
            }
            Context::CreateContractHostFn(_) | Context::CreateContractWithCtorHostFn(_) => {
                return Err(Error::UnsupportedAuthContext);
            }
        };

        Self::authorize_invoice_transfer(&env, &proof.invoice_id, &merchant, amount)
    }
}

#[cfg(test)]
mod test {
    extern crate std;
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
    fn refund_requires_the_original_merchants_authorization() {
        let (env, client, _, _, merchant, token_id) = setup();
        let id = reg_invoice(&env, &client, &merchant, 2 * XLM, env.ledger().sequence() + 100, 43);
        client.spend_invoice(&id, &merchant, &(2 * XLM));
        env.mock_auths(&[]);
        assert!(client.try_refund_invoice(&id).is_err());
        assert!(!client.is_refunded(&id));
        assert_eq!(TokenClient::new(&env, &token_id).balance(&merchant), 2 * XLM);
    }

    #[test]
    fn refund_once_to_original_vault_without_reopening_budget() {
        let (env, client, _, _, merchant, token_id) = setup();
        let id = reg_invoice(&env, &client, &merchant, 2 * XLM, env.ledger().sequence() + 100, 42);
        assert_eq!(client.try_refund_invoice(&id).unwrap_err(), Ok(Error::InvoiceUnpaid));
        client.spend_invoice(&id, &merchant, &(2 * XLM));
        let mandate = client.get_invoice(&id).unwrap().mandate_id;
        client.revoke_mandate(&mandate);
        assert_eq!(client.refund_invoice(&id), 2 * XLM);
        assert_eq!(env.auths()[0].0, merchant);
        assert!(client.is_refunded(&id));
        assert_eq!(TokenClient::new(&env, &token_id).balance(&merchant), 0);
        assert_eq!(client.get_state().balance, 100 * XLM);
        assert_eq!(client.get_state().spent_today, 2 * XLM);
        assert_eq!(client.get_mandate(&mandate).unwrap().spent, 2 * XLM);
        assert_eq!(client.try_refund_invoice(&id).unwrap_err(), Ok(Error::InvoiceAlreadyRefunded));
        assert_eq!(client.try_spend_invoice(&id, &merchant, &(2 * XLM)).unwrap_err(), Ok(Error::InvoiceAlreadyUsed));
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

    #[test]
    fn i128_boundary_overflow_returns_mandate_exceeded_without_trap() {
        let (env, client, _o, _a, merchant, _t) = setup();
        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &i128::MAX,
            &(expiry + 100),
            &91,
        );
        let first = client.register_invoice(&merchant, &1, &purpose(&env), &expiry, &92, &mandate_id);
        client.spend_invoice(&first, &merchant, &1);
        let err = client
            .try_register_invoice(&merchant, &i128::MAX, &purpose(&env), &expiry, &93, &mandate_id)
            .unwrap_err();
        assert_eq!(err, Ok(Error::MandateExceeded));
    }

    #[test]
    fn persistent_invoices_and_refunds_do_not_bloat_contract_instance() {
        let (env, client, _o, _a, merchant, _t) = setup();
        let expiry = env.ledger().sequence() + 500;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(100 * XLM),
            &(expiry + 100),
            &95,
        );
        // Perform first spend+refund so daily Spent/MerchantSpent instance keys exist.
        let id0 = client.register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &100, &mandate_id);
        client.spend_invoice(&id0, &merchant, &XLM);
        client.refund_invoice(&id0);
        assert!(client.is_refunded(&id0));

        let size_after_one = env.as_contract(&client.address, || {
            env.storage().instance().get::<_, Address>(&DataKey::Owner).unwrap().to_xdr(&env).len()
        });
        assert!(size_after_one > 0);

        for n in 101u64..115u64 {
            let id = client.register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &n, &mandate_id);
            client.spend_invoice(&id, &merchant, &XLM);
            assert_eq!(client.refund_invoice(&id), XLM);
            assert!(client.is_refunded(&id));
            env.as_contract(&client.address, || {
                assert!(!env.storage().instance().has(&DataKey::Invoice(id.clone())));
                assert!(!env.storage().instance().has(&DataKey::Refunded(id.clone())));
                assert!(env.storage().persistent().has(&DataKey::Invoice(id.clone())));
                assert!(env.storage().persistent().has(&DataKey::Refunded(id)));
            });
        }
        assert_eq!(client.get_state().balance, 100 * XLM);
    }

    // Deterministic Ed25519 test keypair (seed = [7u8; 32]) signing the domain-separated
    // x402 preimage `sha256("agentpay-x402-v1" || signature_payload || invoice_id)`.
    const TEST_ED25519_SEED: [u8; 32] = [7u8; 32];
    const TEST_ED25519_PAYLOAD: [u8; 32] = [0x42u8; 32];

    fn test_agent_pubkey(env: &Env) -> BytesN<32> {
        use ed25519_dalek::SigningKey;
        let sk = SigningKey::from_bytes(&TEST_ED25519_SEED);
        BytesN::from_array(env, &sk.verifying_key().to_bytes())
    }

    fn sign_x402_proof(env: &Env, payload: &BytesN<32>, invoice_id: &BytesN<32>) -> X402AuthProof {
        use ed25519_dalek::{Signer, SigningKey};
        let mut preimage = Bytes::from_slice(env, b"agentpay-x402-v1");
        preimage.append(&Bytes::from_array(env, &payload.to_array()));
        preimage.append(&Bytes::from_array(env, &invoice_id.to_array()));
        let digest: BytesN<32> = env.crypto().sha256(&preimage).into();
        let sk = SigningKey::from_bytes(&TEST_ED25519_SEED);
        let sig = sk.sign(&digest.to_array()).to_bytes();
        X402AuthProof {
            invoice_id: invoice_id.clone(),
            signature: BytesN::from_array(env, &sig),
        }
    }

    fn transfer_ctx(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) -> Vec<Context> {
        use soroban_sdk::{vec, IntoVal, Symbol};
        vec![
            env,
            Context::Contract(ContractContext {
                contract: token.clone(),
                fn_name: Symbol::new(env, "transfer"),
                args: vec![env, from.into_val(env), to.into_val(env), amount.into_val(env)],
            }),
        ]
    }

    #[test]
    fn x402_check_auth_approves_mandated_invoice_transfer_and_allows_refund() {
        use soroban_sdk::IntoVal;
        let (env, client, _o, _a, merchant, token_id) = setup();
        client.set_invoice_only(&true);
        let pubkey = test_agent_pubkey(&env);
        client.set_agent_signer(&pubkey);
        assert_eq!(client.get_agent_signer(), Some(pubkey));

        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(10 * XLM),
            &(expiry + 100),
            &201,
        );
        let invoice_id = client.register_invoice(
            &merchant,
            &(2 * XLM),
            &purpose(&env),
            &expiry,
            &202,
            &mandate_id,
        );

        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let proof = sign_x402_proof(&env, &payload, &invoice_id);
        let contexts = transfer_ctx(&env, &token_id, &client.address, &merchant, 2 * XLM);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.into_val(&env),
                &contexts,
            ),
            Ok(())
        );

        // Invoice is marked used and cumulative mandate + daily spend are debited.
        assert!(client.get_invoice(&invoice_id).unwrap().used);
        assert_eq!(client.get_mandate(&mandate_id).unwrap().spent, 2 * XLM);
        assert_eq!(client.get_state().spent_today, 2 * XLM);
        assert_eq!(client.get_merchant_spent_today(&merchant), 2 * XLM);

        // Simulate the outer SAC transfer completing so merchant holds the 2 XLM,
        // then verify refund_invoice returns the 2 XLM back to the vault while
        // preserving cumulative spend caps.
        TokenClient::new(&env, &token_id).transfer(&client.address, &merchant, &(2 * XLM));
        assert_eq!(client.get_state().balance, 98 * XLM);
        assert_eq!(client.refund_invoice(&invoice_id), 2 * XLM);
        assert!(client.is_refunded(&invoice_id));
        assert_eq!(client.get_state().balance, 100 * XLM);
        assert_eq!(client.get_mandate(&mandate_id).unwrap().spent, 2 * XLM);
    }

    #[test]
    fn x402_check_auth_rejects_replay_mismatch_caps_and_paused() {
        use soroban_sdk::IntoVal;
        let (env, client, _o, _a, merchant, token_id) = setup();
        client.set_invoice_only(&true);
        client.set_agent_signer(&test_agent_pubkey(&env));
        client.set_merchant_cap(&merchant, &(3 * XLM));

        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(3 * XLM),
            &(expiry + 100),
            &210,
        );
        let id1 = client.register_invoice(
            &merchant,
            &(2 * XLM),
            &purpose(&env),
            &expiry,
            &211,
            &mandate_id,
        );
        let id2 = client.register_invoice(
            &merchant,
            &(2 * XLM),
            &purpose(&env),
            &expiry,
            &212,
            &mandate_id,
        );
        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let proof1 = sign_x402_proof(&env, &payload, &id1);
        let proof2 = sign_x402_proof(&env, &payload, &id2);

        // Wrong amount -> InvoiceMismatch
        let bad_amt = transfer_ctx(&env, &token_id, &client.address, &merchant, XLM);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof1.clone().into_val(&env),
                &bad_amt,
            ),
            Err(Ok(Error::InvoiceMismatch))
        );

        // Wrong merchant -> InvoiceMismatch
        let other_merchant = Address::generate(&env);
        client.add_merchant(&other_merchant);
        let bad_merch = transfer_ctx(&env, &token_id, &client.address, &other_merchant, 2 * XLM);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof1.clone().into_val(&env),
                &bad_merch,
            ),
            Err(Ok(Error::InvoiceMismatch))
        );

        // Paused -> Paused
        client.set_paused(&true);
        let ok_ctx = transfer_ctx(&env, &token_id, &client.address, &merchant, 2 * XLM);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof1.clone().into_val(&env),
                &ok_ctx,
            ),
            Err(Ok(Error::Paused))
        );
        client.set_paused(&false);

        // First settlement succeeds (2 of 3 XLM mandate used)
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof1.clone().into_val(&env),
                &ok_ctx,
            ),
            Ok(())
        );

        // Replay of id1 -> InvoiceAlreadyUsed
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof1.into_val(&env),
                &ok_ctx,
            ),
            Err(Ok(Error::InvoiceAlreadyUsed))
        );

        // id2 would push mandate spent to 4 > 3 XLM -> MandateExceeded
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof2.into_val(&env),
                &ok_ctx,
            ),
            Err(Ok(Error::MandateExceeded))
        );
        assert!(!client.get_invoice(&id2).unwrap().used);
    }

    #[test]
    fn x402_check_auth_rejects_non_transfer_wrong_token_and_batched_contexts() {
        use soroban_sdk::{vec, IntoVal, Symbol};
        let (env, client, _o, _a, merchant, token_id) = setup();
        client.set_agent_signer(&test_agent_pubkey(&env));
        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(10 * XLM),
            &(expiry + 100),
            &220,
        );
        let invoice_id = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &221,
            &mandate_id,
        );
        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let proof = sign_x402_proof(&env, &payload, &invoice_id);

        // 1. approve instead of transfer -> UnsupportedAuthContext
        let approve_ctx = vec![
            &env,
            Context::Contract(ContractContext {
                contract: token_id.clone(),
                fn_name: Symbol::new(&env, "approve"),
                args: vec![
                    &env,
                    client.address.clone().into_val(&env),
                    merchant.clone().into_val(&env),
                    XLM.into_val(&env),
                ],
            }),
        ];
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.clone().into_val(&env),
                &approve_ctx,
            ),
            Err(Ok(Error::UnsupportedAuthContext))
        );

        // 2. wrong token contract -> UnsupportedAuthContext
        let fake_token = Address::generate(&env);
        let wrong_token_ctx = transfer_ctx(&env, &fake_token, &client.address, &merchant, XLM);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.clone().into_val(&env),
                &wrong_token_ctx,
            ),
            Err(Ok(Error::UnsupportedAuthContext))
        );

        // 3. wrong `from` address -> UnsupportedAuthContext
        let wrong_from = Address::generate(&env);
        let wrong_from_ctx = transfer_ctx(&env, &token_id, &wrong_from, &merchant, XLM);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.clone().into_val(&env),
                &wrong_from_ctx,
            ),
            Err(Ok(Error::UnsupportedAuthContext))
        );

        // 4. batched (2) contexts in one auth entry -> UnsupportedAuthContext
        let one = Context::Contract(ContractContext {
            contract: token_id,
            fn_name: Symbol::new(&env, "transfer"),
            args: vec![
                &env,
                client.address.clone().into_val(&env),
                merchant.into_val(&env),
                XLM.into_val(&env),
            ],
        });
        let batched = vec![&env, one.clone(), one];
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.into_val(&env),
                &batched,
            ),
            Err(Ok(Error::UnsupportedAuthContext))
        );
    }

    #[test]
    fn x402_check_auth_rejects_unset_cleared_or_rotated_signer() {
        use soroban_sdk::IntoVal;
        let (env, client, _o, _a, merchant, token_id) = setup();
        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(10 * XLM),
            &(expiry + 100),
            &230,
        );
        let invoice_id = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &231,
            &mandate_id,
        );
        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let proof = sign_x402_proof(&env, &payload, &invoice_id);
        let ctx = transfer_ctx(&env, &token_id, &client.address, &merchant, XLM);

        // Unset -> AgentSignerNotSet
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.clone().into_val(&env),
                &ctx,
            ),
            Err(Ok(Error::AgentSignerNotSet))
        );

        // Set then rotate agent -> clears AgentSigner automatically -> AgentSignerNotSet
        client.set_agent_signer(&test_agent_pubkey(&env));
        client.set_agent(&Address::generate(&env));
        assert_eq!(client.get_agent_signer(), None);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.clone().into_val(&env),
                &ctx,
            ),
            Err(Ok(Error::AgentSignerNotSet))
        );

        // Set then explicitly clear_agent_signer -> AgentSignerNotSet
        client.set_agent_signer(&test_agent_pubkey(&env));
        client.clear_agent_signer();
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.into_val(&env),
                &ctx,
            ),
            Err(Ok(Error::AgentSignerNotSet))
        );
    }

    #[test]
    fn x402_check_auth_traps_on_forged_signature_or_swapped_invoice_id() {
        use soroban_sdk::IntoVal;
        let (env, client, _o, _a, merchant, token_id) = setup();
        client.set_agent_signer(&test_agent_pubkey(&env));
        let expiry = env.ledger().sequence() + 200;
        let mandate_a = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(10 * XLM),
            &(expiry + 100),
            &240,
        );
        let mandate_b = client.register_mandate(
            &merchant,
            &BytesN::from_array(&env, &[9u8; 32]),
            &(10 * XLM),
            &(expiry + 100),
            &241,
        );
        let invoice_a = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &242,
            &mandate_a,
        );
        let invoice_b = client.register_invoice(
            &merchant,
            &XLM,
            &BytesN::from_array(&env, &[9u8; 32]),
            &expiry,
            &243,
            &mandate_b,
        );

        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let valid_for_a = sign_x402_proof(&env, &payload, &invoice_a);
        let ctx = transfer_ctx(&env, &token_id, &client.address, &merchant, XLM);

        // 1. Swapping invoice_id to invoice_b (same merchant & amount!) while keeping
        //    the valid signature created for invoice_a MUST fail Ed25519 verification!
        let swapped = X402AuthProof {
            invoice_id: invoice_b.clone(),
            signature: valid_for_a.signature.clone(),
        };
        let swap_res = env.try_invoke_contract_check_auth::<Error>(
            &client.address,
            &payload,
            swapped.into_val(&env),
            &ctx,
        );
        assert!(matches!(swap_res, Err(Err(_))));
        assert!(!client.get_invoice(&invoice_a).unwrap().used);
        assert!(!client.get_invoice(&invoice_b).unwrap().used);

        // 2. Flipping 1 bit in signature MUST fail Ed25519 verification!
        let mut forged_bytes = valid_for_a.signature.to_array();
        forged_bytes[0] ^= 0x01;
        let forged = X402AuthProof {
            invoice_id: invoice_a.clone(),
            signature: BytesN::from_array(&env, &forged_bytes),
        };
        let res = env.try_invoke_contract_check_auth::<Error>(
            &client.address,
            &payload,
            forged.into_val(&env),
            &ctx,
        );
        assert!(matches!(res, Err(Err(_))));
        assert!(!client.get_invoice(&invoice_a).unwrap().used);
    }

    #[test]
    fn cancel_invoice_by_owner_or_merchant_blocks_spend_and_x402_auth() {
        use soroban_sdk::{testutils::MockAuth, testutils::MockAuthInvoke, IntoVal};
        let (env, client, owner, _agent, merchant, token_id) = setup();
        client.set_invoice_only(&true);
        client.set_agent_signer(&test_agent_pubkey(&env));
        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(10 * XLM),
            &(expiry + 100),
            &301,
        );
        let inv_owner_cancel = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &302,
            &mandate_id,
        );
        let inv_merchant_cancel = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &303,
            &mandate_id,
        );
        let inv_paid = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &304,
            &mandate_id,
        );

        // Stranger cannot cancel an invoice even when properly signing its own address.
        let stranger = Address::generate(&env);
        env.mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &client.address,
                fn_name: "cancel_invoice",
                args: (&stranger, &inv_owner_cancel).into_val(&env),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            client.try_cancel_invoice(&stranger, &inv_owner_cancel),
            Err(Ok(Error::UnauthorizedCancel))
        );
        assert!(!client.is_cancelled(&inv_owner_cancel));

        env.mock_all_auths();
        // Owner surgically cancels inv_owner_cancel (e.g. after HTTP timeout with leaked x402 sig).
        client.cancel_invoice(&owner, &inv_owner_cancel);
        assert!(client.is_cancelled(&inv_owner_cancel));
        assert!(client.get_invoice(&inv_owner_cancel).unwrap().cancelled);

        // Double-cancel returns InvoiceCancelled (#26).
        assert_eq!(
            client.try_cancel_invoice(&owner, &inv_owner_cancel),
            Err(Ok(Error::InvoiceCancelled))
        );

        // Both spend_invoice and x402 __check_auth with a valid AgentSigner signature reject #26!
        assert_eq!(
            client.try_spend_invoice(&inv_owner_cancel, &merchant, &XLM),
            Err(Ok(Error::InvoiceCancelled))
        );
        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let proof = sign_x402_proof(&env, &payload, &inv_owner_cancel);
        let ctx = transfer_ctx(&env, &token_id, &client.address, &merchant, XLM);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.into_val(&env),
                &ctx,
            ),
            Err(Ok(Error::InvoiceCancelled))
        );
        // Refunding a cancelled unpaid invoice is rejected with InvoiceUnpaid (#22).
        assert_eq!(
            client.try_refund_invoice(&inv_owner_cancel),
            Err(Ok(Error::InvoiceUnpaid))
        );

        // Merchant can also cancel its own unpaid invoice.
        client.cancel_invoice(&merchant, &inv_merchant_cancel);
        assert!(client.is_cancelled(&inv_merchant_cancel));
        assert_eq!(
            client.try_spend_invoice(&inv_merchant_cancel, &merchant, &XLM),
            Err(Ok(Error::InvoiceCancelled))
        );

        // Sibling invoice under the same mandate still settles normally, and once paid
        // cannot be cancelled (#10 InvoiceAlreadyUsed).
        client.spend_invoice(&inv_paid, &merchant, &XLM);
        assert_eq!(
            client.try_cancel_invoice(&owner, &inv_paid),
            Err(Ok(Error::InvoiceAlreadyUsed))
        );
    }

    #[test]
    fn lowering_daily_cap_below_spent_today_clamps_remaining_today_to_zero() {
        let (_env, client, _o, _a, merchant, _t) = setup();
        client.spend(&merchant, &(10 * XLM));
        client.spend(&merchant, &(8 * XLM));
        assert_eq!(client.get_state().spent_today, 18 * XLM);
        // Alarmed owner tightens daily cap from 25 XLM down to 5 XLM mid-day.
        client.set_allowance(&(2 * XLM), &(5 * XLM));
        let state = client.get_state();
        assert_eq!(state.spent_today, 18 * XLM);
        assert_eq!(state.daily_cap, 5 * XLM);
        assert_eq!(state.remaining_today, 0);
        // Any further spend today is blocked with DailyCapExceeded (#7).
        assert_eq!(
            client.try_spend(&merchant, &1),
            Err(Ok(Error::DailyCapExceeded))
        );
    }

    #[test]
    fn removed_merchant_blocks_existing_invoices_on_both_rails_while_allowing_refund() {
        use soroban_sdk::IntoVal;
        let (env, client, _o, _a, merchant, token_id) = setup();
        client.set_invoice_only(&true);
        client.set_agent_signer(&test_agent_pubkey(&env));
        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(10 * XLM),
            &(expiry + 100),
            &310,
        );
        let paid_before_delist = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &311,
            &mandate_id,
        );
        let unpaid_before_delist = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &312,
            &mandate_id,
        );
        client.spend_invoice(&paid_before_delist, &merchant, &XLM);

        // Owner de-lists merchant after invoice was already registered!
        client.remove_merchant(&merchant);
        assert!(!client.is_allowed(&merchant));

        // Unpaid invoice registered earlier is now blocked on BOTH spend_invoice and x402 __check_auth!
        assert_eq!(
            client.try_spend_invoice(&unpaid_before_delist, &merchant, &XLM),
            Err(Ok(Error::MerchantNotAllowed))
        );
        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let proof = sign_x402_proof(&env, &payload, &unpaid_before_delist);
        let ctx = transfer_ctx(&env, &token_id, &client.address, &merchant, XLM);
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.into_val(&env),
                &ctx,
            ),
            Err(Ok(Error::MerchantNotAllowed))
        );

        // Yet the de-listed merchant CAN still return buyer funds via refund_invoice!
        assert_eq!(client.refund_invoice(&paid_before_delist), XLM);
        assert!(client.is_refunded(&paid_before_delist));
        assert_eq!(client.get_state().balance, 100 * XLM);
    }

    #[test]
    fn every_privileged_entrypoint_rejects_unauthorized_caller() {
        let (env, client, owner, _agent, merchant, _token_id) = setup();
        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(10 * XLM),
            &(expiry + 100),
            &320,
        );
        let unpaid_id = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &321,
            &mandate_id,
        );
        let paid_id = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &322,
            &mandate_id,
        );
        client.spend_invoice(&paid_id, &merchant, &XLM);

        // Clear mocked auths: zero signatures attached — EVERY privileged call must trap/reject!
        env.mock_auths(&[]);
        let stranger = Address::generate(&env);
        assert!(client.try_deposit(&owner, &XLM).is_err());
        assert!(client.try_spend(&merchant, &XLM).is_err());
        assert!(client.try_set_invoice_only(&true).is_err());
        assert!(client
            .try_register_mandate(&merchant, &purpose(&env), &XLM, &(expiry + 50), &323)
            .is_err());
        assert!(client.try_revoke_mandate(&mandate_id).is_err());
        assert!(client
            .try_register_invoice(&merchant, &XLM, &purpose(&env), &expiry, &324, &mandate_id)
            .is_err());
        assert!(client.try_spend_invoice(&unpaid_id, &merchant, &XLM).is_err());
        assert!(client.try_cancel_invoice(&owner, &unpaid_id).is_err());
        assert!(client.try_refund_invoice(&paid_id).is_err());
        assert!(client.try_set_allowance(&XLM, &(2 * XLM)).is_err());
        assert!(client.try_set_agent(&stranger).is_err());
        assert!(client.try_set_agent_signer(&test_agent_pubkey(&env)).is_err());
        assert!(client.try_clear_agent_signer().is_err());
        assert!(client.try_add_merchant(&stranger).is_err());
        assert!(client.try_remove_merchant(&merchant).is_err());
        assert!(client.try_set_merchant_cap(&merchant, &XLM).is_err());
        assert!(client.try_add_merchant_with_cap(&stranger, &XLM).is_err());
        assert!(client.try_set_paused(&true).is_err());
        assert!(client.try_withdraw(&owner, &XLM).is_err());

        // Permissionless TTL refresh works safely without privileged auth on existing records.
        assert_eq!(client.bump_ttl(&Some(mandate_id), &Some(paid_id)), ());
    }

    #[test]
    fn stateful_invariant_fuzz_conservation_caps_and_no_double_spend() {
        use soroban_sdk::IntoVal;
        let (env, client, owner, _agent, merchant, token_id) = setup();
        client.set_invoice_only(&true);
        client.set_agent_signer(&test_agent_pubkey(&env));
        client.set_merchant_cap(&merchant, &(12 * XLM));
        let token = TokenClient::new(&env, &token_id);

        let mut prng: u64 = 0xA6E4_79A1_6400_BEEF;
        let mut next_u64 = || {
            prng ^= prng << 13;
            prng ^= prng >> 7;
            prng ^= prng << 17;
            prng
        };

        let mut total_deposited: i128 = 100 * XLM;
        let mut total_withdrawn: i128 = 0;
        let mut net_merchant: i128 = 0;
        let mut current_seq: u32 = env.ledger().sequence() + 10;
        let mut current_ts: u64 = 1_800_000_000;
        env.ledger().set_sequence_number(current_seq);
        env.ledger().set_timestamp(current_ts);

        let mandate_max = 60 * XLM;
        let mandate_expiry = current_seq + 10_000;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &mandate_max,
            &mandate_expiry,
            &1,
        );

        let mut invoices: std::vec::Vec<(BytesN<32>, i128)> = std::vec::Vec::new();
        for step in 0u64..180u64 {
            let action = next_u64() % 9;
            match action {
                0 => {
                    // Register a random invoice (0.5 to 6 XLM)
                    let amt = (((next_u64() % 12) + 1) as i128) * (XLM / 2);
                    let exp = current_seq + 200;
                    if let Ok(Ok(id)) = client.try_register_invoice(
                        &merchant,
                        &amt,
                        &purpose(&env),
                        &exp,
                        &(1000 + step),
                        &mandate_id,
                    ) {
                        invoices.push((id, amt));
                    }
                }
                1 if !invoices.is_empty() => {
                    // Pay via spend_invoice
                    let idx = (next_u64() as usize) % invoices.len();
                    let (id, amt) = invoices[idx].clone();
                    if client.try_spend_invoice(&id, &merchant, &amt).is_ok() {
                        net_merchant += amt;
                    }
                }
                2 if !invoices.is_empty() => {
                    // Pay via x402 __check_auth + simulated outer SAC transfer
                    let idx = (next_u64() as usize) % invoices.len();
                    let (id, amt) = invoices[idx].clone();
                    let payload = BytesN::from_array(&env, &[((step & 0xff) as u8); 32]);
                    let proof = sign_x402_proof(&env, &payload, &id);
                    let ctx = transfer_ctx(&env, &token_id, &client.address, &merchant, amt);
                    if env
                        .try_invoke_contract_check_auth::<Error>(
                            &client.address,
                            &payload,
                            proof.into_val(&env),
                            &ctx,
                        )
                        .is_ok()
                    {
                        token.transfer(&client.address, &merchant, &amt);
                        net_merchant += amt;
                    }
                }
                3 if !invoices.is_empty() => {
                    // Cancel a random invoice
                    let idx = (next_u64() as usize) % invoices.len();
                    let (id, _) = invoices[idx].clone();
                    let caller = if step % 2 == 0 { &owner } else { &merchant };
                    let _ = client.try_cancel_invoice(caller, &id);
                }
                4 if !invoices.is_empty() => {
                    // Refund a random invoice
                    let idx = (next_u64() as usize) % invoices.len();
                    let (id, amt) = invoices[idx].clone();
                    if client.try_refund_invoice(&id).is_ok() {
                        net_merchant -= amt;
                    }
                }
                5 => {
                    // Toggle pause briefly
                    let p = (next_u64() % 3) == 0;
                    client.set_paused(&p);
                }
                6 => {
                    // Advance time / UTC day rollover
                    current_seq += 15;
                    current_ts += 30_000;
                    env.ledger().set_sequence_number(current_seq);
                    env.ledger().set_timestamp(current_ts);
                }
                7 => {
                    // Deposit 5 XLM
                    client.deposit(&owner, &(5 * XLM));
                    total_deposited += 5 * XLM;
                }
                _ => {
                    // Withdraw 2 XLM if balance permits
                    if client.get_state().balance >= 2 * XLM {
                        client.withdraw(&owner, &(2 * XLM));
                        total_withdrawn += 2 * XLM;
                    }
                }
            }

            // Invariants checked after EVERY step:
            let st = client.get_state();
            let m = client.get_mandate(&mandate_id).unwrap();
            assert_eq!(
                st.balance + net_merchant + total_withdrawn,
                total_deposited,
                "stroop conservation violated at step {step}"
            );
            assert_eq!(token.balance(&merchant), net_merchant);
            assert!(m.spent >= 0 && m.spent <= m.max_amount);
            assert!(st.spent_today >= 0 && st.spent_today <= st.daily_cap);
            assert!(st.remaining_today >= 0);
            assert!(client.get_merchant_spent_today(&merchant) <= 12 * XLM);
            for (iid, _) in &invoices {
                let inv = client.get_invoice(iid).unwrap();
                assert!(!(inv.used && inv.cancelled), "invoice cannot be both used and cancelled");
                if client.is_refunded(iid) {
                    assert!(inv.used, "refunded invoice must have been paid");
                }
            }
        }
    }

    #[test]
    fn soroban_resource_costs_stay_far_below_x402_and_mainnet_ceilings() {
        use soroban_sdk::IntoVal;
        let (env, client, _o, _a, merchant, token_id) = setup();
        client.set_invoice_only(&true);
        client.set_agent_signer(&test_agent_pubkey(&env));
        let expiry = env.ledger().sequence() + 200;
        let mandate_id = client.register_mandate(
            &merchant,
            &purpose(&env),
            &(10 * XLM),
            &(expiry + 100),
            &401,
        );
        let invoice_id = client.register_invoice(
            &merchant,
            &XLM,
            &purpose(&env),
            &expiry,
            &402,
            &mandate_id,
        );
        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let proof = sign_x402_proof(&env, &payload, &invoice_id);
        let ctx = transfer_ctx(&env, &token_id, &client.address, &merchant, XLM);

        env.cost_estimate().budget().reset_default();
        assert_eq!(
            env.try_invoke_contract_check_auth::<Error>(
                &client.address,
                &payload,
                proof.into_val(&env),
                &ctx,
            ),
            Ok(())
        );
        let cpu = env.cost_estimate().budget().cpu_instruction_cost();
        let mem = env.cost_estimate().budget().memory_bytes_cost();
        // Mainnet Soroban per-tx limit is 100,000,000 CPU instructions and 41,943,040 bytes RAM.
        // Single-contract AllowanceGuard::__check_auth must stay < 2% of CPU and < 1% of RAM!
        assert!(cpu < 2_000_000, "__check_auth CPU too high: {cpu}");
        assert!(mem < 400_000, "__check_auth RAM too high: {mem}");
    }

    fn qa_x402_auth(amount: i128, expiry_offset: i32, per_tx_cap: i128, daily_cap: i128)
        -> Result<(), Result<Error, soroban_sdk::InvokeError>>
    {
        use soroban_sdk::IntoVal;
        let (env, client, _, _, merchant, token) = setup();
        client.set_invoice_only(&true);
        client.set_allowance(&per_tx_cap, &daily_cap);
        client.set_agent_signer(&test_agent_pubkey(&env));
        let expiry = env.ledger().sequence() + 100;
        let id = reg_invoice(&env, &client, &merchant, amount, expiry, 901);
        env.ledger().set_sequence_number(expiry.checked_add_signed(expiry_offset).unwrap());
        let payload = BytesN::from_array(&env, &TEST_ED25519_PAYLOAD);
        let proof = sign_x402_proof(&env, &payload, &id);
        let contexts = transfer_ctx(&env, &token, &client.address, &merchant, amount);
        let result = env.try_invoke_contract_check_auth::<Error>(
            &client.address, &payload, proof.into_val(&env), &contexts,
        );
        assert_eq!(client.get_invoice(&id).unwrap().used, result.is_ok());
        result
    }

    #[test]
    fn exact_daily_cap_boundary_on_regular_spend() {
        let (_, client, _, _, merchant, _) = setup();
        client.spend(&merchant, &(10 * XLM));
        client.spend(&merchant, &(10 * XLM));
        assert_eq!(client.try_spend(&merchant, &(5 * XLM)), Ok(Ok(0)));
        assert_eq!(client.try_spend(&merchant, &1), Err(Ok(Error::DailyCapExceeded)));
    }

    #[test]
    fn exact_daily_cap_boundary_on_x402_auth() {
        assert_eq!(qa_x402_auth(2 * XLM, -1, 3 * XLM, 2 * XLM), Ok(()));
        assert_eq!(
            qa_x402_auth(2 * XLM + 1, -1, 3 * XLM, 2 * XLM),
            Err(Ok(Error::DailyCapExceeded)),
        );
    }

    #[test]
    fn exact_expiry_ledger_boundary_on_x402_auth() {
        assert_eq!(qa_x402_auth(XLM, 0, 2 * XLM, 3 * XLM), Ok(()));
        assert_eq!(qa_x402_auth(XLM, 1, 2 * XLM, 3 * XLM), Err(Ok(Error::InvoiceExpired)));
    }

    #[test]
    fn exact_per_tx_cap_boundary_on_x402_auth() {
        assert_eq!(qa_x402_auth(2 * XLM, -1, 2 * XLM, 3 * XLM), Ok(()));
        assert_eq!(
            qa_x402_auth(2 * XLM + 1, -1, 2 * XLM, 3 * XLM),
            Err(Ok(Error::PerTxCapExceeded)),
        );
    }
}
