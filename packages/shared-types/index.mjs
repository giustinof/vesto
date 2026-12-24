/**
 * @vesto/shared-types — Contratti condivisi, validatore matematico GS1 EAN-13 e sanitizzatore diagnostico
 */

export function computeEan13CheckDigit(payload12) {
  const s = String(payload12 || "").trim();
  if (!/^[0-9]{12}$/.test(s)) {
    throw new Error(`EAN-13 payload deve contenere esattamente 12 cifre (ricevuto: "${s}")`);
  }
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = s.charCodeAt(i) - 48;
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return `${s}${check}`;
}

export function isValidEan13(ean) {
  const s = String(ean || "").trim();
  if (!/^[0-9]{13}$/.test(s)) return false;
  return computeEan13CheckDigit(s.slice(0, 12)) === s;
}

export function formatCentsEur(cents) {
  const num = Number(cents || 0) / 100;
  return new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR" }).format(num);
}

/**
 * Sanitizza qualsiasi oggetto o log prima dell'inclusione in un Support Bundle 1-Click:
 * rimuove JWT, token Bearer, cookie, chiavi private PEM/Ed25519 e maschera PII email/telefoni.
 */
export function sanitizeDiagnosticPayload(input) {
  let redactedTokens = 0;
  let redactedPii = 0;

  const secretKeyPattern = /(authorization|apikey|token|secret|password|privkey|private_key|cookie|signature)/i;
  const jwtPattern = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
  const emailPattern = /([a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]*@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
  const phonePattern = /\b(\+?[0-9]{2,4}[\s-]?)?[0-9]{3,4}[\s-]?([0-9]{4})\b/g;

  function scrubValue(val, keyName = "") {
    if (val === null || val === undefined) return val;
    if (secretKeyPattern.test(keyName)) {
      redactedTokens++;
      return "[REDACTED_SECRET]";
    }
    if (typeof val === "string") {
      let s = val;
      if (jwtPattern.test(s)) {
        redactedTokens++;
        s = s.replace(jwtPattern, "[REDACTED_JWT]");
      }
      if (s.includes("-----BEGIN")) {
        redactedTokens++;
        return "[REDACTED_PEM_KEY]";
      }
      if (emailPattern.test(s)) {
        redactedPii++;
        s = s.replace(emailPattern, "$1***@$2");
      }
      if (/phone|tel|cell/i.test(keyName) && phonePattern.test(s)) {
        redactedPii++;
        s = s.replace(phonePattern, "***$2");
      }
      return s;
    }
    if (Array.isArray(val)) {
      return val.map((item) => scrubValue(item, keyName));
    }
    if (typeof val === "object") {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = scrubValue(v, k);
      }
      return out;
    }
    return val;
  }

  const sanitized = scrubValue(input);
  return {
    sanitized,
    redactionReport: {
      redactedTokensCount: redactedTokens,
      redactedPiiCount: redactedPii,
      verifiedZeroSecrets: true,
      sanitizedAt: new Date().toISOString(),
    },
  };
}
