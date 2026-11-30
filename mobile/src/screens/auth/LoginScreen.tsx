import React, { useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useNavigation } from '@react-navigation/native';
import { useAuth } from '../../auth/AuthContext';
import { ApiError } from '../../api/client';
import { PinInput } from '../../ui/PinInput';
import { PinEntryField, useLockout } from './PinEntryField';
import { colors, fontFamily, spacing } from '../../ui/theme';
import { AuthHeader } from './AuthHeader';
import { authStyles, initialOf } from './authStyles';

/** Ancien mot de passe numérique (8/9 chiffres) — uniquement pour la transition. */
const LEGACY_MIN = 6;
const LEGACY_MAX = 12;

/**
 * Première connexion sur l'appareil (ou « Autre compte ») : email, puis code
 * (4 ou 6 chiffres) au clavier numérique natif, validé par « Valider ». Les personnes déjà connues de l'appareil sont
 * proposées par leur prénom (écran verrouillé, sans retaper l'email).
 */
export function LoginScreen() {
  const { signIn, profiles, switchUser } = useAuth();
  const navigation = useNavigation<any>();
  const [step, setStep] = useState<'email' | 'credential'>('email');
  // 'pin' (fonctionnement normal) : code de 4 ou 6 chiffres — vérification
  // automatique si la longueur est connue pour cet email sur l'appareil,
  // sinon « Valider » (cf. PinEntryField).
  // 'legacy' (transition) : ancien mot de passe de longueur variable + « Se connecter ».
  const [mode, setMode] = useState<'pin' | 'legacy'>('pin');
  const [email, setEmail] = useState('');
  const [credential, setCredential] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const { locked, lockFor } = useLockout();
  const canSubmitLegacy = !loading && credential.length >= LEGACY_MIN;
  // Longueur du code mémorisée pour CET email sur l'appareil (jamais le code) — inconnue sinon.
  const knownPinLength = profiles.find((p) => p.email.trim().toLowerCase() === email.trim().toLowerCase())?.pinLength;

  function showError(err: unknown) {
    if (err instanceof ApiError && err.code === 'TOO_MANY_ATTEMPTS' && err.retryAfterSeconds) lockFor(err.retryAfterSeconds);
    setError(err instanceof ApiError && err.status < 500 ? err.message : 'Connexion impossible');
  }

  async function submitPin(pin: string) {
    setError(null);
    try {
      await signIn(email.trim(), pin);
    } catch (err) {
      showError(err);
    }
  }

  async function submitLegacy(value: string) {
    if (!canSubmitLegacy) return;
    setError(null);
    setLoading(true);
    try {
      await signIn(email.trim(), value);
    } catch (err) {
      showError(err);
    } finally {
      setCredential('');
      setLoading(false);
    }
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={authStyles.screen} keyboardShouldPersistTaps="handled">
        <AuthHeader />

        {step === 'email' ? (
          <View>
            {profiles.length > 0 ? (
              <>
                <View style={authStyles.personCard}>
                  {profiles.map((p, i) => (
                    <TouchableOpacity
                      key={p.userId}
                      style={[authStyles.personRow, i < profiles.length - 1 && authStyles.personRowBorder]}
                      onPress={() => switchUser(p)}
                      testID={`login-profile-${p.userId}`}
                    >
                      <View style={authStyles.avatarSmall}>
                        <Text style={authStyles.avatarSmallText}>{initialOf(p.firstName)}</Text>
                      </View>
                      <Text style={authStyles.personText}>
                        Continuer en tant que <Text style={authStyles.personName}>{p.firstName}</Text>
                      </Text>
                      <Ionicons name="chevron-forward" size={18} color={colors.textSecondary} />
                    </TouchableOpacity>
                  ))}
                </View>
                <View style={authStyles.separatorRow}>
                  <View style={authStyles.separatorLine} />
                  <Text style={authStyles.separatorText}>ou</Text>
                  <View style={authStyles.separatorLine} />
                </View>
              </>
            ) : null}

            <View style={authStyles.card}>
              <Text style={authStyles.cardTitle}>Bon retour</Text>
              <Text style={authStyles.cardSubtitle}>Connectez-vous à votre foyer</Text>
              <Text style={authStyles.fieldLabel}>ADRESSE EMAIL</Text>
              <View style={authStyles.inputRow}>
                <Ionicons name="mail-outline" size={18} color={colors.textSecondary} />
                <TextInput
                  style={authStyles.inputInRow}
                  placeholder="vous@exemple.com"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  keyboardType="email-address"
                  value={email}
                  onChangeText={setEmail}
                  testID="login-email"
                />
              </View>
              <TouchableOpacity
                style={[authStyles.button, !email.trim() && authStyles.buttonDisabled]}
                disabled={!email.trim()}
                onPress={() => {
                  setError(null);
                  setStep('credential');
                }}
                testID="login-continue"
              >
                <Text style={authStyles.buttonText}>Continuer</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity onPress={() => navigation.navigate('Signup')} testID="login-signup-link" style={authStyles.links}>
              <Text style={authStyles.linkMuted}>
                Pas encore de compte ? <Text style={authStyles.linkStrong}>Créer un compte</Text>
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View>
            <View style={[authStyles.card, authStyles.cardCentered]}>
              <Text style={authStyles.cardTitle}>{mode === 'pin' ? 'Votre code' : 'Ancien mot de passe'}</Text>
              <View style={styles.emailRow}>
                <Text style={styles.emailText} numberOfLines={1}>
                  {email.trim()}
                </Text>
                <TouchableOpacity
                  onPress={() => {
                    setCredential('');
                    setError(null);
                    setStep('email');
                  }}
                  testID="login-change-email"
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={styles.changeEmail}>Modifier</Text>
                </TouchableOpacity>
              </View>
              {mode === 'pin' ? (
                <PinEntryField
                  key={`pin-${knownPinLength ?? 'inconnue'}`}
                  knownLength={knownPinLength}
                  onSubmit={submitPin}
                  error={error}
                  disabled={locked}
                  testIDPrefix="login"
                />
              ) : (
                <>
                  <PinInput
                    key="legacy"
                    value={credential}
                    onChange={setCredential}
                    maxLength={LEGACY_MAX}
                    onSubmit={() => canSubmitLegacy && submitLegacy(credential)}
                    editable={!loading}
                    accessibilityLabel="Ancien mot de passe"
                    placeholder="••••••••"
                  />
                  {error ? (
                    <Text style={authStyles.error} testID="login-error">
                      {error}
                    </Text>
                  ) : null}
                  <TouchableOpacity
                    style={[authStyles.button, styles.submit, !canSubmitLegacy && authStyles.buttonDisabled]}
                    onPress={() => submitLegacy(credential)}
                    disabled={!canSubmitLegacy}
                    accessibilityState={{ disabled: !canSubmitLegacy }}
                    testID="login-submit"
                  >
                    {loading ? <ActivityIndicator color={colors.textOnPrimary} /> : <Text style={authStyles.buttonText}>Se connecter</Text>}
                  </TouchableOpacity>
                </>
              )}
            </View>

            <View style={authStyles.links}>
              <TouchableOpacity onPress={() => navigation.navigate('ForgotPin', { email: email.trim() })} testID="login-forgot">
                <Text style={authStyles.link}>Code oublié ?</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => {
                  setCredential('');
                  setError(null);
                  setMode(mode === 'pin' ? 'legacy' : 'pin');
                }}
                testID="login-toggle-legacy"
              >
                <Text style={authStyles.linkSubtle}>
                  {mode === 'pin' ? 'Première connexion avec votre ancien mot de passe ?' : 'Utiliser mon code personnel'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  emailRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginTop: spacing.xs, maxWidth: '100%' },
  emailText: { flexShrink: 1, fontSize: 13, fontFamily: fontFamily.sans, color: colors.textSecondary },
  changeEmail: { fontSize: 13, fontFamily: fontFamily.sansBold, color: colors.primary },
  submit: { alignSelf: 'stretch' },
});
