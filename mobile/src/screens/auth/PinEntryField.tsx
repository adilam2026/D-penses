import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { isValidPinLength, PIN_MAX_LENGTH } from '../../auth/pinRules';
import type { PinLength } from '../../auth/secureStorage';
import { PinInput, PinLengthHint } from '../../ui/PinInput';
import { colors, spacing } from '../../ui/theme';
import { authStyles } from './authStyles';

/**
 * Blocage temporaire après trop de tentatives (429 TOO_MANY_ATTEMPTS) : la
 * saisie reste désactivée jusqu'à l'heure indiquée par le serveur, pour ne
 * jamais envoyer de tentatives inutiles pendant le blocage.
 */
export function useLockout(): { locked: boolean; lockFor: (seconds: number) => void } {
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  useEffect(() => {
    if (lockedUntil === null) return;
    const remaining = lockedUntil - Date.now();
    if (remaining <= 0) {
      setLockedUntil(null);
      return;
    }
    const timer = setTimeout(() => setLockedUntil(null), remaining);
    return () => clearTimeout(timer);
  }, [lockedUntil]);
  return {
    locked: lockedUntil !== null,
    lockFor: (seconds: number) => setLockedUntil(Date.now() + Math.max(1, seconds) * 1000),
  };
}

/**
 * Saisie du code personnel pour la CONNEXION et le DÉVERROUILLAGE uniquement
 * (création, confirmation, modification et Code oublié gardent leur bouton).
 *
 * - Longueur connue (mémorisée sur l'appareil après une authentification
 *   réussie — jamais le code) : vérification automatique au 4e ou au 6e
 *   chiffre selon cette longueur, sans bouton. Un code à 6 chiffres n'est
 *   donc jamais soumis au 4e chiffre.
 * - Longueur inconnue (nouvel appareil, réinstallation) ou option « Code de
 *   longueur différente ? » : saisie manuelle de 4 ou 6 chiffres + « Valider ».
 *   Aucune tentative automatique des deux longueurs.
 * - Une seule requête par tentative : verrou interne pendant la vérification
 *   (champ désactivé, toute nouvelle saisie ignorée). Après la réponse, le
 *   champ est vidé et le clavier rouvert pour une nouvelle saisie.
 */
export function PinEntryField({
  knownLength,
  onSubmit,
  error,
  disabled = false,
  submitLabel = 'Valider',
  accessibilityLabel = 'Votre code',
  testIDPrefix,
}: {
  knownLength?: PinLength;
  /** Une tentative ; le composant vide le champ une fois la promesse terminée (succès ou erreur). */
  onSubmit: (pin: string) => Promise<void>;
  error?: string | null;
  /** Blocage serveur en cours : saisie impossible. */
  disabled?: boolean;
  submitLabel?: string;
  accessibilityLabel?: string;
  testIDPrefix: string;
}) {
  const [value, setValue] = useState('');
  const [manual, setManual] = useState(!knownLength);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const inputRef = useRef<TextInput>(null);
  const auto = !manual && !!knownLength;

  // Longueur devenue inconnue (ex. autre personne) : saisie manuelle.
  useEffect(() => {
    if (!knownLength) setManual(true);
  }, [knownLength]);

  async function attempt(pin: string) {
    if (inFlight.current || disabled) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await onSubmit(pin);
    } finally {
      inFlight.current = false;
      setValue('');
      setBusy(false);
      // Nouvelle saisie immédiatement possible, clavier rouvert.
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }

  function onChange(next: string) {
    if (inFlight.current || disabled) return;
    setValue(next);
    if (auto && next.length === knownLength) attempt(next);
  }

  const canSubmitManual = !auto && !busy && !disabled && isValidPinLength(value);
  const editable = !busy && !disabled;

  return (
    <View style={styles.block}>
      <PinInput
        ref={inputRef}
        // Remonté au changement de mode : champ vide, longueur maximale adaptée.
        key={auto ? `auto-${knownLength}` : 'manual'}
        value={value}
        onChange={onChange}
        maxLength={auto ? knownLength! : PIN_MAX_LENGTH}
        onSubmit={() => (canSubmitManual ? attempt(value) : undefined)}
        editable={editable}
        accessibilityLabel={accessibilityLabel}
        testID="pin-input"
      />
      {auto ? (
        <Text style={authStyles.hint} testID={`${testIDPrefix}-auto-hint`}>
          {knownLength} chiffres · vérification automatique
        </Text>
      ) : (
        <PinLengthHint length={value.length} />
      )}
      {error ? (
        <Text style={[authStyles.error, styles.error]} testID={`${testIDPrefix}-error`}>
          {error}
        </Text>
      ) : null}
      {auto ? (
        busy ? (
          <ActivityIndicator style={styles.busy} color={colors.primary} testID={`${testIDPrefix}-busy`} />
        ) : null
      ) : (
        <TouchableOpacity
          style={[authStyles.button, styles.button, !canSubmitManual && authStyles.buttonDisabled]}
          disabled={!canSubmitManual}
          onPress={() => attempt(value)}
          accessibilityState={{ disabled: !canSubmitManual }}
          testID={`${testIDPrefix}-submit`}
        >
          {busy ? <ActivityIndicator color={colors.textOnPrimary} /> : <Text style={authStyles.buttonText}>{submitLabel}</Text>}
        </TouchableOpacity>
      )}
      {auto ? (
        <TouchableOpacity
          onPress={() => {
            setValue('');
            setManual(true);
          }}
          disabled={busy}
          testID={`${testIDPrefix}-other-length`}
        >
          <Text style={authStyles.linkSubtle}>Code de longueur différente ?</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: { alignSelf: 'stretch' },
  error: { marginTop: spacing.sm },
  button: { alignSelf: 'stretch' },
  busy: { marginTop: spacing.lg },
});
