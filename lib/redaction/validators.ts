// Built-in validators referenced by name from redaction-patterns.json; the
// pattern file stays declarative (no code) as part of the trust model.

export type Validator = (value: string) => boolean;

// Luhn checksum over the digits of `value` (personnummer, bankgiro, plusgiro).
export function luhn(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  if (digits.length < 2) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

// Swedish personnummer: 10 or 12 digits, Luhn over the 10-digit form, plus
// date sanity to rule out unrelated date strings.
export function personnummer_check(value: string): boolean {
  const cleaned = value.replace(/\D/g, "");
  const ten = cleaned.length === 12 ? cleaned.slice(2) : cleaned;
  if (ten.length !== 10) return false;
  const month = Number.parseInt(ten.slice(2, 4), 10);
  const day = Number.parseInt(ten.slice(4, 6), 10);
  // Coordination numbers ("samordningsnummer") add 60 to the day field —
  // keep them in range too.
  if (month < 1 || month > 12) return false;
  if (day < 1 || (day > 31 && day < 61) || day > 91) return false;
  return luhn(ten);
}

// IBAN mod-97: move the first 4 chars to the end, letters → 10..35, mod 97 == 1.
export function mod97(value: string): boolean {
  const cleaned = value.replace(/\s+/g, "").toUpperCase();
  if (cleaned.length < 5) return false;
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const ch = rearranged.charCodeAt(i);
    let digit: number;
    if (ch >= 48 && ch <= 57) {
      digit = ch - 48;
    } else if (ch >= 65 && ch <= 90) {
      digit = ch - 55; // 'A' (65) -> 10, ..., 'Z' (90) -> 35
    } else {
      return false;
    }
    // Process two-digit numbers for letters, one-digit for digits — the
    // standard incremental mod-97 algorithm.
    remainder = (remainder * (digit >= 10 ? 100 : 10) + digit) % 97;
  }
  return remainder === 1;
}

// A piece of an identifier, path, or URL that reads as ordinary text:
// a number, an acronym, a lower/Capitalized/camelCase word, or a short
// hex fragment (commit prefixes, pod hashes).
export const WORD_PIECE = /^(?:\d+|[A-Z]+|(?:[A-Z]?[a-z]+)+|[0-9a-f]{1,10})$/;

// Shape check for values next to a credential-looking key: 8+ chars, no
// whitespace, 2+ character classes, and one piece that is not a plain word.
// `process.env.API_KEY` and `MyApp-Production` pass through; `Tr0ub4dor&3`
// and random tokens are masked.
export function credential_shape(value: string): boolean {
  if (value.length < 8 || /\s/.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(value)).length;
  if (classes < 2) return false;
  const pieces = value.split(/[^A-Za-z0-9]+/).filter((p) => p.length > 0);
  return pieces.some((p) => p.length > 3 && !WORD_PIECE.test(p));
}

export const VALIDATORS: Record<string, Validator> = {
  luhn,
  mod97,
  personnummer_check,
  credential_shape,
};
