# Vesto — Licensing Anti-Elusione per Dispositivo e Assistenza Remota (Fase 0)

## 1. Obiettivi di Sicurezza del Modello di Licensing

Il modulo `licensing` impedisce la clonazione non autorizzata delle postazioni (`Vesto Cassa`, `Vesto Gestione`, `Vesto Palmare`), l'utilizzo oltre i limiti contrattuali del tenant e l'aggiramento delle scadenze tramite manipolazione dell'orologio di sistema, **senza mai penalizzare l'operatività legittima del negozio** in caso di caduta temporanea della linea Internet.

---

## 2. Architettura Crittografica di Device Binding

### 2.1 Generazione Chiavi Asimmetriche e Custodia Hardware/OS

Al primo avvio assoluto su un terminale, l'applicazione genera localmente una coppia di chiavi asimmetriche del dispositivo (`Device Keypair` — Ed25519 o P-256 non esportabile ove imposto dal chip hardware, con firma di proof-of-possession):

| Piattaforma | App Vesto | Custodia Chiave Privata del Dispositivo |
|---|---|---|
| **Windows 10/11** | Tauri v2 (`Cassa` / `Gestione`) | Windows Data Protection API (DPAPI) / CNG Key Storage Provider & Credential Locker |
| **macOS** | Tauri v2 (`Cassa` / `Gestione`) | macOS Keychain Services / Secure Enclave (su Apple Silicon) |
| **Linux** | Tauri v2 (`Cassa` / `Gestione`) | Secret Service API (`libsecret` / GNOME Keyring / KWallet) |
| **iOS / iPadOS** | Capacitor (`Palmare`) | iOS Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) / Secure Enclave |
| **Android** | Capacitor (`Palmare`) | Android Keystore System (Hardware-backed StrongBox / TEE) |

- **Anti-Clonazione SQLite:** la chiave privata **non viene mai salvata nel file SQLite né su filesystem in chiaro**. Copiare la cartella dati dell'app su un secondo PC o tablet rende il lease inutilizzabile perché il secondo dispositivo non possiede la chiave privata nel proprio Keystore né supera la verifica `hardware_binding_hash`.

### 2.2 Flusso di Enrollment (`device_id` <-> `(tenant_id, license_id)`)

1. Un `owner` o `admin` genera dal portale o da `Vesto Gestione` un **Token di Enrollment Dispositivo** monouso a scadenza breve (15 minuti) associato a `(tenant_id, license_id, assigned_location_id, app_type)`.
2. Il terminale invia la richiesta di registrazione firmata con la propria chiave privata, allegando `device_public_key`, metadati OS e `hardware_binding_hash` (SHA-256 salato dell'identificativo macchina OS: `MachineGuid` su Windows, `IOPlatformUUID` su macOS, `/etc/machine-id` su Linux, `identifierForVendor`/Keystore attestation su mobile).
3. Il server verifica atomicamente che `COUNT(active devices) < licenses.max_devices`, registra `device_id` in `public.devices`, emette il primo **Lease Firmato Ed25519** e scrive l'evento `DEVICE_ENROLLED` in `audit_logs`.

---

## 3. Lease Firmato Ed25519 a Scadenza Mobile (Rolling Lease)

### 3.1 Struttura del Lease

Il server firma il payload canonico JSON (RFC 8785 JCS) tramite la propria chiave privata master **Ed25519** (`VESTO_LICENSE_SIGNING_PRIVKEY_ED25519`, custodita esclusivamente nel runtime server/Vercel). Ogni client incorpora la sola chiave pubblica di verifica (`NEXT_PUBLIC_VESTO_LICENSE_VERIFY_PUBKEY_ED25519`).

```json
{
  "v": 1,
  "lease_id": "0193f1a8-7c20-7b12-9a11-4d3e8f1029ab",
  "tenant_id": "8e14c910-3d2b-4f8c-99f1-1c6f7a8b9d01",
  "license_id": "5c42e811-91ab-4d32-842c-7e819a2201ff",
  "device_id": "c72a9104-12f3-49b0-a118-99f012bc3402",
  "app_type": "vesto_cassa",
  "location_id": "a19d0023-4b88-41e0-8123-bb091234aa01",
  "device_pubkey_sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "issued_server_time": "2026-12-23T17:45:00.000Z",
  "last_seen_server_time": "2026-12-23T17:45:00.000Z",
  "online_renew_after": "2026-12-23T18:00:00.000Z",
  "offline_grace_until": "2026-12-26T17:45:00.000Z",
  "max_clock_rollback_sec": 300,
  "features": {
    "ai_assistant_enabled": true,
    "drestige_sync_enabled": true
  },
  "nonce": "4b9c8e12f0a341b7"
}
```

### 3.2 Rinnovo a Finestra Mobile (Nessun Cron alle `00:00`)

- **Divieto di scadenza fissa a mezzanotte:** un reset giornaliero alle `00:00` causerebbe blocchi simultanei durante inventari serali, aperture straordinarie o picchi di rete al mattino.
- **Rolling Renewal:** ogni volta che il client completa con successo un'interazione online autenticata (heartbeat periodico ogni 5–10 minuti, sincronizzazione outbox SQLite, login operatore) e `now() >= online_renew_after` (o su richiesta esplicita), il server:
  1. verifica che `device.status = 'active'` e `license.status = 'active'`;
  2. valida la firma di proof-of-possession del device sul `nonce`;
  3. controlla l'assenza di rollback dell'orologio;
  4. fa scorrere in avanti `offline_grace_until = server_now + offline_grace_hours` (configurabile per licenza, tipicamente **48–72 ore**) ed emette un nuovo lease firmato Ed25519.

---

## 4. Anti-Rollback Orologio (`clock_tampered`) e Revoca Immediata

```mermaid
stateDiagram-v2
    [*] --> Unregistered
    Unregistered --> Active: "Enrollment Keypair + Primo Lease Ed25519"
    Active --> Active: "Interazione Online -> Rolling Lease (48-72h)"
    Active --> OfflineGrace: "Rete assente (now <= offline_grace_until)"
    OfflineGrace --> Active: "Ritorno Online + Clock valido"
    OfflineGrace --> GraceExpiredLocked: "now > offline_grace_until"
    GraceExpiredLocked --> Active: "Riconnessione Online + Licenza Attiva"
    Active --> ClockTampered: "client_clock < high_water_mark - 300s"
    OfflineGrace --> ClockTampered: "client_clock < high_water_mark - 300s"
    ClockTampered --> Active: "Sincronizzazione NTP + Sblocco Admin Firmato"
    Active --> Revoked: "Revoca Server (effettiva alla 1a chiamata utile)"
    OfflineGrace --> Revoked: "Riconnessione -> Risposta Server REVOKED"
    Revoked --> [*]
```

### 4.1 Algoritmo Anti-Rollback Locale e Remoto

Ogni client mantiene un **High-Water Mark Temporale (`max_observed_utc`)** salvato in doppia copia (nel database SQLite locale e in uno slot protetto dell'OS Keychain/Credential Locker per impedire il ripristino di un vecchio file SQLite):

1. Alla ricezione di ogni lease firmato Ed25519, `max_observed_utc = MAX(max_observed_utc, lease.last_seen_server_time)`.
2. Durante il funzionamento (anche offline), un timer in Rust/Capacitor campiona sia `SystemTime::now()` (wall clock) sia `Instant::now()` (clock monotono del kernel non alterabile dall'utente durante l'uptime) aggiornando `max_observed_utc`.
3. **Condizione di violazione (`clock_tampered`):**
   - **Locale (immediata anche offline):** se `local_wall_clock_utc < max_observed_utc - max_clock_rollback_sec` (default tolleranza drift NTP: `300` secondi / 5 minuti), l'app entra **istantaneamente** nello stato `clock_tampered` e blocca vendite, modifiche catalogo e stampe.
   - **Lato Server (`rpc_validate_device_clock_and_touch`):** ad ogni chiamata online il client trasmette `client_clock_utc` firmato; se `client_clock_utc < devices.last_seen_server_time - tolerance`, il server imposta `devices.status = 'clock_tampered'`, scrive `DEVICE_CLOCK_TAMPERED` in `audit_logs` e rifiuta il rinnovo del lease.
4. **Ripristino da `clock_tampered`:** richiede il riallineamento NTP dell'orologio di sistema seguito da uno sblocco esplicito da parte di un `owner`/`admin` autenticato, tracciato nell'audit log. Non va mai persa la coda SQLite di eventuali transazioni valide precedenti al tampering: una volta sbloccato il terminale, la coda pregressa viene sincronizzata integralmente.

### 4.2 Revoca Lato Server Immediata

- Quando un amministratore revoca un dispositivo smarrito, dismesso o compromesso (`devices.status = 'revoked'`), **alla primissima chiamata HTTP/RPC o tentativo di apertura WebSocket** (inclusi heartbeat, sync catalogo o query RLS tramite `app_auth.is_calling_device_healthy`), il server restituisce `403 DEVICE_REVOKED`.
- Il client cancella immediatamente il lease locale dal Keychain/SQLite, chiude eventuali sessioni di pairing WebSocket e mostra la schermata di terminale revocato, preservando soltanto la possibilità di esportare l'eventuale outbox SQLite residua sotto supervisione amministrativa.

---

## 5. Telemetria Diagnostica (Heartbeat) e Support Bundle Sanitizzato

### 5.1 Heartbeat Periodico per Dispositivo (`device_heartbeats`)

Ogni dispositivo attivo invia un heartbeat leggero ogni **5 minuti** (e ad ogni cambio di stato rete/periferiche):
- `device_id`, `app_version`, `build_commit`
- `network_online`, `sync_state` (`synced`, `syncing`, `degraded`, `offline_queued`)
- `sqlite_outbox_pending_count` e `sqlite_oldest_pending_at` (allarme proattivo se una cassa accumula operazioni non sincronizzate)
- `scanner_status` (`connected`, `paired_mobile`, `disconnected`, `error`)
- `printer_status` (`ready`, `paper_out`, `offline`, `error`)
- `client_clock_utc` e `clock_skew_ms` calcolato dal server.

### 5.2 Support Bundle Diagnostico in 1 Click (Zero Segreti)

Da `Vesto Cassa`, `Vesto Gestione` o `Vesto Palmare`, l'operatore può premere **"Genera pacchetto diagnostico"**:

- **Contenuto incluso:**
  - `manifest.json`: versione app, OS, architettura CPU, `tenant_id`, `device_id`, stato lease (senza token di sessione), drift orologio.
  - `sqlite_health.json`: conteggi tabelle cache, numero record in outbox, eventuali errori di riconciliazione (solo UUID e codici errore, nessun dato carta/cliente).
  - `peripherals.json`: stato code ZPL/PDF, ultimo errore driver/socket stampante, stato WebSocket pairing.
  - `app_logs_sanitized.ndjson`: ultimi 2.000 eventi strutturati di log locale.
- **Pipeline di Sanitizzazione Obbligatoria (eseguita in locale prima della creazione dello `.zip`):**
  1. Rimozione strutturale di header `Authorization`, `apikey`, `Cookie`, `Set-Cookie`.
  2. Scrubbing regex di qualsiasi stringa JWT (`eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+`), chiavi PEM/Base64 lunghe, URL firmati (rimozione query string `?token=...` / `?X-Amz-Signature=...`).
  3. Mascheramento PII clienti (email -> `***@domain`, telefono -> `***1234`).
  4. Generazione di `redaction_report_json` (conteggio campi mascherati) e calcolo `sha256_checksum` registrati in `public.diagnostic_bundles` con retention automatica di **7 giorni**.

---

## 6. Sessioni di Assistenza Remota Opt-In (OTP Monouso 15–30 min)

Nessun tecnico o amministratore della piattaforma Vesto può accedere ai dati o alla diagnostica di un tenant in autonomia ("zero standing privileges").

```mermaid
sequenceDiagram
    participant Store as "Responsabile Negozio (Gestione/Web)"
    participant DB as "Supabase PostgreSQL + Audit Log"
    participant Support as "Operatore Supporto Vesto"

    Store->>DB: "Richiede Assistenza Opt-In (scope, TTL 15 o 30 min)"
    DB->>DB: "Salva SHA-256(OTP) in remote_support_sessions + AUDIT: SUPPORT_OTP_ISSUED"
    DB-->>Store: "Mostra Codice Temporaneo Monouso (es. VST-849-271) + Countdown"
    Store-->>Support: "Comunica verbalmente/chat il codice VST-849-271"
    Support->>DB: "Riscatta OTP monouso"
    DB->>DB: "Verifica hash, TTL <= 30m, attiva sessione + AUDIT: SUPPORT_SESSION_STARTED"
    Support->>DB: "Consulta heartbeat, support bundle e stato sync (filtrato da RLS)"
    alt "Scadenza naturale TTL (15-30 min) oppure Click 'Termina Ora' del Negozio"
        Store->>DB: "Revoca immediata o scadenza"
        DB->>DB: "status = completed/revoked + AUDIT: SUPPORT_SESSION_ENDED"
    end
```

### Garantiti dal Database (`remote_support_sessions` + RLS):
1. **Solo Opt-In dal Negozio:** solo `owner`, `admin` o `store_manager` del tenant possono creare una riga in `remote_support_sessions`.
2. **Codice Monouso Hashato:** il database conserva unicamente `otp_code_sha256`; una volta riscattato (`status: 'pending' -> 'active'`), il codice non è più riutilizzabile.
3. **Scadenza Hard-Enforced a Livello Vincolo SQL:** `CHECK (expires_at <= created_at + interval '30 minutes')` e verifica live `now() < expires_at` dentro `app_auth.has_active_support_session(tenant_id)` a ogni singola query SQL.
4. **Kill-Switch Istantaneo:** un pulsante fisso ben visibile in `Vesto Gestione` mostra il banner di sessione remota attiva e consente di interromperla in `< 1 secondo`.
5. **Tracciamento Integrale in `audit_logs`:** apertura codice, riscatto da parte dell'agente, ogni azione assistita eseguita e chiusura/scadenza vengono storicizzati in modo immutabile.
