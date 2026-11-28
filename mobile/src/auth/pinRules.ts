/** Mêmes règles que le serveur (backend/src/auth/pin.util.ts) — retour immédiat, le serveur reste juge. */

/** Code personnel : 4 OU 6 chiffres (5 refusé) — la saisie s'arrête à 6. */
export const PIN_MAX_LENGTH = 6;

export const TRIVIAL_PIN_MESSAGE = 'Ce code est trop simple — évitez les chiffres identiques ou qui se suivent';

export function isValidPinLength(pin: string): boolean {
  return /^(?:\d{4}|\d{6})$/.test(pin);
}

export function isTrivialPin(pin: string): boolean {
  if (!isValidPinLength(pin)) return false;
  const digits = [...pin].map(Number);
  const steps = digits.slice(1).map((d, i) => d - digits[i]);
  return steps.every((s) => s === 0) || steps.every((s) => s === 1) || steps.every((s) => s === -1);
}
