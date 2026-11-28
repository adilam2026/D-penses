import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../api/client';
import { isValidPinLength, PIN_MAX_LENGTH } from '../auth/pinRules';
import { PinInput, PinLengthHint } from '../ui/PinInput';
import { useTopInset } from '../ui/useTopInset';
import { useBottomInset } from '../ui/useBottomInset';
import { colors, fontFamily, radius, spacing, typography } from '../ui/theme';
import { CreatePinSteps } from './auth/CreatePinSteps';
import { authStyles } from './auth/authStyles';

const SAME_PIN_MESSAGE = 'Choisissez un code différent du code actuel';

function messageOf(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.status >= 500 ? fallback : err.message;
  return 'Erreur réseau — vérifiez votre connexion et réessayez.';
}

/**
 * Paramètres > Sécurité > Modifier mon code d'accès — entièrement dans
 * l'application, sans email ni code de vérification :
 *   1. code actuel (4 ou 6 chiffres), vérifié par le serveur ;
 *   2. nouveau code (4 ou 6 chiffres) ;
 *   3. confirmation ;
 *   4. « Code modifié avec succès ».
 * Le serveur revérifie le code actuel à l'enregistrement, refuse les codes
 * trop simples, applique le blocage des tentatives et révoque les autres
 * sessions ; cet appareil reçoit directement sa nouvelle session (aucune
 * reconnexion). Le code actuel n'existe qu'en mémoire pendant le parcours :
 * effacé à la fin, en quittant l'écran ou dès que l'application passe en
 * arrière-plan (le parcours recommence alors au début).
 *
 * Distinct de « Code oublié ? » (écran verrouillé / connexion), qui reste le
 * parcours de récupération par email.
 */
export function ChangePinScreen() {
  const navigation = useNavigation<any>();
  const topInset = useTopInset();
  const bottomInset = useBottomInset();
  const { verifyCurrentPin, changePin } = useAuth();
  const [step, setStep] = useState<'current' | 'new' | 'done'>('current');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Code actuel vérifié : mémoire uniquement, jamais dans l'état affiché ni sur l'appareil.
  const currentPin = useRef<string | null>(null);

  function restart(message: string | null) {
    currentPin.current = null;
    setValue('');
    setError(message);
    setStep('current');
  }

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') {
        currentPin.current = null;
        setValue('');
        setStep((s) => (s === 'new' ? 'current' : s));
      }
    });
    return () => {
      sub.remove();
      currentPin.current = null;
    };
  }, []);

  const canSubmitCurrent = !busy && isValidPinLength(value);

  async function submitCurrent() {
    if (!canSubmitCurrent) return;
    const pin = value;
    setBusy(true);
    setError(null);
    try {
      await verifyCurrentPin(pin);
      currentPin.current = pin;
      setStep('new');
    } catch (err) {
      setError(messageOf(err, 'Vérification impossible. Réessayez.'));
    } finally {
      setValue('');
      setBusy(false);
    }
  }

  async function saveNewPin(pin: string) {
    const current = currentPin.current;
    if (!current) {
      restart(null);
      return;
    }
    setError(null);
    try {
      await changePin(current, pin);
      currentPin.current = null;
      setStep('done');
    } catch (err) {
      // Code actuel refusé à l'enregistrement (changé entre-temps, blocage…) : tout recommencer.
      if (err instanceof ApiError && (err.code === 'INVALID_CREDENTIAL' || err.code === 'TOO_MANY_ATTEMPTS')) {
        restart(err.message);
        return;
      }
      setError(messageOf(err, 'Impossible de modifier le code. Réessayez.'));
    }
  }

  return (
    <KeyboardAvoidingView style={styles.container} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView
        contentContainerStyle={{ paddingTop: topInset + spacing.lg, paddingHorizontal: spacing.lg, paddingBottom: bottomInset + spacing.xxl }}
        keyboardShouldPersistTaps="handled"
        testID="change-pin-screen"
      >
        <View style={styles.headerRow}>
          <TouchableOpacity onPress={() => navigation.goBack()} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }} testID="change-pin-back">
            <Ionicons name="chevron-back" size={20} color={colors.textPrimary} />
          </TouchableOpacity>
          <Text style={styles.title}>Modifier mon code</Text>
        </View>

        {step === 'current' && (
          <View style={[authStyles.card, authStyles.cardCentered]} testID="change-pin-current">
            <View style={styles.progressRow} accessibilityLabel="Étape 1 sur 3">
              <View style={[styles.segment, styles.segmentActive]} />
              <View style={styles.segment} />
              <View style={styles.segment} />
              <Text style={styles.stepText}>Étape 1 sur 3</Text>
            </View>
            <Text style={authStyles.prompt}>Saisissez votre code actuel</Text>
            <PinInput
              value={value}
              onChange={setValue}
              maxLength={PIN_MAX_LENGTH}
              onSubmit={submitCurrent}
              editable={!busy}
              accessibilityLabel="Code actuel"
              testID="change-pin-current-input"
            />
            <PinLengthHint length={value.length} />
            {error ? (
              <Text style={authStyles.error} testID="change-pin-error">
                {error}
              </Text>
            ) : null}
            <TouchableOpacity
              style={[authStyles.button, styles.button, !canSubmitCurrent && authStyles.buttonDisabled]}
              disabled={!canSubmitCurrent}
              onPress={submitCurrent}
              accessibilityState={{ disabled: !canSubmitCurrent }}
              testID="change-pin-current-submit"
            >
              {busy ? <ActivityIndicator color={colors.textOnPrimary} /> : <Text style={authStyles.buttonText}>Valider</Text>}
            </TouchableOpacity>
          </View>
        )}

        {step === 'new' && (
          <CreatePinSteps
            onDone={saveNewPin}
            error={error}
            validate={(pin) => (pin === currentPin.current ? SAME_PIN_MESSAGE : null)}
            firstStep={2}
            totalSteps={3}
            createTitle="Choisissez votre nouveau code"
            confirmTitle="Confirmez votre nouveau code"
          />
        )}

        {step === 'done' && (
          <View style={[authStyles.card, authStyles.cardCentered]} testID="change-pin-success">
            <View style={styles.successIcon}>
              <Ionicons name="checkmark" size={30} color={colors.success} />
            </View>
            <Text style={[authStyles.prompt, styles.successText]}>Code modifié avec succès</Text>
            <Text style={authStyles.hint}>Utilisez désormais votre nouveau code pour déverrouiller l'application.</Text>
            <TouchableOpacity style={[authStyles.button, styles.button]} onPress={() => navigation.goBack()} testID="change-pin-finish">
              <Text style={authStyles.buttonText}>Terminé</Text>
            </TouchableOpacity>
          </View>
        )}

        {step !== 'done' && (
          <TouchableOpacity onPress={() => navigation.goBack()} style={authStyles.links} testID="change-pin-cancel">
            <Text style={authStyles.linkMuted}>Annuler</Text>
          </TouchableOpacity>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, marginBottom: spacing.lg },
  title: { ...typography.screenTitle, flex: 1 },
  progressRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: spacing.md },
  segment: { width: 26, height: 4, borderRadius: radius.pill, backgroundColor: colors.border },
  segmentActive: { backgroundColor: colors.primary },
  stepText: { ...typography.caption, marginLeft: spacing.xs },
  button: { alignSelf: 'stretch' },
  successIcon: { width: 56, height: 56, borderRadius: 28, backgroundColor: colors.successLight, alignItems: 'center', justifyContent: 'center', marginBottom: spacing.md },
  successText: { fontFamily: fontFamily.displayBold },
});
