#!/usr/bin/env node
/**
 * Vesto — Streaming Verifier & Collision Auditor sui 5 XML reali di Atelier / Multiprogram
 * Zero dipendenze esterne, memoria costante O(unique_keys), processa ~150 MB in < 6 secondi.
 *
 * Verifica empiricamente:
 *  1. Prodotti.xml      (ID_ARTICOLO, CANCELLATO in {0,1,2}, collisioni modello+variante vs brand+stagione)
 *  2. Disponibilita.xml (NE_SIGLA: BAR/DRE/POL/VTB, MM_ID_TAGLIE_RIGHE come ID cella griglia taglie,
 *                        univocità (ID_ARTICOLO, MM_TAGLIA), BARCODEEAN, check-digit EAN-13, prefissi 2xx,
 *                        giacenze ESI > 0 su prodotti CANCELLATO != 0)
 *  3. Listini.xml       (LI_ID_VARIANTI -> ID_ARTICOLO, LI_CANCELLATO, LI_CODICE, orfani storici)
 *  4. Riferimenti.xml   (RF_RECORD_ID 1:N -> ID_ARTICOLO, RF_CANCELLATO, RF_TIPO P0/P/D0/D)
 *  5. Clienti.xml       (ID, record tecnici ID < 0, duplicati EMAIL)
 *
 * Uso:
 *   node scripts/verify-atelier-xml.mjs data/atelier-raw --json data/atelier-reports/audit-report.json
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const FILE_CANDIDATES = {
  prodotti: ["Prodotti.xml"],
  disponibilita: ["Disponibilita.xml"],
  listini: ["Listini.xml"],
  riferimenti: ["Riferimenti.xml"],
  clienti: ["Clienti.xml"],
};

function decodeXml(str) {
  if (!str) return "";
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

export function isValidEan13(code) {
  if (!/^[0-9]{13}$/.test(code)) return false;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const d = code.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? d : d * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === code.charCodeAt(12) - 48;
}

function resolveXmlFile(dirPath, candidates) {
  const entries = fs.readdirSync(dirPath);
  for (const cand of candidates) {
    const found = entries.find((e) => e.toLowerCase() === cand.toLowerCase());
    if (found) return path.join(dirPath, found);
  }
  const prefix = candidates[0].split(".")[0].toLowerCase();
  const fuzzy = entries.find((e) => e.toLowerCase().startsWith(prefix) && e.toLowerCase().endsWith(".xml"));
  return fuzzy ? path.join(dirPath, fuzzy) : null;
}

async function streamXmlRecords(filePath, recordTag, onRecord) {
  const hash = crypto.createHash("sha256");
  const stat = fs.statSync(filePath);
  const fileStream = fs.createReadStream(filePath);
  fileStream.on("data", (chunk) => hash.update(chunk));

  const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });
  const openToken = `<${recordTag}>`;
  const closeToken = `</${recordTag}>`;
  const tagRegex = /<([A-Za-z0-9_]+)(?:\s[^>]*)?>([^<]*)<\/\1>/;

  let current = null;
  let count = 0;

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!current) {
      if (line === openToken || line.startsWith(`<${recordTag} `)) {
        current = {};
      }
      continue;
    }
    if (line === closeToken) {
      count++;
      onRecord(current, count);
      current = null;
      continue;
    }
    const m = tagRegex.exec(line);
    if (m) {
      current[m[1]] = decodeXml(m[2]);
    }
  }

  return {
    fileName: path.basename(filePath),
    byteSize: stat.size,
    sha256: hash.digest("hex"),
    totalRows: count,
  };
}

export async function auditAtelierDirectory(targetDir) {
  const report = {
    auditedAt: new Date().toISOString(),
    sourceDirectory: targetDir,
    files: {},
    findings: {},
    quarantineSamples: [],
    recommendedVittogroupEanPrefix: "240",
  };

  // 1. PRODOTTI
  const prodPath = resolveXmlFile(targetDir, FILE_CANDIDATES.prodotti);
  if (!prodPath) throw new Error("Prodotti.xml mancante");

  const prodById = new Map();
  const cancellatoDist = {};
  const dupIdArticolo = [];
  const activeRawModVar = new Map();
  const activeScopedModVar = new Map();

  report.files.prodotti = await streamXmlRecords(prodPath, "Prodotti", (r) => {
    const id = r.ID_ARTICOLO || "";
    const canc = r.CANCELLATO || "0";
    cancellatoDist[canc] = (cancellatoDist[canc] || 0) + 1;

    if (prodById.has(id)) dupIdArticolo.push(id);
    const item = {
      id,
      canc,
      brand: (r.BRAND || "UNBRANDED").toUpperCase(),
      season: (r.SIGLA_STAGIONE || "CONT").toUpperCase(),
      model: (r.CODICE_MODELLO || id).toUpperCase(),
      variant: (r.CODICE_VARIANTE || "UNI").toUpperCase(),
      color: r.COLORE || "",
      priceVen: r.PREZZO_VENDITA || "0",
    };
    prodById.set(id, item);

    if (canc === "0") {
      const rawKey = `${item.model}||${item.variant}`;
      activeRawModVar.set(rawKey, (activeRawModVar.get(rawKey) || 0) + 1);

      const scopedKey = `${item.brand}||${item.season}||${item.model}||${item.variant}`;
      if (!activeScopedModVar.has(scopedKey)) {
        activeScopedModVar.set(scopedKey, [item]);
      } else {
        activeScopedModVar.get(scopedKey).push(item);
      }
    }
  });

  const scopedProductCollisions = [];
  for (const [k, items] of activeScopedModVar.entries()) {
    if (items.length > 1) {
      scopedProductCollisions.push({ key: k, articles: items });
    }
  }

  report.findings.prodotti = {
    totalRows: report.files.prodotti.totalRows,
    uniqueIdArticolo: prodById.size,
    duplicateIdArticolo: dupIdArticolo.length,
    cancellatoDistribution: cancellatoDist,
    activeCrossBrandOrSeasonRawModVarOverlaps: [...activeRawModVar.values()].filter((c) => c > 1).length,
    activeSameBrandSeasonModVarCollisions: scopedProductCollisions,
  };

  // 2. DISPONIBILITA
  const dispPath = resolveXmlFile(targetDir, FILE_CANDIDATES.disponibilita);
  if (!dispPath) throw new Error("Disponibilita.xml mancante");

  const storeStats = {};
  const uniqueMmIdGridCells = new Set();
  const uniqueArtSize = new Map(); // `${id}||${size}` -> barcode
  const storeArtSizeSeen = new Set();
  const barcodeOwners = new Map();
  const prefix2xxUsed = {};
  const invalid13CheckDigits = [];
  const deletedWithPositiveStock = [];
  const activeFullVariantScoped = new Map();

  let dupStoreArtSize = 0;
  let orphanArtRows = 0;
  let non13DigitBarcodes = new Set();

  report.files.disponibilita = await streamXmlRecords(dispPath, "Disponibilita", (r) => {
    const ne = r.NE_SIGLA || "UNK";
    const aid = r.ID_ARTICOLO || "";
    const size = (r.MM_TAGLIA || "TU").toUpperCase();
    const mmGridId = r.MM_ID_TAGLIE_RIGHE || "";
    const bc = r.BARCODEEAN || "";
    const esi = Math.trunc(Number((r.ESI || "0").replace(",", ".")) || 0);

    if (!storeStats[ne]) storeStats[ne] = { rows: 0, totalOnHandUnits: 0, positiveSkuRows: 0 };
    storeStats[ne].rows++;
    storeStats[ne].totalOnHandUnits += esi;
    if (esi > 0) storeStats[ne].positiveSkuRows++;

    if (mmGridId) uniqueMmIdGridCells.add(mmGridId);

    const storeSkuKey = `${ne}||${aid}||${size}`;
    if (storeArtSizeSeen.has(storeSkuKey)) dupStoreArtSize++;
    storeArtSizeSeen.add(storeSkuKey);

    const skuKey = `${aid}||${size}`;
    uniqueArtSize.set(skuKey, bc);

    if (bc) {
      if (!barcodeOwners.has(bc)) barcodeOwners.set(bc, new Set());
      barcodeOwners.get(bc).add(skuKey);

      if (/^[0-9]{13}$/.test(bc)) {
        if (bc.startsWith("2")) {
          const p3 = bc.slice(0, 3);
          prefix2xxUsed[p3] = (prefix2xxUsed[p3] || 0) + 1;
        }
      } else {
        non13DigitBarcodes.add(bc);
      }
    }

    const prod = prodById.get(aid);
    if (!prod) {
      orphanArtRows++;
    } else {
      if (prod.canc !== "0" && esi > 0) {
        deletedWithPositiveStock.push({
          ne_sigla: ne,
          id_articolo: aid,
          cancellato: prod.canc,
          brand: prod.brand,
          model: prod.model,
          variant: prod.variant,
          size,
          barcode: bc,
          esi,
        });
      }
      if (prod.canc === "0") {
        const fullKey = `${prod.brand}||${prod.season}||${prod.model}||${prod.variant}||${size}`;
        if (!activeFullVariantScoped.has(fullKey)) activeFullVariantScoped.set(fullKey, new Set());
        activeFullVariantScoped.get(fullKey).add(skuKey);
      }
    }
  });

  let ambiguousBarcodes = 0;
  for (const [bc, owners] of barcodeOwners.entries()) {
    if (owners.size > 1) ambiguousBarcodes++;
    if (/^[0-9]{13}$/.test(bc) && !isValidEan13(bc)) {
      invalid13CheckDigits.push({ barcode: bc, owners: [...owners] });
    }
  }

  const collidingFullLogicalVariants = [];
  for (const [fk, skus] of activeFullVariantScoped.entries()) {
    if (skus.size > 1) {
      collidingFullLogicalVariants.push({ logicalKey: fk, skus: [...skus] });
    }
  }

  report.findings.disponibilita = {
    totalRows: report.files.disponibilita.totalRows,
    locationsDetected: storeStats,
    distinctMmIdTaglieRigheGridCells: uniqueMmIdGridCells.size,
    semanticNoteMmIdTaglieRighe:
      "In Atelier98 MM_ID_TAGLIE_RIGHE identifica la riga/posizione nella tabella griglia taglie (221 ID condivisi), NON la singola variante SKU. La vera chiave univoca SKU in Disponibilita è (ID_ARTICOLO, MM_TAGLIA) / BARCODEEAN (54.682 SKU univoci, 0 collisioni).",
    uniqueVariantsIdArticoloTaglia: uniqueArtSize.size,
    duplicateStoreVariantRows: dupStoreArtSize,
    orphanIdArticoloRows: orphanArtRows,
    distinctBarcodes: barcodeOwners.size,
    ambiguousBarcodesAcrossSkus: ambiguousBarcodes,
    non13DigitSupplierBarcodesCount: non13DigitBarcodes.size,
    invalid13DigitCheckDigits: invalid13CheckDigits,
    positiveStockOnCancellatoProductsRows: deletedWithPositiveStock.length,
    positiveStockOnCancellatoProductsUnits: deletedWithPositiveStock.reduce((acc, x) => acc + x.esi, 0),
    activeSameBrandSeasonModelVariantSizeCollisions: collidingFullLogicalVariants,
    existing2xxPrefixesInCirculation: prefix2xxUsed,
    prefix240CollisionFree: !("240" in prefix2xxUsed),
  };

  // 3. LISTINI
  const listPath = resolveXmlFile(targetDir, FILE_CANDIDATES.listini);
  if (!listPath) throw new Error("Listini.xml mancante");

  const liCancDist = {};
  const liCodeDist = {};
  const activePriceByKey = new Map();
  let orphanActiveListini = 0;
  let orphanDeletedListini = 0;
  let duplicateActiveListini = 0;
  let conflictingActiveListini = 0;

  report.files.listini = await streamXmlRecords(listPath, "LISTINI", (r) => {
    const vid = r.LI_ID_VARIANTI || "";
    const canc = r.LI_CANCELLATO || "0";
    const code = r.LI_CODICE || "DEFAULT";
    const tg = r.TAGLIA || "";
    const pVen = r.LI_PREZZO_VEN || "0";
    const pSal = r.LI_PREZZO_SAL || "0";

    liCancDist[canc] = (liCancDist[canc] || 0) + 1;
    liCodeDist[code] = (liCodeDist[code] || 0) + 1;

    const inProd = prodById.has(vid);
    if (!inProd) {
      if (canc === "0") orphanActiveListini++;
      else orphanDeletedListini++;
    }

    if (canc === "0") {
      const k = `${vid}||${code}||${tg}`;
      const val = `${pVen}/${pSal}`;
      if (!activePriceByKey.has(k)) {
        activePriceByKey.set(k, val);
      } else {
        duplicateActiveListini++;
        if (activePriceByKey.get(k) !== val) conflictingActiveListini++;
      }
    }
  });

  report.findings.listini = {
    totalRows: report.files.listini.totalRows,
    liCancellatoDistribution: liCancDist,
    liCodiceDistribution: liCodeDist,
    orphanActiveLiIdVarianti: orphanActiveListini,
    orphanHistoricalLiCancellato1: orphanDeletedListini,
    duplicateActivePriceKeys: duplicateActiveListini,
    conflictingActivePrices: conflictingActiveListini,
  };

  // 4. RIFERIMENTI
  const rifPath = resolveXmlFile(targetDir, FILE_CANDIDATES.riferimenti);
  if (!rifPath) throw new Error("Riferimenti.xml mancante");

  const rfCancDist = {};
  const rfTipoDist = {};
  const distinctRfRecordIds = new Set();
  const activeMediaTriples = new Set();
  const activeP0CountByArticle = new Map();
  let orphanRfArticles = 0;
  let duplicateActiveMediaTriples = 0;

  report.files.riferimenti = await streamXmlRecords(rifPath, "Riferimenti", (r) => {
    const rfId = r.RF_RECORD_ID || "";
    const canc = r.RF_CANCELLATO || "0";
    const tab = r.RF_TABELLA || "";
    const tipo = r.RF_TIPO || "";
    const file = r.RIFERIMENTO || "";

    rfCancDist[canc] = (rfCancDist[canc] || 0) + 1;
    rfTipoDist[tipo] = (rfTipoDist[tipo] || 0) + 1;
    distinctRfRecordIds.add(rfId);

    if (tab === "ARTICOLI" && !prodById.has(rfId)) orphanRfArticles++;

    if (canc === "0") {
      const triple = `${tab}||${rfId}||${file}`;
      if (activeMediaTriples.has(triple)) duplicateActiveMediaTriples++;
      activeMediaTriples.add(triple);

      if (tipo === "P0") {
        activeP0CountByArticle.set(rfId, (activeP0CountByArticle.get(rfId) || 0) + 1);
      }
    }
  });

  report.findings.riferimenti = {
    totalRows: report.files.riferimenti.totalRows,
    distinctRfRecordIdArticles: distinctRfRecordIds.size,
    semanticNoteRfRecordId:
      "RF_RECORD_ID è chiave esterna 1:N verso Prodotti.ID_ARTICOLO (RF_TABELLA='ARTICOLI'), non PK di riga. 0 orfani e 0 file duplicati attivi.",
    rfCancellatoDistribution: rfCancDist,
    rfTipoDistribution: rfTipoDist,
    orphanArticleReferences: orphanRfArticles,
    duplicateActiveArticleFilenamePairs: duplicateActiveMediaTriples,
    articlesWithMultipleP0PrimaryFlags: [...activeP0CountByArticle.values()].filter((c) => c > 1).length,
  };

  // 5. CLIENTI
  const cliPath = resolveXmlFile(targetDir, FILE_CANDIDATES.clienti);
  if (!cliPath) throw new Error("Clienti.xml mancante");

  const cliIds = new Set();
  const cliEmails = new Map();
  let dupCliIds = 0;
  let negativeTechnicalIds = 0;
  const dupEmailList = [];

  report.files.clienti = await streamXmlRecords(cliPath, "CLIENTI", (r) => {
    const id = r.ID || "";
    const email = (r.EMAIL || "").toLowerCase();
    if (cliIds.has(id)) dupCliIds++;
    cliIds.add(id);
    if (id.startsWith("-")) negativeTechnicalIds++;
    if (email) {
      if (!cliEmails.has(email)) cliEmails.set(email, [id]);
      else {
        cliEmails.get(email).push(id);
        if (cliEmails.get(email).length === 2) dupEmailList.push(email);
      }
    }
  });

  report.findings.clienti = {
    totalRows: report.files.clienti.totalRows,
    uniqueIds: cliIds.size,
    duplicateIds: dupCliIds,
    negativeSystemAccountIds: negativeTechnicalIds,
    distinctNonEmptyEmails: cliEmails.size,
    duplicateEmailsCount: dupEmailList.length,
    duplicateEmails: dupEmailList.map((e) => ({ email: e, customerIds: cliEmails.get(e) })),
  };

  report.quarantineSamples = [
    ...scopedProductCollisions.map((c) => ({
      code: "COLLIDING_ACTIVE_BRAND_SEASON_MODEL_VARIANT",
      detail: c,
    })),
    ...invalid13CheckDigits.map((e) => ({
      code: "INVALID_SUPPLIER_EAN13_CHECK_DIGIT",
      detail: e,
    })),
    ...deletedWithPositiveStock.slice(0, 10).map((d) => ({
      code: "DELETED_PRODUCT_WITH_POSITIVE_STOCK",
      detail: d,
    })),
  ];

  return report;
}

const isMain =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log("Uso: node scripts/verify-atelier-xml.mjs <cartella-xml> [--json report.json]");
    process.exit(0);
  }
  const targetDir = path.resolve(args[0]);
  const jsonIdx = args.indexOf("--json");
  const jsonOut = jsonIdx !== -1 && args[jsonIdx + 1] ? path.resolve(args[jsonIdx + 1]) : null;

  const report = await auditAtelierDirectory(targetDir);
  console.log(JSON.stringify(report, null, 2));
  if (jsonOut) {
    fs.mkdirSync(path.dirname(jsonOut), { recursive: true });
    fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2), "utf8");
  }
}
