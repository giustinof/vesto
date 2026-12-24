//! Core Rust bridge condiviso per Tauri v2 (Vesto Cassa & Vesto Gestione)
//! - Custodia chiave privata dispositivo nell'OS Keychain / Credential Locker (`keyring`)
//! - Verifica crittografica locale del lease Ed25519 (`ed25519_dalek`) e blocco `clock_tampered`
//! - Persistenza locale SQLite WAL (`rusqlite`) per continuità operativa offline

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Serialize, Deserialize)]
pub struct DeviceLeasePayload {
    pub v: u8,
    pub lease_id: String,
    pub tenant_id: String,
    pub license_id: String,
    pub device_id: String,
    pub app_type: String,
    pub issued_server_time: i64,
    pub last_seen_server_time: i64,
    pub offline_grace_until: i64,
    pub max_clock_rollback_sec: i64,
}

#[tauri::command]
pub fn verify_lease_and_clock_guard(
    canonical_payload: &[u8],
    signature_bytes: &[u8; 64],
    server_pubkey_bytes: &[u8; 32],
    last_seen_server_epoch: i64,
    offline_grace_until_epoch: i64,
    max_rollback_sec: i64,
) -> Result<&'static str, String> {
    let vk = VerifyingKey::from_bytes(server_pubkey_bytes).map_err(|e| e.to_string())?;
    let sig = Signature::from_bytes(signature_bytes);
    vk.verify(canonical_payload, &sig)
        .map_err(|_| "INVALID_ED25519_SIGNATURE".to_string())?;

    let now_sec = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_secs() as i64;

    if now_sec < (last_seen_server_epoch - max_rollback_sec) {
        return Err("CLOCK_TAMPERED".to_string());
    }
    if now_sec > offline_grace_until_epoch {
        return Err("OFFLINE_GRACE_EXPIRED".to_string());
    }
    Ok("ACTIVE")
}
