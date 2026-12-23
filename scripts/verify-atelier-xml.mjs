#!/usr/bin/env node
/**
 * Vesto — Fase 0 Data Audit Utility (Zero Application Runtime Dependencies)
 * Verifica deterministica dei vincoli di unicità, soft-delete e collisione
 * sui 5 XML campione di Atelier:
 *   - Clienti.xml
 *   - Disponibilita.xml
 *   - Listini.xml
 *   - Prodotti.xml
 *   - Riferimenti.xml
 *
 * Controlla esplicitamente:
 *   MM_ID_TAGLIE_RIGHE, CANCELLATO, LI_CANCELLATO, RF_RECORD_ID,
 *   chiave logica (Modello + Variante + Taglia), barcode/EAN-13 e integrità FK cross-file.
 *
 * Uso:
 *   node scripts/verify-atelier-xml.mjs <cartella-xml> [--json report.json]
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const EXPECTED_FILES = [
  "Prodotti.xml",
  "Disponibilita.xml",
  "Listini.xml",
  "Riferimenti.xml",
  "Clienti.xml",
];

function isTruthyDeleted(raw) {
  if (raw === undefined || raw === null) return false;
  const v = String(raw).trim().toUpperCase();
  return v === "S" || v === "SI" || v === "1" || v === "Y" || v === "YES" || v === "TRUE" || v === "VERO" || v === "-1";
}

function isValidEan13(code) {
  if (!/^[0-9]{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const d = Number(code[i]);
    sum += i % 2 === 0 ? d : d * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(code[12]);
}

function decodeXmlEntities(str) {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

/**
 * Estrae i record ripetuti di primo livello sotto il nodo radice XML
 * (compatibile sia con export ADO.NET <NewDataSet><Table>...</Table></NewDataSet>
 * sia con <Prodotti><Articolo>...</Articolo></Prodotti> o attributi inline).
 */
function parseAtelierXmlRecords(xmlContent) {
  const cleaned = xmlContent
    .replace(/^\uFEFF/, "")
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();

  const rootMatch = cleaned.match(/^<([A-Za-z0-9_:-]+)(?:\s[^>]*)?>([\s\S]*)<\/\1>\s*$/);
  if (!rootMatch) {
    return { rootTag: null, recordTag: null, records: [] };
  }
  const rootTag = rootMatch[1];
  const inner = rootMatch[2];

  const firstChildMatch = inner.match(/<([A-Za-z0-9_:-]+)(\s[^>]*?)?(?:\/>|>)/);
  if (!firstChildMatch) {
    return { rootTag, recordTag: null, records: [] };
  }
  const recordTag = firstChildMatch[1];
  const escapedTag = recordTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const recordRegex = new RegExp(
    `<${escapedTag}(\\s[^>]*?)?(?:\\/>|>([\\s\\S]*?)<\\/${escapedTag}>)`,
    "g"
  );

  const records = [];
  let match;
  while ((match = recordRegex.exec(inner)) !== null) {
    const attrBlock = match[1] || "";
    const bodyBlock = match[2] || "";
    const row = {};

    const attrRegex = /([A-Za-z0-9_:-]+)\s*=\s*"([^"]*)"/g;
    let am;
    while ((am = attrRegex.exec(attrBlock)) !== null) {
      row[am[1].toUpperCase()] = decodeXmlEntities(am[2]);
    }

    const fieldRegex = /<([A-Za-z0-9_:-]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g;
    let fm;
    while ((fm = fieldRegex.exec(bodyBlock)) !== null) {
      row[fm[1].toUpperCase()] = decodeXmlEntities(fm[2]);
    }

    const selfClosingFieldRegex = /<([A-Za-z0-9_:-]+)(?:\s[^>]*)?\/>/g;
    let sm;
    while ((sm = selfClosingFieldRegex.exec(bodyBlock)) !== null) {
      const key = sm[1].toUpperCase();
      if (!(key in row)) row[key] = "";
    }

    records.push(row);
  }

  return { rootTag, recordTag, records };
}

function pickField(row, candidates) {
  for (const key of candidates) {
    if (row[key] !== undefined && String(row[key]).trim() !== "") {
      return String(row[key]).trim();
    }
  }
  return "";
}

function resolveCaseInsensitiveFile(dirPath, targetName) {
  const entries = fs.readdirSync(dirPath);
  const exact = entries.find((e) => e === targetName);
  if (exact) return path.join(dirPath, exact);
  const ci = entries.find((e) => e.toLowerCase() === targetName.toLowerCase());
  return ci ? path.join(dirPath, ci) : null;
}

function printUsage() {
  console.log(`Uso: node scripts/verify-atelier-xml.mjs <directory-con-i-5-xml> [--json output.json]

Verifica vincoli di unicità, soft-delete e collisioni su:
  ${EXPECTED_FILES.join(", ")}

Chiavi e flag ispezionati:
  - MM_ID_TAGLIE_RIGHE (unicità in Prodotti.xml e FK da Disponibilita.xml / Listini.xml)
  - CANCELLATO (distribuzione e collisioni attivo vs cancellato)
  - LI_CANCELLATO (collisioni prezzi attivi in Listini.xml)
  - RF_RECORD_ID (unicità e riferimenti orfani in Riferimenti.xml)
  - Chiave logica variante (Modello + Variante + Taglia) e validità barcode EAN-13`);
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printUsage();
    process.exit(0);
  }

  const targetDir = path.resolve(args[0]);
  const jsonFlagIdx = args.indexOf("--json");
  const jsonOutPath = jsonFlagIdx !== -1 && args[jsonFlagIdx + 1] ? path.resolve(args[jsonFlagIdx + 1]) : null;

  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    console.error(`[ERRORE] Directory non trovata: ${targetDir}`);
    process.exit(1);
  }

  const report = {
    auditedAt: new Date().toISOString(),
    sourceDirectory: targetDir,
    files: {},
    constraints: {},
    blockingAnomaliesCount: 0,
    warningsCount: 0,
  };

  const parsedByFile = {};

  for (const expectedName of EXPECTED_FILES) {
    const resolved = resolveCaseInsensitiveFile(targetDir, expectedName);
    if (!resolved) {
      report.files[expectedName] = { present: false };
      report.blockingAnomaliesCount += 1;
      continue;
    }
    const buf = fs.readFileSync(resolved);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    const parsed = parseAtelierXmlRecords(buf.toString("utf8"));
    parsedByFile[expectedName] = parsed.records;
    const sampleColumns = parsed.records.length > 0 ? Object.keys(parsed.records[0]) : [];

    report.files[expectedName] = {
      present: true,
      fileName: path.basename(resolved),
      byteSize: buf.length,
      sha256,
      rootTag: parsed.rootTag,
      recordTag: parsed.recordTag,
      totalRows: parsed.records.length,
      detectedColumns: sampleColumns,
    };
  }

  // 1. PRODOTTI.XML
  const prodRows = parsedByFile["Prodotti.xml"] || [];
  const mmIdMap = new Map(); // mm_id -> array of rows
  const activeLogicalVariantMap = new Map();
  const deletedLogicalVariants = new Set();
  const activeBarcodeOwnerMap = new Map();
  let prodDeletedCount = 0;
  let prodMissingMmId = 0;
  let prodExactDupMmId = 0;
  let prodCollidingMmId = 0;
  let prodInvalidEan13 = 0;
  let prodAmbiguousBarcodes = 0;

  for (let idx = 0; idx < prodRows.length; idx++) {
    const r = prodRows[idx];
    const isDel = isTruthyDeleted(r.CANCELLATO ?? r.AR_CANCELLATO ?? r.MM_CANCELLATO);
    if (isDel) prodDeletedCount++;

    const mmId = pickField(r, ["MM_ID_TAGLIE_RIGHE", "ID_TAGLIE_RIGHE"]);
    const model = pickField(r, ["MODELLO", "MOD_CODICE", "CODICE_MODELLO", "AR_CODICE", "ARTICOLO", "CODICE"]).toUpperCase();
    const variant = pickField(r, ["VARIANTE", "VAR_CODICE", "COLORE", "COD_COLORE", "MM_VARIANTE"]).toUpperCase();
    const size = pickField(r, ["TAGLIA", "TG_TAGLIA", "MM_TAGLIA", "COD_TAGLIA"]).toUpperCase();
    const barcode = pickField(r, ["BARCODE", "EAN", "CODICE_BARRE", "MM_BARCODE", "EAN13"]);
    const logicalKey = `${model}||${variant}||${size}`;

    if (!mmId) {
      prodMissingMmId++;
    } else {
      const prev = mmIdMap.get(mmId);
      const fingerprint = JSON.stringify(r);
      if (!prev) {
        mmIdMap.set(mmId, [{ idx, isDel, logicalKey, fingerprint }]);
      } else {
        if (prev.some((p) => p.fingerprint === fingerprint)) {
          prodExactDupMmId++;
        } else {
          prodCollidingMmId++;
        }
        prev.push({ idx, isDel, logicalKey, fingerprint });
      }
    }

    if (isDel) {
      deletedLogicalVariants.add(logicalKey);
    } else {
      activeLogicalVariantMap.set(logicalKey, (activeLogicalVariantMap.get(logicalKey) || 0) + 1);
      if (barcode) {
        if (/^[0-9]{13}$/.test(barcode) && !isValidEan13(barcode)) {
          prodInvalidEan13++;
        }
        const prevOwner = activeBarcodeOwnerMap.get(barcode);
        if (prevOwner && prevOwner !== logicalKey) {
          prodAmbiguousBarcodes++;
        } else {
          activeBarcodeOwnerMap.set(barcode, logicalKey);
        }
      }
    }
  }

  let duplicateActiveLogicalVariants = 0;
  let activeOverridingDeletedLogicalVariants = 0;
  for (const [lk, count] of activeLogicalVariantMap.entries()) {
    if (count > 1) duplicateActiveLogicalVariants++;
    if (deletedLogicalVariants.has(lk)) activeOverridingDeletedLogicalVariants++;
  }

  report.constraints.prodotti = {
    totalRows: prodRows.length,
    activeRows: prodRows.length - prodDeletedCount,
    cancellatoRows: prodDeletedCount,
    uniqueMmIdTaglieRighe: mmIdMap.size,
    missingMmIdTaglieRighe: prodMissingMmId,
    exactDuplicateMmIdTaglieRighe: prodExactDupMmId,
    collidingMmIdTaglieRighe: prodCollidingMmId,
    duplicateActiveLogicalVariants,
    activeOverridingDeletedLogicalVariants,
    ambiguousExternalBarcodes: prodAmbiguousBarcodes,
    invalidCheckDigit13DigitBarcodes: prodInvalidEan13,
  };

  // 2. DISPONIBILITA.XML
  const dispRows = parsedByFile["Disponibilita.xml"] || [];
  const dispCompositeSet = new Set();
  let dispDupStoreVariant = 0;
  let dispOrphanMmId = 0;
  let dispPositiveStockOnDeletedProduct = 0;
  let dispNegativeQty = 0;

  for (const r of dispRows) {
    const mmId = pickField(r, ["MM_ID_TAGLIE_RIGHE", "ID_TAGLIE_RIGHE"]);
    const store = pickField(r, ["MAGAZZINO", "DEPOSITO", "NEGOZIO", "COD_MAGAZZINO", "ID_MAGAZZINO", "SEDE"]).toUpperCase();
    const qtyRaw = pickField(r, ["DISPONIBILITA", "ESISTENZA", "GIACENZA", "QTA", "QUANTITA"]) || "0";
    const qty = Number(qtyRaw.replace(",", "."));

    const comp = `${mmId}||${store}`;
    if (dispCompositeSet.has(comp)) dispDupStoreVariant++;
    dispCompositeSet.add(comp);

    if (qty < 0) dispNegativeQty++;

    const prodMatches = mmId ? mmIdMap.get(mmId) : null;
    if (!prodMatches) {
      dispOrphanMmId++;
    } else if (qty > 0 && prodMatches.every((m) => m.isDel)) {
      dispPositiveStockOnDeletedProduct++;
    }
  }

  report.constraints.disponibilita = {
    totalRows: dispRows.length,
    duplicateMmIdPerLocation: dispDupStoreVariant,
    orphanMmIdTaglieRighe: dispOrphanMmId,
    positiveStockOnCancellatoProduct: dispPositiveStockOnDeletedProduct,
    negativeQtyRows: dispNegativeQty,
  };

  // 3. LISTINI.XML
  const listRows = parsedByFile["Listini.xml"] || [];
  const activePriceMap = new Map();
  let liCancellatoCount = 0;
  let listExactDupActive = 0;
  let listConflictingPriceActive = 0;
  let listOrphanMmId = 0;

  for (const r of listRows) {
    const isLiDel = isTruthyDeleted(r.LI_CANCELLATO ?? r.CANCELLATO);
    if (isLiDel) {
      liCancellatoCount++;
      continue;
    }
    const mmId = pickField(r, ["MM_ID_TAGLIE_RIGHE", "ID_TAGLIE_RIGHE", "ARTICOLO_ID", "AR_ID"]);
    const listCode = pickField(r, ["LISTINO", "LI_CODICE", "COD_LISTINO", "ID_LISTINO"]) || "DEFAULT";
    const price = pickField(r, ["PREZZO", "LI_PREZZO", "IMPORTO", "PREZZO_VENDITA"]);

    if (mmId && mmIdMap.size > 0 && !mmIdMap.has(mmId) && r.MM_ID_TAGLIE_RIGHE !== undefined) {
      listOrphanMmId++;
    }

    const key = `${mmId}||${listCode}`;
    if (!activePriceMap.has(key)) {
      activePriceMap.set(key, price);
    } else if (activePriceMap.get(key) === price) {
      listExactDupActive++;
    } else {
      listConflictingPriceActive++;
    }
  }

  report.constraints.listini = {
    totalRows: listRows.length,
    activeRows: listRows.length - liCancellatoCount,
    liCancellatoRows: liCancellatoCount,
    exactDuplicateActivePrices: listExactDupActive,
    conflictingActivePrices: listConflictingPriceActive,
    orphanMmIdTaglieRighe: listOrphanMmId,
  };

  // 4. RIFERIMENTI.XML
  const rifRows = parsedByFile["Riferimenti.xml"] || [];
  const rfIdMap = new Map();
  let rifMissingRfId = 0;
  let rifExactDupRfId = 0;
  let rifCollidingRfId = 0;
  let rifDeletedRows = 0;

  for (const r of rifRows) {
    if (isTruthyDeleted(r.CANCELLATO ?? r.RF_CANCELLATO)) rifDeletedRows++;
    const rfId = pickField(r, ["RF_RECORD_ID", "RECORD_ID", "ID"]);
    if (!rfId) {
      rifMissingRfId++;
      continue;
    }
    const fp = JSON.stringify(r);
    if (!rfIdMap.has(rfId)) {
      rfIdMap.set(rfId, fp);
    } else if (rfIdMap.get(rfId) === fp) {
      rifExactDupRfId++;
    } else {
      rifCollidingRfId++;
    }
  }

  report.constraints.riferimenti = {
    totalRows: rifRows.length,
    deletedRows: rifDeletedRows,
    uniqueRfRecordId: rfIdMap.size,
    missingRfRecordId: rifMissingRfId,
    exactDuplicateRfRecordId: rifExactDupRfId,
    collidingRfRecordId: rifCollidingRfId,
  };

  // 5. CLIENTI.XML
  const cliRows = parsedByFile["Clienti.xml"] || [];
  const cliCodeSet = new Set();
  const cliEmailSet = new Set();
  let cliDeleted = 0;
  let cliDupCode = 0;
  let cliDupEmail = 0;

  for (const r of cliRows) {
    if (isTruthyDeleted(r.CANCELLATO ?? r.CL_CANCELLATO)) {
      cliDeleted++;
      continue;
    }
    const code = pickField(r, ["CODICE", "CL_CODICE", "ID_CLIENTE", "CLIENTE_ID", "ID"]).toUpperCase();
    const email = pickField(r, ["EMAIL", "CL_EMAIL", "E_MAIL"]).toLowerCase();
    if (code) {
      if (cliCodeSet.has(code)) cliDupCode++;
      cliCodeSet.add(code);
    }
    if (email) {
      if (cliEmailSet.has(email)) cliDupEmail++;
      cliEmailSet.add(email);
    }
  }

  report.constraints.clienti = {
    totalRows: cliRows.length,
    activeRows: cliRows.length - cliDeleted,
    cancellatoRows: cliDeleted,
    duplicateCustomerCodes: cliDupCode,
    duplicateActiveEmails: cliDupEmail,
  };

  report.blockingAnomaliesCount +=
    prodMissingMmId +
    prodCollidingMmId +
    duplicateActiveLogicalVariants +
    prodAmbiguousBarcodes +
    dispPositiveStockOnDeletedProduct +
    listConflictingPriceActive +
    rifCollidingRfId;

  report.warningsCount +=
    prodExactDupMmId +
    prodInvalidEan13 +
    dispOrphanMmId +
    dispNegativeQty +
    listOrphanMmId +
    rifMissingRfId +
    cliDupEmail;

  console.log("=== VESTO — REPORT VERIFICA 5 XML ATELIER ===");
  console.log(JSON.stringify(report, null, 2));

  if (jsonOutPath) {
    fs.mkdirSync(path.dirname(jsonOutPath), { recursive: true });
    fs.writeFileSync(jsonOutPath, JSON.stringify(report, null, 2), "utf8");
    console.log(`\nReport JSON salvato in: ${jsonOutPath}`);
  }

  process.exit(report.blockingAnomaliesCount > 0 ? 2 : 0);
}

main();
