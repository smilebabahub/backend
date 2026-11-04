// lib/phone.js
//
// One way to read a phone number, used everywhere a number comes in.
//
// People type numbers every way: "024 123 4567", "0241234567",
// "+233 24-123-4567", "233241234567", "(024) 123 4567", "00233…".
// Stored as typed, the same person looked like several people: phone
// lookups missed, SMS failed, and duplicate-number checks didn't work.
//
// normalizePhone() turns all of those into one E.164 string
// ("+233241234567") or returns null if it isn't a usable number.

const COUNTRY = {
  Ghana: { cc: "233", nsn: 9, first: /^[235]/ }, // 9 digits after 233; mobile 2x/5x, landline 3x
  Nigeria: { cc: "234", nsn: 10, first: /^[7-9]|^[1-6]/ }, // 10 digits after 234
};

/** Strip everything a person might type around the digits. Keeps a leading +. */
export function stripPhone(input) {
  if (input === null || input === undefined) return "";
  let s = String(input).trim();
  // Unicode spaces, dashes, dots, brackets, slashes
  s = s.replace(/[\s  -​\-–—.()/\\]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  const plus = s.startsWith("+");
  s = s.replace(/\D/g, "");
  return plus ? `+${s}` : s;
}

/**
 * @param {string} input   what the person typed
 * @param {"Ghana"|"Nigeria"} [country] used for numbers with no country code
 * @returns {string|null}  E.164, e.g. "+233241234567"
 */
export function normalizePhone(input, country = "Ghana") {
  const s = stripPhone(input);
  if (!s) return null;

  // International form
  if (s.startsWith("+")) {
    const digits = s.slice(1);
    for (const c of Object.values(COUNTRY)) {
      if (digits.startsWith(c.cc)) {
        let rest = digits.slice(c.cc.length);
        if (rest.startsWith("0")) rest = rest.slice(1); // "+233 024…" — a common mistake
        return rest.length === c.nsn && c.first.test(rest) ? `+${c.cc}${rest}` : null;
      }
    }
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null; // other countries
  }

  // Country code without "+"
  for (const c of Object.values(COUNTRY)) {
    if (s.startsWith(c.cc) && s.length >= c.cc.length + c.nsn) {
      let rest = s.slice(c.cc.length);
      if (rest.startsWith("0")) rest = rest.slice(1);
      if (rest.length === c.nsn && c.first.test(rest)) return `+${c.cc}${rest}`;
    }
  }

  // National form: try the stated country first, then the other one
  const order = country === "Nigeria" ? ["Nigeria", "Ghana"] : ["Ghana", "Nigeria"];
  for (const name of order) {
    const c = COUNTRY[name];
    let rest = s.startsWith("0") ? s.slice(1) : s;
    if (rest.length === c.nsn && c.first.test(rest)) return `+${c.cc}${rest}`;
  }
  return null;
}

/** True if this looks like a real number. */
export const isValidPhone = (input, country) => normalizePhone(input, country) !== null;

/** "+233241234567" → "0241234567" (what Ghanaian/Nigerian MoMo forms expect). */
export function toLocal(e164) {
  const s = stripPhone(e164);
  for (const c of Object.values(COUNTRY)) {
    if (s.startsWith(`+${c.cc}`)) return `0${s.slice(c.cc.length + 1)}`;
  }
  return s.replace(/^\+/, "");
}

/** "+233241234567" → "233241234567" (wa.me links, Flutterwave). */
export const toDigits = (e164) => stripPhone(e164).replace(/^\+/, "");

/** Last 4 only, for receipts and logs. */
export function maskPhone(input) {
  const d = stripPhone(input).replace(/\D/g, "");
  return d.length > 4 ? `••••${d.slice(-4)}` : undefined;
}

/**
 * Every way an existing number might have been stored before we
 * normalised — for lookups that must still find old records.
 */
export function phoneVariants(input, country) {
  const e164 = normalizePhone(input, country);
  const raw = String(input ?? "").trim();
  const out = new Set([raw, stripPhone(raw)].filter(Boolean));
  if (e164) {
    out.add(e164);
    out.add(toDigits(e164));
    out.add(toLocal(e164));
  }
  return [...out];
}
