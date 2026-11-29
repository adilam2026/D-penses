import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors, fontFamily, radius, spacing } from './theme';

/** Montant réellement négatif (arrondi au dirham affiché) — jamais « -0 ». */
export function isNegativeAmount(n: number | null | undefined): boolean {
  return typeof n === 'number' && Math.round(n) < 0;
}

/**
 * Pastille « En négatif » d'une enveloppe dépensée au-delà de sa provision
 * (autorisé tant que le solde du compte reste positif). Fond clair + texte
 * danger : lisible aussi bien sur une carte claire que sur une carte en dégradé.
 */
export function NegativeBadge({ testID }: { testID?: string }) {
  return (
    <View style={styles.badge} testID={testID} accessibilityLabel="Enveloppe en négatif">
      <Text style={styles.text}>En négatif</Text>
    </View>
  );
}

export const negativeAmountStyle = { color: colors.danger };

const styles = StyleSheet.create({
  badge: {
    alignSelf: 'center',
    backgroundColor: colors.dangerLight,
    borderRadius: radius.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    marginTop: spacing.xs,
  },
  text: { fontSize: 11, fontFamily: fontFamily.sansBold, color: colors.danger },
});
