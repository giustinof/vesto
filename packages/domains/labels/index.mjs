/**
 * @vesto/domain-labels — Compilatore Etichette Personalizzabili (ZPL II nativo & PDF 1.4 Vettoriale)
 *
 * Supporta forme personalizzate (rectangle, butterfly_hangtag, fold_over), DPI (203/300/600),
 * layout dinamici e genera sia codice ZPL II pronto per stampanti Zebra raw TCP/USB,
 * sia un documento PDF 1.4 vettoriale valido scaricabile e stampabile da qualsiasi browser/OS.
 */

import { formatCentsEur } from "../../shared-types/index.mjs";

const EAN_L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const EAN_G = ["0100111", "0110011", "0011011", "0100001", "0011101", "0111001", "0000101", "0010001", "0001001", "0010111"];
const EAN_R = ["1110010", "1100110", "1101100", "1000010", "1011100", "1001110", "1010000", "1000100", "1001000", "1110100"];
const EAN_PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

export function encodeEan13BitPattern(ean13) {
  const s = String(ean13 || "").trim();
  if (!/^[0-9]{13}$/.test(s)) throw new Error(`EAN-13 non valido per rendering barcode: ${s}`);
  const first = Number(s[0]);
  const parity = EAN_PARITY[first];
  let bits = "101"; // Start guard
  for (let i = 1; i <= 6; i++) {
    const d = Number(s[i]);
    bits += parity[i - 1] === "L" ? EAN_L[d] : EAN_G[d];
  }
  bits += "01010"; // Center guard
  for (let i = 7; i <= 12; i++) {
    bits += EAN_R[Number(s[i])];
  }
  bits += "101"; // End guard
  return bits; // 95 moduli esatti GS1
}

export function renderZplLabel(template, item) {
  const dpi = Number(template.printer_dpi || 203);
  const dpmm = Math.round(dpi / 25.4);
  const widthDots = Math.round(Number(template.width_mm || 50) * dpmm);
  const heightDots = Math.round(Number(template.height_mm || 30) * dpmm);
  const schema = template.layout_schema_json || {};
  const showPrice = schema.show_price !== false;
  const priceText = formatCentsEur(item.retail_price_cents || 0);
  const pad = Math.round(2.5 * dpmm);

  const lines = [
    "^XA",
    "^CI28", // UTF-8
    `^PW${widthDots}`,
    `^LL${heightDots}`,
    `^LH0,0`,
    // Intestazione Brand + Stagione
    `^FO${pad},${pad}^A0N,${Math.round(2.8 * dpmm)},${Math.round(2.8 * dpmm)}^FD${escapeZpl(item.brand_name)} (${escapeZpl(item.season_code)})^FS`,
    // Modello + Variante + Colore
    `^FO${pad},${Math.round(6.2 * dpmm)}^A0N,${Math.round(2.4 * dpmm)},${Math.round(2.4 * dpmm)}^FDMOD: ${escapeZpl(item.model_code)}  VAR: ${escapeZpl(item.variant_code)} ${escapeZpl(item.color_label || "")}^FS`,
    // Riquadro Taglia ad alto contrasto
    `^FO${widthDots - Math.round(13 * dpmm)},${pad}^GB${Math.round(10.5 * dpmm)},${Math.round(7.5 * dpmm)},2^FS`,
    `^FO${widthDots - Math.round(11.8 * dpmm)},${Math.round(4.0 * dpmm)}^A0N,${Math.round(3.6 * dpmm)},${Math.round(3.6 * dpmm)}^FD${escapeZpl(item.size_code)}^FS`,
    // Barcode EAN-13 nativo ZPL (^BEN)
    `^BY2,2,${Math.round(8.5 * dpmm)}`,
    `^FO${pad + Math.round(1.5 * dpmm)},${Math.round(11.2 * dpmm)}^BEN,${Math.round(8.5 * dpmm)},Y,N^FD${item.internal_ean13}^FS`,
  ];

  if (showPrice) {
    lines.push(
      `^FO${pad},${heightDots - Math.round(4.5 * dpmm)}^A0N,${Math.round(3.2 * dpmm)},${Math.round(3.2 * dpmm)}^FD${escapeZpl(priceText)}^FS`
    );
  }

  if (template.shape === "butterfly_hangtag") {
    lines.push(`^FO${Math.round(widthDots / 2)},0^GB1,${heightDots},1^FS`);
  }

  lines.push("^XZ");
  return lines.join("\n");
}

function escapeZpl(s) {
  return String(s || "").replace(/[\^~]/g, " ").trim();
}

function escapePdfText(s) {
  return String(s || "")
    .replace(/€/g, "EUR ")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

/**
 * Genera un vero file binario PDF 1.4 vettoriale con le barre EAN-13 disegnate modulo per modulo.
 */
export function renderPdfLabelBuffer(template, item) {
  const ptPerMm = 72 / 25.4;
  const wPt = Number((Number(template.width_mm || 50) * ptPerMm).toFixed(2));
  const hPt = Number((Number(template.height_mm || 30) * ptPerMm).toFixed(2));
  const schema = template.layout_schema_json || {};
  const showPrice = schema.show_price !== false;
  const bits = encodeEan13BitPattern(item.internal_ean13);

  const cmds = [];
  // Bordo cartellino #10183F (RGB 0.063 0.094 0.247)
  cmds.push("0.063 0.094 0.247 RG 1 w");
  cmds.push(`2 2 ${wPt - 4} ${hPt - 4} re S`);

  // Box taglia pieno #10183F
  const tagBoxW = 30;
  const tagBoxH = 18;
  cmds.push("0.063 0.094 0.247 rg");
  cmds.push(`${(wPt - tagBoxW - 6).toFixed(2)} ${(hPt - tagBoxH - 6).toFixed(2)} ${tagBoxW} ${tagBoxH} re f`);

  // Testi principali
  cmds.push("0.063 0.094 0.247 rg");
  cmds.push(`BT /F1 8 Tf 7 ${(hPt - 13).toFixed(2)} Td (${escapePdfText(item.brand_name)} [${escapePdfText(item.season_code)}]) Tj ET`);
  cmds.push(`BT /F1 6.5 Tf 7 ${(hPt - 22).toFixed(2)} Td (${escapePdfText(item.model_code)} - ${escapePdfText(item.variant_code)} ${escapePdfText(item.color_label || "")}) Tj ET`);

  // Testo taglia bianco su #10183F
  cmds.push("1 1 1 rg");
  cmds.push(`BT /F1 9 Tf ${(wPt - tagBoxW + 2).toFixed(2)} ${(hPt - 18).toFixed(2)} Td (${escapePdfText(item.size_code)}) Tj ET`);

  // Barre vettoriali EAN-13 (95 moduli)
  cmds.push("0 0 0 rg");
  const moduleWidth = Math.min(1.05, (wPt - 20) / 95);
  const startX = 10;
  const barBottom = showPrice ? 18 : 12;
  const barHeight = Math.max(18, hPt - 50);

  for (let i = 0; i < bits.length; i++) {
    if (bits[i] === "1") {
      const isGuard = i < 3 || (i >= 45 && i < 50) || i >= 92;
      const y = isGuard ? barBottom - 3 : barBottom;
      const h = isGuard ? barHeight + 3 : barHeight;
      cmds.push(`${(startX + i * moduleWidth).toFixed(2)} ${y.toFixed(2)} ${moduleWidth.toFixed(2)} ${h.toFixed(2)} re f`);
    }
  }

  cmds.push(`BT /F1 6.5 Tf ${startX.toFixed(2)} ${(barBottom - 7).toFixed(2)} Td (${escapePdfText(item.internal_ean13)}) Tj ET`);

  if (showPrice) {
    const eur = (Number(item.retail_price_cents || 0) / 100).toFixed(2);
    cmds.push(`BT /F1 8.5 Tf ${(wPt - 48).toFixed(2)} 5 Td (EUR ${eur}) Tj ET`);
  }

  const streamBody = cmds.join("\n");
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj`,
    "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj",
    `5 0 obj << /Length ${Buffer.byteLength(streamBody, "utf8")} >>\nstream\n${streamBody}\nendstream\nendobj`,
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += `${obj}\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}
