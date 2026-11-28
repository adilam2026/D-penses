import { isTrivialPin, isValidPinLength, PIN_MAX_LENGTH } from '../pinRules';
import { CLOCK_TOLERANCE_MS, isUnlockWindowExpired, UNLOCK_WINDOW_MS } from '../unlockWindow';

describe('code personnel : 4 ou 6 chiffres', () => {
  it('longueurs acceptées : 4 et 6 ; refusées : 3, 5, 7, lettres', () => {
    for (const ok of ['4829', '0001', '482913']) expect(isValidPinLength(ok)).toBe(true);
    for (const ko of ['', '482', '48291', '4829134', 'abcd', '48 29']) expect(isValidPinLength(ko)).toBe(false);
    expect(PIN_MAX_LENGTH).toBe(6);
  });

  it('triviaux refusés pour les deux longueurs (identiques, suites ±1)', () => {
    for (const t of ['0000', '1111', '1234', '4321', '0123', '9876', '000000', '111111', '123456', '654321', '012345', '987654']) {
      expect(isTrivialPin(t)).toBe(true);
    }
    for (const ok of ['4829', '1122', '1212', '7391', '482913', '112233', '121212', '890123']) expect(isTrivialPin(ok)).toBe(false);
    expect(isTrivialPin('12345')).toBe(false);
  });
});

describe('fenêtre fixe de 60 minutes', () => {
  const at = { wall: 1_000_000, mono: 5_000 };
  const after = (ms: number, monoMs: number = ms) => ({ wall: at.wall + ms, mono: at.mono + monoMs });

  it('aucune saisie connue : code demandé', () => {
    expect(isUnlockWindowExpired(null, after(0))).toBe(true);
  });

  it('20 et 59 min : ouverte ; 60 et 61 min : expirée', () => {
    expect(isUnlockWindowExpired(at, after(20 * 60_000))).toBe(false);
    expect(isUnlockWindowExpired(at, after(59 * 60_000))).toBe(false);
    expect(isUnlockWindowExpired(at, after(UNLOCK_WINDOW_MS))).toBe(true);
    expect(isUnlockWindowExpired(at, after(61 * 60_000))).toBe(true);
  });

  it('heure reculée : expirée (écoulé négatif, ou temps monotone supérieur au temps réel)', () => {
    expect(isUnlockWindowExpired(at, after(-1))).toBe(true);
    expect(isUnlockWindowExpired(at, after(10 * 60_000, 10 * 60_000 + CLOCK_TOLERANCE_MS + 1))).toBe(true);
    // Petit écart de mesure toléré.
    expect(isUnlockWindowExpired(at, after(10 * 60_000, 10 * 60_000 + CLOCK_TOLERANCE_MS))).toBe(false);
  });

  it('horloge monotone indisponible : l’heure réelle seule décide', () => {
    expect(isUnlockWindowExpired({ wall: at.wall, mono: null }, { wall: at.wall + 59 * 60_000, mono: null })).toBe(false);
    expect(isUnlockWindowExpired({ wall: at.wall, mono: null }, { wall: at.wall + 60 * 60_000, mono: null })).toBe(true);
  });
});
