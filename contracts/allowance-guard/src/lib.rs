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

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env,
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
}

#[contract]
pub struct AllowanceGuard;

#[contractimpl]
impl AllowanceGuard {
    /// One-time setup. `token` is the Stellar Asset Contract address
    /// (native XLM SAC on testnet/mainnet, or any SEP-41 token).
    pub fn initialize(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        per_tx_cap: i128,
        daily_cap: i128,
    ) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Owner) {
            return Err(Error::AlreadyInitialized);
        }
        if per_tx_cap <= 0 || daily_cap <= 0 {
            return Err(Error::InvalidAmount);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Owner, &owner);
        s.set(&DataKey::Agent, &agent);
        s.set(&DataKey::Token, &token);
        s.set(&DataKey::PerTxCap, &per_tx_cap);
        s.set(&DataKey::DailyCap, &daily_cap);
        s.set(&DataKey::Paused, &false);
        s.set(&DataKey::Spent, &(0u64, 0i128));
        env.events()
            .publish((symbol_short!("init"), owner), (agent, per_tx_cap, daily_cap));
        Ok(())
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

    /// The agent pays an allowlisted merchant within its allowance.
    /// This is the only way the agent can move funds.
    pub fn spend(env: Env, merchant: Address, amount: i128) -> Result<i128, Error> {
        Self::require_init(&env)?;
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
        let contract_id = env.register(AllowanceGuard, ());
        let client = AllowanceGuardClient::new(&env, &contract_id);
        client.initialize(&owner, &agent, &token_id, &(10 * XLM), &(25 * XLM));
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
    fn owner_can_withdraw_and_double_init_fails() {
        let (env, client, owner, agent, _m, token_id) = setup();
        client.withdraw(&owner, &(40 * XLM));
        assert_eq!(client.get_state().balance, 60 * XLM);
        let err = client
            .try_initialize(&owner, &agent, &token_id, &XLM, &XLM)
            .unwrap_err();
        assert_eq!(err, Ok(Error::AlreadyInitialized));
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
}
