/**
 * Vesto — Unified Interactive Frontend Controller
 * Permette di testare end-to-end su PostgreSQL + FORCE RLS + pgvector + SQLite + WebSocket:
 *   1. Vesto Gestione (Catalogo/EAN-13 immutabili, Sync selettiva/revocabile Drestige, Annulli POS,
 *      Etichette ZPL/PDF, AI Assistant pgvector, Licensing Ed25519 / clock_tampered, Supporto Remoto Opt-In,
 *      Cutover Atelier 5 XML + Quarantena, Audit Log append-only)
 *   2. Vesto Cassa (Vendite, Resi, Scambi NON fiscali, Modalità Offline SQLite + Riconciliazione, Pairing WS)
 *   3. Vesto Palmare (Pairing WebSocket live con Cassa, Scansione barcode istantanea, Giacenze 4 sedi, Upload Foto Capo -> Cloud + NAS)
 *   4. Onboarding Self-Service (Provisioning istantaneo nuovo tenant esterno senza toccare codice)
 */

const state = {
  currentApp: "gestione",
  gestioneSection: "catalog",
  contexts: [],
  activeContextIdx: 0,
  bootstrap: null,
  overview: null,
  variants: [],
  catalogQuery: "",
  selectedVariantIds: new Set(),
  posMode: "sale", // sale | return | exchange
  posOfflineMode: false,
  posCart: [],
  posTransactions: [],
  pairingRoom: "VTB-CASSA-01",
  wsCassa: null,
  wsPalmare: null,
  pairingPresence: { cassaConnected: false, palmareConnected: false },
  lastPalmareAck: null,
  lastRenderedLabel: null,
  lastSupportOtp: null,
  lastSupportBundle: null,
  aiSearchResult: null,
  quarantine: [],
  auditLogs: [],
  flashMessage: null,
};

function formatEur(cents) {
  return new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR" }).format(Number(cents || 0) / 100);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function currentCtx() {
  return state.contexts[state.activeContextIdx] || {};
}

function deviceHeaderForCurrentApp() {
  const ctx = currentCtx();
  if (state.currentApp === "cassa") return ctx.cassaDeviceId || "";
  if (state.currentApp === "palmare") return ctx.palmareDeviceId || "";
  if (state.currentApp === "gestione") return ctx.gestioneDeviceId || "";
  return "";
}

async function apiFetch(path, options = {}) {
  const ctx = currentCtx();
  const headers = {
    "Content-Type": "application/json",
    "x-vesto-user-id": ctx.userId || "",
    "x-vesto-tenant-id": ctx.tenantId || "",
    ...(options.headers || {}),
  };
  const devId = options.deviceId !== undefined ? options.deviceId : deviceHeaderForCurrentApp();
  if (devId) headers["x-vesto-device-id"] = devId;

  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.detail || data.error || `HTTP ${res.status}`);
    err.payload = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

function notify(msg, type = "ok") {
  state.flashMessage = { msg, type, ts: new Date().toLocaleTimeString("it-IT") };
  render();
}

function connectPairingSockets() {
  const fixedApp = document.body?.dataset?.fixedApp || "";
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const base = `${proto}//${location.host}/ws/pairing?room=${encodeURIComponent(state.pairingRoom)}`;

  if (state.wsCassa) state.wsCassa.close();
  if (state.wsPalmare) state.wsPalmare.close();

  const shouldOpenCassa = !fixedApp || fixedApp === "cassa";
  const shouldOpenPalmare = !fixedApp || fixedApp === "palmare";

  if (shouldOpenCassa) {
    state.wsCassa = new WebSocket(`${base}&role=cassa`);
    state.wsCassa.onmessage = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "PAIRING_PRESENCE") {
        state.pairingPresence = msg;
        render();
      } else if (msg.type === "PALMARE_BARCODE_SCAN" && msg.barcode) {
        const ok = await addBarcodeToPosCart(msg.barcode, "ws_palmare");
        state.wsCassa.send(
          JSON.stringify({
            type: "CASSA_SCAN_ACK",
            barcode: msg.barcode,
            accepted: ok.accepted,
            label: ok.label,
            cartSnapshot: state.posCart,
          })
        );
      }
    };
  }

  if (shouldOpenPalmare) {
    state.wsPalmare = new WebSocket(`${base}&role=palmare`);
    state.wsPalmare.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "PAIRING_PRESENCE") {
        state.pairingPresence = msg;
        render();
      } else if (msg.type === "CASSA_SCAN_ACK") {
        state.lastPalmareAck = msg;
        if (Array.isArray(msg.cartSnapshot)) {
          state.posCart = msg.cartSnapshot;
        }
        render();
      }
    };
  }
}

async function refreshTenantData() {
  state.overview = await apiFetch("/api/tenant/overview", { deviceId: "" });
  const cat = await apiFetch(`/api/catalog/variants?q=${encodeURIComponent(state.catalogQuery)}&limit=50`).catch(() => ({ variants: [] }));
  state.variants = cat.variants || [];

  const supBanner = document.getElementById("activeSupportBanner");
  if (state.overview?.activeSupport) {
    supBanner.style.display = "flex";
    document.getElementById("supScopeLabel").textContent = state.overview.activeSupport.scope;
    document.getElementById("supExpiresLabel").textContent = new Date(state.overview.activeSupport.expires_at).toLocaleTimeString("it-IT");
  } else {
    supBanner.style.display = "none";
  }

  if (state.gestioneSection === "pos_voids" || state.currentApp === "cassa") {
    const txRes = await apiFetch("/api/pos/transactions", { deviceId: "" }).catch(() => ({ transactions: [] }));
    state.posTransactions = txRes.transactions || [];
  }
  if (state.gestioneSection === "atelier") {
    const qRes = await apiFetch("/api/atelier/quarantine", { deviceId: "" }).catch(() => ({ quarantine: [] }));
    state.quarantine = qRes.quarantine || [];
  }
  if (state.gestioneSection === "audit") {
    const aRes = await apiFetch("/api/audit-logs", { deviceId: "" }).catch(() => ({ auditLogs: [] }));
    state.auditLogs = aRes.auditLogs || [];
  }
  render();
}

async function addBarcodeToPosCart(barcode, origin = "hid_scanner") {
  try {
    const ctx = currentCtx();
    const res = await apiFetch(
      `/api/pos/lookup?barcode=${encodeURIComponent(barcode)}&offline=${state.posOfflineMode ? "1" : "0"}`,
      { deviceId: ctx.cassaDeviceId || "" }
    );
    const it = res.item;
    const direction = state.posMode === "return" ? 1 : -1;
    const existing = state.posCart.find((c) => c.variant_id === it.variant_id && c.direction === direction);
    if (existing) {
      existing.qty += 1;
    } else {
      state.posCart.push({
        variant_id: it.variant_id,
        brand_name: it.brand_name,
        model_code: it.model_code,
        variant_code: it.variant_code,
        color_label: it.color_label || "",
        size_code: it.size_code,
        internal_ean13: it.internal_ean13,
        scanned_barcode: barcode,
        matched_via: `${it.matched_via} [${origin}]`,
        unit_price_cents: Number(it.sale_price_cents || it.retail_price_cents || 0),
        qty: 1,
        direction,
      });
    }
    notify(`Scansione OK (${res.source}): ${it.brand_name} ${it.model_code} tg.${it.size_code}`, "ok");
    return { accepted: true, label: `${it.brand_name} ${it.model_code} (${it.size_code})` };
  } catch (err) {
    notify(`Scansione Rifiutata: ${err.message}`, "danger");
    return { accepted: false, label: err.message };
  }
}

function renderFlash() {
  if (!state.flashMessage) return "";
  const cls = state.flashMessage.type === "danger" ? "tag-danger" : state.flashMessage.type === "warn" ? "tag-warn" : "tag-ok";
  return `<div style="margin-bottom:12px;display:flex;align-items:center;justify-content:space-between;background:#FFF;border:1px solid var(--vesto-border-strong);padding:8px 12px;border-radius:3px;">
    <div><span class="tag ${cls}">${escapeHtml(state.flashMessage.ts)}</span> <strong style="margin-left:8px;">${escapeHtml(state.flashMessage.msg)}</strong></div>
    <button class="btn btn-sm" onclick="window.vestoClearFlash()">Chiudi</button>
  </div>`;
}

// ============================================================================
// 1. RENDER: VESTO GESTIONE (Desktop Tauri Backoffice)
// ============================================================================
function renderGestione() {
  const ov = state.overview || {};
  const t = ov.tenant;
  if (!t) return `<div class="main-stage"><div class="panel"><div class="panel-body">Nessun tenant visibile per questa sessione RLS.</div></div></div>`;

  const counts = ov.counts || {};
  const locs = ov.locations || [];
  const gestDev = (ov.devices || []).find((d) => d.id === currentCtx().gestioneDeviceId);
  const deviceBlocked = gestDev && gestDev.status !== "active";

  const sections = [
    ["catalog", "Catalogo, Varianti & EAN-13"],
    ["drestige", "Sync Selettiva Drestige"],
    ["labels", "Etichette ZPL II & PDF"],
    ["pos_voids", "Transazioni & Annulli Cassa"],
    ["ai", "AI Assistant (pgvector)"],
    ["licensing", "Licensing Ed25519 & Supporto"],
    ["atelier", "Cutover 5 XML Atelier"],
    ["audit", "Audit Log Immutabile"],
  ];

  let stageHtml = "";

  if (deviceBlocked) {
    stageHtml += `<div class="clock-tampered-overlay">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div>
          <span class="tag tag-danger">BLOCCO SICUREZZA DISPOSITIVO: ${escapeHtml(gestDev.status.toUpperCase())}</span>
          <h3 style="margin-top:8px;">Operatività bloccata dalla FORCE ROW LEVEL SECURITY</h3>
          <p style="margin-top:4px;color:#D8E1F8;">Il terminale <strong>${escapeHtml(gestDev.device_label)}</strong> è nello stato <code>${escapeHtml(gestDev.status)}</code>. Le policy RLS impediscono la lettura del catalogo finché l'orologio NTP e il lease firmato Ed25519 non vengono riallineati da un amministratore.</p>
        </div>
        <button class="btn btn-danger" onclick="window.vestoDeviceAction('${gestDev.id}', 'restore_and_renew_rolling_lease')">Riallinea NTP & Rinnova Lease Ed25519</button>
      </div>
    </div>`;
  }

  // KPI Strip
  stageHtml += `<div class="kpi-strip">
    <div class="kpi-box">
      <div class="kpi-label">Tenant & Piano</div>
      <div class="kpi-val">${escapeHtml(t.display_name)}</div>
      <div style="margin-top:4px;"><span class="tag tag-cobalt">${escapeHtml(t.plan)}</span> <span class="tag">EAN Prefix ${escapeHtml(ov.eanPolicy?.gs1_internal_prefix || "---")}</span></div>
    </div>
    <div class="kpi-box accent-cobalt">
      <div class="kpi-label">Modelli / Varianti EAN-13</div>
      <div class="kpi-val num">${counts.products_count || 0} / ${counts.variants_count || 0}</div>
      <div style="margin-top:4px;font-size:12px;color:var(--vesto-text-secondary);">Alias Fornitore/Atelier: <strong class="num">${counts.aliases_count || 0}</strong></div>
    </div>
    <div class="kpi-box accent-azure">
      <div class="kpi-label">Giacenza Totale Rete</div>
      <div class="kpi-val num">${counts.total_stock_units || 0} capi</div>
      <div style="margin-top:4px;font-size:12px;color:var(--vesto-text-secondary);">${locs.map((l) => `${escapeHtml(l.code)}: <strong>${l.total_units}</strong>`).join(" · ")}</div>
    </div>
    <div class="kpi-box accent-magenta">
      <div class="kpi-label">Drestige & Replica NAS</div>
      <div class="kpi-val num">${counts.drestige_published_count || 0} online</div>
      <div style="margin-top:4px;font-size:12px;color:var(--vesto-text-secondary);">NAS Pending: <strong class="num">${counts.nas_pending_count || 0}</strong> | Synced: <strong class="num">${counts.nas_synced_count || 0}</strong></div>
    </div>
  </div>`;

  if (state.gestioneSection === "catalog") {
    stageHtml += `
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">Nuova Variante con Allocazione Atomica EAN-13 Interno Immutabile</div>
          <span class="tag tag-ok">GS1 Mod-10 + Trigger Immutabilità</span>
        </div>
        <div class="panel-body">
          <form id="formCreateVariant" class="form-grid">
            <div class="field-group"><label class="field-label">Brand</label><input class="input-sharp" name="brand" value="MISSONI" required /></div>
            <div class="field-group"><label class="field-label">Stagione</label><input class="input-sharp" name="season" value="A26" required /></div>
            <div class="field-group"><label class="field-label">Codice Modello</label><input class="input-sharp" name="model_code" placeholder="es. MV26K09" required /></div>
            <div class="field-group"><label class="field-label">Codice Variante</label><input class="input-sharp" name="variant_code" value="001" required /></div>
            <div class="field-group"><label class="field-label">Colore</label><input class="input-sharp" name="color_label" value="Blu Notte" required /></div>
            <div class="field-group"><label class="field-label">Taglia</label><input class="input-sharp" name="size_code" value="42" required /></div>
            <div class="field-group"><label class="field-label">Prezzo Listino (EUR)</label><input class="input-sharp num" type="number" step="0.01" name="price_eur" value="690" required /></div>
            <div class="field-group"><label class="field-label">Alias Barcode Fornitore (Opz.)</label><input class="input-sharp num" name="supplier_barcode" placeholder="es. 805999123456" /></div>
            <div class="field-group">
              <label class="field-label">Sede Carico Iniziale</label>
              <select class="select-sharp" name="initial_location_id">
                ${locs.map((l) => `<option value="${l.id}">${escapeHtml(l.code)} — ${escapeHtml(l.name)}</option>`).join("")}
              </select>
            </div>
            <div class="field-group"><label class="field-label">Q.tà Carico</label><input class="input-sharp num" type="number" name="initial_qty" value="4" min="0" /></div>
            <div class="field-group" style="justify-content:flex-end;"><button type="submit" class="btn btn-primary">Genera EAN-13 & Crea Variante</button></div>
          </form>
        </div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <div style="display:flex;align-items:center;gap:10px;">
            <span class="panel-title">Catalogo Multi-Sede & Giacenze</span>
            <input id="catSearchInput" class="input-sharp" style="width:280px;" placeholder="Cerca modello, brand, EAN-13 o alias Atelier..." value="${escapeHtml(state.catalogQuery)}" />
            <button class="btn btn-navy btn-sm" onclick="window.vestoSearchCatalog()">Filtra</button>
          </div>
          <div style="display:flex;gap:8px;">
            <button class="btn btn-primary btn-sm" onclick="window.vestoBatchDrestige('publish', false)">Pubblica Selezionati su Drestige (${state.selectedVariantIds.size})</button>
            <button class="btn btn-danger btn-sm" onclick="window.vestoBatchDrestige('revoke', false)">Revoca da Drestige</button>
          </div>
        </div>
        <div class="panel-body" style="padding:0;">
          <table class="data-table">
            <thead>
              <tr>
                <th style="width:32px;">Sel</th>
                <th>Brand / Stag.</th>
                <th>Modello + Variante + Taglia</th>
                <th>EAN-13 Interno (Immutabile)</th>
                <th>Alias Fornitore/Atelier</th>
                <th>Prezzo</th>
                <th>Saldi per Sede</th>
                <th>Drestige</th>
                <th>Azioni Rapide</th>
              </tr>
            </thead>
            <tbody>
              ${state.variants.length === 0 ? `<tr><td colspan="9" style="padding:18px;text-align:center;">Nessuna variante trovata nel contesto RLS attivo.</td></tr>` : state.variants.map((v) => {
                const checked = state.selectedVariantIds.has(v.variant_id) ? "checked" : "";
                const stockEntries = Object.entries(v.stock_by_location || {});
                const drTag = v.drestige_status === "synced"
                  ? `<span class="tag tag-ok">SYNCED</span>`
                  : v.drestige_status === "failed"
                    ? `<span class="tag tag-danger" title="${escapeHtml(v.drestige_error)}">RETRY #${v.drestige_retries}</span>`
                    : v.drestige_status === "revoked"
                      ? `<span class="tag tag-warn">REVOKED</span>`
                      : `<span class="tag">NON PUBBL.</span>`;
                return `<tr>
                  <td><input type="checkbox" ${checked} onchange="window.vestoToggleSelectVariant('${v.variant_id}', this.checked)" /></td>
                  <td><strong>${escapeHtml(v.brand_name)}</strong> <span class="tag">${escapeHtml(v.season_code)}</span></td>
                  <td><strong>${escapeHtml(v.model_code)}</strong> · Var. <code>${escapeHtml(v.variant_code)}</code> (${escapeHtml(v.color_label || "-")}) · Tg. <strong>${escapeHtml(v.size_code)}</strong></td>
                  <td class="ean"><code>${escapeHtml(v.internal_ean13)}</code></td>
                  <td class="ean"><code>${escapeHtml(v.supplier_alias_barcode || "—")}</code></td>
                  <td class="num"><strong>${formatEur(v.retail_price_cents)}</strong></td>
                  <td class="num">${stockEntries.length ? stockEntries.map(([k, q]) => `<span class="tag ${q > 0 ? "tag-cobalt" : ""}">${escapeHtml(k)}:${q}</span>`).join(" ") : "0"}</td>
                  <td>${drTag}</td>
                  <td style="white-space:nowrap;">
                    <button class="btn btn-sm" onclick="window.vestoQuickLabel('${v.variant_id}')">ZPL/PDF</button>
                    <button class="btn btn-sm btn-primary" onclick="window.vestoSendToPos('${v.internal_ean13}')">-> Cassa</button>
                  </td>
                </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>
      </div>`;
  } else if (state.gestioneSection === "drestige") {
    stageHtml += `
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">E-Commerce Sync Selettiva & Revocabile -> Drestige</div>
          <span class="tag tag-cobalt">Pubblicazione Granulare + Retry Backoff</span>
        </div>
        <div class="panel-body">
          <p style="margin-bottom:12px;">Pubblica o revoca in modo selettivo per <strong>singola variante</strong>, <strong>carrello/lotto</strong> (${state.selectedVariantIds.size} selezionati nel catalogo) o intera <strong>collezione/stagione</strong>, con calcolo stock sulle sole sedi abilitate e-commerce (<code>serves_ecommerce = true</code>).</p>
          <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:16px;">
            <button class="btn btn-primary" onclick="window.vestoCollectionDrestige('A26', 'publish', false)">Pubblica Collezione A26 su Drestige</button>
            <button class="btn btn-danger" onclick="window.vestoCollectionDrestige('A26', 'revoke', false)">Revoca Intera Collezione A26 da Drestige</button>
            <button class="btn" onclick="window.vestoCollectionDrestige('E26', 'publish', true)">Simula Timeout HTTP 503 (Verifica Stato Retry)</button>
            <button class="btn btn-navy" onclick="window.vestoRunNasWorker()">Esegui Job Asincrono Replica Foto -> NAS Vittogroup</button>
          </div>
          <table class="data-table">
            <thead><tr><th>Brand</th><th>Modello / Variante / Taglia</th><th>EAN-13</th><th>Stato Drestige</th><th>Retry</th><th>Azioni Puntuali</th></tr></thead>
            <tbody>
              ${state.variants.slice(0, 20).map((v) => `<tr>
                <td>${escapeHtml(v.brand_name)}</td>
                <td>${escapeHtml(v.model_code)} · ${escapeHtml(v.variant_code)} · Tg.${escapeHtml(v.size_code)}</td>
                <td><code>${escapeHtml(v.internal_ean13)}</code></td>
                <td><span class="tag ${v.drestige_status === "synced" ? "tag-ok" : v.drestige_status === "failed" ? "tag-danger" : v.drestige_status === "revoked" ? "tag-warn" : ""}">${escapeHtml(v.drestige_status || "draft")}</span> ${v.drestige_error ? `<small style="color:var(--vesto-danger-fg);">${escapeHtml(v.drestige_error)}</small>` : ""}</td>
                <td class="num">${v.drestige_retries || 0}</td>
                <td>
                  <button class="btn btn-sm btn-primary" onclick="window.vestoSingleDrestige('${v.variant_id}', 'publish')">Pubblica</button>
                  <button class="btn btn-sm btn-danger" onclick="window.vestoSingleDrestige('${v.variant_id}', 'revoke')">Revoca</button>
                </td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>`;
  } else if (state.gestioneSection === "labels") {
    const firstVar = state.variants[0];
    stageHtml += `
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">Designer Etichette Personalizzabili — Export Nativo ZPL II & PDF Vettoriale</div>
          <span class="tag tag-cobalt">203 / 300 / 600 DPI</span>
        </div>
        <div class="panel-body">
          <form id="formRenderLabel" class="form-grid" style="margin-bottom:16px;">
            <div class="field-group">
              <label class="field-label">Variante da Stampare</label>
              <select class="select-sharp" name="variant_id">
                ${state.variants.slice(0, 30).map((v) => `<option value="${v.variant_id}">${escapeHtml(v.brand_name)} ${escapeHtml(v.model_code)} Tg.${escapeHtml(v.size_code)} (${v.internal_ean13})</option>`).join("")}
              </select>
            </div>
            <div class="field-group">
              <label class="field-label">Forma Cartellino</label>
              <select class="select-sharp" name="shape">
                <option value="rectangle">Rettangolare Boutique (50x30 mm)</option>
                <option value="butterfly_hangtag">Cartellino Pieghevole Butterfly (70x35 mm)</option>
                <option value="fold_over">Sartoriale Fold-Over (60x40 mm)</option>
              </select>
            </div>
            <div class="field-group"><label class="field-label">Larghezza (mm)</label><input class="input-sharp num" type="number" name="width_mm" value="50" /></div>
            <div class="field-group"><label class="field-label">Altezza (mm)</label><input class="input-sharp num" type="number" name="height_mm" value="30" /></div>
            <div class="field-group">
              <label class="field-label">Risoluzione Zebra DPI</label>
              <select class="select-sharp" name="printer_dpi"><option value="203">203 DPI</option><option value="300">300 DPI</option><option value="600">600 DPI</option></select>
            </div>
            <div class="field-group">
              <label class="field-label">Mostra Prezzo</label>
              <select class="select-sharp" name="show_price"><option value="1">Sì (Prezzo Retail)</option><option value="0">No (Solo Codice & Taglia)</option></select>
            </div>
            <div class="field-group" style="justify-content:flex-end;">
              <button type="submit" class="btn btn-primary">Compila ZPL II & PDF Vettoriale</button>
            </div>
          </form>

          ${state.lastRenderedLabel ? `
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;">
              <div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                  <strong class="field-label">Output Raw ZPL II (Zebra Direct Spool)</strong>
                  <span class="tag tag-ok">EAN-13: ${escapeHtml(state.lastRenderedLabel.ean13)}</span>
                </div>
                <pre class="code-box">${escapeHtml(state.lastRenderedLabel.zpl)}</pre>
              </div>
              <div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                  <strong class="field-label">Anteprima / Download PDF 1.4 Vettoriale (${state.lastRenderedLabel.pdfByteSize} byte)</strong>
                  <a class="btn btn-sm btn-primary" download="etichetta-${state.lastRenderedLabel.ean13}.pdf" href="data:application/pdf;base64,${state.lastRenderedLabel.pdfBase64}">Scarica File PDF</a>
                </div>
                <iframe style="width:100%;height:220px;border:1px solid var(--vesto-navy-900);" src="data:application/pdf;base64,${state.lastRenderedLabel.pdfBase64}"></iframe>
              </div>
            </div>
          ` : firstVar ? `<p style="color:var(--vesto-text-secondary);">Premi "Compila ZPL II & PDF Vettoriale" per generare istantaneamente il tracciato Zebra e il PDF vettoriale.</p>` : ""}
        </div>
      </div>`;
  } else if (state.gestioneSection === "pos_voids") {
    stageHtml += `
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">Registro Operazioni Punto Vendita & Annulli Autorizzati (Solo Gestione)</div>
          <span class="tag tag-danger">Annullo Vietato su Vesto Cassa / Ruolo Cashier</span>
        </div>
        <div class="panel-body" style="padding:0;">
          <table class="data-table">
            <thead><tr><th>Numero Op.</th><th>Sede</th><th>Tipo</th><th>Modalità</th><th>Righe</th><th>Totale Netto</th><th>Stato</th><th>Azione Gestione</th></tr></thead>
            <tbody>
              ${state.posTransactions.length === 0 ? `<tr><td colspan="8" style="padding:18px;text-align:center;">Nessuna operazione POS ancora registrata. Vai su <strong>VESTO CASSA</strong> per battere una vendita o un reso!</td></tr>` : state.posTransactions.map((tx) => `<tr>
                <td><code>${escapeHtml(tx.tx_number)}</code></td>
                <td><span class="tag tag-cobalt">${escapeHtml(tx.location_code)}</span></td>
                <td><span class="tag ${tx.tx_type === "return" ? "tag-danger" : ""}">${escapeHtml(tx.tx_type)}</span></td>
                <td>${tx.occurred_offline ? `<span class="tag tag-warn">OFFLINE SQLITE REPLAY</span>` : `<span class="tag tag-ok">ONLINE</span>`}</td>
                <td>${(tx.lines || []).map((l) => `${escapeHtml(l.model_code)} (${escapeHtml(l.size_code)}) x${l.qty}`).join(", ")}</td>
                <td class="num"><strong>${formatEur(tx.total_net_cents)}</strong></td>
                <td><span class="tag ${tx.status === "voided" ? "tag-danger" : "tag-ok"}">${escapeHtml(tx.status)}</span></td>
                <td>
                  ${tx.status === "completed"
                    ? `<button class="btn btn-sm btn-danger" onclick="window.vestoVoidPosTx('${tx.id}')">Annulla & Ripristina Giacenza</button>`
                    : `<small>${escapeHtml(tx.void_reason || "")}</small>`}
                </td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>`;
  } else if (state.gestioneSection === "ai") {
    const aiEnabled = Boolean(t.features?.ai_assistant_enabled);
    stageHtml += `
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">Assistente AI Integrato — Ricerca Visiva Capo (pgvector HNSW) + Giacenze SQL Reali</div>
          <span class="tag ${aiEnabled ? "tag-ok" : "tag-danger"}">${aiEnabled ? "ATTIVO (PIANO ENTERPRISE / VITTOGROUP)" : "BLOCCATO: PAYWALL ENTERPRISE"}</span>
        </div>
        <div class="panel-body">
          <p style="margin-bottom:12px;">Ricerca Top-K tramite indice vettoriale <code>pgvector</code> (768D cosine similarity) combinata con query SQL deterministica <code>SET TRANSACTION READ ONLY</code> sotto <code>FORCE ROW LEVEL SECURITY</code> del tenant. Se selezioni in alto il tenant esterno <em>Atelier Brera Milano (Standard)</em>, potrai verificare il blocco Paywall Enterprise e il relativo log.</p>
          <form id="formAiSearch" style="display:flex;gap:10px;margin-bottom:16px;">
            <input class="input-sharp" name="visual_query" style="flex:1;" value="Missoni abito donna nero" placeholder="Descrittore foto capo / upload visual features (es. Purotatto cardigan lana beige, RRD giacca blu...)" />
            <button type="submit" class="btn btn-primary">Esegui Visual Search (pgvector + SQL Read-Only)</button>
          </form>
          ${state.aiSearchResult ? (
            !state.aiSearchResult.allowed
              ? `<div class="clock-tampered-overlay"><strong>ACCESSO BLOCCATO [${escapeHtml(state.aiSearchResult.code)}]</strong> — Il tenant corrente è sul piano <code>${escapeHtml(state.aiSearchResult.plan || "standard")}</code>. L'AI Assistant richiede il feature flag Enterprise attivo. L'evento è stato tracciato in <code>ai_usage_logs</code>.</div>`
              : `<div>
                  <div style="margin-bottom:10px;"><span class="tag tag-ok">Latenza: ${state.aiSearchResult.latencyMs} ms</span> <span class="tag tag-cobalt">Quota Mensile: ${state.aiSearchResult.quota.used_requests} / ${state.aiSearchResult.quota.max_requests}</span></div>
                  <table class="data-table">
                    <thead><tr><th>Similarità Coseno</th><th>Modello & Capo</th><th>Variante / Colore / Taglia</th><th>EAN-13 Interno</th><th>Giacenze SQL Deterministiche per Sede</th></tr></thead>
                    <tbody>
                      ${state.aiSearchResult.candidates.map((c) => `<tr>
                        <td class="num"><strong>${(Number(c.cosine_similarity) * 100).toFixed(1)}%</strong></td>
                        <td><strong>${escapeHtml(c.model_code)}</strong> — ${escapeHtml(c.product_name)}</td>
                        <td>${escapeHtml(c.variant_code)} (${escapeHtml(c.color_label || "-")}) · Tg.<strong>${escapeHtml(c.size_code)}</strong></td>
                        <td><code>${escapeHtml(c.internal_ean13)}</code></td>
                        <td class="num">${(c.locations_stock_json || []).map((s) => `<span class="tag ${s.available_qty > 0 ? "tag-ok" : ""}">${escapeHtml(s.location_code)}: ${s.available_qty}</span>`).join(" ")}</td>
                      </tr>`).join("")}
                    </tbody>
                  </table>
                </div>`
          ) : ""}
        </div>
      </div>`;
  } else if (state.gestioneSection === "licensing") {
    stageHtml += `
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">Licensing Anti-Elusione (Lease Firmato Ed25519 a Scadenza Mobile & Anti-Rollback Clock)</div>
          <span class="tag tag-cobalt">Grace Offline: ${ov.licenses?.[0]?.offline_grace_hours || 72}h · Nessun Reset 00:00</span>
        </div>
        <div class="panel-body">
          <table class="data-table" style="margin-bottom:16px;">
            <thead><tr><th>Dispositivo</th><th>App / OS</th><th>Sede</th><th>Stato Lease / Clock</th><th>Ultimo Heartbeat</th><th>Outbox SQLite</th><th>Test Sicurezza Anti-Elusione</th></tr></thead>
            <tbody>
              ${(ov.devices || []).map((d) => `<tr>
                <td><strong>${escapeHtml(d.device_label)}</strong><br/><small><code>${d.id.slice(0, 13)}...</code></small></td>
                <td><span class="tag">${escapeHtml(d.app_type)}</span> ${escapeHtml(d.os_platform)}</td>
                <td><span class="tag tag-cobalt">${escapeHtml(d.location_code || "-")}</span></td>
                <td><span class="tag ${d.status === "active" ? "tag-ok" : "tag-danger"}">${escapeHtml(d.status)}</span></td>
                <td class="num">${d.last_heartbeat_at ? new Date(d.last_heartbeat_at).toLocaleTimeString("it-IT") : "—"}</td>
                <td class="num">${d.last_outbox_pending ?? 0}</td>
                <td style="white-space:nowrap;">
                  <button class="btn btn-sm" onclick="window.vestoSendHeartbeat('${d.id}')">Heartbeat</button>
                  <button class="btn btn-sm btn-danger" onclick="window.vestoDeviceAction('${d.id}', 'simulate_clock_rollback')">Simula Clock -3h (Tamper)</button>
                  <button class="btn btn-sm btn-danger" onclick="window.vestoDeviceAction('${d.id}', 'revoke_device')">Revoca</button>
                  <button class="btn btn-sm btn-primary" onclick="window.vestoDeviceAction('${d.id}', 'restore_and_renew_rolling_lease')">Rinnova Lease Ed25519</button>
                </td>
              </tr>`).join("")}
            </tbody>
          </table>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;">
            <div class="panel" style="margin:0;">
              <div class="panel-head"><div class="panel-title">Assistenza Remota Opt-In (OTP Monouso 15-30 min)</div></div>
              <div class="panel-body">
                <p style="margin-bottom:10px;">Genera un codice temporaneo monouso (salvato solo come hash SHA-256 in DB) per autorizzare una sessione diagnostica tracciata nell'audit log.</p>
                <div style="display:flex;gap:8px;">
                  <button class="btn btn-primary" onclick="window.vestoIssueSupportOtp(15)">Genera Codice OTP (15 min)</button>
                  <button class="btn" onclick="window.vestoIssueSupportOtp(30)">Genera Codice OTP (30 min)</button>
                </div>
                ${state.lastSupportOtp ? `<div style="margin-top:12px;padding:10px;border:2px solid var(--vesto-cobalt-700);background:#EEF3FD;">
                  <div class="field-label">Codice Temporaneo Monouso (Mostrato una sola volta):</div>
                  <div class="num" style="font-size:24px;font-weight:700;letter-spacing:0.08em;">${escapeHtml(state.lastSupportOtp.oneTimeCode)}</div>
                  <small>Scade alle: ${new Date(state.lastSupportOtp.expiresAt).toLocaleTimeString("it-IT")}</small>
                </div>` : ""}
              </div>
            </div>

            <div class="panel" style="margin:0;">
              <div class="panel-head"><div class="panel-title">Support Bundle Diagnostico 1-Click (Zero Segreti)</div></div>
              <div class="panel-body">
                <p style="margin-bottom:10px;">Raccoglie stato SQLite, code ZPL e log rimuovendo automaticamente JWT, chiavi PEM e PII clienti.</p>
                <button class="btn btn-navy" onclick="window.vestoGenerateBundle()">Genera Support Bundle Sanitizzato</button>
                ${state.lastSupportBundle ? `<pre class="code-box" style="margin-top:10px;max-height:170px;">${escapeHtml(JSON.stringify({ sha256: state.lastSupportBundle.sha256, redactionReport: state.lastSupportBundle.redactionReport, sanitizedSample: state.lastSupportBundle.sanitizedPayload }, null, 2))}</pre>` : ""}
              </div>
            </div>
          </div>
        </div>
      </div>`;
  } else if (state.gestioneSection === "atelier") {
    const xa = state.bootstrap?.xmlAudit?.findings || {};
    stageHtml += `
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">Report Cutover Una Tantum 5 XML Atelier (255.447 Record Auditati — Nessuna Sync Continua)</div>
          <span class="tag tag-ok">Prefisso GS1 240 Collision-Free</span>
        </div>
        <div class="panel-body">
          <div class="kpi-strip">
            <div class="kpi-box"><div class="kpi-label">Prodotti.xml</div><div class="kpi-val num">${xa.prodotti?.totalRows || 0}</div><small>Attivi: ${xa.prodotti?.cancellatoDistribution?.["0"] || 0} | Canc(1,2): 35</small></div>
            <div class="kpi-box accent-cobalt"><div class="kpi-label">Disponibilita.xml</div><div class="kpi-val num">${xa.disponibilita?.totalRows || 0}</div><small>54.682 SKU · 31.245 capi (BAR/VTB/DRE/POL)</small></div>
            <div class="kpi-box accent-azure"><div class="kpi-label">Listini.xml</div><div class="kpi-val num">${xa.listini?.totalRows || 0}</div><small>Attivi: 25.466 | LI_CANCELLATO=1: 45.409</small></div>
            <div class="kpi-box accent-magenta"><div class="kpi-label">Riferimenti & Clienti</div><div class="kpi-val num">${xa.riferimenti?.totalRows || 0} / ${xa.clienti?.totalRows || 0}</div><small>13.205 foto attive · 0 orfani</small></div>
          </div>
          <h4 style="margin-bottom:8px;">Record Isolati in Quarantena durante il Cutover (${state.quarantine.length})</h4>
          <table class="data-table">
            <thead><tr><th>File XML</th><th>Codice Anomalia</th><th>Chiave Sorgente</th><th>Dettaglio Collisione / Quarantena</th></tr></thead>
            <tbody>
              ${state.quarantine.map((q) => `<tr>
                <td><code>${escapeHtml(q.source_file)}</code></td>
                <td><span class="tag tag-warn">${escapeHtml(q.anomaly_code)}</span></td>
                <td><code>${escapeHtml(q.source_primary_key || "")}</code></td>
                <td>${escapeHtml(q.anomaly_message)}</td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>`;
  } else if (state.gestioneSection === "audit") {
    stageHtml += `
      <div class="panel">
        <div class="panel-head">
          <div class="panel-title">Audit Log Immutabile Append-Only (Trigger Anti-UPDATE / Anti-DELETE)</div>
          <span class="tag tag-cobalt">${state.auditLogs.length} Eventi Recenti</span>
        </div>
        <div class="panel-body" style="padding:0;">
          <table class="data-table">
            <thead><tr><th>Timestamp</th><th>Modulo</th><th>Action Code</th><th>Entità</th><th>Attore</th><th>Payload After JSON</th></tr></thead>
            <tbody>
              ${state.auditLogs.map((a) => `<tr>
                <td class="num" style="white-space:nowrap;">${new Date(a.created_at).toLocaleString("it-IT")}</td>
                <td><span class="tag">${escapeHtml(a.module)}</span></td>
                <td><code>${escapeHtml(a.action_code)}</code></td>
                <td>${escapeHtml(a.entity_type)}<br/><small><code>${escapeHtml(String(a.entity_id).slice(0, 14))}</code></small></td>
                <td>${escapeHtml(a.actor_email || "system")}</td>
                <td><code style="font-size:11px;">${escapeHtml(JSON.stringify(a.after_json || {}))}</code></td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  return `<div class="workspace-shell">
    <aside class="side-nav">
      <div class="side-section-label">Moduli Vesto Gestione</div>
      ${sections.map(([key, label]) => `<button class="side-btn ${state.gestioneSection === key ? "active" : ""}" onclick="window.vestoSetGestioneSection('${key}')">${escapeHtml(label)}</button>`).join("")}
    </aside>
    <main class="main-stage">
      ${renderFlash()}
      ${stageHtml}
    </main>
  </div>`;
}

// ============================================================================
// 2. RENDER: VESTO CASSA (POS Non Fiscale + SQLite Offline + Pairing WS)
// ============================================================================
function renderCassa() {
  const ov = state.overview || {};
  const regs = ov.registers || [];
  const activeReg = regs.find((r) => r.location_code === "VTB") || regs[0];
  const sq = ov.sqliteDiag || {};
  const netCents = state.posCart.reduce((acc, l) => acc + (-1 * l.direction) * l.unit_price_cents * l.qty, 0);
  const sampleBarcodes = state.variants.slice(0, 4);

  return `<div style="max-width:1440px;margin:0 auto;">
    <div style="padding:14px 20px 0;">${renderFlash()}</div>
    <div class="pos-grid">
      <!-- COLONNA SINISTRA: LETTORE & CARRELLO -->
      <div>
        <div class="panel">
          <div class="pos-mode-header ${state.posMode === "return" ? "return-mode" : ""}">
            <div>
              <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;">Postazione: ${escapeHtml(activeReg ? `${activeReg.location_code} — ${activeReg.name}` : "Nessun Registro")}</div>
              <div style="font-size:19px;font-weight:700;">MODALITÀ OPERATIVA: ${state.posMode === "sale" ? "VENDITA RAPIDA" : state.posMode === "return" ? "RESO MERCE (+ GIACENZA)" : "SCAMBIO CAPO"}</div>
            </div>
            <div style="display:flex;gap:6px;">
              <button class="btn btn-sm ${state.posMode === "sale" ? "btn-primary" : ""}" onclick="window.vestoSetPosMode('sale')">[F2] Vendita</button>
              <button class="btn btn-sm ${state.posMode === "return" ? "btn-danger" : ""}" onclick="window.vestoSetPosMode('return')">[F6] Reso</button>
              <button class="btn btn-sm" onclick="window.vestoToggleOffline()">${state.posOfflineMode ? "RETE: OFFLINE (SQLite Outbox)" : "RETE: ONLINE (Postgres RLS)"}</button>
            </div>
          </div>
          <div class="panel-body">
            <form id="formPosScan" style="display:flex;gap:10px;margin-bottom:12px;">
              <input id="posBarcodeInput" class="input-sharp ean" style="flex:1;font-size:16px;font-weight:600;" placeholder="Scansiona con pistola USB/HID o digita EAN-13 interno (240...) o alias Atelier..." autofocus />
              <button type="submit" class="btn btn-primary">Aggiungi Lettura</button>
            </form>
            ${sampleBarcodes.length ? `<div style="margin-bottom:12px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <span class="field-label">Scansione Rapida Test:</span>
              ${sampleBarcodes.map((v) => `<button class="btn btn-sm ean" onclick="window.vestoScanSample('${v.internal_ean13}')">${escapeHtml(v.brand_name)} Tg.${escapeHtml(v.size_code)} (${v.internal_ean13})</button>`).join("")}
              ${sampleBarcodes[0]?.supplier_alias_barcode ? `<button class="btn btn-sm ean" onclick="window.vestoScanSample('${sampleBarcodes[0].supplier_alias_barcode}')">Alias Originale Atelier (${sampleBarcodes[0].supplier_alias_barcode})</button>` : ""}
            </div>` : ""}

            <table class="data-table">
              <thead><tr><th>Direzione</th><th>Articolo & Taglia</th><th>EAN-13 / Origine Lettura</th><th>Q.tà</th><th>Prezzo Unit.</th><th>Subtotale</th><th></th></tr></thead>
              <tbody>
                ${state.posCart.length === 0 ? `<tr><td colspan="7" style="padding:26px;text-align:center;color:var(--vesto-text-secondary);">Carrello vuoto. Scansiona un codice qui sopra oppure invia una lettura in tempo reale da <strong>VESTO PALMARE</strong>!</td></tr>` : state.posCart.map((l, idx) => `<tr>
                  <td><span class="tag ${l.direction === 1 ? "tag-danger" : "tag-cobalt"}">${l.direction === 1 ? "RIENTRO (+1)" : "USCITA (-1)"}</span></td>
                  <td><strong>${escapeHtml(l.brand_name)} ${escapeHtml(l.model_code)}</strong> · ${escapeHtml(l.color_label)} · Tg.<strong>${escapeHtml(l.size_code)}</strong></td>
                  <td><code>${escapeHtml(l.internal_ean13)}</code><br/><small>${escapeHtml(l.matched_via)}</small></td>
                  <td class="num"><strong>${l.qty}</strong></td>
                  <td class="num">${formatEur(l.unit_price_cents)}</td>
                  <td class="num"><strong>${formatEur((-1 * l.direction) * l.unit_price_cents * l.qty)}</strong></td>
                  <td><button class="btn btn-sm" onclick="window.vestoRemoveCartLine(${idx})">X</button></td>
                </tr>`).join("")}
              </tbody>
            </table>
          </div>
        </div>

        <!-- STORICO ULTIME OPERAZIONI IN CASSA (SENZA TASTO ANNULLO!) -->
        <div class="panel">
          <div class="panel-head">
            <div class="panel-title">Ultime Operazioni Registrate in Sede</div>
            <span class="tag tag-warn">Per Annullare un'operazione rivolgersi a Vesto Gestione</span>
          </div>
          <div class="panel-body" style="padding:0;">
            <table class="data-table">
              <thead><tr><th>N. Operazione</th><th>Tipo</th><th>Canale</th><th>Totale</th><th>Stato</th><th>Test Blocco RBAC</th></tr></thead>
              <tbody>
                ${state.posTransactions.slice(0, 8).map((tx) => `<tr>
                  <td><code>${escapeHtml(tx.tx_number)}</code></td>
                  <td><span class="tag">${escapeHtml(tx.tx_type)}</span></td>
                  <td>${tx.occurred_offline ? `<span class="tag tag-warn">SQLite Replay</span>` : `<span class="tag tag-ok">Online</span>`}</td>
                  <td class="num"><strong>${formatEur(tx.total_net_cents)}</strong></td>
                  <td><span class="tag ${tx.status === "voided" ? "tag-danger" : "tag-ok"}">${escapeHtml(tx.status)}</span></td>
                  <td><button class="btn btn-sm" onclick="window.vestoTryIllegalCassaVoid('${tx.id}')">Tenta Annullo da Cassa (Verifica Blocco 403)</button></td>
                </tr>`).join("")}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- COLONNA DESTRA: TOTALE, CONTINUITA OFFLINE SQLITE & PAIRING WEBSOCKET -->
      <div>
        <div class="pos-total-box">
          <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#A8BEEF;">Saldo Netto Operazione (Non Fiscale)</div>
          <div class="pos-total-amount">${formatEur(netCents)}</div>
          <div style="margin-top:12px;display:grid;grid-template-columns:1fr 1fr;gap:8px;">
            <button class="btn btn-primary" style="padding:11px;" onclick="window.vestoCheckoutPos('card')" ${state.posCart.length === 0 ? "disabled" : ""}>[F12] Registra (Carta)</button>
            <button class="btn" style="padding:11px;" onclick="window.vestoCheckoutPos('cash')" ${state.posCart.length === 0 ? "disabled" : ""}>Registra (Contanti)</button>
          </div>
        </div>

        <div class="non-fiscal-banner" style="margin-bottom:12px;">
          PERIMETRO NON FISCALE: Vesto Cassa gestisce scarico/rientro giacenze, vendite, resi e cambi. Non emette scontrino fiscale e non trasmette ad Agenzia delle Entrate.
        </div>

        <div class="panel">
          <div class="panel-head">
            <div class="panel-title">Continuità SQLite Offline & Lease Ed25519</div>
            <span class="tag ${sq.leaseVerification?.valid ? "tag-ok" : "tag-danger"}">${escapeHtml(sq.leaseVerification?.status || "N/A")}</span>
          </div>
          <div class="panel-body">
            <div style="font-size:13px;display:flex;flex-direction:column;gap:6px;margin-bottom:10px;">
              <div>Varianti in cache SQLite locale: <strong class="num">${sq.cachedVariantsCount ?? 0}</strong></div>
              <div>Grace offline residuo: <strong class="num">${sq.leaseVerification?.remainingGraceHours ?? "—"} ore</strong></div>
              <div>Operazioni in coda Outbox SQLite: <strong class="num">${sq.pendingOutboxCount ?? 0}</strong> (Sincronizzate: <strong class="num">${sq.syncedOutboxCount ?? 0}</strong>)</div>
            </div>
            <button class="btn btn-navy" style="width:100%;" onclick="window.vestoSyncSqliteOutbox()" ${(sq.pendingOutboxCount || 0) === 0 ? "disabled" : ""}>Riconcilia Coda SQLite -> PostgreSQL RPC (${sq.pendingOutboxCount || 0})</button>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head">
            <div class="panel-title">Pairing Real-Time WebSocket Palmare</div>
            <span class="tag ${state.pairingPresence.palmareConnected ? "tag-ok" : "tag-warn"}">${state.pairingPresence.palmareConnected ? "PALMARE CONNESSO" : "IN ATTESA"}</span>
          </div>
          <div class="panel-body">
            <div class="field-label">Codice Stanza Pairing Attivo</div>
            <div style="font-size:18px;font-weight:700;margin:4px 0;"><code>${escapeHtml(state.pairingRoom)}</code></div>
            <small style="color:var(--vesto-text-secondary);">Apri la scheda <strong>VESTO PALMARE</strong> (o un'altra finestra browser sullo stesso URL) e premi "Invia Scansione via WebSocket a Cassa": l'articolo entra istantaneamente in questo carrello.</small>
          </div>
        </div>
      </div>
    </div>
  </div>`;
}

// ============================================================================
// 3. RENDER: VESTO PALMARE (Capacitor iOS/Android Mobile Companion)
// ============================================================================
function renderPalmare() {
  const sampleVars = state.variants.slice(0, 12);
  return `<div style="max-width:1100px;margin:0 auto;padding:16px;">
    ${renderFlash()}
    <div class="palmare-stage">
      <!-- DISPOSITIVO MOBILE CAPACITOR -->
      <div class="palmare-frame">
        <div class="palmare-header">
          <div>
            <div style="font-size:14px;font-weight:700;">VESTO PALMARE</div>
            <div style="font-size:11px;color:var(--vesto-azure-500);">Capacitor iOS/Android · Boutique VTB</div>
          </div>
          <span class="tag ${state.pairingPresence.cassaConnected ? "tag-ok" : "tag-warn"}">WS ${escapeHtml(state.pairingRoom)}</span>
        </div>
        <div style="padding:14px;display:flex;flex-direction:column;gap:14px;">
          <div>
            <div class="field-label" style="margin-bottom:4px;">1. Scansione & Pairing Istantaneo con Vesto Cassa</div>
            <form id="formPalmareScan" style="display:flex;gap:6px;">
              <input id="palmareBarcodeInput" class="input-sharp ean" style="flex:1;" value="${escapeHtml(sampleVars[0]?.internal_ean13 || "")}" placeholder="EAN-13 o Alias..." />
              <button type="submit" class="btn btn-primary">Invia a Cassa</button>
            </form>
            ${state.lastPalmareAck ? `<div style="margin-top:8px;padding:8px;border:1px solid ${state.lastPalmareAck.accepted ? "var(--vesto-ok-border)" : "var(--vesto-danger-border)"};background:${state.lastPalmareAck.accepted ? "var(--vesto-ok-bg)" : "var(--vesto-danger-bg)"};font-size:12px;">
              <strong>ACK CASSA (${state.lastPalmareAck.accepted ? "CONFERMATO" : "ERRORE"}):</strong> ${escapeHtml(state.lastPalmareAck.label)}
            </div>` : ""}
          </div>

          <div style="border-top:1px solid var(--vesto-border-subtle);padding-top:12px;">
            <div class="field-label" style="margin-bottom:6px;">2. Scatto & Upload Foto Capo (Cloud CDN + pgvector + NAS)</div>
            <form id="formPalmarePhoto" style="display:flex;flex-direction:column;gap:8px;">
              <select class="select-sharp" name="variant_id">
                ${sampleVars.map((v) => `<option value="${v.variant_id}">${escapeHtml(v.brand_name)} ${escapeHtml(v.model_code)} (${escapeHtml(v.color_label || "")})</option>`).join("")}
              </select>
              <input class="input-sharp" name="photo_note" value=" Dettaglio tessuto luce naturale boutique" placeholder="Tag visivi foto..." />
              <button type="submit" class="btn btn-navy">Scatta & Carica su Cloud Storage</button>
            </form>
          </div>

          <div style="border-top:1px solid var(--vesto-border-subtle);padding-top:12px;">
            <div class="field-label" style="margin-bottom:6px;">3. Consultazione Rapida Giacenze 4 Sedi</div>
            <div style="max-height:220px;overflow-y:auto;display:flex;flex-direction:column;gap:6px;">
              ${sampleVars.slice(0, 6).map((v) => `<div style="border:1px solid var(--vesto-border-subtle);padding:8px;border-radius:2px;">
                <div style="display:flex;justify-content:space-between;"><strong>${escapeHtml(v.brand_name)} ${escapeHtml(v.model_code)}</strong> <span class="tag">Tg.${escapeHtml(v.size_code)}</span></div>
                <div style="font-size:12px;margin:3px 0;"><code>${escapeHtml(v.internal_ean13)}</code> · <strong>${formatEur(v.retail_price_cents)}</strong></div>
                <div style="display:flex;gap:4px;flex-wrap:wrap;">
                  ${Object.entries(v.stock_by_location || {}).map(([loc, q]) => `<span class="tag ${q > 0 ? "tag-ok" : ""}">${escapeHtml(loc)}: ${q}</span>`).join("")}
                  <button class="btn btn-sm btn-primary" style="margin-left:auto;" onclick="window.vestoPalmareBeam('${v.internal_ean13}')">Beam -> Cassa</button>
                </div>
              </div>`).join("")}
            </div>
          </div>
        </div>
      </div>

      <!-- MONITOR CARRELLO CASSA ACCOPPIATA IN TEMPO REALE -->
      <div class="panel" style="flex:1;min-width:340px;margin:0;">
        <div class="panel-head">
          <div class="panel-title">Specchio Live Carrello Vesto Cassa (${state.posCart.length} righe)</div>
          <button class="btn btn-sm btn-primary" onclick="window.vestoSwitchApp('cassa')">Apri Vesto Cassa Completa</button>
        </div>
        <div class="panel-body">
          <p style="margin-bottom:10px;color:var(--vesto-text-secondary);">Ogni codice inviato dal Palmare tramite WebSocket viene risolto su PostgreSQL RLS (o SQLite offline) e inserito in tempo reale nel carrello della Cassa accoppiata con feedback ACK immediato:</p>
          <table class="data-table">
            <thead><tr><th>Articolo</th><th>Taglia</th><th>Origine</th><th>Q.tà</th></tr></thead>
            <tbody>
              ${state.posCart.length === 0 ? `<tr><td colspan="4" style="padding:16px;text-align:center;">Premi <strong>Beam -> Cassa</strong> sul Palmare per testare il pairing WebSocket!</td></tr>` : state.posCart.map((c) => `<tr>
                <td><strong>${escapeHtml(c.brand_name)} ${escapeHtml(c.model_code)}</strong></td>
                <td>${escapeHtml(c.size_code)}</td>
                <td><code>${escapeHtml(c.matched_via)}</code></td>
                <td class="num"><strong>${c.qty}</strong></td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>`;
}

// ============================================================================
// 4. RENDER: ONBOARDING SELF-SERVICE NEGOZI ESTERNI
// ============================================================================
function renderOnboarding() {
  return `<div style="max-width:960px;margin:22px auto;padding:0 16px;">
    ${renderFlash()}
    <div class="panel">
      <div class="panel-head">
        <div style="display:flex;align-items:center;gap:12px;">
          <img src="/brand/vesto-mark.png" alt="Vesto" style="width:28px;height:28px;" />
          <div class="panel-title">Wizard Onboarding Self-Service Nuovo Negozio Esterno</div>
        </div>
        <span class="tag tag-ok">Provisioning Atomico RPC · Zero Interventi Codice</span>
      </div>
      <div class="panel-body">
        <p style="margin-bottom:16px;">Configura e attiva in autonomia un nuovo tenant isolato da <code>FORCE ROW LEVEL SECURITY</code> con le proprie sedi, il proprio prefisso EAN-13 interno immutabile, listino prezzi, template etichetta ZPL/PDF e licenza dispositivi Ed25519.</p>
        <form id="formOnboarding" class="form-grid">
          <div class="field-group"><label class="field-label">Nome e Cognome Titolare</label><input class="input-sharp" name="owner_full_name" value="Marco Rinaldi" required /></div>
          <div class="field-group"><label class="field-label">Email Amministratore</label><input class="input-sharp" type="email" name="owner_email" value="direzione@boutiquerinaldi.it" required /></div>
          <div class="field-group"><label class="field-label">Ragione Sociale</label><input class="input-sharp" name="legal_name" value="Boutique Rinaldi S.r.l." required /></div>
          <div class="field-group"><label class="field-label">Nome Insegna</label><input class="input-sharp" name="display_name" value="Boutique Rinaldi Firenze" required /></div>
          <div class="field-group"><label class="field-label">Slug Tenant Univoco</label><input class="input-sharp" name="slug" value="boutique-rinaldi-${Math.floor(100 + Math.random() * 899)}" required /></div>
          <div class="field-group">
            <label class="field-label">Piano (Controlla Feature Flag AI Assistant)</label>
            <select class="select-sharp" name="plan">
              <option value="standard">Standard (AI Assistant Bloccato da Paywall)</option>
              <option value="pro">Pro (Sync E-Commerce Attiva, AI Bloccata)</option>
              <option value="enterprise">Enterprise (AI Assistant pgvector Attivo)</option>
            </select>
          </div>
          <div class="field-group"><label class="field-label">Prefisso GS1 EAN-13 Interno (200-299)</label><input class="input-sharp num" name="gs1_prefix" value="235" pattern="^2[0-9]{2}$" required /></div>
          <div class="field-group"><label class="field-label">Grace Period Offline Licenza (Ore)</label><input class="input-sharp num" type="number" name="offline_grace_hours" value="72" min="24" max="168" required /></div>
          <div class="field-group"><label class="field-label">Codice Negozio 1</label><input class="input-sharp" name="store_code" value="FIR01" required /></div>
          <div class="field-group"><label class="field-label">Nome Negozio 1</label><input class="input-sharp" name="store_name" value="Boutique Via Tornabuoni" required /></div>
          <div class="field-group"><label class="field-label">Codice Magazzino (Opz.)</label><input class="input-sharp" name="wh_code" value="MAGFIR" /></div>
          <div class="field-group" style="justify-content:flex-end;">
            <button type="submit" class="btn btn-primary">Attiva Nuovo Tenant & Passa alla Sessione RLS</button>
          </div>
        </form>
      </div>
    </div>
  </div>`;
}

function render() {
  // Tabs topbar
  document.querySelectorAll(".app-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.app === state.currentApp);
  });

  const root = document.getElementById("appRoot");
  if (state.currentApp === "gestione") root.innerHTML = renderGestione();
  else if (state.currentApp === "cassa") root.innerHTML = renderCassa();
  else if (state.currentApp === "palmare") root.innerHTML = renderPalmare();
  else if (state.currentApp === "onboarding") root.innerHTML = renderOnboarding();

  bindDynamicForms();
}

function bindDynamicForms() {
  const fVar = document.getElementById("formCreateVariant");
  if (fVar) {
    fVar.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fVar).entries());
      try {
        const out = await apiFetch("/api/catalog/variants", { method: "POST", body: JSON.stringify(fd) });
        notify(`Creata variante ${out.variant.model_code} con EAN-13 immutabile ${out.variant.internal_ean13}`, "ok");
        await refreshTenantData();
      } catch (err) {
        notify(`Errore creazione variante: ${err.message}`, "danger");
      }
    };
  }

  const fLbl = document.getElementById("formRenderLabel");
  if (fLbl) {
    fLbl.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fLbl).entries());
      try {
        state.lastRenderedLabel = await apiFetch("/api/labels/render", {
          method: "POST",
          body: JSON.stringify({
            variant_id: fd.variant_id,
            custom_template: {
              shape: fd.shape,
              width_mm: Number(fd.width_mm),
              height_mm: Number(fd.height_mm),
              printer_dpi: Number(fd.printer_dpi),
              layout_schema_json: { show_price: fd.show_price === "1" },
            },
          }),
        });
        notify(`Etichetta compilata in ZPL II e PDF 1.4 (${state.lastRenderedLabel.ean13})`, "ok");
      } catch (err) {
        notify(err.message, "danger");
      }
    };
  }

  const fAi = document.getElementById("formAiSearch");
  if (fAi) {
    fAi.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fAi).entries());
      try {
        state.aiSearchResult = await apiFetch("/api/ai/visual-search", {
          method: "POST",
          body: JSON.stringify({ visual_query: fd.visual_query, top_k: 6 }),
        });
        render();
      } catch (err) {
        state.aiSearchResult = err.payload || { allowed: false, code: err.message };
        render();
      }
    };
  }

  const fScan = document.getElementById("formPosScan");
  if (fScan) {
    fScan.onsubmit = async (e) => {
      e.preventDefault();
      const inp = document.getElementById("posBarcodeInput");
      const code = inp.value.trim();
      if (!code) return;
      inp.value = "";
      await addBarcodeToPosCart(code, "hid_scanner");
    };
  }

  const fPalmScan = document.getElementById("formPalmareScan");
  if (fPalmScan) {
    fPalmScan.onsubmit = (e) => {
      e.preventDefault();
      const code = document.getElementById("palmareBarcodeInput").value.trim();
      if (code) window.vestoPalmareBeam(code);
    };
  }

  const fPalmPhoto = document.getElementById("formPalmarePhoto");
  if (fPalmPhoto) {
    fPalmPhoto.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fPalmPhoto).entries());
      try {
        const out = await apiFetch("/api/palmare/upload-photo", { method: "POST", body: JSON.stringify(fd) });
        notify(`Foto caricata su Cloud CDN + indicizzata in pgvector + accodata per NAS (${out.mediaAsset.nas_archive_status})`, "ok");
        await refreshTenantData();
      } catch (err) {
        notify(err.message, "danger");
      }
    };
  }

  const fOnb = document.getElementById("formOnboarding");
  if (fOnb) {
    fOnb.onsubmit = async (e) => {
      e.preventDefault();
      const fd = Object.fromEntries(new FormData(fOnb).entries());
      const locations = [{ code: fd.store_code, name: fd.store_name, location_type: "store", serves_ecommerce: true }];
      if (fd.wh_code) {
        locations.push({ code: fd.wh_code, name: `Magazzino ${fd.wh_code}`, location_type: "warehouse", serves_ecommerce: true });
      }
      try {
        await apiFetch("/api/onboarding/complete", {
          method: "POST",
          body: JSON.stringify({ ...fd, locations }),
        });
        await initBootstrap(true);
        notify(`Nuovo tenant "${fd.display_name}" attivato in self-service! Verifica l'isolamento RLS (0 prodotti di Vittogroup visibili).`, "ok");
        state.currentApp = "gestione";
        state.gestioneSection = "catalog";
        await refreshTenantData();
      } catch (err) {
        notify(`Errore onboarding: ${err.message}`, "danger");
      }
    };
  }
}

// ============================================================================
// WINDOW HANDLERS & KEYBOARD SHORTCUTS
// ============================================================================
window.vestoClearFlash = () => {
  state.flashMessage = null;
  render();
};

window.vestoSwitchApp = async (app) => {
  state.currentApp = app;
  await refreshTenantData();
};

window.vestoSetGestioneSection = async (sec) => {
  state.gestioneSection = sec;
  await refreshTenantData();
};

window.vestoSearchCatalog = async () => {
  const inp = document.getElementById("catSearchInput");
  state.catalogQuery = inp ? inp.value.trim() : "";
  await refreshTenantData();
};

window.vestoToggleSelectVariant = (id, checked) => {
  if (checked) state.selectedVariantIds.add(id);
  else state.selectedVariantIds.delete(id);
  render();
};

window.vestoSingleDrestige = async (variantId, operation) => {
  try {
    const out = await apiFetch("/api/commerce-sync/execute", {
      method: "POST",
      body: JSON.stringify({ selection_scope: "variant", operation, target_ids: [variantId] }),
    });
    notify(`Drestige ${operation.toUpperCase()} completato (${out.variantsProcessed} variante)`, "ok");
    await refreshTenantData();
  } catch (err) {
    notify(err.message, "danger");
  }
};

window.vestoBatchDrestige = async (operation, simulateFailure) => {
  const ids = [...state.selectedVariantIds];
  if (ids.length === 0) return notify("Seleziona almeno una variante nella tabella", "warn");
  try {
    const out = await apiFetch("/api/commerce-sync/execute", {
      method: "POST",
      body: JSON.stringify({ selection_scope: "cart_lot", operation, target_ids: ids, simulate_failure: simulateFailure }),
    });
    notify(`Lotto Drestige (${operation}): ${out.variantsProcessed} varianti aggiornate`, "ok");
    await refreshTenantData();
  } catch (err) {
    notify(err.message, "danger");
  }
};

window.vestoCollectionDrestige = async (seasonCode, operation, simulateFailure) => {
  try {
    const out = await apiFetch("/api/commerce-sync/execute", {
      method: "POST",
      body: JSON.stringify({ selection_scope: "collection", season_code: seasonCode, operation, simulate_failure: simulateFailure }),
    });
    notify(
      simulateFailure
        ? `Simulato errore upstream Drestige: ${out.variantsProcessed} varianti poste in stato FAILED con auto-retry schedulato`
        : `Collezione ${seasonCode}: ${operation.toUpperCase()} su ${out.variantsProcessed} varianti`,
      simulateFailure ? "warn" : "ok"
    );
    await refreshTenantData();
  } catch (err) {
    notify(err.message, "danger");
  }
};

window.vestoRunNasWorker = async () => {
  try {
    const out = await apiFetch("/api/worker/run-nas-sync", { method: "POST", body: "{}" });
    notify(`Worker asincrono: ${out.archivedToNasCount} foto archiviate verso NAS Vittogroup (0 ms blocco su Cassa/Palmare)`, "ok");
    await refreshTenantData();
  } catch (err) {
    notify(err.message, "danger");
  }
};

window.vestoQuickLabel = async (variantId) => {
  state.gestioneSection = "labels";
  state.lastRenderedLabel = await apiFetch("/api/labels/render", {
    method: "POST",
    body: JSON.stringify({ variant_id: variantId }),
  });
  render();
};

window.vestoSendToPos = async (ean13) => {
  state.currentApp = "cassa";
  await refreshTenantData();
  await addBarcodeToPosCart(ean13, "gestione_transfer");
};

window.vestoSetPosMode = (mode) => {
  state.posMode = mode;
  render();
};

window.vestoToggleOffline = () => {
  state.posOfflineMode = !state.posOfflineMode;
  notify(
    state.posOfflineMode
      ? "Vesto Cassa in MODALITÀ OFFLINE: letture e vendite usano SQLite locale + verifica lease Ed25519"
      : "Vesto Cassa tornata ONLINE su PostgreSQL RLS",
    state.posOfflineMode ? "warn" : "ok"
  );
};

window.vestoScanSample = async (code) => {
  await addBarcodeToPosCart(code, "hid_scanner");
};

window.vestoRemoveCartLine = (idx) => {
  state.posCart.splice(idx, 1);
  render();
};

window.vestoCheckoutPos = async (paymentMethod) => {
  if (state.posCart.length === 0) return;
  const regs = state.overview?.registers || [];
  const activeReg = regs.find((r) => r.location_code === "VTB") || regs[0];
  if (!activeReg) return notify("Nessun registro cassa configurato per il tenant", "danger");

  try {
    const ctx = currentCtx();
    const out = await apiFetch("/api/pos/transactions", {
      method: "POST",
      deviceId: ctx.cassaDeviceId || "",
      body: JSON.stringify({
        location_id: activeReg.location_id,
        register_id: activeReg.id,
        cassa_device_id: ctx.cassaDeviceId || activeReg.bound_device_id,
        tx_type: state.posMode,
        payment_method_tag: paymentMethod,
        offline_mode: state.posOfflineMode,
        lines: state.posCart,
      }),
    });
    state.posCart = [];
    notify(
      out.mode === "queued_in_local_sqlite"
        ? `Operazione salvata in coda SQLite Offline (UUID: ${out.client_tx_uuid.slice(0, 8)}...) — Pronta per riconciliazione`
        : `Operazione ${out.tx_number} registrata su PostgreSQL RLS e giacenze scaricate!`,
      "ok"
    );
    await refreshTenantData();
  } catch (err) {
    notify(`Blocco Operazione Cassa: ${err.message}`, "danger");
  }
};

window.vestoSyncSqliteOutbox = async () => {
  try {
    const ctx = currentCtx();
    const out = await apiFetch("/api/pos/sync-offline-outbox", {
      method: "POST",
      deviceId: ctx.cassaDeviceId || "",
      body: JSON.stringify({ cassa_device_id: ctx.cassaDeviceId }),
    });
    notify(`Riconciliate ${out.reconciledCount} operazioni offline da SQLite a PostgreSQL (idempotenza UUID verificata)`, "ok");
    await refreshTenantData();
  } catch (err) {
    notify(`Errore sync outbox: ${err.message}`, "danger");
  }
};

window.vestoTryIllegalCassaVoid = async (txId) => {
  const ctx = currentCtx();
  try {
    await apiFetch("/api/pos/void", {
      method: "POST",
      deviceId: ctx.cassaDeviceId || "",
      body: JSON.stringify({ tx_id: txId, void_reason: "Tentativo non autorizzato da Vesto Cassa" }),
    });
  } catch (err) {
    notify(`BLOCCO CORRETTO (403): ${err.message} — L'annullo è permesso solo da Vesto Gestione`, "warn");
  }
};

window.vestoVoidPosTx = async (txId) => {
  const ctx = currentCtx();
  try {
    await apiFetch("/api/pos/void", {
      method: "POST",
      deviceId: ctx.gestioneDeviceId || "",
      body: JSON.stringify({ tx_id: txId, void_reason: "Annullo direzione da Vesto Gestione con ripristino stock" }),
    });
    notify("Operazione POS annullata da Vesto Gestione e giacenze ripristinate nel ledger immutabile", "ok");
    await refreshTenantData();
  } catch (err) {
    notify(`Annullo rifiutato (verifica di non essere autenticato come Cashier!): ${err.message}`, "danger");
  }
};

window.vestoPalmareBeam = (barcode) => {
  if (!state.wsPalmare || state.wsPalmare.readyState !== 1) {
    return notify("Canale WebSocket non connesso", "danger");
  }
  state.wsPalmare.send(JSON.stringify({ type: "PALMARE_BARCODE_SCAN", barcode }));
};

window.vestoDeviceAction = async (deviceId, action) => {
  try {
    await apiFetch("/api/licensing/device-action", {
      method: "POST",
      deviceId: "",
      body: JSON.stringify({ device_id: deviceId, action }),
    });
    const labels = {
      simulate_clock_rollback: "Orologio riportato indietro di 3h -> Dispositivo bloccato in stato CLOCK_TAMPERED!",
      revoke_device: "Dispositivo REVOCATO immediatamente lato server!",
      restore_and_renew_rolling_lease: " Clock riallineato e nuovo Lease Ed25519 a finestra mobile 72h emesso!",
    };
    notify(labels[action] || action, action === "restore_and_renew_rolling_lease" ? "ok" : "warn");
    await refreshTenantData();
  } catch (err) {
    notify(err.message, "danger");
  }
};

window.vestoSendHeartbeat = async (deviceId) => {
  try {
    const out = await apiFetch("/api/support/heartbeat", {
      method: "POST",
      deviceId,
      body: JSON.stringify({
        app_version: "0.9.0-rc1",
        build_commit: "live",
        network_online: true,
        sync_state: "synced",
        scanner_status: "connected",
        printer_status: "ready",
      }),
    });
    notify(`Heartbeat registrato (skew: ${out.clockSkewMs} ms · stato: ${out.deviceHealth.device_status})`, "ok");
    await refreshTenantData();
  } catch (err) {
    notify(err.message, "danger");
  }
};

window.vestoIssueSupportOtp = async (ttlMinutes) => {
  try {
    state.lastSupportOtp = await apiFetch("/api/support/otp", {
      method: "POST",
      deviceId: "",
      body: JSON.stringify({ ttl_minutes: ttlMinutes, scope: "read_only_diagnostics" }),
    });
    notify(`Sessione Assistenza Opt-In aperta (${ttlMinutes} min) e registrata nell'Audit Log`, "ok");
    await refreshTenantData();
  } catch (err) {
    notify(err.message, "danger");
  }
};

window.vestoGenerateBundle = async () => {
  try {
    const ctx = currentCtx();
    state.lastSupportBundle = await apiFetch("/api/support/bundle", {
      method: "POST",
      deviceId: ctx.cassaDeviceId || ctx.gestioneDeviceId || "",
      body: "{}",
    });
    notify(`Support Bundle sanitizzato generato (${state.lastSupportBundle.redactionReport.redactedTokensCount} segreti rimossi)`, "ok");
  } catch (err) {
    notify(err.message, "danger");
  }
};

document.getElementById("btnKillSupport").onclick = async () => {
  if (!state.overview?.activeSupport) return;
  await apiFetch("/api/support/terminate", {
    method: "POST",
    deviceId: "",
    body: JSON.stringify({ session_id: state.overview.activeSupport.id }),
  });
  state.lastSupportOtp = null;
  notify("Sessione di assistenza remota revocata istantaneamente (Kill-Switch)", "warn");
  await refreshTenantData();
};

document.querySelectorAll(".app-tab").forEach((btn) => {
  btn.onclick = async () => {
    state.currentApp = btn.dataset.app;
    await refreshTenantData();
  };
});

window.addEventListener("keydown", (e) => {
  if (state.currentApp !== "cassa") return;
  if (e.key === "F2") {
    e.preventDefault();
    window.vestoSetPosMode("sale");
  } else if (e.key === "F6") {
    e.preventDefault();
    window.vestoSetPosMode("return");
  } else if (e.key === "F12") {
    e.preventDefault();
    window.vestoCheckoutPos("card");
  }
});

async function initBootstrap(selectNewest = false) {
  const fixedApp = document.body?.dataset?.fixedApp;
  if (fixedApp) {
    state.currentApp = fixedApp;
  }

  const res = await fetch("/api/bootstrap");
  const data = await res.json();
  state.bootstrap = data;
  state.contexts = data.contexts || [];

  const urlCtx = new URLSearchParams(location.search).get("ctx");
  if (selectNewest) {
    state.activeContextIdx = state.contexts.length - 1;
  } else if (urlCtx !== null && state.contexts[Number(urlCtx)]) {
    state.activeContextIdx = Number(urlCtx);
  } else if (fixedApp === "cassa" && state.contexts[1]?.role === "cashier") {
    // Su Vesto Cassa standalone seleziona di default l'operatore di cassa (per verificare il perimetro cassiere!)
    state.activeContextIdx = 1;
  }

  const sel = document.getElementById("rlsContextSelect");
  if (sel) {
    sel.innerHTML = state.contexts
      .map((c, i) => `<option value="${i}" ${i === state.activeContextIdx ? "selected" : ""}>${escapeHtml(c.label)}</option>`)
      .join("");
    sel.onchange = async () => {
      state.activeContextIdx = Number(sel.value);
      state.posCart = [];
      state.aiSearchResult = null;
      state.lastRenderedLabel = null;
      await refreshTenantData();
    };
  }
}

(async () => {
  await initBootstrap(false);
  connectPairingSockets();
  await refreshTenantData();
})();
