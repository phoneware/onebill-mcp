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

/** An issuer prefix (Visa, Mastercard, Amex, Discover, Diners, JCB) and a valid Luhn check digit. */
function cardNumber(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^(?:[3-6]|2[2-7])/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0;
}

/** True when a run of digits in the text passes as a payment card number. */
export function holdsCardNumber(text: string): boolean {
  return [...text.matchAll(/\d(?:[\s-]*\d){12,}/g)].some((run) => cardNumber(run[0].replace(/\D/g, '')));
}

// Free text has no schema. Withhold markup, credentials that carry a value, labelled financial
// numbers, card numbers and token-shaped runs. Dates, invoice and order numbers, IDs and phone
// numbers are ordinary billing data and must survive: later calls are made with them.
function safeText(text: string): boolean {
  if (/<\/?[A-Za-z!?]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return false;
  if (/\bbearer\s+\S{8,}|\bbasic\s+(?=[A-Za-z0-9+/]*(?:\d|[a-z][A-Z]|=))[A-Za-z0-9+/]{8,}/i.test(text)) return false;
  if (/(?:password|passwd|passphrase|credential|authorization|cookie|token|api[\s_-]*key|secret)s?\s*(?:[:=]|\bis\b)\s*\S/i.test(text)) return false;
  // Quoted or password-shaped values with no delimiter ("password hunter2"); not "Password Reset Fee".
  if (/(?:password|passwd|passphrase|secret)\s+(?:of\s+)?(?:['"]\S|(?=\S*[\d!@#$%^*])\S{4,})/i.test(text)) return false;
  if (/(?:(?:card|routing)[\s_-]*(?:number|no)|bank[\s_-]*(?:account|number|routing)(?:[\s_-]*(?:number|no))?|account[\s_-]*(?:number|no)|cvv2?|cvc2?)\b\W{0,3}(?:is\s+)?\d{3,}|\biban\b\W{0,3}[A-Z]{2}\d{2}/i.test(text)) return false;
  if (holdsCardNumber(text)) return false;
  // Long opaque strings commonly carry API keys or JWTs. A product code such as
  // "SUB1621-Simple/Basic/Adv" is just as long but is built from words and short numbers.
  for (const [run] of text.matchAll(/[A-Za-z0-9_+/=.\-]{24,}/g)) {
    if (run.split(/[_+/=.\-]/).some((part) => part.length >= 12 && /[A-Za-z]/.test(part) && /\d/.test(part))) return false;
  }
  return true;
}

/** Notes and messages are where someone types a bank number with no label. */
const NOTE_KEY = /(?:memo|note|comment|remark|message|narration)s?$/;

/** A bare run of eight or more digits, once dates are set aside. Invoice and order numbers carry a prefix. */
function holdsBareNumber(text: string): boolean {
  return /(?<![\w-])\d(?:[ -]?\d){7,}(?![\w-])/.test(text.replace(/\d{4}-\d{2}-\d{2}/g, ''));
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
  function redact(field: unknown, payInfo = false, paymentContext = false, note = false): unknown {
    if (Array.isArray(field)) return field.map((item) => redact(item, payInfo, paymentContext, note));
    if (typeof field === 'string') {
      if (/^\s*[\[{\"]/.test(field)) {
        try {
          return JSON.stringify(redact(JSON.parse(field) as unknown, payInfo, paymentContext));
        } catch {
          return REDACTED;
        }
      }
      return payInfo || !safeText(field) || (note && holdsBareNumber(field)) ? REDACTED : field;
    }
    if (typeof field === 'number' && cardNumber(String(Math.abs(field)))) return REDACTED;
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
        result[key] = redact(item, normalized === 'payinfo', paymentContext || ['card', 'creditcard', 'debitcard', 'bank', 'bankaccount'].includes(normalized), NOTE_KEY.test(normalized));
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
