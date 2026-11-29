/** Refonte maquette V6B — formatage monétaire/date partagé par les nouveaux écrans. */
export function formatDh(n: number): string {
  // Signe moins explicite pour un solde négatif (ex. enveloppe dépensée
  // au-delà de sa provision : « -100 DH »), jamais « -0 DH » pour un montant
  // arrondi à zéro.
  const rounded = Math.round(n);
  const abs = Math.abs(rounded).toLocaleString('fr-FR');
  return rounded < 0 ? `-${abs} DH` : `${abs} DH`;
}

export function formatShortDate(iso: string): string {
  return new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' });
}

export function formatFullDate(iso: string): string {
  return new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
}

/** "2026-10" → "Octobre 2026" (calendrier mensuel des plans financiers, Planning). */
export function formatMonthLabel(monthKey: string): string {
  const [year, month] = monthKey.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, 1));
  const label = d.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** "2026-10" → "Oct. 26" (en-têtes de colonne Planning multi-mois — largeur très contrainte). */
export function formatMonthShort(monthKey: string): string {
  const [year, month] = monthKey.split('-').map(Number);
  const d = new Date(Date.UTC(year, month - 1, 1));
  const label = d.toLocaleDateString('fr-FR', { month: 'short', year: '2-digit', timeZone: 'UTC' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}
