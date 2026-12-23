# Vesto — Architettura di Sistema (Fase 0)

## 1. Visione e Principi Architetturali

**Vesto** è una piattaforma gestionale retail multi-tenant progettata primariamente per **Vittogroup** (3 boutique fisiche, 1 magazzino centrale "Baricentro" ed e-commerce **Drestige**) e nativamente aperta all'onboarding **self-service** di negozi e atelier esterni senza alcun intervento manuale sul codice.

L'architettura adotta il paradigma del **Monolito Modulare con Job Worker Asincrono**:
1. **Confini di dominio espliciti (14 moduli):** nessuna query cross-dominio incontrollata; le mutazioni inter-dominio avvengono esclusivamente tramite contratti applicativi tipizzati o funzioni RPC transazionali PostgreSQL.
2. **Isolamento Multi-Tenant Zero-Trust a livello Database:** ogni tabella applicativa impone `tenant_id NOT NULL`, chiavi esterne composite `(tenant_id, ...)` e `FORCE ROW LEVEL SECURITY`. Nessuna `service_role` key risiede mai su browser, Tauri Desktop o Capacitor Mobile.
3. **Continuità Operativa Offline-Resilient:** le applicazioni desktop (**Vesto Cassa**, **Vesto Gestione**) mantengono una cache locale **SQLite** cifrata/protetta con coda outbox idempotente, governata da un lease crittografico **Ed25519** con controllo anti-rollback dell'orologio.
4. **Disaccoppiamento totale del NAS locale:** i media operativi vivono su Cloud Object Storage (CDN edge) per latenza minima; il server/NAS locale di Vittogroup riceve in modalità puramente asincrona copie delle foto, backup cifrati (`age`/AES-256-GCM) e dump periodici. **Il NAS non ospita mai database attivi e un suo fermo o rallentamento non può mai bloccare cassa, gestione o palmare.**
5. **Perimetro rigorosamente NON fiscale:** Vesto Cassa orchestra l'operatività di vendita al dettaglio (vendite, resi, scambi, scarico giacenze, pairing lettori), demandando gli annulli a Vesto Gestione. Non emette scontrini fiscali, non tiene contabilità generale/IVA e non colloquia con Registratori Telematici o Agenzia delle Entrate.

---

## 2. Topologia di Sistema

```mermaid
flowchart TD
    subgraph Store["Punto Vendita / Magazzino"]
        Cassa["Vesto Cassa (Tauri v2 + SQLite)"]
        Gestione["Vesto Gestione (Tauri v2 + SQLite)"]
        Palmare["Vesto Palmare (Capacitor iOS/Android)"]
        Zebra["Stampanti ZPL / PDF & Scanner"]
        Cassa <-->|"WebSocket Pairing (LAN / Cloud Relay)"| Palmare
        Cassa --> Zebra
        Gestione --> Zebra
    end

    subgraph Cloud["Cloud Control Plane (Vercel + Supabase)"]
        Web["Vercel: Onboarding Web, Admin & API BFF"]
        Worker["Job Worker Asincrono"]
        PG[("Supabase PostgreSQL + pgvector + FORCE RLS")]
        Storage["Cloud Media Storage + CDN"]
        Realtime["Supabase Realtime / WS Relay"]
    end

    subgraph External["Sistemi Esterni & Archivio Vittogroup"]
        Drestige["E-commerce Drestige"]
        NAS["NAS Locale Vittogroup (Solo Archivio Foto & Dump Cifrati)"]
        AtelierXML["5 XML Atelier (Solo Cutover Una Tantum)"]
    end

    Cassa <-->|"JWT Utente + Device Header + RPC"| PG
    Gestione <-->|"JWT Utente + Device Header + RPC"| PG
    Palmare <-->|"JWT Utente + Device Header + RPC"| PG
    Palmare <--> Realtime
    Cassa <--> Realtime
    Palmare -->|"Upload Foto Capi"| Storage
    Gestione -->|"Upload / Gestione Media"| Storage
    Web <--> PG
    Worker <--> PG
    Worker <--> Storage
    Worker -->|"Sync Selettiva & Revocabile + Retry"| Drestige
    Worker -.->|"Replica Asincrona Non-Bloccante (SFTP/Rsync + Age)"| NAS
    AtelierXML -.->|"Import Batch Unico al Cutover"| Worker
```

---

## 3. Matrice dei 14 Moduli del Monolito Modulare

Ogni modulo risiede in `packages/domains/<modulo>` ed espone esclusivamente una superficie pubblica (`index.ts`: comandi, query, DTO Zod, eventi di dominio), vietando import profondi verso dettagli implementativi altrui.

| # | Modulo | Responsabilità Primaria | Dipendenze Consentite |
|---|---|---|---|
| 1 | `tenants` | Anagrafica tenant, piani (`standard`, `pro`, `enterprise`), feature flag, sedi (`store`, `warehouse`). | `audit-log` |
| 2 | `onboarding` | Wizard self-service esterno: registrazione, creazione tenant, sedi, policy prefisso EAN, inviti ruoli, seed iniziale. | `tenants`, `auth-rbac`, `variants`, `licensing`, `audit-log` |
| 3 | `auth-rbac` | Profili, membership per tenant e sede, matrice permessi per ruolo, separazione privilegi Cassa vs Gestione. | `tenants`, `audit-log` |
| 4 | `licensing` | Registrazione `device_id` con chiave pubblica asimmetrica, emissione/rinnovo lease firmato Ed25519, verifica anti-rollback clock (`clock_tampered`), revoca istantanea. | `tenants`, `auth-rbac`, `audit-log` |
| 5 | `remote-support` | Ingestione heartbeat periodici, generazione support bundle sanitizzato 1-click, sessioni di supporto opt-in tramite OTP monouso (15–30 min). | `tenants`, `licensing`, `auth-rbac`, `audit-log` |
| 6 | `catalog` | Brand, stagioni, categorie merceologiche, modelli (`products`), listini prezzi e metadati media cloud/NAS. | `tenants`, `audit-log` |
| 7 | `variants` | Identità logica `(modello, variante, taglia)`, allocazione atomica `internal_ean13` immutabile con check digit GS1 valido, tabella alias barcode esterni/fornitore. | `catalog`, `tenants`, `audit-log` |
| 8 | `inventory` | Giacenze per `(location_id, variant_id)`, ledger immutabile movimenti, trasferimenti tra magazzino e negozi, rettifiche inventariali idempotenti. | `variants`, `tenants`, `audit-log` |
| 9 | `pos` | Operazioni non fiscali di punto vendita (vendita, reso, scambio), protocollo pairing WebSocket Cassa-Palmare, anagrafica clienti retail, annullo transazione riservato a Gestione. | `inventory`, `variants`, `catalog`, `licensing`, `audit-log` |
| 10 | `labels` | Designer template etichette (forma, dimensioni mm, DPI, campi dinamici) e compilazione deterministica in **ZPL II** e **PDF/A**. | `variants`, `catalog`, `tenants` |
| 11 | `commerce-sync` | Pubblicazione selettiva e revocabile verso **Drestige** (per prodotto, variante, collezione o carrello/lotto), stato pubblicazione, outbox webhook/API con backoff esponenziale. | `catalog`, `variants`, `inventory`, `audit-log` |
| 12 | `ai-assistant` | Modulo protetto da feature flag (`ai_assistant_enabled`), ricerca visiva `pgvector` top-K + join SQL deterministico sulle giacenze reali, tool-calling read-only sotto RLS, rate-limit mensile. | `catalog`, `variants`, `inventory`, `tenants`, `audit-log` |
| 13 | `audit-log` | Scrittura append-only immutabile (`before_json`, `after_json`, `actor_user_id`, `device_id`, `module`, `action_code`). Nessun `UPDATE` o `DELETE`. | *(Modulo foglia di fondazione)* |
| 14 | `one-shot-atelier-import` | Pipeline batch una tantum sui 5 XML Atelier: parsing streaming, staging, quarantena record anomali, deduplica, mapping EAN/foto e report finale di cutover. | `catalog`, `variants`, `inventory`, `pos`, `audit-log` |

---

## 4. Architettura Applicativa Client (Desktop, Mobile, Web)

### 4.1 Vesto Gestione (Tauri v2 — Windows, macOS, Linux)
- **Target:** Direzione, magazzino centrale (es. Baricentro), responsabili di negozio.
- **Funzioni chiave:** Gestione catalogo/modelli/varianti, generazione EAN-13 interni e associazione alias fornitore, carico/scarico e trasferimenti tra sedi, **annullo operazioni di cassa** (esclusivo di Gestione), designer e stampa etichette ZPL/PDF, selezione e revoca pubblicazioni su Drestige, console di cutover Atelier, AI Assistant, apertura sessione di assistenza remota opt-in.
- **Core Rust (`src-tauri`):** Custodia chiavi Ed25519/ECDSA tramite OS Keychain (Windows Credential Locker / macOS Keychain / Linux Secret Service), verifica crittografica locale del lease Ed25519, SQLite locale (WAL mode), spooler diretto raw TCP/USB per stampanti Zebra ZPL, generatore support bundle sanitizzato.

### 4.2 Vesto Cassa (Tauri v2 — Windows, macOS, Linux)
- **Target:** Postazioni banco nei punti vendita fisici.
- **Funzioni chiave:** Lettura istantanea pistola barcode USB/HID o ricezione letture da **Vesto Palmare** in pairing WebSocket, carrello vendita rapida, gestione resi e cambi merce con ricalcolo differenziale non fiscale, ricerca cliente loyalty, operatività continua anche in assenza temporanea di connettività Internet entro il grace period del lease.
- **Vincoli espliciti:**
  - **Nessun bottone o comando di annullo storico:** l'annullo di una transazione chiusa richiede un utente autorizzato su **Vesto Gestione**, generando un movimento inverso tracciato in `audit_logs`.
  - **Nessuna funzione fiscale:** l'interfaccia riporta chiaramente la natura gestionale interna delle ricevute di cortesia/cambio eventualmente stampate, senza diciture fiscali né invii telematici.

### 4.3 Vesto Palmare (Capacitor — Android & iOS)
- **Target:** Addetti vendita in boutique e operatori di magazzino.
- **Funzioni chiave:**
  1. **Scansione barcode ad alta velocità** (fotocamera MLKit/Vision o lettore hardware Android enterprise con intent/wedge).
  2. **Scatto, ritaglio e upload foto capi** direttamente associati a `(modello, variante)`: upload diretto tramite signed URL su Cloud Storage, accodamento job per miniature WebP e calcolo embedding visivo `pgvector`.
  3. **Consultazione giacenze multi-negozio in tempo reale:** vista immediata di taglie/colori disponibili nei 3 negozi e nel magazzino.
  4. **Pairing Real-Time con Vesto Cassa:** scansione QR sul display di Vesto Cassa (contenente `pairing_session_id`, `register_id`, `ephemeral_hmac_challenge`) per stabilire un canale WebSocket a bassa latenza; ogni codice scansionato dal palmare popola istantaneamente il carrello della cassa associata con conferma aptica.

### 4.4 Web Portal & API BFF (Next.js su Vercel)
- Registrazione e wizard **onboarding self-service** per nuovi tenant.
- Endpoint API/Edge leggeri per orchestrazione autenticazione dispositivi, emissione/rinnovo lease Ed25519 (la chiave privata di firma risiede esclusivamente lato server in environment protetto), webhook Drestige e console operatore per sessioni di supporto remoto opt-in.

---

## 5. Continuità Operativa Offline (SQLite) e Riconciliazione

```mermaid
sequenceDiagram
    participant Cashier as "Operatore Cassa"
    participant Tauri as "Vesto Cassa (Rust + SQLite)"
    participant Lease as "Guardia Lease Ed25519"
    participant Supa as "Supabase PostgreSQL (RPC)"

    Cashier->>Tauri: "Scansiona EAN-13 e chiude Vendita"
    Tauri->>Lease: "Verifica firma lease, offline_grace_until e monotonia clock"
    alt "Clock locale < last_seen_server_time - tolleranza (es. 5 min)"
        Lease-->>Tauri: "STATO: clock_tampered (Blocco immediato)"
        Tauri-->>Cashier: "Schermata di blocco integrita orologio"
    else "Lease valido (online o entro grace period 48-72h)"
        Tauri->>Tauri: "Scrive transazione + outbox event in SQLite (client_tx_uuid)"
        Tauri-->>Cashier: "Vendita confermata (< 30 ms)"
        par "Sync in background quando online"
            Tauri->>Supa: "rpc_record_pos_transaction(client_tx_uuid, lines, lease_proof)"
            Supa-->>Tauri: "ACK idempotente + Nuovo Lease Ed25519 firmato (finestra mobile)"
            Tauri->>Tauri: "Marca outbox=synced e aggiorna last_seen_server_time"
        end
    end
```

### Regole di Riconciliazione Giacenze Offline
- Il catalogo varianti, gli EAN-13, gli alias barcode e l'ultimo snapshot saldi della sede vengono sincronizzati incrementalmente in SQLite locale (`updated_at` watermark).
- Le vendite/resi/scambi registrati offline producono **eventi di movimento immutabili** dotati di `client_tx_uuid` (UUIDv7 ordinabile temporalmente).
- Alla riconnessione, la RPC PostgreSQL `rpc_record_pos_transaction` applica **deduplica idempotente** su `(tenant_id, client_tx_uuid)` e applica i delta al ledger `inventory_movements`.
- Se durante una finestra offline due casse o l'e-commerce vendono l'ultimo pezzo fisico generando un saldo contabile `< 0` alla riconciliazione, la transazione fisica già avvenuta **non viene mai rigettata o persa**: il movimento viene registrato, il saldo riflette la discrepanza reale e viene sollevato automaticamente un **alert di riconciliazione prioritario** in `Vesto Gestione` + revoca/aggiornamento immediato della disponibilità su Drestige.

---

## 6. Strategia Media Cloud e Replica Asincrona verso NAS Vittogroup

1. **Hot Path (Cloud Object Storage + CDN):**
   - Tutte le immagini scattate da `Vesto Palmare` o caricate da `Vesto Gestione` vengono salvate nel bucket isolato per path `tenants/{tenant_id}/variants/{variant_id}/{asset_id}.webp` (più originale ad alta risoluzione).
   - Le app desktop, mobile e la sync verso Drestige leggono **esclusivamente** dal Cloud Storage/CDN.
2. **Cold Archival Path (Worker -> NAS Vittogroup):**
   - Solo per i tenant con connettore archivio abilitato (Vittogroup), il `worker` esegue job asincroni che:
     - copiano i nuovi originali fotografici sul NAS locale (`media_assets.nas_sync_status`: `pending` -> `synced`), verificandone il checksum SHA-256;
     - depositano dump periodici PostgreSQL per-tenant e manifest media **cifrati client-side con `age` / AES-256-GCM** prima del trasferimento.
   - **Invariante architetturale:** nessuna applicazione interroga mai il NAS; timeout, disconnessione VPN/LAN o disco pieno sul NAS generano unicamente retry con backoff nel worker e telemetria nella dashboard di amministrazione, con impatto zero (0 ms) sull'operatività di negozi ed e-commerce.

---

## 7. Identità Varianti e Sistema EAN-13 Immutabile

- **Chiave Logica Univoca di Variante:** `UNIQUE (tenant_id, model_code, variant_code, size_code)` normalizzata (`UPPER(TRIM(...))`).
- **EAN-13 Interno Immutabile (`internal_ean13`):**
  - Ogni variante riceve alla creazione un codice **EAN-13** conforme allo standard GS1 per circolazione interna (prefisso riservato `200`–`299` configurabile per tenant nell'onboarding, es. `240` per Vittogroup + progressivo a 9 cifre allocato atomicamente da sequenza per-tenant + 13ª cifra di controllo modulo 10 con pesi alternati `1, 3`).
  - Persistito su `product_variants.internal_ean13`: un trigger PostgreSQL (`trg_prevent_internal_ean_mutation`) **blocca qualsiasi `UPDATE`** sul valore una volta assegnato, garantendo che un'etichetta stampata anni prima resti valida per sempre.
- **Alias Barcode Esterni/Fornitore (`variant_barcodes`):**
  - I barcode originali dei brand/fornitori (EAN-13, EAN-8, UPC-A, Code128) vengono registrati nella tabella `variant_barcodes` collegata a `(tenant_id, variant_id)`.
  - In fase di scansione in Cassa, Gestione o Palmare, la risoluzione cerca in `O(1)` tramite indice sia su `product_variants.internal_ean13` sia su `variant_barcodes.barcode_value`, risolvendo trasparentemente la medesima variante.

---

## 8. E-Commerce Sync Selettiva e Revocabile (Drestige)

A differenza dei connettori legacy "tutto-o-niente", il modulo `commerce-sync` tratta la pubblicazione e-commerce come una decisione commerciale granulare e reversibile:
- **Granularità di selezione:** singolo prodotto, singola variante/colore, intera collezione/stagione, oppure **carrello/lotto di pubblicazione** preparato in `Vesto Gestione`.
- **Macchina a stati per variante/canale (`commerce_publications`):**
  - `draft` -> `queued` -> `synced` (pubblicato e sincronizzato con giacenze idonee)
  - `failed` (in coda retry automatico con exponential backoff + jitter e dettaglio errore HTTP/payload)
  - `revoking` -> `revoked` (rimozione/depubblicazione immediata dal catalogo Drestige su comando dell'operatore o per esaurimento/ritiro collezione, mantenendo intatto lo storico locale in Vesto).
- **Aggiornamento disponibilità:** ogni movimento in `inventory_movements` sulle sedi abilitate a servire l'e-commerce accoda un evento leggero di ricalcolo stock verso Drestige solo per le varianti con stato `is_published = true`.

---

## 9. Assistente AI Integrato (Enterprise Feature Flag + `pgvector`)

- **Controllo accesso e Paywall:** governato dal flag `tenants.features->>'ai_assistant_enabled'` (`true` di default per Vittogroup; attivabile solo su piano **Enterprise** per i tenant esterni self-service) e da quote mensili hard-capped in `ai_tenant_quotas`.
- **Pipeline Ibrida Deterministica (Zero Allucinazioni sulle Giacenze):**
  1. **Ricerca Visiva (`pgvector`):** l'operatore scatta o carica la foto di un capo; il backend calcola l'embedding visivo e interroga l'indice HNSW `variant_visual_embeddings` filtrato da `tenant_id` (sotto RLS) per estrarre i **Top-K candidati** (modello/variante).
  2. **Verifica Giacenze SQL Deterministica:** per i Top-K `variant_id`, la RPC esegue una query SQL esatta su `inventory_balances` e `locations`, restituendo quantità reali per negozio, magazzino, taglia, colore e prezzo di listino. L'LLM non stima né inventa mai disponibilità o prezzi.
- **Sicurezza Tool-Calling:** tutti i tool esposti all'agente AI eseguono transazioni PostgreSQL `SET TRANSACTION READ ONLY` con il JWT dell'utente chiamante (`SECURITY INVOKER`), ereditando integralmente la `FORCE ROW LEVEL SECURITY` del tenant e registrando ogni invocazione sia in `ai_usage_logs` sia in `audit_logs`.
