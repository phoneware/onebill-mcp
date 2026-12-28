export const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = [
  'cardnumber', 'creditcardnumber', 'debitcardnumber', 'cardno', 'pan', 'cvv', 'cvv2', 'cvc', 'cvc2',
  'bankaccountnumber', 'bankaccountno', 'banknumber', 'routingnumber', 'bankroutingnumber', 'iban', 'swiftcode',
  'cardholder', 'cardholdername', 'cardexpiry', 'cardexpiration', 'expirationdate',
  'accesstoken', 'refreshtoken', 'idtoken', 'token', 'authorization', 'proxyauthorization', 'cookie', 'setcookie',
  'apikey', 'clientsecret', 'secret', 'secretkey', 'customerprofilerefkey', 'userdetail',
];
const FORBIDDEN_WRITE_KEYS = [
  'cardnumber', 'creditcardnumber', 'debitcardnumber', 'cardno', 'pan', 'cvv', 'cvv2', 'cvc', 'cvc2',
  'bankaccountnumber', 'bankaccountno', 'banknumber', 'routingnumber', 'bankroutingnumber', 'iban',
];
const PAY_INFO_ALLOWED = ['id', 'paymentprofileid', 'type', 'paymenttype', 'isdefault', 'status'];

function normalize(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sensitive(key: string): boolean {
  const name = normalize(key);
  return name.includes('password') || name.endsWith('token') || SENSITIVE_KEYS.includes(name);
}

// Free text has no schema. Withhold markup, credential labels, long numeric
// identifiers and token-shaped runs rather than trying to repair an unknown format.
function safeText(text: string): boolean {
  if (/[<>\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return false;
  if (/(?:bearer|basic\s+|password|passwd|passphrase|credential|authorization|cookie|token|api[\s_-]*key|secret|card[\s_-]*(?:number|no)|cvv|cvc|bank[\s_-]*(?:account|number|routing)|account[\s_-]*(?:number|no)|routing[\s_-]*(?:number|no)|iban)/i.test(text)) return false;
  if (/(?:\d[\s-]*){8,}/.test(text)) return false;
  // Long mixed opaque strings commonly carry API keys, JWTs or account data.
  if (/\b(?=[A-Za-z0-9_+/=.\-]{24,}\b)(?=[A-Za-z0-9_+/=.\-]*[A-Za-z])(?=[A-Za-z0-9_+/=.\-]*\d)[A-Za-z0-9_+/=.\-]+\b/.test(text)) return false;
  return true;
}

/** Validate text destined for a preview or audit record, without silently changing its meaning. */
export function validateFreeTextReason(reason: string): string {
  const trimmed = reason.trim();
  if (trimmed.length < 10 || trimmed.length > 500 || !safeText(trimmed)) {
    throw new Error('A reason of 10 to 500 characters without credentials or financial identifiers is required.');
  }
  return trimmed;
}

/** Redact recursively without mutating the original. Never log the original body. */
export function redactSensitive(value: unknown): unknown {
  function redact(field: unknown, payInfo = false, paymentContext = false): unknown {
    if (Array.isArray(field)) return field.map((item) => redact(item, payInfo, paymentContext));
    if (typeof field === 'string') {
      if (/^\s*[\[{\"]/.test(field)) {
        try {
          return JSON.stringify(redact(JSON.parse(field) as unknown, payInfo, paymentContext));
        } catch {
          return REDACTED;
        }
      }
      return payInfo || !safeText(field) ? REDACTED : field;
    }
    if (typeof field === 'number' && Math.abs(field) >= 10_000_000) return REDACTED;
    if (field === null || typeof field !== 'object') return payInfo && field !== null ? REDACTED : field;
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const withheld: string[] = [];
    for (const [key, item] of Object.entries(field)) {
      const normalized = normalize(key);
      if (payInfo && !PAY_INFO_ALLOWED.includes(normalized)) {
        withheld.push(key);
      } else if (sensitive(key) || (paymentContext && ['number', 'account', 'accountnumber', 'routing'].includes(normalized))) {
        result[key] = REDACTED;
      } else if (!paymentContext && normalized === 'accountnumber' &&
                 typeof item === 'string' && /^[A-Za-z0-9-]+$/.test(item)) {
        // A customer account identifier is not a bank account number.
        result[key] = item;
      } else {
        result[key] = redact(item, normalized === 'payinfo', paymentContext || ['card', 'creditcard', 'debitcard', 'bank', 'bankaccount'].includes(normalized));
      }
    }
    if (payInfo && withheld.length) result.withheld_fields = withheld;
    return result;
  }
  return redact(value);
}

/** Reject prohibited payment credentials and placeholders anywhere in a write. */
export function validateWriteInput(value: unknown): void {
  function visit(field: unknown, passwordField = false, paymentContext = false): void {
    if (typeof field === 'string') {
      if (field.includes(REDACTED)) {
        throw new Error('Redacted placeholders cannot be sent as write input');
      }
      if (passwordField) return;
      if (/^\s*[\[{\"]/.test(field)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(field) as unknown;
        } catch {
          throw new Error('Structured write input must be valid JSON');
        }
        visit(parsed, false, paymentContext);
      }
      return;
    }
    if (Array.isArray(field)) {
      for (const item of field) visit(item, false, paymentContext);
    } else if (field !== null && typeof field === 'object') {
      for (const [key, item] of Object.entries(field)) {
        const name = normalize(key);
        const container = ['card', 'creditcard', 'debitcard', 'bank', 'bankaccount'].includes(name);
        const encodedContainer = typeof item === 'string' && /^\s*[\[{"]/.test(item);
        if (FORBIDDEN_WRITE_KEYS.includes(name) || (paymentContext && ['number', 'account', 'accountnumber', 'routing'].includes(name)) ||
            (container && item !== null && typeof item !== 'object' && !encodedContainer)) {
          throw new Error('Card and bank-number fields cannot be submitted through this tool');
        }
        if (container && encodedContainer) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(item as string) as unknown;
          } catch {
            throw new Error('Structured write input must be valid JSON');
          }
          if (parsed === null || typeof parsed !== 'object') {
            throw new Error('Card and bank-number fields cannot be submitted through this tool');
          }
          visit(parsed, false, true);
        } else {
          visit(item, name.includes('password'), paymentContext || container);
        }
      }
    }
  }
  visit(value);
}
