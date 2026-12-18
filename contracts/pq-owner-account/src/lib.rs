//! AgentPay Guard — Protocol 30 Post-Quantum Owner Smart Account (CAP-0071-02 + CAP-0087).
//!
//! Separates cold post-quantum treasury governance (NIST FIPS 204 `ML-DSA-65`, verified
//! via Stellar Protocol 30's native `env.crypto().ml_dsa_65_verify` host function from CAP-0087
//! paired with CAP-0071-02 address-bound Soroban credentials) from high-frequency, zero-balance
//! (`0 XLM / 0 USDC`) Ed25519 AI agent spend execution on an unmodified `AllowanceGuard` vault.
//!
//! Security & Red-Team invariants (assuming NIST FIPS 204 ML-DSA-65 cryptographic soundness,
//! Soroban Protocol 30 host integrity, and proper cold custody of the ML-DSA-65 key and
//! `recovery_recipient` treasury account):
//! 1. Mandatory on-chain FIPS 204 Proof-of-Possession (`init_pop_signature` at deploy and
//!    `new_key_pop_signature` on `rotate_key`) prevents deploying or rotating into a malformed
//!    or unverified 1,952-byte ML-DSA-65 public key.
//! 2. Domain-separated 32-byte signing preimage binds `(network_id, pq_account_address,
//!    key_epoch, signature_payload)` under FIPS 204 context `agentpay-guard-pq-owner-v1`.
//! 3. `revoke_pending_auths` and `rotate_key` atomically advance `key_epoch`, immediately
//!    invalidating any pre-signed offline `SorobanAuthorizationEntry` (`#6 StaleKeyEpoch`).
//! 4. Verified one-time vault binding (`bind_vault`): queries `vault.get_state()` outside
//!    `__check_auth` to enforce bidirectional ownership (`vault.owner == self`, `#14 VaultOwnerMismatch`)
//!    and active mandate-only mode (`vault.invoice_only == true`, `#15 VaultInvoiceOnlyRequired`)
//!    before permanently recording `BoundVault`.
//! 5. Strict single-context `__check_auth` firewall (`auth_contexts.len() == 1`, zero
//!    external calls, zero storage writes inside `__check_auth`):
//!    - Blocks empty or multi-call piggybacking (`#3 MultiContextForbidden`) and contract deployment
//!      host contexts (`#4 UnsupportedAuthContext`).
//!    - Enforces immutable target vault binding (`#5 TargetContractNotAllowed`,
//!      `#10 VaultAlreadyBound`) and an explicit `AllowanceGuard` governance function
//!      allowlist (`#7 DisallowedFunction` — never authorizes arbitrary `token.transfer` or
//!      `token.approve`).
//!    - Prevents `set_invoice_only(false)` mandate-protection downgrades (`#9 InvalidAuthArgs`).
//!    - Enforces an immutable cold treasury destination (`recovery_recipient`) on
//!      `withdraw(to, amount)` right inside `__check_auth` (`#8 WithdrawRecipientMismatch`),
//!      restricting PQ-authorized vault withdrawals strictly to `recovery_recipient`.
#![no_std]

use soroban_sdk::auth::{Context, ContractContext, CustomAccountInterface};
use soroban_sdk::crypto::Hash;
use soroban_sdk::xdr::ToXdr;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address,
    Bytes, BytesN, Env, Map, Symbol, TryFromVal, Val, Vec,
};

pub const ML_DSA_65_PUBLIC_KEY_LEN: usize = 1952;
pub const ML_DSA_65_SIGNATURE_LEN: usize = 3309;

pub const PQ_FIPS204_CONTEXT: &[u8] = b"agentpay-guard-pq-owner-v1";
pub const PQ_INIT_POP_TAG: &[u8] = b"APG_PQ_INIT_POP_V1";
pub const PQ_AUTH_DOMAIN_TAG: &[u8] = b"APG_PQ_OWNER_AUTH_V1";
pub const PQ_ROTATE_POP_TAG: &[u8] = b"APG_PQ_ROTATE_POP_V1";

const TTL_THRESHOLD_LEDGERS: u32 = 17_280; // ~1 day at 5s/ledger
const TTL_EXTEND_TO_LEDGERS: u32 = 518_400; // ~30 days at 5s/ledger

#[derive(Clone)]
#[contracttype]
pub enum DataKey {
    PublicKey,
    PublicKeySha256,
    KeyEpoch,
    RecoveryRecipient,
    BoundVault,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct PqAuthProof {
    pub key_epoch: u64,
    pub signature: BytesN<ML_DSA_65_SIGNATURE_LEN>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[contracttype]
pub struct PqOwnerState {
    pub public_key_sha256: BytesN<32>,
    pub key_epoch: u64,
    pub recovery_recipient: Address,
    pub bound_vault: Option<Address>,
}

#[contractevent(topics = ["pq_init"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqInitializedEvent {
    #[topic]
    pub recovery_recipient: Address,
    pub pubkey_sha256: BytesN<32>,
    pub key_epoch: u64,
}

#[contractevent(topics = ["pq_bind"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqVaultBoundEvent {
    pub vault: Address,
}

#[contractevent(topics = ["pq_rot"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqKeyRotatedEvent {
    #[topic]
    pub old_pubkey_sha256: BytesN<32>,
    pub new_pubkey_sha256: BytesN<32>,
    pub key_epoch: u64,
}

#[contractevent(topics = ["pq_epoch"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqEpochBumpedEvent {
    pub key_epoch: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PqOwnerError {
    NotInitialized = 1,
    InvalidPublicKey = 2,
    MultiContextForbidden = 3,
    UnsupportedAuthContext = 4,
    TargetContractNotAllowed = 5,
    StaleKeyEpoch = 6,
    DisallowedFunction = 7,
    WithdrawRecipientMismatch = 8,
    InvalidAuthArgs = 9,
    VaultAlreadyBound = 10,
    SamePublicKey = 11,
    EpochOverflow = 12,
    InvalidRecoveryRecipient = 13,
    VaultOwnerMismatch = 14,
    VaultInvoiceOnlyRequired = 15,
    InvalidVaultState = 16,
}

#[contract]
pub struct PqOwnerAccount;

#[contractimpl]
impl PqOwnerAccount {
    /// Atomically initializes the post-quantum owner smart account with a NIST FIPS 204
    /// `ML-DSA-65` public key, an immutable cold treasury `recovery_recipient`, and an
    /// on-chain FIPS 204 Proof-of-Possession (`init_pop_signature`) proving key validity.
    pub fn __constructor(
        env: Env,
        public_key: BytesN<ML_DSA_65_PUBLIC_KEY_LEN>,
        recovery_recipient: Address,
        init_pop_signature: BytesN<ML_DSA_65_SIGNATURE_LEN>,
    ) {
        let self_addr = env.current_contract_address();
        if recovery_recipient == self_addr {
            panic_with_error!(&env, PqOwnerError::InvalidRecoveryRecipient);
        }
        if Self::is_degenerate_pubkey(&public_key) {
            panic_with_error!(&env, PqOwnerError::InvalidPublicKey);
        }

        let pubkey_sha256 = Self::sha256_pubkey(&env, &public_key);
        let init_digest = Self::build_init_pop_digest(&env, &recovery_recipient, &pubkey_sha256);
        let ctx = Bytes::from_slice(&env, PQ_FIPS204_CONTEXT);
        let msg: Bytes = init_digest.into();
        env.crypto()
            .ml_dsa_65_verify(&public_key, &msg, &init_pop_signature, &ctx);

        let s = env.storage().instance();
        s.set(&DataKey::PublicKey, &public_key);
        s.set(&DataKey::PublicKeySha256, &pubkey_sha256);
        s.set(&DataKey::KeyEpoch, &0u64);
        s.set(&DataKey::RecoveryRecipient, &recovery_recipient);
        Self::extend_instance_ttl(&env);

        PqInitializedEvent {
            recovery_recipient,
            pubkey_sha256,
            key_epoch: 0,
        }
        .publish(&env);
    }

    /// Immutably binds this post-quantum owner smart account to one `AllowanceGuard` vault.
    /// Authorized via `__check_auth` with the active ML-DSA-65 key, then performs a read-only
    /// `vault.get_state()` cross-check (outside `__check_auth`) to guarantee bidirectional
    /// ownership (`vault.owner == self`) and active `invoice_only == true` enforcement.
    pub fn bind_vault(env: Env, vault: Address) -> Result<(), PqOwnerError> {
        Self::require_init(&env)?;
        let self_addr = env.current_contract_address();
        self_addr.require_auth();

        let s = env.storage().instance();
        if s.has(&DataKey::BoundVault) {
            return Err(PqOwnerError::VaultAlreadyBound);
        }
        let recovery: Address = s.get(&DataKey::RecoveryRecipient).unwrap();
        if vault == self_addr || vault == recovery {
            return Err(PqOwnerError::InvalidAuthArgs);
        }

        let state_map: Map<Symbol, Val> = env
            .try_invoke_contract::<Map<Symbol, Val>, soroban_sdk::Error>(
                &vault,
                &Symbol::new(&env, "get_state"),
                Vec::new(&env),
            )
            .map_err(|_| PqOwnerError::InvalidVaultState)?
            .map_err(|_| PqOwnerError::InvalidVaultState)?;

        let owner_val = state_map
            .get(Symbol::new(&env, "owner"))
            .ok_or(PqOwnerError::InvalidVaultState)?;
        let vault_owner =
            Address::try_from_val(&env, &owner_val).map_err(|_| PqOwnerError::InvalidVaultState)?;
        if vault_owner != self_addr {
            return Err(PqOwnerError::VaultOwnerMismatch);
        }

        let inv_only_val = state_map
            .get(Symbol::new(&env, "invoice_only"))
            .ok_or(PqOwnerError::InvalidVaultState)?;
        let invoice_only =
            bool::try_from_val(&env, &inv_only_val).map_err(|_| PqOwnerError::InvalidVaultState)?;
        if !invoice_only {
            return Err(PqOwnerError::VaultInvoiceOnlyRequired);
        }

        let token_val = state_map
            .get(Symbol::new(&env, "token"))
            .ok_or(PqOwnerError::InvalidVaultState)?;
        let _ =
            Address::try_from_val(&env, &token_val).map_err(|_| PqOwnerError::InvalidVaultState)?;

        s.set(&DataKey::BoundVault, &vault);
        Self::extend_instance_ttl(&env);
        PqVaultBoundEvent { vault }.publish(&env);
        Ok(())
    }

    /// Rotates the active `ML-DSA-65` public key, increments `key_epoch` (invalidating
    /// pre-signed authorizations from prior epochs), and verifies a FIPS 204 Proof-of-Possession
    /// signature from `new_public_key` under the same domain context before updating storage.
    pub fn rotate_key(
        env: Env,
        new_public_key: BytesN<ML_DSA_65_PUBLIC_KEY_LEN>,
        new_key_pop_signature: BytesN<ML_DSA_65_SIGNATURE_LEN>,
    ) -> Result<u64, PqOwnerError> {
        Self::require_init(&env)?;
        let self_addr = env.current_contract_address();
        self_addr.require_auth();

        if Self::is_degenerate_pubkey(&new_public_key) {
            return Err(PqOwnerError::InvalidPublicKey);
        }
        let s = env.storage().instance();
        let old_sha256: BytesN<32> = s.get(&DataKey::PublicKeySha256).unwrap();
        let new_sha256 = Self::sha256_pubkey(&env, &new_public_key);
        if new_sha256 == old_sha256 {
            return Err(PqOwnerError::SamePublicKey);
        }
        let current_epoch: u64 = s.get(&DataKey::KeyEpoch).unwrap_or(0);
        let next_epoch = current_epoch
            .checked_add(1)
            .ok_or(PqOwnerError::EpochOverflow)?;

        let pop_digest = Self::build_rotate_pop_digest(&env, &self_addr, next_epoch, &new_sha256);
        let ctx = Bytes::from_slice(&env, PQ_FIPS204_CONTEXT);
        let msg: Bytes = pop_digest.into();
        env.crypto()
            .ml_dsa_65_verify(&new_public_key, &msg, &new_key_pop_signature, &ctx);

        s.set(&DataKey::PublicKey, &new_public_key);
        s.set(&DataKey::PublicKeySha256, &new_sha256);
        s.set(&DataKey::KeyEpoch, &next_epoch);
        Self::extend_instance_ttl(&env);

        PqKeyRotatedEvent {
            old_pubkey_sha256: old_sha256,
            new_pubkey_sha256: new_sha256,
            key_epoch: next_epoch,
        }
        .publish(&env);
        Ok(next_epoch)
    }

    /// Emergency pre-signed authorization kill-switch: advances `key_epoch` without changing
    /// the ML-DSA-65 key, immediately invalidating any unexpired offline `PqAuthProof`.
    pub fn revoke_pending_auths(env: Env) -> Result<u64, PqOwnerError> {
        Self::require_init(&env)?;
        let self_addr = env.current_contract_address();
        self_addr.require_auth();

        let s = env.storage().instance();
        let current_epoch: u64 = s.get(&DataKey::KeyEpoch).unwrap_or(0);
        let next_epoch = current_epoch
            .checked_add(1)
            .ok_or(PqOwnerError::EpochOverflow)?;
        s.set(&DataKey::KeyEpoch, &next_epoch);
        Self::extend_instance_ttl(&env);

        PqEpochBumpedEvent {
            key_epoch: next_epoch,
        }
        .publish(&env);
        Ok(next_epoch)
    }

    /// Permissionless instance TTL refresh so keepers/verifiers can extend rent without keys.
    pub fn bump_ttl(env: Env) -> Result<(), PqOwnerError> {
        Self::require_init(&env)?;
        Self::extend_instance_ttl(&env);
        Ok(())
    }

    // ---- Views ----------------------------------------------------------

    pub fn get_state(env: Env) -> Result<PqOwnerState, PqOwnerError> {
        Self::require_init(&env)?;
        let s = env.storage().instance();
        Ok(PqOwnerState {
            public_key_sha256: s.get(&DataKey::PublicKeySha256).unwrap(),
            key_epoch: s.get(&DataKey::KeyEpoch).unwrap_or(0),
            recovery_recipient: s.get(&DataKey::RecoveryRecipient).unwrap(),
            bound_vault: s.get(&DataKey::BoundVault),
        })
    }

    pub fn get_public_key(env: Env) -> Result<BytesN<ML_DSA_65_PUBLIC_KEY_LEN>, PqOwnerError> {
        Self::require_init(&env)?;
        Ok(env.storage().instance().get(&DataKey::PublicKey).unwrap())
    }

    pub fn compute_init_pop_digest(
        env: Env,
        recovery_recipient: Address,
        pubkey_sha256: BytesN<32>,
    ) -> BytesN<32> {
        Self::build_init_pop_digest(&env, &recovery_recipient, &pubkey_sha256)
    }

    pub fn compute_signing_digest(
        env: Env,
        signature_payload: BytesN<32>,
        key_epoch: u64,
    ) -> BytesN<32> {
        let self_addr = env.current_contract_address();
        Self::build_auth_digest(&env, &self_addr, key_epoch, &signature_payload)
    }

    pub fn compute_rotate_pop_digest(
        env: Env,
        next_epoch: u64,
        new_pubkey_sha256: BytesN<32>,
    ) -> BytesN<32> {
        let self_addr = env.current_contract_address();
        Self::build_rotate_pop_digest(&env, &self_addr, next_epoch, &new_pubkey_sha256)
    }

    // ---- Internal helpers -----------------------------------------------

    fn require_init(env: &Env) -> Result<(), PqOwnerError> {
        if env.storage().instance().has(&DataKey::PublicKey) {
            Ok(())
        } else {
            Err(PqOwnerError::NotInitialized)
        }
    }

    fn extend_instance_ttl(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD_LEDGERS, TTL_EXTEND_TO_LEDGERS);
    }

    fn is_degenerate_pubkey(pk: &BytesN<ML_DSA_65_PUBLIC_KEY_LEN>) -> bool {
        let arr = pk.to_array();
        let first = arr[0];
        let mut idx = 1usize;
        while idx < ML_DSA_65_PUBLIC_KEY_LEN {
            if arr[idx] != first {
                return false;
            }
            idx += 1;
        }
        true
    }

    fn sha256_pubkey(env: &Env, pk: &BytesN<ML_DSA_65_PUBLIC_KEY_LEN>) -> BytesN<32> {
        let bytes: Bytes = pk.clone().into();
        env.crypto().sha256(&bytes).into()
    }

    fn is_zero_bytes32(b: &BytesN<32>) -> bool {
        let arr = b.to_array();
        let mut idx = 0usize;
        while idx < 32 {
            if arr[idx] != 0 {
                return false;
            }
            idx += 1;
        }
        true
    }

    fn build_init_pop_digest(
        env: &Env,
        recovery_recipient: &Address,
        pubkey_sha256: &BytesN<32>,
    ) -> BytesN<32> {
        let mut preimage = Bytes::from_slice(env, PQ_INIT_POP_TAG);
        preimage.append(&Bytes::from_array(
            env,
            &env.ledger().network_id().to_array(),
        ));
        preimage.append(&recovery_recipient.to_xdr(env));
        preimage.append(&Bytes::from_array(env, &pubkey_sha256.to_array()));
        env.crypto().sha256(&preimage).into()
    }

    fn build_auth_digest(
        env: &Env,
        self_addr: &Address,
        key_epoch: u64,
        signature_payload: &BytesN<32>,
    ) -> BytesN<32> {
        let mut preimage = Bytes::from_slice(env, PQ_AUTH_DOMAIN_TAG);
        preimage.append(&Bytes::from_array(
            env,
            &env.ledger().network_id().to_array(),
        ));
        preimage.append(&self_addr.to_xdr(env));
        preimage.append(&Bytes::from_slice(env, &key_epoch.to_be_bytes()));
        preimage.append(&Bytes::from_array(env, &signature_payload.to_array()));
        env.crypto().sha256(&preimage).into()
    }

    fn build_rotate_pop_digest(
        env: &Env,
        self_addr: &Address,
        next_epoch: u64,
        new_pubkey_sha256: &BytesN<32>,
    ) -> BytesN<32> {
        let mut preimage = Bytes::from_slice(env, PQ_ROTATE_POP_TAG);
        preimage.append(&Bytes::from_array(
            env,
            &env.ledger().network_id().to_array(),
        ));
        preimage.append(&self_addr.to_xdr(env));
        preimage.append(&Bytes::from_slice(env, &next_epoch.to_be_bytes()));
        preimage.append(&Bytes::from_array(env, &new_pubkey_sha256.to_array()));
        env.crypto().sha256(&preimage).into()
    }

    fn validate_self_context(
        env: &Env,
        self_addr: &Address,
        fn_name: &Symbol,
        args: &Vec<soroban_sdk::Val>,
    ) -> Result<(), PqOwnerError> {
        let s = env.storage().instance();
        if *fn_name == Symbol::new(env, "bind_vault") {
            if s.has(&DataKey::BoundVault) {
                return Err(PqOwnerError::VaultAlreadyBound);
            }
            if args.len() != 1 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let vault = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let recovery: Address = s
                .get(&DataKey::RecoveryRecipient)
                .ok_or(PqOwnerError::NotInitialized)?;
            if &vault == self_addr || vault == recovery {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "rotate_key") {
            if args.len() != 2 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let _ = BytesN::<ML_DSA_65_PUBLIC_KEY_LEN>::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let _ = BytesN::<ML_DSA_65_SIGNATURE_LEN>::try_from_val(env, &args.get(1).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "revoke_pending_auths") {
            if !args.is_empty() {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        Err(PqOwnerError::DisallowedFunction)
    }

    fn validate_vault_context(
        env: &Env,
        self_addr: &Address,
        bound_vault: &Address,
        recovery_recipient: &Address,
        fn_name: &Symbol,
        args: &Vec<soroban_sdk::Val>,
    ) -> Result<(), PqOwnerError> {
        if *fn_name == Symbol::new(env, "withdraw") {
            if args.len() != 2 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let to = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let amount = i128::try_from_val(env, &args.get(1).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if &to != recovery_recipient {
                return Err(PqOwnerError::WithdrawRecipientMismatch);
            }
            if amount <= 0 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "set_invoice_only") {
            if args.len() != 1 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let enabled = bool::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            // Downgrade protection: PQ-owned vaults cannot disable invoice-only mandate mode.
            if !enabled {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "register_mandate") {
            if args.len() != 5 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let merchant = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let _ = BytesN::<32>::try_from_val(env, &args.get(1).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let max_amount = i128::try_from_val(env, &args.get(2).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let _ = u32::try_from_val(env, &args.get(3).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let _ = u64::try_from_val(env, &args.get(4).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if &merchant == self_addr || &merchant == bound_vault || max_amount <= 0 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "revoke_mandate") {
            if args.len() != 1 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let _ = BytesN::<32>::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "cancel_invoice") {
            if args.len() != 2 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let caller = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let _ = BytesN::<32>::try_from_val(env, &args.get(1).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if &caller != self_addr {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "set_allowance") {
            if args.len() != 2 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let per_tx = i128::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let daily = i128::try_from_val(env, &args.get(1).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if per_tx <= 0 || daily <= 0 || per_tx > daily {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "set_agent") {
            if args.len() != 1 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let agent = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if &agent == self_addr || &agent == bound_vault {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "set_agent_signer") {
            if args.len() != 1 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let pk = BytesN::<32>::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if Self::is_zero_bytes32(&pk) {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "clear_agent_signer") {
            if !args.is_empty() {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "add_merchant") {
            if args.len() != 1 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let merchant = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if &merchant == self_addr || &merchant == bound_vault {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "remove_merchant") {
            if args.len() != 1 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let _ = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "set_merchant_cap") {
            if args.len() != 2 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let _ = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let cap = i128::try_from_val(env, &args.get(1).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if cap < 0 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "add_merchant_with_cap") {
            if args.len() != 2 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let merchant = Address::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            let cap = i128::try_from_val(env, &args.get(1).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            if &merchant == self_addr || &merchant == bound_vault || cap < 0 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            return Ok(());
        }
        if *fn_name == Symbol::new(env, "set_paused") {
            if args.len() != 1 {
                return Err(PqOwnerError::InvalidAuthArgs);
            }
            let _ = bool::try_from_val(env, &args.get(0).unwrap())
                .map_err(|_| PqOwnerError::InvalidAuthArgs)?;
            return Ok(());
        }
        Err(PqOwnerError::DisallowedFunction)
    }
}

#[contractimpl]
impl CustomAccountInterface for PqOwnerAccount {
    type Signature = PqAuthProof;
    type Error = PqOwnerError;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        proof: PqAuthProof,
        auth_contexts: Vec<Context>,
    ) -> Result<(), PqOwnerError> {
        Self::require_init(&env)?;
        let s = env.storage().instance();
        let current_epoch: u64 = s.get(&DataKey::KeyEpoch).unwrap_or(0);
        if proof.key_epoch != current_epoch {
            return Err(PqOwnerError::StaleKeyEpoch);
        }

        if auth_contexts.len() != 1 {
            return Err(PqOwnerError::MultiContextForbidden);
        }

        let self_addr = env.current_contract_address();
        match auth_contexts.get(0).unwrap() {
            Context::Contract(ContractContext {
                contract,
                fn_name,
                args,
            }) => {
                if contract == self_addr {
                    Self::validate_self_context(&env, &self_addr, &fn_name, &args)?;
                } else {
                    let bound_vault: Address = s
                        .get(&DataKey::BoundVault)
                        .ok_or(PqOwnerError::TargetContractNotAllowed)?;
                    if contract != bound_vault {
                        return Err(PqOwnerError::TargetContractNotAllowed);
                    }
                    let recovery: Address = s
                        .get(&DataKey::RecoveryRecipient)
                        .ok_or(PqOwnerError::NotInitialized)?;
                    Self::validate_vault_context(
                        &env,
                        &self_addr,
                        &bound_vault,
                        &recovery,
                        &fn_name,
                        &args,
                    )?;
                }
            }
            Context::CreateContractHostFn(_) | Context::CreateContractWithCtorHostFn(_) => {
                return Err(PqOwnerError::UnsupportedAuthContext);
            }
        }

        let public_key: BytesN<ML_DSA_65_PUBLIC_KEY_LEN> =
            s.get(&DataKey::PublicKey).ok_or(PqOwnerError::NotInitialized)?;
        let payload_bytes: BytesN<32> = signature_payload.into();
        let digest = Self::build_auth_digest(&env, &self_addr, current_epoch, &payload_bytes);
        let msg: Bytes = digest.into();
        let ctx = Bytes::from_slice(&env, PQ_FIPS204_CONTEXT);
        env.crypto()
            .ml_dsa_65_verify(&public_key, &msg, &proof.signature, &ctx);

        Ok(())
    }
}

#[cfg(test)]
mod test {
    extern crate std;
    use super::*;
    use allowance_guard::{AllowanceGuard, AllowanceGuardClient, X402AuthProof};
    use ed25519_dalek::{Signer as EdSigner, SigningKey as EdSigningKey};
    use ml_dsa::{MlDsa65, SigningKey as PqSigningKey};
    use soroban_sdk::auth::{
        CreateContractHostFnContext, CreateContractWithConstructorHostFnContext,
    };
    use soroban_sdk::testutils::{Address as _, BytesN as _, Ledger as _};
    use soroban_sdk::token::{Client as TokenClient, StellarAssetClient};
    use soroban_sdk::xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorizationWithAddress, Limits,
        ReadXdr, ScAddress, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials,
        InvokeContractArgs, ScSymbol, StringM, VecM, WriteXdr,
    };
    use soroban_sdk::ContractExecutable;
    use soroban_sdk::IntoVal;

    struct PqKeyMaterial {
        seed: u8,
        pk_bytes: std::vec::Vec<u8>,
    }

    impl PqKeyMaterial {
        fn from_seed(seed: u8) -> Self {
            let sk = PqSigningKey::<MlDsa65>::from_seed(&[seed; 32].into());
            let pk = sk.expanded_key().verifying_key().encode().to_vec();
            assert_eq!(pk.len(), ML_DSA_65_PUBLIC_KEY_LEN);
            Self { seed, pk_bytes: pk }
        }

        fn pubkey(&self, env: &Env) -> BytesN<ML_DSA_65_PUBLIC_KEY_LEN> {
            let mut arr = [0u8; ML_DSA_65_PUBLIC_KEY_LEN];
            arr.copy_from_slice(&self.pk_bytes);
            BytesN::from_array(env, &arr)
        }

        fn sign(&self, env: &Env, msg: &[u8], ctx: &[u8]) -> BytesN<ML_DSA_65_SIGNATURE_LEN> {
            let sk = PqSigningKey::<MlDsa65>::from_seed(&[self.seed; 32].into());
            let sig = sk
                .expanded_key()
                .sign_deterministic(msg, ctx)
                .expect("deterministic FIPS 204 ML-DSA-65 sign")
                .encode();
            let mut arr = [0u8; ML_DSA_65_SIGNATURE_LEN];
            arr.copy_from_slice(sig.as_slice());
            BytesN::from_array(env, &arr)
        }
    }

    fn compute_init_pop_sig(
        env: &Env,
        kp: &PqKeyMaterial,
        recovery: &Address,
    ) -> BytesN<ML_DSA_65_SIGNATURE_LEN> {
        let pk = kp.pubkey(env);
        let pk_bytes: Bytes = pk.into();
        let pk_sha: BytesN<32> = env.crypto().sha256(&pk_bytes).into();
        let mut preimage = Bytes::from_slice(env, PQ_INIT_POP_TAG);
        preimage.append(&Bytes::from_array(
            env,
            &env.ledger().network_id().to_array(),
        ));
        preimage.append(&recovery.to_xdr(env));
        preimage.append(&Bytes::from_array(env, &pk_sha.to_array()));
        let digest: BytesN<32> = env.crypto().sha256(&preimage).into();
        kp.sign(env, &digest.to_array(), PQ_FIPS204_CONTEXT)
    }

    fn compute_rotate_pop_sig(
        env: &Env,
        new_kp: &PqKeyMaterial,
        pq_addr: &Address,
        next_epoch: u64,
    ) -> BytesN<ML_DSA_65_SIGNATURE_LEN> {
        let pk = new_kp.pubkey(env);
        let pk_bytes: Bytes = pk.into();
        let pk_sha: BytesN<32> = env.crypto().sha256(&pk_bytes).into();
        let mut preimage = Bytes::from_slice(env, PQ_ROTATE_POP_TAG);
        preimage.append(&Bytes::from_array(
            env,
            &env.ledger().network_id().to_array(),
        ));
        preimage.append(&pq_addr.to_xdr(env));
        preimage.append(&Bytes::from_slice(env, &next_epoch.to_be_bytes()));
        preimage.append(&Bytes::from_array(env, &pk_sha.to_array()));
        let digest: BytesN<32> = env.crypto().sha256(&preimage).into();
        new_kp.sign(env, &digest.to_array(), PQ_FIPS204_CONTEXT)
    }

    fn sign_pq_auth(
        env: &Env,
        kp: &PqKeyMaterial,
        pq_addr: &Address,
        key_epoch: u64,
        payload: &BytesN<32>,
    ) -> PqAuthProof {
        let mut preimage = Bytes::from_slice(env, PQ_AUTH_DOMAIN_TAG);
        preimage.append(&Bytes::from_array(
            env,
            &env.ledger().network_id().to_array(),
        ));
        preimage.append(&pq_addr.to_xdr(env));
        preimage.append(&Bytes::from_slice(env, &key_epoch.to_be_bytes()));
        preimage.append(&Bytes::from_array(env, &payload.to_array()));
        let digest: BytesN<32> = env.crypto().sha256(&preimage).into();
        let signature = kp.sign(env, &digest.to_array(), PQ_FIPS204_CONTEXT);
        PqAuthProof {
            key_epoch,
            signature,
        }
    }

    fn make_contract_ctx(
        env: &Env,
        contract: &Address,
        fn_name: &str,
        args: Vec<soroban_sdk::Val>,
    ) -> Vec<Context> {
        let mut v = Vec::new(env);
        v.push_back(Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(env, fn_name),
            args,
        }));
        v
    }

    fn deploy_pq_owner(
        env: &Env,
        seed: u8,
    ) -> (Address, PqOwnerAccountClient<'_>, PqKeyMaterial, Address) {
        let kp = PqKeyMaterial::from_seed(seed);
        let recovery = Address::generate(env);
        let pop = compute_init_pop_sig(env, &kp, &recovery);
        let pq_id = env.register(PqOwnerAccount, (kp.pubkey(env), recovery.clone(), pop));
        let client = PqOwnerAccountClient::new(env, &pq_id);
        (pq_id, client, kp, recovery)
    }

    fn deploy_valid_vault(env: &Env, owner: &Address, invoice_only: bool) -> Address {
        let token_admin = Address::generate(env);
        let sac = env.register_stellar_asset_contract_v2(token_admin);
        let agent = Address::generate(env);
        env.register(
            AllowanceGuard,
            (
                owner.clone(),
                agent,
                sac.address(),
                30_000_000i128,
                100_000_000i128,
                invoice_only,
            ),
        )
    }

    #[test]
    fn constructor_verifies_fips204_pop_and_records_initial_state() {
        let env = Env::default();
        let (pq_id, client, kp, recovery) = deploy_pq_owner(&env, 0x11);
        let state = client.get_state();
        assert_eq!(state.key_epoch, 0);
        assert_eq!(state.recovery_recipient, recovery);
        assert_eq!(state.bound_vault, None);
        assert_eq!(client.get_public_key(), kp.pubkey(&env));

        let payload = BytesN::<32>::random(&env);
        let expected_digest = client.compute_signing_digest(&payload, &0u64);
        let proof = sign_pq_auth(&env, &kp, &pq_id, 0, &payload);
        let manual_sig = kp.sign(&env, &expected_digest.to_array(), PQ_FIPS204_CONTEXT);
        assert_eq!(proof.signature, manual_sig);
    }

    #[test]
    #[should_panic]
    fn constructor_rejects_degenerate_constant_public_key() {
        let env = Env::default();
        let recovery = Address::generate(&env);
        let const_pk = BytesN::from_array(&env, &[0xAAu8; ML_DSA_65_PUBLIC_KEY_LEN]);
        let zero_sig = BytesN::from_array(&env, &[0u8; ML_DSA_65_SIGNATURE_LEN]);
        let _ = env.register(PqOwnerAccount, (const_pk, recovery, zero_sig));
    }

    #[test]
    #[should_panic]
    fn constructor_rejects_bad_init_pop_signature() {
        let env = Env::default();
        let kp1 = PqKeyMaterial::from_seed(0x21);
        let kp2 = PqKeyMaterial::from_seed(0x22);
        let recovery = Address::generate(&env);
        let wrong_pop = compute_init_pop_sig(&env, &kp2, &recovery);
        let _ = env.register(PqOwnerAccount, (kp1.pubkey(&env), recovery, wrong_pop));
    }

    #[test]
    fn check_auth_enforces_vault_binding_allowlist_and_withdraw_lock() {
        let env = Env::default();
        env.mock_all_auths();
        let (pq_id, client, kp, recovery) = deploy_pq_owner(&env, 0x31);
        let vault_id = deploy_valid_vault(&env, &pq_id, true);
        let rogue_vault = Address::generate(&env);
        let attacker = Address::generate(&env);
        let merchant = Address::generate(&env);

        let payload: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_slice(&env, b"auth-payload-1"))
            .into();
        let proof = sign_pq_auth(&env, &kp, &pq_id, 0, &payload);

        // 1. Before bind_vault, any external contract call fails with TargetContractNotAllowed (#5)
        let mut pause_args = Vec::new(&env);
        pause_args.push_back(true.into_val(&env));
        let unbound_res = env.try_invoke_contract_check_auth::<PqOwnerError>(
            &pq_id,
            &payload,
            proof.clone().into_val(&env),
            &make_contract_ctx(&env, &vault_id, "set_paused", pause_args.clone()),
        );
        assert_eq!(unbound_res, Err(Ok(PqOwnerError::TargetContractNotAllowed)));

        // 2. Reject bind_vault(self) or bind_vault(recovery) with InvalidAuthArgs (#9)
        let mut self_bind_args = Vec::new(&env);
        self_bind_args.push_back(pq_id.clone().into_val(&env));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &pq_id, "bind_vault", self_bind_args),
            ),
            Err(Ok(PqOwnerError::InvalidAuthArgs))
        );

        // 3. Valid self bind_vault check_auth succeeds, then bind_vault commits
        let mut bind_args = Vec::new(&env);
        bind_args.push_back(vault_id.clone().into_val(&env));
        assert!(env
            .try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &pq_id, "bind_vault", bind_args.clone()),
            )
            .is_ok());
        client.bind_vault(&vault_id);
        assert_eq!(client.get_state().bound_vault, Some(vault_id.clone()));

        // 4. Second bind_vault rejected with VaultAlreadyBound (#10)
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &pq_id, "bind_vault", bind_args),
            ),
            Err(Ok(PqOwnerError::VaultAlreadyBound))
        );

        // 5. Governance on bound_vault succeeds (`set_paused(true)`)
        assert!(env
            .try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "set_paused", pause_args.clone()),
            )
            .is_ok());

        // 6. Same call on rogue_vault rejected with TargetContractNotAllowed (#5)
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &rogue_vault, "set_paused", pause_args.clone()),
            ),
            Err(Ok(PqOwnerError::TargetContractNotAllowed))
        );

        // 7. CreateContractHostFnContext & CreateContractWithCtorHostFnContext rejected (#4),
        //    and empty 0-context Vec rejected (#3)
        let empty_ctx: Vec<Context> = Vec::new(&env);
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &empty_ctx,
            ),
            Err(Ok(PqOwnerError::MultiContextForbidden))
        );

        let mut create_ctx = Vec::new(&env);
        create_ctx.push_back(Context::CreateContractHostFn(CreateContractHostFnContext {
            executable: ContractExecutable::Wasm(BytesN::from_array(&env, &[7u8; 32])),
            salt: BytesN::from_array(&env, &[7u8; 32]),
        }));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &create_ctx,
            ),
            Err(Ok(PqOwnerError::UnsupportedAuthContext))
        );

        let mut create_ctor_ctx = Vec::new(&env);
        create_ctor_ctx.push_back(Context::CreateContractWithCtorHostFn(
            CreateContractWithConstructorHostFnContext {
                executable: ContractExecutable::Wasm(BytesN::from_array(&env, &[8u8; 32])),
                salt: BytesN::from_array(&env, &[8u8; 32]),
                constructor_args: Vec::new(&env),
            },
        ));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &create_ctor_ctx,
            ),
            Err(Ok(PqOwnerError::UnsupportedAuthContext))
        );

        // 8. Multi-context piggyback (`len == 2`) rejected with MultiContextForbidden (#3)
        let mut multi = make_contract_ctx(&env, &vault_id, "set_paused", pause_args);
        let mut transfer_args = Vec::new(&env);
        transfer_args.push_back(pq_id.clone().into_val(&env));
        transfer_args.push_back(attacker.clone().into_val(&env));
        transfer_args.push_back(1000i128.into_val(&env));
        multi.push_back(Context::Contract(ContractContext {
            contract: rogue_vault,
            fn_name: Symbol::new(&env, "transfer"),
            args: transfer_args.clone(),
        }));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &multi,
            ),
            Err(Ok(PqOwnerError::MultiContextForbidden))
        );

        // 9. Arbitrary non-governance function (`transfer` or `spend`) on bound_vault rejected (#7)
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "transfer", transfer_args),
            ),
            Err(Ok(PqOwnerError::DisallowedFunction))
        );
        let mut spend_args = Vec::new(&env);
        spend_args.push_back(merchant.into_val(&env));
        spend_args.push_back(100i128.into_val(&env));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "spend", spend_args),
            ),
            Err(Ok(PqOwnerError::DisallowedFunction))
        );

        // 10. Downgrade & bad argument checks rejected with InvalidAuthArgs (#9)
        let mut downgrade_args = Vec::new(&env);
        downgrade_args.push_back(false.into_val(&env));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "set_invoice_only", downgrade_args),
            ),
            Err(Ok(PqOwnerError::InvalidAuthArgs))
        );

        let mut inverted_caps = Vec::new(&env);
        inverted_caps.push_back(100_000_000i128.into_val(&env));
        inverted_caps.push_back(50_000_000i128.into_val(&env));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "set_allowance", inverted_caps),
            ),
            Err(Ok(PqOwnerError::InvalidAuthArgs))
        );

        let mut spoofed_cancel = Vec::new(&env);
        spoofed_cancel.push_back(attacker.clone().into_val(&env));
        spoofed_cancel.push_back(BytesN::from_array(&env, &[9u8; 32]).into_val(&env));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "cancel_invoice", spoofed_cancel),
            ),
            Err(Ok(PqOwnerError::InvalidAuthArgs))
        );

        let mut zero_signer = Vec::new(&env);
        zero_signer.push_back(BytesN::from_array(&env, &[0u8; 32]).into_val(&env));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "set_agent_signer", zero_signer),
            ),
            Err(Ok(PqOwnerError::InvalidAuthArgs))
        );

        // 11. Withdraw to attacker rejected with WithdrawRecipientMismatch (#8),
        //     zero-amount withdraw rejected with InvalidAuthArgs (#9),
        //     withdraw to immutable `recovery` treasury succeeds!
        let mut bad_withdraw = Vec::new(&env);
        bad_withdraw.push_back(attacker.into_val(&env));
        bad_withdraw.push_back(5_000_000i128.into_val(&env));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "withdraw", bad_withdraw),
            ),
            Err(Ok(PqOwnerError::WithdrawRecipientMismatch))
        );

        let mut zero_withdraw = Vec::new(&env);
        zero_withdraw.push_back(recovery.clone().into_val(&env));
        zero_withdraw.push_back(0i128.into_val(&env));
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.clone().into_val(&env),
                &make_contract_ctx(&env, &vault_id, "withdraw", zero_withdraw),
            ),
            Err(Ok(PqOwnerError::InvalidAuthArgs))
        );

        let mut good_withdraw = Vec::new(&env);
        good_withdraw.push_back(recovery.into_val(&env));
        good_withdraw.push_back(5_000_000i128.into_val(&env));
        assert!(env
            .try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                proof.into_val(&env),
                &make_contract_ctx(&env, &vault_id, "withdraw", good_withdraw),
            )
            .is_ok());
    }

    #[test]
    fn key_rotation_and_epoch_revocation_invalidate_stale_proofs_and_bad_signatures() {
        let env = Env::default();
        env.mock_all_auths();
        let (pq_id, client, kp1, _recovery) = deploy_pq_owner(&env, 0x41);
        let vault_id = deploy_valid_vault(&env, &pq_id, true);
        client.bind_vault(&vault_id);

        let payload: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_slice(&env, b"auth-payload-epoch"))
            .into();
        let mut pause_args = Vec::new(&env);
        pause_args.push_back(true.into_val(&env));
        let pause_ctx = make_contract_ctx(&env, &vault_id, "set_paused", pause_args);

        let epoch0_proof = sign_pq_auth(&env, &kp1, &pq_id, 0, &payload);
        assert!(env
            .try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                epoch0_proof.clone().into_val(&env),
                &pause_ctx,
            )
            .is_ok());

        // Emergency kill-switch `revoke_pending_auths` bumps epoch 0 -> 1
        assert_eq!(client.revoke_pending_auths(), 1);
        assert_eq!(
            env.try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                epoch0_proof.into_val(&env),
                &pause_ctx,
            ),
            Err(Ok(PqOwnerError::StaleKeyEpoch))
        );

        let epoch1_proof = sign_pq_auth(&env, &kp1, &pq_id, 1, &payload);
        assert!(env
            .try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                epoch1_proof.into_val(&env),
                &pause_ctx,
            )
            .is_ok());

        // Reject no-op rotation to the identical key (`SamePublicKey #11`)
        let same_pop = compute_rotate_pop_sig(&env, &kp1, &pq_id, 2);
        assert_eq!(
            client.try_rotate_key(&kp1.pubkey(&env), &same_pop),
            Err(Ok(PqOwnerError::SamePublicKey))
        );

        // Reject rotation with mismatched PoP signature (traps in ml_dsa_65_verify)
        let kp2 = PqKeyMaterial::from_seed(0x42);
        let wrong_epoch_pop = compute_rotate_pop_sig(&env, &kp2, &pq_id, 99);
        assert!(client.try_rotate_key(&kp2.pubkey(&env), &wrong_epoch_pop).is_err());
        assert_eq!(client.get_state().key_epoch, 1);

        // Valid rotation kp1 -> kp2 (epoch 1 -> 2)
        let pop2 = compute_rotate_pop_sig(&env, &kp2, &pq_id, 2);
        assert_eq!(client.rotate_key(&kp2.pubkey(&env), &pop2), 2);
        assert_eq!(client.get_state().key_epoch, 2);

        // Retired kp1 at epoch 2 traps inside native ml_dsa_65_verify
        let forged_old_key_epoch2 = sign_pq_auth(&env, &kp1, &pq_id, 2, &payload);
        assert!(env
            .try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                forged_old_key_epoch2.into_val(&env),
                &pause_ctx,
            )
            .is_err());

        // Active kp2 at epoch 2 succeeds
        let valid_kp2_epoch2 = sign_pq_auth(&env, &kp2, &pq_id, 2, &payload);
        assert!(env
            .try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_id,
                &payload,
                valid_kp2_epoch2.into_val(&env),
                &pause_ctx,
            )
            .is_ok());

        // EpochOverflow (#12) check when `KeyEpoch == u64::MAX`
        env.as_contract(&pq_id, || {
            env.storage().instance().set(&DataKey::KeyEpoch, &u64::MAX);
        });
        assert_eq!(
            client.try_revoke_pending_auths(),
            Err(Ok(PqOwnerError::EpochOverflow))
        );
        let kp3 = PqKeyMaterial::from_seed(0x43);
        let dummy_pop = compute_rotate_pop_sig(&env, &kp3, &pq_id, 0);
        assert_eq!(
            client.try_rotate_key(&kp3.pubkey(&env), &dummy_pop),
            Err(Ok(PqOwnerError::EpochOverflow))
        );
    }

    #[test]
    fn bind_vault_enforces_bidirectional_vault_ownership_and_invoice_only_mode() {
        let env = Env::default();
        env.mock_all_auths();
        let (pq_id, client, _kp, _recovery) = deploy_pq_owner(&env, 0x61);

        // 1. Vault owned by a different owner rejected with VaultOwnerMismatch (#14)
        let other_owner = Address::generate(&env);
        let wrong_owner_vault = deploy_valid_vault(&env, &other_owner, true);
        assert_eq!(
            client.try_bind_vault(&wrong_owner_vault),
            Err(Ok(PqOwnerError::VaultOwnerMismatch))
        );
        assert_eq!(client.get_state().bound_vault, None);

        // 2. Vault owned by `pq_id` but initialized with `invoice_only = false` rejected (#15)
        let non_invoice_only_vault = deploy_valid_vault(&env, &pq_id, false);
        assert_eq!(
            client.try_bind_vault(&non_invoice_only_vault),
            Err(Ok(PqOwnerError::VaultInvoiceOnlyRequired))
        );
        assert_eq!(client.get_state().bound_vault, None);

        // 3. Non-vault contract (e.g. SAC token without `get_state`) traps and leaves `bound_vault == None`
        let token_admin = Address::generate(&env);
        let sac_id = env.register_stellar_asset_contract_v2(token_admin).address();
        assert!(client.try_bind_vault(&sac_id).is_err());
        assert_eq!(client.get_state().bound_vault, None);

        // 4. Valid `AllowanceGuard` vault owned by `pq_id` with `invoice_only = true` succeeds!
        let good_vault = deploy_valid_vault(&env, &pq_id, true);
        client.bind_vault(&good_vault);
        assert_eq!(client.get_state().bound_vault, Some(good_vault));
    }

    fn val_to_scval(env: &Env, val: Val) -> ScVal {
        let xdr_bytes = val.to_xdr(env);
        let mut raw = std::vec![0u8; xdr_bytes.len() as usize];
        xdr_bytes.copy_into_slice(&mut raw);
        ScVal::from_xdr(&raw, Limits::none()).unwrap()
    }

    fn addr_to_sc_address(env: &Env, addr: &Address) -> ScAddress {
        match val_to_scval(env, addr.clone().into_val(env)) {
            ScVal::Address(sc_addr) => sc_addr,
            other => panic!("expected ScVal::Address, got {:?}", other),
        }
    }

    fn build_pq_auth_entry_v2(
        env: &Env,
        pq_id: &Address,
        kp: &PqKeyMaterial,
        key_epoch: u64,
        nonce: i64,
        expiration_ledger: u32,
        target_contract: &Address,
        fn_name: &str,
        args: Vec<Val>,
    ) -> SorobanAuthorizationEntry {
        let mut sc_args = std::vec::Vec::with_capacity(args.len() as usize);
        for a in args.iter() {
            sc_args.push(val_to_scval(env, a));
        }
        let sc_addr = addr_to_sc_address(env, pq_id);
        let root_invocation = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: addr_to_sc_address(env, target_contract),
                function_name: ScSymbol(StringM::try_from(fn_name).unwrap()),
                args: VecM::try_from(sc_args).unwrap(),
            }),
            sub_invocations: VecM::default(),
        };
        let preimage = HashIdPreimage::SorobanAuthorizationWithAddress(
            HashIdPreimageSorobanAuthorizationWithAddress {
                network_id: XdrHash(env.ledger().network_id().to_array()),
                nonce,
                signature_expiration_ledger: expiration_ledger,
                address: sc_addr.clone(),
                invocation: root_invocation.clone(),
            },
        );
        let preimage_bytes = preimage.to_xdr(Limits::none()).unwrap();
        let payload_hash: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_slice(env, &preimage_bytes))
            .into();
        let proof = sign_pq_auth(env, kp, pq_id, key_epoch, &payload_hash);
        let proof_scval = val_to_scval(env, proof.into_val(env));

        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::AddressV2(SorobanAddressCredentials {
                address: sc_addr,
                nonce,
                signature_expiration_ledger: expiration_ledger,
                signature: proof_scval,
            }),
            root_invocation,
        }
    }

    #[test]
    fn real_soroban_host_auth_entries_without_mocking_govern_unmodified_vault() {
        let env = Env::default();
        env.ledger().with_mut(|li| {
            li.sequence_number = 2_000;
            li.timestamp = 1_700_100_000;
        });

        let token_admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(token_admin.clone());
        let token_id = sac.address();
        let token = TokenClient::new(&env, &token_id);

        let (pq_owner_id, pq_client, pq_kp0, cold_treasury) = deploy_pq_owner(&env, 0x88);
        let merchant = Address::generate(&env);
        let agent_addr = Address::generate(&env);
        let attacker = Address::generate(&env);

        let vault_id = env.register(
            AllowanceGuard,
            (
                pq_owner_id.clone(),
                agent_addr,
                token_id.clone(),
                30_000_000i128,
                100_000_000i128,
                true,
            ),
        );
        let vault = AllowanceGuardClient::new(&env, &vault_id);

        // Mint 50 XLM directly into the vault (admin mocked solely for initial SAC mint, then cleared by set_auths)
        env.mock_all_auths();
        StellarAssetClient::new(&env, &token_id).mint(&vault_id, &50_000_000);
        // `set_auths(&[])` disables ALL auth mocking in Soroban Env!
        env.set_auths(&[]);
        assert!(pq_client.try_bind_vault(&vault_id).is_err());

        // 1. Real CAP-0071-02 + CAP-0087 `bind_vault` without auth mocking
        let mut bind_args = Vec::new(&env);
        bind_args.push_back(vault_id.clone().into_val(&env));
        let bind_entry = build_pq_auth_entry_v2(
            &env,
            &pq_owner_id,
            &pq_kp0,
            0,
            101,
            5_000,
            &pq_owner_id,
            "bind_vault",
            bind_args,
        );
        env.set_auths(&[bind_entry]);
        pq_client.bind_vault(&vault_id);
        assert_eq!(pq_client.get_state().bound_vault, Some(vault_id.clone()));

        // 2. Real PQ Owner `add_merchant_with_cap` + `register_mandate` without auth mocking
        let mut allow_args = Vec::new(&env);
        allow_args.push_back(merchant.clone().into_val(&env));
        allow_args.push_back(50_000_000i128.into_val(&env));
        let allow_entry = build_pq_auth_entry_v2(
            &env,
            &pq_owner_id,
            &pq_kp0,
            0,
            102,
            5_000,
            &vault_id,
            "add_merchant_with_cap",
            allow_args,
        );
        env.set_auths(&[allow_entry]);
        vault.add_merchant_with_cap(&merchant, &50_000_000);

        let purpose_hash = BytesN::from_array(&env, &[0xCD; 32]);
        let mut mandate_args = Vec::new(&env);
        mandate_args.push_back(merchant.clone().into_val(&env));
        mandate_args.push_back(purpose_hash.clone().into_val(&env));
        mandate_args.push_back(40_000_000i128.into_val(&env));
        mandate_args.push_back(5_000u32.into_val(&env));
        mandate_args.push_back(7u64.into_val(&env));
        let mandate_entry = build_pq_auth_entry_v2(
            &env,
            &pq_owner_id,
            &pq_kp0,
            0,
            103,
            5_000,
            &vault_id,
            "register_mandate",
            mandate_args,
        );
        env.set_auths(&[mandate_entry]);
        let mandate_id =
            vault.register_mandate(&merchant, &purpose_hash, &40_000_000, &5_000, &7u64);
        assert_eq!(vault.get_mandate(&mandate_id).unwrap().max_amount, 40_000_000);

        // 3. Real PQ Owner `rotate_key` (epoch 0 -> 1) without auth mocking
        let pq_kp1 = PqKeyMaterial::from_seed(0x89);
        let pop1 = compute_rotate_pop_sig(&env, &pq_kp1, &pq_owner_id, 1);
        let mut rot_args = Vec::new(&env);
        rot_args.push_back(pq_kp1.pubkey(&env).into_val(&env));
        rot_args.push_back(pop1.clone().into_val(&env));
        let rot_entry = build_pq_auth_entry_v2(
            &env,
            &pq_owner_id,
            &pq_kp0,
            0,
            104,
            5_000,
            &pq_owner_id,
            "rotate_key",
            rot_args,
        );
        env.set_auths(&[rot_entry]);
        assert_eq!(pq_client.rotate_key(&pq_kp1.pubkey(&env), &pop1), 1);

        // 4. Stale epoch-0 signature and attacker-destination withdrawal both FAIL in real Soroban Host!
        let mut hijack_args = Vec::new(&env);
        hijack_args.push_back(attacker.clone().into_val(&env));
        hijack_args.push_back(10_000_000i128.into_val(&env));
        let hijack_entry = build_pq_auth_entry_v2(
            &env,
            &pq_owner_id,
            &pq_kp1,
            1,
            105,
            5_000,
            &vault_id,
            "withdraw",
            hijack_args,
        );
        env.set_auths(&[hijack_entry]);
        assert!(vault.try_withdraw(&attacker, &10_000_000).is_err());
        assert_eq!(token.balance(&attacker), 0);

        let mut stale_withdraw_args = Vec::new(&env);
        stale_withdraw_args.push_back(cold_treasury.clone().into_val(&env));
        stale_withdraw_args.push_back(10_000_000i128.into_val(&env));
        let stale_entry = build_pq_auth_entry_v2(
            &env,
            &pq_owner_id,
            &pq_kp0,
            0,
            106,
            5_000,
            &vault_id,
            "withdraw",
            stale_withdraw_args.clone(),
        );
        env.set_auths(&[stale_entry]);
        assert!(vault.try_withdraw(&cold_treasury, &10_000_000).is_err());

        // 5. Real active ML-DSA-65 key at epoch 1 withdraws strictly to immutable `cold_treasury`!
        let withdraw_entry = build_pq_auth_entry_v2(
            &env,
            &pq_owner_id,
            &pq_kp1,
            1,
            107,
            5_000,
            &vault_id,
            "withdraw",
            stale_withdraw_args,
        );
        env.set_auths(&[withdraw_entry]);
        vault.withdraw(&cold_treasury, &10_000_000);
        assert_eq!(token.balance(&cold_treasury), 10_000_000);
        assert_eq!(token.balance(&vault_id), 40_000_000);
    }

    #[test]
    fn full_dual_layer_pq_owner_controls_unmodified_allowance_guard_vault() {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| {
            li.sequence_number = 1_000;
            li.timestamp = 1_700_000_000;
        });

        let token_admin = Address::generate(&env);
        let sac = env.register_stellar_asset_contract_v2(token_admin);
        let token_id = sac.address();
        let sac_admin = StellarAssetClient::new(&env, &token_id);
        let token = TokenClient::new(&env, &token_id);

        let (pq_owner_id, pq_client, pq_kp, cold_treasury) = deploy_pq_owner(&env, 0x77);
        let funder = Address::generate(&env);
        let merchant = Address::generate(&env);
        let agent_addr = Address::generate(&env);
        let ed_sk = EdSigningKey::from_bytes(&[0x55u8; 32]);
        let agent_ed_pub = BytesN::from_array(&env, &ed_sk.verifying_key().to_bytes());

        sac_admin.mint(&funder, &100_000_000);

        let vault_id = env.register(
            AllowanceGuard,
            (
                pq_owner_id.clone(),
                agent_addr.clone(),
                token_id.clone(),
                30_000_000i128,
                100_000_000i128,
                true,
            ),
        );
        let vault = AllowanceGuardClient::new(&env, &vault_id);

        pq_client.bind_vault(&vault_id);
        vault.add_merchant_with_cap(&merchant, &50_000_000);
        vault.set_agent_signer(&agent_ed_pub);
        vault.deposit(&funder, &50_000_000);

        let purpose_hash = BytesN::from_array(&env, &[0xAB; 32]);
        let mandate_id =
            vault.register_mandate(&merchant, &purpose_hash, &40_000_000, &5_000, &1u64);
        let invoice_id = vault.register_invoice(
            &merchant,
            &15_000_000,
            &purpose_hash,
            &5_000,
            &1u64,
            &mandate_id,
        );

        let gov_payload: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_slice(&env, b"mandate-gov"))
            .into();
        let gov_proof = sign_pq_auth(&env, &pq_kp, &pq_owner_id, 0, &gov_payload);
        let mut mandate_args = Vec::new(&env);
        mandate_args.push_back(merchant.clone().into_val(&env));
        mandate_args.push_back(purpose_hash.clone().into_val(&env));
        mandate_args.push_back(40_000_000i128.into_val(&env));
        mandate_args.push_back(5_000u32.into_val(&env));
        mandate_args.push_back(1u64.into_val(&env));
        assert!(env
            .try_invoke_contract_check_auth::<PqOwnerError>(
                &pq_owner_id,
                &gov_payload,
                gov_proof.into_val(&env),
                &make_contract_ctx(&env, &vault_id, "register_mandate", mandate_args),
            )
            .is_ok());

        let spend_payload: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_slice(&env, b"x402-mpp-spend"))
            .into();
        let mut x402_preimage = std::vec::Vec::from(&b"agentpay-x402-v1"[..]);
        x402_preimage.extend_from_slice(&spend_payload.to_array());
        x402_preimage.extend_from_slice(&invoice_id.to_array());
        let x402_digest: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_slice(&env, &x402_preimage))
            .into();
        let ed_sig = ed_sk.sign(&x402_digest.to_array());
        let x402_proof = X402AuthProof {
            invoice_id: invoice_id.clone(),
            signature: BytesN::from_array(&env, &ed_sig.to_bytes()),
        };
        let mut transfer_args = Vec::new(&env);
        transfer_args.push_back(vault_id.clone().into_val(&env));
        transfer_args.push_back(merchant.clone().into_val(&env));
        transfer_args.push_back(15_000_000i128.into_val(&env));
        assert!(env
            .try_invoke_contract_check_auth::<allowance_guard::Error>(
                &vault_id,
                &spend_payload,
                x402_proof.into_val(&env),
                &make_contract_ctx(&env, &token_id, "transfer", transfer_args),
            )
            .is_ok());

        let new_agent = Address::generate(&env);
        vault.set_agent(&new_agent);
        assert_eq!(vault.get_agent_signer(), None);
        vault.set_paused(&true);
        assert!(vault.get_state().paused);
        vault.withdraw(&cold_treasury, &20_000_000);
        assert_eq!(token.balance(&cold_treasury), 20_000_000);
        assert_eq!(token.balance(&pq_owner_id), 0);
    }
}
