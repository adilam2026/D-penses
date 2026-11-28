import React, { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { PinInput, PinLengthHint } from '../../ui/PinInput';
import { isTrivialPin, isValidPinLength, PIN_MAX_LENGTH, TRIVIAL_PIN_MESSAGE } from '../../auth/pinRules';
import { colors, radius, spacing, typography } from '../../ui/theme';
import { authStyles } from './authStyles';

/**
 * Nouveau code (4 ou 6 chiffres) puis confirmation, au clavier numérique
 * natif. Aucune validation automatique : « Valider » n'est actif qu'à 4 ou
 * 6 chiffres ; à la confirmation, uniquement à la longueur du code choisi.
 * Les deux saisies doivent correspondre, sinon on recommence. Le code
 * n'existe qu'en mémoire le temps de l'envoyer (onDone).
 *
 * Utilisé par l'inscription, la transition depuis l'ancien mot de passe,
 * « Code oublié ? » (nouveau code) et « Modifier mon code » (étapes 2 et 3
 * sur 3, avec `validate` pour refuser le code actuel).
 */
export function CreatePinSteps({
  onDone,
  error: externalError,
  validate,
  firstStep = 1,
  totalSteps = 2,
  createTitle = 'Créez votre code',
  confirmTitle = 'Confirmez votre code',
}: {
  onDone: (pin: string) => Promise<void>;
  error?: string | null;
  /** Refus supplémentaire propre à l'écran (message), ou null si accepté. */
  validate?: (pin: string) => string | null;
  firstStep?: number;
  totalSteps?: number;
  createTitle?: string;
  confirmTitle?: string;
}) {
  const [step, setStep] = useState<'create' | 'confirm'>('create');
  const [first, setFirst] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const canSubmit = !busy && (step === 'create' ? isValidPinLength(value) : value.length === first.length);

  function restart(message: string) {
    setError(message);
    setFirst('');
    setValue('');
    setStep('create');
  }

  async function submit() {
    if (!canSubmit) return;
    if (step === 'create') {
      const refused = isTrivialPin(value) ? TRIVIAL_PIN_MESSAGE : (validate?.(value) ?? null);
      if (refused) {
        setError(refused);
        setValue('');
        return;
      }
      setFirst(value);
      setValue('');
      setError(null);
      setStep('confirm');
      return;
    }
    if (value !== first) {
      restart('Les deux codes ne correspondent pas. Recommencez.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onDone(first);
    } finally {
      setFirst('');
      setValue('');
      setStep('create');
      setBusy(false);
    }
  }

  const shownError = error ?? externalError ?? null;
  const stepNumber = firstStep + (step === 'create' ? 0 : 1);
  return (
    <View testID={`create-pin-${step}`}>
      <View style={[authStyles.card, authStyles.cardCentered]}>
        <View style={styles.progressRow} accessibilityLabel={`Étape ${stepNumber} sur ${totalSteps}`}>
          {Array.from({ length: totalSteps }, (_, i) => (
            <View key={i} style={[styles.segment, i < stepNumber && styles.segmentActive]} />
          ))}
          <Text style={styles.stepText}>
            Étape {stepNumber} sur {totalSteps}
          </Text>
        </View>
        <Text style={authStyles.prompt}>{step === 'create' ? createTitle : confirmTitle}</Text>
        {step === 'create' ? <Text style={authStyles.hint}>Évitez 1234, 1111 ou 123456</Text> : null}
        <PinInput
          // Remonté à chaque étape : champ vide, clavier rouvert.
          key={step}
          value={value}
          onChange={setValue}
          maxLength={step === 'create' ? PIN_MAX_LENGTH : first.length}
          onSubmit={submit}
          editable={!busy}
          accessibilityLabel={step === 'create' ? 'Nouveau code' : 'Confirmation du code'}
          testID={`create-pin-input-${step}`}
        />
        {step === 'create' ? (
          <PinLengthHint length={value.length} />
        ) : (
          <Text style={authStyles.hint}>{first.length} chiffres</Text>
        )}
        {shownError ? (
          <Text style={authStyles.error} testID="create-pin-error">
            {shownError}
          </Text>
        ) : null}
        <TouchableOpacity
          style={[authStyles.button, styles.button, !canSubmit && authStyles.buttonDisabled]}
          disabled={!canSubmit}
          onPress={submit}
          accessibilityState={{ disabled: !canSubmit }}
          testID="create-pin-submit"
        >
          {busy ? <ActivityIndicator color={colors.textOnPrimary} /> : <Text style={authStyles.buttonText}>Valider</Text>}
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Progression légère : segments fins + « Étape n sur N » sur une seule ligne.
  progressRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: spacing.md },
  segment: { width: 26, height: 4, borderRadius: radius.pill, backgroundColor: colors.border },
  segmentActive: { backgroundColor: colors.primary },
  stepText: { ...typography.caption, marginLeft: spacing.xs },
  button: { alignSelf: 'stretch' },
});
