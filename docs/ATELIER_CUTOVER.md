# Vesto — Pipeline di Cutover Una Tantum da Atelier (Fase 0)

## 1. Perimetro e Regola Fondamentale di Cutover

Il modulo `one-shot-atelier-import` realizza **esclusivamente una migrazione batch una tantum** per il passaggio definitivo (cutover) di Vittogroup — ed eventualmente di futuri tenant provenienti da Atelier98 / Multiprogram — verso **Vesto**.

> [!IMPORTANT]
> **Nessuna sincronizzazione continua:** non esiste né deve essere progettato alcun polling FTP, cron differenziale ogni 15 minuti o ponte bidirezionale continuo con Atelier o con i web service legacy Multiprogram (`ws_sito.asmx`). Completato e firmato il cutover, **Vesto diventa l'unico System of Record** per catalogo, EAN, listini, giacenze, casse ed e-commerce Drestige.

---

## 2. Mappa dei 5 File XML Sorgente e Chiavi Critiche

La pipeline ingerisce un set coerente esportato a bocce ferme (negozi chiusi / freeze operativo) composto da 5 file XML:

| File XML | Entità Destinazione Vesto | Chiavi e Flag Critici Atelier | Ruolo nel Cutover |
|---|---|---|---|
| `Prodotti.xml` | `brands`, `seasons`, `categories`, `products`, `product_variants`, `variant_barcodes` | `MM_ID_TAGLIE_RIGHE`, `CANCELLATO`, chiave logica `(Modello, Variante, Taglia)`, barcode EAN fornitore/originale | Anagrafica maestra modelli e righe taglia/colore. Determina quali varianti sono attive o cancellate logicamente. |
| `Disponibilita.xml` | `inventory_balances`, `inventory_movements` (`atelier_cutover`) | `MM_ID_TAGLIE_RIGHE`, codice deposito/negozio, esistenza/disponibilità | Giacenza iniziale puntuale per magazzino (`Baricentro`) e per i 3 punti vendita fisici Vittogroup. |
| `Listini.xml` | `price_lists`, `variant_prices` | `MM_ID_TAGLIE_RIGHE` (o chiave articolo), codice listino, `LI_CANCELLATO`, prezzo lordo/netto | Prezzi di vendita retail e listini dedicati/e-commerce; richiede filtro rigoroso su `LI_CANCELLATO`. |
| `Riferimenti.xml` | `media_assets` (+ coda job `variant_visual_embeddings`) | `RF_RECORD_ID`, riferimento articolo/variante, path file immagine (es. `A26/<CODICE>.jpg`, `A26/<CODICE>_1.jpg`), ordine foto | Associazione tra articoli/varianti e asset fotografici presenti nella cartella immagini di esportazione. |
| `Clienti.xml` | `pos_customers` | Codice cliente, `CANCELLATO` (se presente), email, telefono, consensi | Anagrafica clienti boutique/loyalty (perimetro retail non contabile). |

---

## 3. Regole di Unicità, Collisione e Quarantena sui 5 XML

Prima di qualsiasi scrittura sulle tabelle operative di Vesto, il verificatore (`scripts/verify-atelier-xml.mjs`) e lo stage SQL (`atelier_staging_records` / `atelier_quarantine_records`) verificano deterministicamente **8 classi di vincoli e collisioni**:

### 3.1 `MM_ID_TAGLIE_RIGHE` (Chiave di Riga Taglia/Variante)
- **Vincolo atteso:** in `Prodotti.xml`, `MM_ID_TAGLIE_RIGHE` deve essere **univoco e non nullo** per ogni riga variante-taglia attiva.
- **Collisioni note da intercettare:**
  1. `MM_ID_TAGLIE_RIGHE` mancante o vuoto -> quarantena `MISSING_MM_ID_TAGLIE_RIGHE`.
  2. `MM_ID_TAGLIE_RIGHE` duplicato in `Prodotti.xml`:
     - se le righe sono identiche byte-per-byte (artefatto di export), **deduplica automatica** conservando la prima occorrenza (`record_status = 'deduplicated'`);
     - se le righe differiscono per modello, variante, taglia o barcode -> **quarantena bloccante** `COLLIDING_MM_ID_TAGLIE_RIGHE`.
  3. Join cross-file: ogni `MM_ID_TAGLIE_RIGHE` presente in `Disponibilita.xml` o `Listini.xml` deve esistere in `Prodotti.xml`.

### 3.2 `CANCELLATO` in `Prodotti.xml` (e `Clienti.xml`)
- **Normalizzazione booleana:** valori come `'S'`, `'1'`, `'Y'`, `'TRUE'`, `'VERO'` vengono normalizzati a `cancellato_flag = true` (`'N'`, `'0'`, `''`, assente -> `false`).
- **Collisioni su chiave logica `(Modello, Variante, Taglia)`:**
  - In Atelier è frequente che un operatore cancelli un articolo (`CANCELLATO = S`) e lo ricrei con la stessa tripla `(Modello, Variante, Taglia)` (`CANCELLATO = N`).
  - **Regola deterministica:**
    - `1 attiva + N cancellate` sulla stessa tripla -> la riga attiva vince; le righe `CANCELLATO = true` vengono escluse dal catalogo attivo (a meno che non abbiano giacenza `> 0` in `Disponibilita.xml`, nel qual caso scatta la quarantena `DELETED_PRODUCT_WITH_POSITIVE_STOCK`!).
    - `>= 2 righe ATTIVE` (`CANCELLATO = false`) sulla stessa tripla `(UPPER(TRIM(Modello)), UPPER(TRIM(Variante)), UPPER(TRIM(Taglia)))` -> **quarantena** `DUPLICATE_ACTIVE_LOGICAL_VARIANT`.

### 3.3 `LI_CANCELLATO` in `Listini.xml`
- **Normalizzazione booleana:** identica a `CANCELLATO` (`li_cancellato_flag`).
- **Regola di risoluzione collisioni listino:**
  - Tutte le righe con `LI_CANCELLATO = true` vengono scartate dallo stato attivo ma tracciate nel conteggio di staging.
  - Se per la stessa coppia `(MM_ID_TAGLIE_RIGHE, CodiceListino)` esistono più righe con `LI_CANCELLATO = false`:
    - se hanno lo stesso prezzo -> deduplica automatica;
    - se hanno prezzi discordanti e assenza di timestamp univoco di validità -> **quarantena** `CONFLICTING_ACTIVE_PRICELIST_ROWS`.
  - Se una variante attiva con giacenza `> 0` risulta priva di qualsiasi riga listino attiva (`LI_CANCELLATO = false`) -> segnalazione `ACTIVE_STOCK_WITHOUT_PRICE` nel report di cutover.

### 3.4 `RF_RECORD_ID` in `Riferimenti.xml`
- **Vincolo atteso:** `RF_RECORD_ID` identifica univocamente il legame record-riferimento/foto.
- **Controlli eseguibili:**
  1. `RF_RECORD_ID` nullo o duplicato: deduplica se punta allo stesso articolo e stesso file immagine; quarantena `COLLIDING_RF_RECORD_ID` se punta a target differenti.
  2. Riferimento orfano verso articolo inesistente o `CANCELLATO = true` -> quarantena non bloccante `ORPHAN_MEDIA_REFERENCE`.
  3. Verifica fisica file immagine (es. `A26/14024BLU.jpg`, `A26/14024BLU_1.jpg`) rispetto al pacchetto media fornito: segnalazione `MISSING_IMAGE_BINARY` se il file referenziato da `Riferimenti.xml` non è presente su disco/archivio.

### 3.5 Strategia EAN-13 al Cutover (Immutabilità + Alias)
- Ogni variante attiva importata in `product_variants` riceve un **`internal_ean13` Vesto nuovo, valido e immutabile** (allocato dal prefisso interno del tenant, es. `240xxxxxxxxxC`), **oppure** — solo se il codice storico soddisfa già tutti i requisiti di unicità e check digit EAN-13 senza collisioni — viene registrato secondo la policy scelta al dry-run:
  - **Policy raccomandata per Vittogroup:** generare sempre `internal_ean13` Vesto pulito e immutabile su `product_variants.internal_ean13`, e salvare tutti i barcode presenti in `Prodotti.xml` (EAN fornitore e vecchi barcode etichetta Atelier già attaccati ai capi in negozio!) in `variant_barcodes` come **alias attivi**.
  - **Vantaggio operativo enorme:** non è necessario rietichettare i migliaia di capi già appesi nei 3 negozi e a Baricentro la notte del cutover! Sia le vecchie etichette già sui capi sia le nuove etichette stampate da Vesto risolvono istantaneamente la stessa variante in Cassa e sul Palmare.
  - Se in `Prodotti.xml` lo stesso barcode esterno è assegnato per errore a due varianti attive diverse -> **quarantena** `AMBIGUOUS_EXTERNAL_BARCODE`.

---

## 4. Pipeline Operativa di Cutover in 6 Fasi

```mermaid
flowchart TD
    F1["Fase 1: Freeze Atelier & Export Finale 5 XML + Cartella Foto"] --> F2["Fase 2: Pre-Flight CLI (verify-atelier-xml.mjs) & SHA-256 Manifest"]
    F2 --> F3["Fase 3: Caricamento in atelier_staging_records"]
    F3 --> F4["Fase 4: Filtro CANCELLATO/LI_CANCELLATO, Deduplica & Quarantena"]
    F4 --> F5{"Quarantene Bloccanti = 0?"}
    F5 -- "No" --> Q["Risoluzione Guidata in Console / Correzione Puntuale"]
    Q --> F4
    F5 -- "Si" --> F6["Fase 5: Commit Atomico Catalogo, EAN-13, Alias, Saldi & Upload Foto Cloud"]
    F6 --> F7["Fase 6: Report Finale di Riconciliazione & Sign-Off Cutover"]
```

### Struttura del Report Finale di Cutover (`cutover_report_json`)
Al termine sia del **Dry-Run** sia del **Commit Finale**, la pipeline emette un report immutabile certificato (JSON + Markdown/PDF) contenente:
1. Hash SHA-256 e dimensione byte di ciascuno dei 5 file XML processati.
2. Per ciascun file (`Prodotti`, `Disponibilita`, `Listini`, `Riferimenti`, `Clienti`):
   - Totale righe XML lette;
   - Righe scartate perché `CANCELLATO` / `LI_CANCELLATO` (senza giacenza residua);
   - Righe deduplicate automaticamente;
   - Righe poste in quarantena (raggruppate per `anomaly_code`);
   - Righe nette importate in Vesto.
3. Quadratura contabile delle quantità totali (`SUM(on_hand_qty)`) per singola sede (`BARICENTRO`, `STORE_01`, `STORE_02`, `STORE_03`) tra `Disponibilita.xml` e `public.inventory_balances` (scarto atteso sulle righe valide: **`0` capi**).
4. Conteggio foto verificate e caricate su Cloud Storage + job accodati per embedding visivi `pgvector` e archiviazione asincrona verso NAS.


---

## 5. Risultati Audit Empirico sui 5 XML Reali Vittogroup (2026-12-24 — 145,5 MB / 255.447 Record)

Eseguito tramite `node scripts/verify-atelier-xml.mjs data/atelier-raw --json data/atelier-reports/vittogroup-xml-audit.json`:

| File XML | Dimensione | Record Totali | Scoperte Empiriche & Anomalie Intercettate |
|---|---:|---:|---|
| `Prodotti.xml` | 40,3 MB | **25.470** | `ID_ARTICOLO` 100% univoco (`0` duplicati). `CANCELLATO`: `0` = **25.435**, `1` = **13**, `2` = **22** (nota critica: Atelier usa sia `1` sia `2` per stati non attivi!). `147` sovrapposizioni di `(CODICE_MODELLO, CODICE_VARIANTE)` tra brand/stagioni diversi -> risolte qualificando il modello su `(brand_id, season_id, model_code)`. Solo **2** collisioni reali intra-brand/stagione (`PUROTATTO A26 0602020/030` e `PUROTATTO A26 0281912/900`), isolate automaticamente in quarantena. |
| `Disponibilita.xml` | 62,4 MB | **107.365** | **4 sedi rilevate (`NE_SIGLA`)**: `BAR` (Magazzino Baricentro: 54.682 righe / **15.134** capi), `VTB` (36.115 righe / **11.450** capi), `DRE` (11.686 righe / **2.926** capi), `POL` (4.882 righe / **1.735** capi) — totale **31.245 capi fisici**. **Scoperta chiave su `MM_ID_TAGLIE_RIGHE`**: contiene solo **221** valori distinti perché in Atelier98 rappresenta l'ID cella della tabella griglia taglie, **NON** l'ID univoco dello SKU! La vera chiave SKU è `(ID_ARTICOLO, MM_TAGLIA)` (**54.682** varianti-taglia univoche, `0` duplicati per sede, `0` orfani, corrispondenza 1:1 con **54.682** `BARCODEEAN` distinti e `0` barcode ambigui). Quarantene rilevate: **40 righe (56 capi)** con `ESI > 0` su prodotti con `CANCELLATO IN (1,2)`; **6** barcode a 13 cifre con check-digit EAN-13 errato; **2.400** barcode fornitore non a 13 cifre (salvati come alias `SUPPLIER_CUSTOM` / `UPCA` / `CODE128`). Prefisso GS1 interno **`240` confermato 100% libero** (Atelier usa già `200`, `201`, `210`, `211`, ecc.). |
| `Listini.xml` | 23,7 MB | **70.875** | `LI_CODICE = 'SITO'`. `LI_CANCELLATO = 0`: **25.466** righe attive (`0` duplicati attivi, `0` conflitti prezzo, `0` orfani attivi). `LI_CANCELLATO = 1`: **45.409** righe storiche cancellate riferite a vecchi `LI_ID_VARIANTI` non più esportati in `Prodotti.xml` -> scartate in modo pulito. |
| `Riferimenti.xml` | 4,3 MB | **17.791** | `RF_TABELLA = 'ARTICOLI'`. `RF_RECORD_ID` è **FK 1:N** verso `Prodotti.ID_ARTICOLO` (**6.620** articoli fotografati, `0` orfani). `RF_CANCELLATO = 0`: **13.205** foto attive (`0` coppie articolo+file duplicate), `RF_CANCELLATO = 1`: **4.586** foto rimosse. **1.576** articoli hanno più di una riga marcata `RF_TIPO = 'P0'` -> il cutover normalizza deterministicamente la prima `P0` come `is_primary = true` e le successive in ordine `sort_order`. |
| `Clienti.xml` | 14,8 MB | **33.946** | `ID` 100% univoco (`0` duplicati). **1** account tecnico di sistema con ID negativo (`ID = -50`, `AtelierOnWeb srl`) filtrato in staging; **33.778** email distinte con sole **5** email condivise tra più anagrafiche familiari/aziendali. |
