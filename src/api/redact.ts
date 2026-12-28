export const REDACTED = '[REDACTED]';

const SENSITIVE_KEYS = [
  'cardnumber', 'creditcardnumber', 'debitcardnumber', 'cvv', 'cvv2', 'cvc', 'cvc2',
  'bankaccountnumber', 'routingnumber', 'bankroutingnumber', 'accesstoken',
  'refreshtoken', 'clientsecret', 'secretkey', 'customerprofilerefkey', 'userdetail',
];
const FORBIDDEN_WRITE_KEYS = [
  'cardnumber', 'creditcardnumber', 'debitcardnumber', 'cvv', 'cvv2', 'cvc', 'cvc2',
  'bankaccountnumber', 'routingnumber', 'bankroutingnumber',
];
const PAY_INFO_ALLOWED = ['id', 'paymentprofileid', 'type', 'paymenttype', 'isdefault', 'status'];

function normalize(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function sensitive(key: string): boolean {
  const name = normalize(key);
  return name.includes('password') || SENSITIVE_KEYS.includes(name);
}

/** Redact recursively without mutating the original. Never log the original body. */
export function redactSensitive(value: unknown): unknown {
  function redact(field: unknown, payInfo = false): unknown {
    if (Array.isArray(field)) return field.map((item) => redact(item, payInfo));
    if (typeof field === 'string' && /^[\s]*[{\[]/.test(field)) {
      try {
        return JSON.stringify(redact(JSON.parse(field) as unknown, payInfo));
      } catch {
        // A malformed structured string may still contain credentials.
        return REDACTED;
      }
    }
    if (field === null || typeof field !== 'object') return payInfo && field !== null ? REDACTED : field;
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const withheld: string[] = [];
    for (const [key, item] of Object.entries(field)) {
      const normalized = normalize(key);
      if (payInfo && !PAY_INFO_ALLOWED.includes(normalized)) {
        withheld.push(key);
      } else if (sensitive(key)) {
        result[key] = REDACTED;
      } else {
        result[key] = redact(item, normalized === 'payinfo');
      }
    }
    if (payInfo && withheld.length) result.withheld_fields = withheld;
    return result;
  }
  return redact(value);
}

/** Reject prohibited payment credentials and placeholders anywhere in a write. */
export function validateWriteInput(value: unknown): void {
  function visit(field: unknown): void {
    if (typeof field === 'string') {
      if (field.includes(REDACTED)) {
        throw new Error('Redacted placeholders cannot be sent as write input');
      }
      if (/^[\s]*[{\[]/.test(field)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(field) as unknown;
        } catch {
          throw new Error('Structured write input must be valid JSON');
        }
        visit(parsed);
      }
      return;
    }
    if (Array.isArray(field)) {
      for (const item of field) visit(item);
    } else if (field !== null && typeof field === 'object') {
      for (const [key, item] of Object.entries(field)) {
        if (FORBIDDEN_WRITE_KEYS.includes(normalize(key))) {
          throw new Error('Card and bank-number fields cannot be submitted through this tool');
        }
        visit(item);
      }
    }
  }
  visit(value);
}
