# Vesto — Multi-Tenancy Rigorosa e Onboarding Self-Service (Fase 0)

## 1. Modello di Isolamento Multi-Tenant

Vesto adotta un modello **Shared Database, Shared Schema con isolamento crittografico e relazionale `FORCE ROW LEVEL SECURITY`** su PostgreSQL (Supabase).

### 1.1 I 5 Invarianti di Isolamento

1. **Colonna `tenant_id` Obbligatoria:** ogni tabella contenente dati di business, dispositivi, licenze, staging, AI o audit possiede `tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT`.
2. **Integrità Referenziale Composita Cross-Tenant-Proof:** ogni tabella espone un vincolo `UNIQUE (tenant_id, id)` e tutte le chiavi esterne tra tabelle figlie e padri includono `tenant_id` — es. `FOREIGN KEY (tenant_id, product_id) REFERENCES products(tenant_id, id)`. È matematicamente impossibile collegare per errore una variante del Tenant A a un prodotto o magazzino del Tenant B, anche dentro una funzione privilegiata.
3. **`ENABLE` + `FORCE ROW LEVEL SECURITY` Ovunque:** abilitato su **tutte** le tabelle del database, così che neppure il proprietario della tabella bypassi involontariamente le policy salvo funzioni `SECURITY DEFINER` esplicitamente verificate e con `search_path` bloccato.
4. **Divieto Assoluto di `service_role` sui Client:** Web browser, `Vesto Cassa`, `Vesto Gestione` e `Vesto Palmare` utilizzano esclusivamente la `anon` key pubblica combinata con il **JWT utente autenticato** (contenente `app_metadata.active_tenant_id`, `app_metadata.role`, e ove applicabile `device_id` verificato).
5. **Transazioni Atomiche tramite RPC:** tutte le operazioni multi-tabella (onboarding, generazione EAN-13, chiusura vendita POS, annullo da Gestione, apertura supporto remoto) sono incapsulate in funzioni PostgreSQL atomiche che validano membership, ruolo, stato licenza/dispositivo e scrivono contestualmente in `audit_logs`.

---

## 2. Gerarchia Organizzativa del Tenant e Caso Vittogroup

Ogni tenant modella una rete retail multi-sede tramite l'entità `locations`:

- **`store` (Punto Vendita Fisico):** abilitato a postazioni `Vesto Cassa`, `Vesto Palmare`, consultazione/trasferimenti in `Vesto Gestione` ed eventuale concorrenza allo stock e-commerce (`serves_ecommerce = true/false`).
- **`warehouse` (Magazzino / Hub Logistico):** abilitato a carico fornitori, etichettatura massiva ZPL/PDF, smistamento verso i negozi, shooting fotografico e fulfillment e-commerce.

### Configurazione di Riferimento Tenant `vittogroup`
| Codice Sede | Nome Sede | Tipo | E-commerce Pool (Drestige) | App Abilitate |
|---|---|---|---|---|
| `BARICENTRO` | Magazzino Centrale Baricentro | `warehouse` | Sì | Vesto Gestione, Vesto Palmare |
| `STORE_01` | Boutique Vittogroup 1 | `store` | Configurabile per tenant | Vesto Cassa, Vesto Gestione, Vesto Palmare |
| `STORE_02` | Boutique Vittogroup 2 | `store` | Configurabile per tenant | Vesto Cassa, Vesto Gestione, Vesto Palmare |
| `STORE_03` | Boutique Vittogroup 3 | `store` | Configurabile per tenant | Vesto Cassa, Vesto Gestione, Vesto Palmare |

- **Feature Flags Vittogroup:** `ai_assistant_enabled = true`, `drestige_sync_enabled = true`, `nas_archival_enabled = true`, `atelier_one_shot_cutover_enabled = true`.

---

## 3. Matrice Ruoli e Permessi (RBAC)

Ogni utente è legato a un tenant tramite `tenant_memberships` con un ruolo primario e un perimetro sedi (`all_locations = true` oppure array esplicito `allowed_location_ids`).

| Permesso / Azione | `owner` | `admin` | `store_manager` | `warehouse_op` | `cashier` | `mobile_op` | `support_ephemeral` |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| Configurazione Tenant, Piani, Policy EAN | Sì | Sì | No | No | No | No | No |
| Gestione Utenti, Ruoli e Revoca Dispositivi | Sì | Sì | No | No | No | No | No |
| Creazione/Modifica Catalogo, Varianti, Listini | Sì | Sì | Sì (lettura/proposta) | Sì | No | No | No |
| Carico Magazzino e Trasferimenti Inter-Sede | Sì | Sì | Sì (propria sede) | Sì | No | No | No |
| Stampa Etichette ZPL / PDF | Sì | Sì | Sì | Sì | Sì (ristampa) | No | No |
| Pubblicazione / Revoca Sync E-Commerce | Sì | Sì | No | Sì (se delegato) | No | No | No |
| Vendita, Reso, Scambio in **Vesto Cassa** | Sì | Sì | Sì | No | Sì (propria sede) | No | No |
| **Annullo Transazione POS** (solo da **Gestione**) | Sì | Sì | Sì (propria sede) | No | **NO** | **NO** | **NO** |
| Scansione, Foto Capi, Pairing su **Palmare** | Sì | Sì | Sì | Sì | Sì | Sì | No |
| Utilizzo **AI Assistant** (se flag attivo sul tenant) | Sì | Sì | Sì | Sì | Sì (ricerca stock) | Sì (ricerca stock) | No |
| Generazione Codice OTP Assistenza Remota | Sì | Sì | Sì | No | No | No | No |
| Lettura Diagnostica Temporanea (15–30 min) | — | — | — | — | — | — | Solo sessione attiva |
| Consultazione `audit_logs` del Tenant | Sì | Sì | No | No | No | No | Solo diagnostica |

> [!IMPORTANT]
> Il ruolo `support_ephemeral` non è assegnabile staticamente: esiste solo a runtime quando esiste una riga in `remote_support_sessions` con `status = 'active'` e `now() < expires_at` approvata dal negozio tramite OTP monouso, ed è limitato dalle policy RLS al solo `tenant_id` che ha emesso il codice.

---

## 4. Flusso di Onboarding Self-Service per Negozi Esterni

Qualsiasi boutique o catena esterna può attivare un ambiente Vesto isolato da `apps/web` senza modifiche al codice, deploy dedicati o interventi DBA.

```mermaid
flowchart LR
    S1["1. Account & Verifica Email"] --> S2["2. Creazione Tenant & Piano"]
    S2 --> S3["3. Topologia Sedi & Magazzini"]
    S3 --> S4["4. Policy EAN-13 Interni"]
    S4 --> S5["5. Team, Ruoli & Licenze Device"]
    S5 --> S6["6. Import Opzionale CSV/XML o Avvio Vuoto"]
    S6 --> S7["7. Provisioning Atomico & Download App"]
```

### Dettaglio degli Step del Wizard (`onboarding_progress`)

1. **Registrazione Proprietario (`auth.users` + `profiles`):**
   - Registrazione con email aziendale verificata (OTP/Magic Link + MFA TOTP opzionale raccomandata per `owner`/`admin`).
2. **Identità Tenant e Selezione Piano:**
   - Inserimento Ragione Sociale, slug univoco (es. `boutique-rossi`), valuta (`EUR`), timezone (`Europe/Rome`).
   - Scelta piano commerciale:
     - `Standard` / `Pro`: Catalogo, Varianti/EAN-13, Cassa, Gestione, Palmare, Etichette ZPL/PDF (`ai_assistant_enabled = false`).
     - `Enterprise`: sblocca `ai_assistant_enabled = true` (ricerca visiva `pgvector` + assistente read-only con quota mensile dedicata) e connettori e-commerce multi-canale.
3. **Configurazione Sedi e Magazzini (`locations`):**
   - Creazione guidata di 1..N negozi fisici e 0..M magazzini (template rapidi: *"Singola Boutique"*, *"Multi-Boutique con Magazzino Centrale"*).
   - Definizione dei registri di cassa (`pos_registers`) per ciascun punto vendita.
4. **Policy EAN-13 Interni (`tenant_ean_policies`):**
   - Scelta del prefisso GS1 a circolazione interna a 3 cifre nel range `200`–`299` (default suggerito `200`, personalizzabile es. `210`, `240` per evitare sovrapposizioni con pre-esistenti etichette interne del negozio) e valore iniziale del contatore progressivo (es. `1` oppure offset superiore ai codici già circolanti in boutique).
   - Anteprima live di un EAN-13 generato con verifica matematica del check digit.
5. **Utenti, Ruoli e Slot Licenza Dispositivi:**
   - Invito collaboratori via email con assegnazione ruolo (`store_manager`, `warehouse_op`, `cashier`, `mobile_op`) e sede di competenza.
   - Generazione della licenza iniziale (`licenses`) con numero massimo di dispositivi attivabili (`max_devices`) e durata del `offline_grace_hours` (default `72` ore, range consentito `24`–`168` ore).
6. **Importazione Iniziale Opzionale:**
   - Possibilità di iniziare con catalogo vuoto, caricare un template standard CSV/XLSX validato in staging, oppure (per clienti provenienti da Atelier98) eseguire il modulo `one-shot-atelier-import`.
7. **Commit Atomico (`rpc_complete_tenant_onboarding`) e Attivazione Device:**
   - Una singola RPC PostgreSQL finalizza tenant, sedi, policy EAN, listino base `Retail`, template etichetta standard (`50x30mm ZPL/PDF`), licenza iniziale e scrive l'evento fondativo in `audit_logs`.
   - La dashboard espone i link di download per `Vesto Gestione`, `Vesto Cassa` e `Vesto Palmare` più il **codice di enrollment dispositivo** a tempo limitato per registrare la chiave pubblica asimmetrica di ciascun terminale.

---

## 5. Switching di Contesto e Claim JWT

Per utenti (es. consulenti o gruppi multi-ragione-sociale) associati a più tenant:
- Il token JWT contiene sempre un singolo `active_tenant_id` alla volta in `app_metadata`.
- Il cambio di tenant richiede l'invocazione esplicita di `rpc_switch_active_tenant(target_tenant_id)`, che verifica l'esistenza di una membership attiva in `tenant_memberships`, aggiorna i claim e invalida la cache locale prima di ricaricare i dati.
- Sui dispositivi fisici vincolati (`Vesto Cassa`), il `device_id` è rigidamente associato a una singola coppia `(tenant_id, license_id)`: non è consentito il multi-tenant switching su una postazione di cassa senza revoca e ri-registrazione amministrativa del dispositivo.
