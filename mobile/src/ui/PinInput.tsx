import React, { forwardRef, useState } from 'react';
import { StyleSheet, Text, TextInput } from 'react-native';
import { colors, fontFamily, radius, spacing } from './theme';

/** Garde uniquement les chiffres (collage, clavier externe…), dans la limite de maxLength. */
export function digitsOnly(text: string, maxLength: number): string {
  return text.replace(/\D/g, '').slice(0, maxLength);
}

/**
 * Saisie d'un code chiffré avec le CLAVIER NUMÉRIQUE NATIF du téléphone
 * (Android/iOS) : chiffres uniquement, masqués nativement (secureTextEntry),
 * jamais d'autocomplétion, de suggestion ni de copier/coller. Aucun bouton de
 * pavé dessiné par l'application. Le code n'existe que dans l'état du parent,
 * le temps de l'envoyer au serveur.
 *
 * Pas de validation automatique ici : avec un code de 4 OU 6 chiffres, le
 * parent décide (bouton « Valider » actif à 4 et 6 chiffres seulement).
 *
 * `secure={false}` : code de vérification reçu par EMAIL (« Code oublié ? ») —
 * même clavier natif et même rendu, chiffres visibles (ce n'est pas le code
 * personnel), collage autorisé et suggestion du code par le système.
 */
export const PinInput = forwardRef<
  TextInput,
  {
    value: string;
    onChange: (next: string) => void;
    maxLength: number;
    onSubmit?: () => void;
    editable?: boolean;
    autoFocus?: boolean;
    accessibilityLabel?: string;
    placeholder?: string;
    secure?: boolean;
    testID?: string;
  }
>(function PinInput(
  { value, onChange, maxLength, onSubmit, editable = true, autoFocus = true, accessibilityLabel = 'Code', placeholder = '••••', secure = true, testID = 'pin-input' },
  ref,
) {
  const [focused, setFocused] = useState(false);
  return (
    <TextInput
      ref={ref}
      value={value}
      onChangeText={(text) => onChange(digitsOnly(text, maxLength))}
      onSubmitEditing={onSubmit}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      maxLength={maxLength}
      secureTextEntry={secure}
      keyboardType="number-pad"
      inputMode="numeric"
      returnKeyType="done"
      autoComplete={secure ? 'off' : 'one-time-code'}
      autoCorrect={false}
      autoCapitalize="none"
      spellCheck={false}
      textContentType={secure ? 'none' : 'oneTimeCode'}
      importantForAutofill={secure ? 'no' : 'auto'}
      contextMenuHidden={secure}
      editable={editable}
      autoFocus={autoFocus}
      placeholder={placeholder}
      placeholderTextColor={colors.borderStrong}
      selectionColor={colors.primary}
      accessibilityLabel={accessibilityLabel}
      testID={testID}
      style={[styles.input, focused && styles.inputFocused, !editable && styles.inputDisabled]}
    />
  );
});

/**
 * Rappel discret sous le champ : « 4 ou 6 chiffres », mis en évidence à
 * 5 chiffres (longueur jamais acceptée, « Valider » désactivé).
 */
export function PinLengthHint({ length, testID = 'pin-length-hint' }: { length: number; testID?: string }) {
  const invalid = length === 5;
  return (
    <Text style={[styles.hint, invalid && styles.hintInvalid]} testID={testID}>
      {invalid ? 'Le code fait 4 ou 6 chiffres' : '4 ou 6 chiffres'}
    </Text>
  );
}

const styles = StyleSheet.create({
  hint: { fontSize: 12, fontFamily: fontFamily.sans, color: colors.textSecondary, textAlign: 'center', marginTop: spacing.sm },
  hintInvalid: { color: colors.danger, fontFamily: fontFamily.sansBold },
  input: {
    alignSelf: 'stretch',
    marginTop: spacing.lg,
    backgroundColor: colors.surfaceMuted,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: 'transparent',
    paddingVertical: 14,
    paddingHorizontal: spacing.lg,
    fontSize: 26,
    lineHeight: 32,
    letterSpacing: 10,
    textAlign: 'center',
    fontFamily: fontFamily.sansSemiBold,
    color: colors.textPrimary,
  },
  inputFocused: { borderColor: colors.primary, backgroundColor: colors.surface },
  inputDisabled: { opacity: 0.5 },
});
