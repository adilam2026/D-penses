/**
 * Code personnel : 4 OU 6 chiffres (5 refusé), refusé s'il est manifestement
 * trivial. Volontairement court : chiffres tous identiques et suites
 * croissantes/décroissantes de pas 1 (1111, 1234, 4321, 0123, 9876 ;
 * 111111, 123456, 654321, 012345, 987654…) — pas davantage, pour qu'un code
 * personnel reste simple à choisir.
 */
export const PIN_PATTERN = /^(?:\d{4}|\d{6})$/;

export const PIN_FORMAT_MESSAGE = 'Le code doit contenir 4 ou 6 chiffres';

export function isTrivialPin(pin: string): boolean {
  if (!PIN_PATTERN.test(pin)) return false;
  const digits = [...pin].map(Number);
  const steps = digits.slice(1).map((d, i) => d - digits[i]);
  return steps.every((s) => s === 0) || steps.every((s) => s === 1) || steps.every((s) => s === -1);
}
