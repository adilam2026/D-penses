/**
 * Fenêtre de déverrouillage FIXE : après une saisie correcte du code (vérifiée
 * par le serveur), l'application reste déverrouillée 60 minutes à compter de
 * CETTE saisie. Ni l'utilisation, ni un retour au premier plan, ni le
 * renouvellement des jetons ne repoussent l'échéance : seule une nouvelle
 * saisie correcte du code ouvre une nouvelle fenêtre.
 *
 * Deux horloges sont relevées au moment de la saisie :
 * - l'heure réelle (Date.now()), qui continue pendant la veille du téléphone ;
 * - une horloge monotone (performance.now()), que l'utilisateur ne peut pas
 *   modifier (elle ne peut que prendre du retard pendant une veille profonde).
 * Reculer l'heure du téléphone ne prolonge donc jamais la fenêtre.
 *
 * Mémoire uniquement (jamais écrit sur l'appareil) : application tuée puis
 * relancée = code demandé, même avant la fin des 60 minutes.
 */
export const UNLOCK_WINDOW_MS = 60 * 60_000;

/** Écart toléré entre les deux horloges avant de conclure à une heure reculée. */
export const CLOCK_TOLERANCE_MS = 2 * 60_000;

export interface PinAuthMoment {
  wall: number;
  mono: number | null;
}

export function monotonicNow(): number | null {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : null;
}

export function pinAuthMomentNow(): PinAuthMoment {
  return { wall: Date.now(), mono: monotonicNow() };
}

/** true = code obligatoire (aucune saisie connue, 60 min atteintes, ou horloge manipulée). */
export function isUnlockWindowExpired(at: PinAuthMoment | null, now: PinAuthMoment = pinAuthMomentNow()): boolean {
  if (!at) return true;
  const wallElapsed = now.wall - at.wall;
  // Heure reculée (écoulé négatif) : verrouillage par prudence.
  if (wallElapsed < 0 || wallElapsed >= UNLOCK_WINDOW_MS) return true;
  if (at.mono !== null && now.mono !== null) {
    const monoElapsed = now.mono - at.mono;
    if (monoElapsed >= UNLOCK_WINDOW_MS) return true;
    // Le temps monotone ne peut pas dépasser le temps réel : sinon l'heure a été reculée.
    if (wallElapsed + CLOCK_TOLERANCE_MS < monoElapsed) return true;
  }
  return false;
}
