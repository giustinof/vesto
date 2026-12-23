# Vesto — Design System & Ergonomia Operativa (Fase 0)

## 1. Filosofia Visiva: Precisione Sartoriale e Strumento Industriale

**Vesto** è uno strumento operativo quotidiano usato per 8–10 ore consecutive sotto faretti da boutique, su banchi cassa rapidi e in magazzini logistici ad alta densità. L'identità visiva traduce la geometria netta del pittogramma ufficiale **"V" sartoriale** (`assets/brand/vesto-mark.png` e `assets/brand/vesto-logo-lockup.png`) in un'interfaccia rigorosa, piatta, leggibilissima e priva di qualsiasi ornamento superfluo da "template SaaS/AI generico".

---

## 2. Asset Ufficiali del Brand

| Asset nel Monorepo | Contesto d'Uso | Regole di Applicazione |
|---|---|---|
| `assets/brand/vesto-logo-lockup.png` | Schermate di Login, Wizard Onboarding Web, Splash iniziali, Intestazione Report di Cutover PDF | Mantenere area di rispetto minima pari all'altezza del logotipo `VESTO`; usare esclusivamente su fondo `#FFFFFF` o `#F6F7FA`. |
| `assets/brand/vesto-mark.png` | Icona App Tauri (`Cassa` / `Gestione`), Icona Launcher Capacitor (`Palmare`), Topbar compatta, Favicon | Su sidebar scura `#10183F` racchiudere in riquadro strutturale netto `#FFFFFF` (`border-radius: 4px`) o variante monocromatica bianca ad alto contrasto. |

---

## 3. Sistema Cromatico e Contrasto

I 4 colori istituzionali sono immutabili e governano gerarchia, interazione e allerta. Tutti gli accoppiamenti testo/sfondo rispettano o superano **WCAG 2.1 AA / AAA**.

### 3.1 Token Primari del Brand

| Token CSS | Hex | Ruolo Architetturale UI | Contrasto su `#FFFFFF` |
|---|---|---|---|
| `--vesto-navy-900` | `#10183F` | **Inchiostro primario**, testo principale, sidebar strutturale, header tabelle ad alta densità, totali POS | **16.2 : 1** (AAA) |
| `--vesto-cobalt-700` | `#283D9E` | **Azione primaria**, pulsanti CTA principali, bordo attivo input/focus ring, tab selezionata | **8.9 : 1** (AAA) |
| `--vesto-azure-500` | `#5A99ED` | **Accento secondario**, indicatori di pairing WebSocket attivo, selezione riga/cella, barre stato sync | **2.9 : 1** *(Usare su `#10183F` [5.6:1] o come bordo/indicatore grafico, mai per testo piccolo su bianco)* |
| `--vesto-magenta-600` | `#E11F77` | **Enfasi critica / Azione distruttiva**, modalità Reso/Annullo, banner sessione supporto remoto attiva, blocco `clock_tampered` | **4.7 : 1** (AA su bianco; **3.4:1** riempimento con testo `#FFFFFF` bold >= 14px) |

### 3.2 Superfici Neutre e Stati Semantici Piatti

```css
:root {
  /* Brand Core */
  --vesto-navy-900: #10183F;
  --vesto-cobalt-700: #283D9E;
  --vesto-azure-500: #5A99ED;
  --vesto-magenta-600: #E11F77;

  /* Superfici & Bordi (Zero trasparenze sfocate, bordi solidi 1px) */
  --vesto-bg-canvas: #F6F7FA;
  --vesto-bg-surface: #FFFFFF;
  --vesto-bg-subtle: #ECEFF6;
  --vesto-border-subtle: #D8DCE8;
  --vesto-border-strong: #10183F;

  /* Tipografia */
  --vesto-text-primary: #10183F;
  --vesto-text-secondary: #434C6B;
  --vesto-text-inverse: #FFFFFF;

  /* Stati Operativi (Sempre accompagnati da etichetta testuale + bordo netto) */
  --vesto-state-ok-fg: #0D5C3B;
  --vesto-state-ok-bg: #E8F5EE;
  --vesto-state-ok-border: #158053;

  --vesto-state-warn-fg: #7A4B00;
  --vesto-state-warn-bg: #FFF6E5;
  --vesto-state-warn-border: #C77D0A;

  --vesto-state-danger-fg: #9E114F;
  --vesto-state-danger-bg: #FCE8F1;
  --vesto-state-danger-border: #E11F77;

  /* Geometria */
  --vesto-radius-none: 0px;
  --vesto-radius-sm: 2px;
  --vesto-radius-md: 4px; /* Raggio massimo consentito su controlli e card */
}
```

---

## 4. Tipografia: Host Grotesk

- **Famiglia primaria:** **`Host Grotesk`** (self-hosted locale nei bundle Tauri, Capacitor e Next.js per funzionamento 100% offline senza dipendenza da CDN esterni a runtime).
- **Pesi autorizzati:** `400` (Regular), `500` (Medium), `600` (SemiBold), `700` (Bold).
- **Numeri Tabulari Obbligatori (`tabular-nums`):**
  - Su prezzi, quantità per taglia, codici **EAN-13**, totali cassa, contatori coda SQLite e countdown OTP supporto remoto è obbligatorio applicare:
    ```css
    .vesto-numeric {
      font-family: "Host Grotesk", sans-serif;
      font-variant-numeric: tabular-nums lining-nums;
      letter-spacing: -0.01em;
    }
    ```
- **Famiglia tecnica secondaria:** `JetBrains Mono` (self-hosted) riservata **esclusivamente** all'ispezione di codice raw ZPL II, JSON di audit diff (`before_json` / `after_json`) e pacchetti diagnostici.

### Scala Tipografica Operativa

| Ruolo | Dimensione / Interlinea | Peso | Uso |
|---|---|---|---|
| `pos-hero-total` | `36px / 40px` | `700` | Totale netto da incassare in `Vesto Cassa` |
| `page-title` | `22px / 28px` | `700` | Titolo vista in `Gestione` e Onboarding Web |
| `section-heading` | `16px / 22px` | `600` | Intestazioni pannelli e sezioni scheda prodotto |
| `table-cell-dense` | `13px / 18px` | `400` / `500` | Griglie taglie/colori, movimenti magazzino, lista righe POS |
| `field-label` | `11px / 14px` (UPPERCASE, tracking `+0.05em`) | `600` | Etichette campi form, colonne tabella, tag di stato rettangolari |

---

## 5. Regole Anti-Pattern Tassative (Divieti di Design)

Ogni pull request UI deve superare i seguenti 4 vincoli di revisione:

1. **VIETATI i badge a pillola decorativi (`border-radius: 9999px`):**
   - Gli stati (`SYNCED`, `OFFLINE GRACE`, `REVOKED`, `VENDITA`, `RESO`, `PUBBLICATO DRESTIGE`) devono essere rappresentati come **tag rettangolari tecnici** (`border-radius: 2px`, bordo solido `1px`, barra laterale sinistra di `3px` nel colore di stato, testo `11px` uppercase SemiBold).
2. **VIETATI glow, sfocature e glassmorphism:**
   - Vietato `backdrop-filter: blur(...)`.
   - Vietate ombre colorate o diffuse (`box-shadow: 0 10px 30px rgba(40,61,158,0.3)`). Le superfici sono separate da bordi netti `1px solid var(--vesto-border-subtle)` o, per i dialog modali, da un bordo `1px solid #10183F` con ombra strutturale secca non sfocata (`0 2px 0 #10183F` o `0 4px 12px rgba(16, 24, 63, 0.12)`).
3. **VIETATE icone "spark / stelline magiche" per l'AI Assistant:**
   - Anche il modulo `ai-assistant` è uno strumento ingegneristico deterministico, non un gimmick: utilizza unicamente icone geometriche lineari a tratto costante (`1.75px`, angoli vivi/squadrati) come **mirino ottico fotocamera**, **lente su matrice** o **reticolo vettoriale**.
4. **VIETATI gradienti generici:**
   - Nessun `linear-gradient` o `radial-gradient` su sfondi pagina, bottoni, card o testi. Tutte le campiture usano colori pieni (`#10183F`, `#283D9E`, `#5A99ED`, `#E11F77`, `#FFFFFF`, `#F6F7FA`).

---

## 6. Profili Ergonomici per Applicazione

### 6.1 `Vesto Cassa` (Desktop Tauri v2)
- **Focus Permanente Lettore Barcode:** un listener globale intercetta le raffiche HID della pistola barcode (e gli eventi WebSocket dal `Palmare`) indipendentemente dal campo in focus, salvo quando l'operatore sta digitando esplicitamente in una casella di testo note/ricerca cliente.
- **Tastiera-First:** scorciatoie fisse e visibili negli angoli dei tasti funzione (`F2` Ricerca Articolo, `F4` Associa Cliente, `F6` Modalità Reso/Cambio, `F8` Pairing Palmare QR, `F12` Conferma Operazione).
- **Cambio Modalità Cromatico Immediato:** in modalità **Vendita** la barra superiore della cassa è `#10183F`; passando a **Reso / Scambio** la testata commuta in `#E11F77` a pieno contrasto così che il cassiere non possa mai confondere uno scarico con un rientro merce.
- **Chiarezza Non Fiscale:** il piè di pagina fisso della cassa e qualsiasi stampa di cortesia/cambio riportano in modo esplicito *"Documento gestionale interno non valido ai fini fiscali"*.

### 6.2 `Vesto Gestione` (Desktop Tauri v2)
- **Matrice Taglie Orizzontale (Size-Run Grid):** nel fashion retail le varianti colore si leggono sulle righe e la curva taglie (`XS, S, M, L, XL, XXL` o `40, 42, 44, 46, 48, 50`) sulle colonne, permettendo l'inserimento carichi e la lettura delle disponibilità dei 3 negozi + Baricentro senza scroll verticali dispersivi.
- **Canvas Etichette Millimetrico:** l'editor `labels` mostra un righello reale in millimetri con griglia a scatto (`1 mm`), anteprima vettoriale del barcode EAN-13 con barre di guardia reali e switch istantaneo tra anteprima visiva e output ZPL II / PDF.
- **Banner Sessione Assistenza Remota Opt-In:** quando `remote_support_sessions.status = 'active'`, una barra fissa in testa all'applicazione (`#E11F77`, testo `#FFFFFF`) mostra il nome della sessione, il countdown al secondo (`MM:SS`) e il pulsante netto `[TERMINA SESSIONE ORA]`.

### 6.3 `Vesto Palmare` (Mobile Capacitor iOS / Android)
- **Ergonomia ad Una Mano:** azioni primarie (*Scansiona*, *Scatta Foto Capo*, *Invia a Cassa*) collocate nel terzo inferiore dello schermo con touch target minimo `48x48dp`.
- **Feedback Multi-Sensoriale:** ad ogni lettura barcode inviata via WebSocket a `Vesto Cassa`, il palmare attende l'ACK della cassa (`< 80 ms` in condizioni normali) prima di emettere vibrazione aptica breve + bordo verde `#158053`; in caso di codice sconosciuto emette doppia vibrazione d'errore + cornice `#E11F77`.
