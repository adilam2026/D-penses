import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import * as api from '../api/client';
import { clearCache } from '../state/cache';
import { DeviceProfile, PinLength, readCurrentProfile, readProfiles, rememberProfile, selectProfile } from './secureStorage';
import { isValidPinLength } from './pinRules';
import { isUnlockWindowExpired, PinAuthMoment, pinAuthMomentNow } from './unlockWindow';

/**
 * - signedOut   : aucune personne connue sur l'appareil -> email + code.
 * - locked      : démarrage de l'application -> écran verrouillé (prénom + code).
 * - mustSetPin  : ancien mot de passe -> création du code personnel obligatoire.
 * - needsHousehold / signedIn : application déverrouillée.
 */
type Status = 'loading' | 'signedOut' | 'locked' | 'mustSetPin' | 'needsHousehold' | 'signedIn';

export { UNLOCK_WINDOW_MS } from './unlockWindow';

interface AuthState {
  status: Status;
  householdId: string | null;
  /** Dernier utilisateur de l'appareil (prénom affiché, email jamais affiché). */
  profile: DeviceProfile | null;
  /** Personnes déjà authentifiées sur cet appareil (« Changer d'utilisateur »). */
  profiles: DeviceProfile[];
  /** Écran verrouillé affiché au-dessus de toute la navigation. */
  locked: boolean;
  /** Masque opaque : l'application n'est plus au premier plan. */
  masked: boolean;
  /** Transition : l'ancien mot de passe doit être ressaisi avant de créer le code. */
  pinSetupNeedsCurrent: boolean;
  signIn: (email: string, credential: string) => Promise<void>;
  unlock: (pin: string) => Promise<void>;
  setupPin: (newPin: string, currentCredential?: string) => Promise<void>;
  signUp: (email: string, pin: string, firstName: string, lastName: string) => Promise<void>;
  verifyEmail: (email: string, code: string) => Promise<void>;
  requestPinReset: (email: string) => Promise<void>;
  verifyPinReset: (email: string, code: string) => Promise<string>;
  completePinReset: (email: string, resetToken: string, newPin: string) => Promise<void>;
  /** « Modifier mon code » — étape 1 : code actuel vérifié par le serveur (aucun email). */
  verifyCurrentPin: (pin: string) => Promise<void>;
  /** « Modifier mon code » — enregistrement : le serveur revérifie le code actuel, révoque les autres sessions. */
  changePin: (currentPin: string, newPin: string) => Promise<void>;
  /** null = autre compte (saisie de l'email). Ferme la session courante, aucune donnée conservée. */
  switchUser: (profile: DeviceProfile | null) => Promise<void>;
  signOut: () => Promise<void>;
  createHousehold: (name: string) => Promise<void>;
  joinHousehold: (code: string) => Promise<void>;
  /** Corrections consolidées §17 — bascule vers un membership EXISTANT, jamais via invitation. */
  switchActiveHousehold: (householdId: string) => Promise<void>;
}

const AuthContext = createContext<AuthState | undefined>(undefined);

/** Longueur (4 ou 6) d'un code personnel valide — jamais le code lui-même ; undefined pour tout autre credential (ancien mot de passe…). */
function pinLengthOf(credential: string | null | undefined): PinLength | undefined {
  return credential && isValidPinLength(credential) ? (credential.length as PinLength) : undefined;
}

/** Profil reconstruit depuis le serveur : on y reporte la longueur déjà mémorisée sur l'appareil. */
function withKnownPinLength(profile: DeviceProfile, known: DeviceProfile[]): DeviceProfile {
  const pinLength = known.find((p) => p.userId === profile.userId)?.pinLength;
  return pinLength ? { ...profile, pinLength } : profile;
}

/**
 * État d'authentification / verrouillage / foyer actif. Le code personnel
 * n'est jamais vérifié ni stocké localement : déverrouiller = /auth/unlock
 * (ou /auth/login si la session a expiré), toujours contre le serveur.
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [profile, setProfile] = useState<DeviceProfile | null>(null);
  const [profiles, setProfiles] = useState<DeviceProfile[]>([]);
  const [relocked, setRelocked] = useState(false);
  const [masked, setMasked] = useState(false);
  const [pinSetupNeedsCurrent, setPinSetupNeedsCurrent] = useState(true);
  // Credential saisi juste avant la transition : en mémoire uniquement, effacé dès le code créé.
  const pendingCredential = useRef<string | null>(null);
  // Longueur du code choisi à l'inscription, mémorisée une fois l'email confirmé (jamais le code).
  const pendingSignupPinLength = useRef<PinLength | undefined>(undefined);
  const statusRef = useRef<Status>(status);
  statusRef.current = status;
  const profileRef = useRef<DeviceProfile | null>(profile);
  profileRef.current = profile;
  // Dernière saisie correcte du code (fenêtre fixe de 60 min) — mémoire uniquement.
  const pinAuthAt = useRef<PinAuthMoment | null>(null);
  const markPinAuth = useCallback(() => {
    pinAuthAt.current = pinAuthMomentNow();
  }, []);

  const requirePinSetup = useCallback(() => {
    setPinSetupNeedsCurrent(pendingCredential.current === null);
    setRelocked(false);
    setStatus('mustSetPin');
  }, []);

  const enterApp = useCallback(async () => {
    try {
      const me = await api.getMe();
      setHouseholdId(me.householdId ?? null);
      setRelocked(false);
      setStatus(me.householdId ? 'signedIn' : 'needsHousehold');
    } catch (err) {
      if (err instanceof api.ApiError && err.code === 'PIN_SETUP_REQUIRED') {
        requirePinSetup();
        return;
      }
      throw err;
    }
  }, [requirePinSetup]);

  /**
   * Toute authentification réussie passe ici. La personne n'est mémorisée
   * sur l'appareil qu'une fois son code personnel défini. Une saisie de code
   * acceptée par le serveur ouvre la fenêtre de 60 minutes (pas l'ancien mot
   * de passe : la fenêtre s'ouvre à la création du code).
   */
  const acceptAuth = useCallback(
    async (res: api.AuthResultApi, email: string, credential: string | null, acceptedPinLength?: PinLength) => {
      await api.setTokens(res);
      clearCache();
      const next: DeviceProfile = { userId: res.user.id, firstName: res.user.firstName, email };
      // Code accepté par le serveur : sa LONGUEUR remplace celle mémorisée (jamais le code).
      const pinLength = res.mustSetPin ? undefined : (acceptedPinLength ?? pinLengthOf(credential));
      if (pinLength) next.pinLength = pinLength;
      setProfile(next);
      if (res.mustSetPin) {
        pinAuthAt.current = null;
        pendingCredential.current = credential;
        requirePinSetup();
        return;
      }
      pendingCredential.current = null;
      markPinAuth();
      const remembered = await rememberProfile(next);
      setProfiles(remembered);
      setProfile(remembered.find((p) => p.userId === next.userId) ?? next);
      await enterApp();
    },
    [enterApp, markPinAuth, requirePinSetup],
  );

  // Démarrage (y compris après qu'Android a tué le processus) : toujours verrouillé.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const tokens = await api.loadStoredTokens();
      const [known, current] = await Promise.all([readProfiles(), readCurrentProfile()]);
      if (cancelled) return;
      setProfiles(known);
      setProfile(current);
      if (!tokens.accessToken && !tokens.refreshToken) {
        setStatus(current ? 'locked' : 'signedOut');
        return;
      }
      try {
        // Seul le serveur dit si la transition est requise — jamais une valeur stockée localement.
        const session = await api.getAuthSession();
        if (cancelled) return;
        const fromServer = withKnownPinLength({ userId: session.userId, firstName: session.firstName, email: session.email }, known);
        setProfile(fromServer);
        if (session.mustSetPin) {
          pendingCredential.current = null;
          setPinSetupNeedsCurrent(true);
          setStatus('mustSetPin');
        } else {
          setProfiles(await rememberProfile(fromServer));
          setStatus('locked');
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof api.ApiError && err.status === 401) await api.clearTokens();
        setStatus(current ? 'locked' : 'signedOut');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    api.onPinSetupRequired(requirePinSetup);
    return () => api.onPinSetupRequired(null);
  }, [requirePinSetup]);

  // Session définitivement invalide pendant l'utilisation (jetons déjà effacés
  // par le client API) : on quitte l'application, la personne reste connue.
  // Écran verrouillé -> le code refait /auth/login avec l'email mémorisé.
  // Pendant la transition, retour à la connexion : le verrou (code de 4 ou
  // 6 chiffres) ne permet pas de saisir l'ancien mot de passe.
  useEffect(() => {
    api.onSessionExpired(() => {
      const current = statusRef.current;
      if (current === 'loading' || current === 'locked' || current === 'signedOut') return;
      clearCache();
      pendingCredential.current = null;
      pinAuthAt.current = null;
      setHouseholdId(null);
      setRelocked(false);
      setStatus(current !== 'mustSetPin' && profileRef.current ? 'locked' : 'signedOut');
    });
    return () => api.onSessionExpired(null);
  }, []);

  // Retour au premier plan : code obligatoire si la fenêtre FIXE de 60 min
  // ouverte par la dernière saisie correcte du code est écoulée (téléphone
  // verrouillé/déverrouillé compris). Le retour lui-même ne prolonge rien.
  // Aucun minuteur : calcul au retour, juste même si Android suspend
  // l'application. Processus tué -> démarrage verrouillé (fenêtre perdue).
  useEffect(() => {
    if (Platform.OS === 'web') return;
    let away = false;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        const cameBack = away;
        away = false;
        if (cameBack) {
          const inApp = statusRef.current === 'signedIn' || statusRef.current === 'needsHousehold';
          if (inApp && isUnlockWindowExpired(pinAuthAt.current)) {
            pinAuthAt.current = null;
            setRelocked(true);
          }
        }
        setMasked(false);
      } else {
        away = true;
        setMasked(true);
      }
    });
    return () => sub.remove();
  }, []);

  const signIn = useCallback(
    async (email: string, credential: string) => {
      const res = await api.login(email, credential);
      await acceptAuth(res, email, credential);
    },
    [acceptAuth],
  );

  const unlock = useCallback(
    async (pin: string) => {
      const current = profileRef.current;
      const refreshToken = api.currentRefreshToken();
      let res: api.AuthResultApi | null = null;
      if (refreshToken) {
        try {
          res = await api.unlock(refreshToken, pin);
        } catch (err) {
          // Session expirée/révoquée : même écran, reconnexion avec l'email mémorisé.
          if (!(err instanceof api.ApiError && err.code === 'SESSION_INVALID')) throw err;
          await api.clearTokens();
        }
      }
      if (!res) {
        if (!current) throw new Error('Aucun utilisateur connu sur cet appareil');
        res = await api.login(current.email, pin);
      }
      await acceptAuth(res, current?.email ?? '', pin);
    },
    [acceptAuth],
  );

  const setupPin = useCallback(
    async (newPin: string, currentCredential?: string) => {
      const credential = currentCredential ?? pendingCredential.current;
      if (!credential) throw new Error('Mot de passe actuel requis');
      const res = await api.setPin(credential, newPin);
      pendingCredential.current = null;
      await api.setTokens(res);
      markPinAuth();
      const current = profileRef.current;
      if (current) {
        const updated: DeviceProfile = { ...current, pinLength: pinLengthOf(newPin) ?? current.pinLength };
        setProfiles(await rememberProfile(updated));
        setProfile(updated);
      }
      await enterApp();
    },
    [enterApp, markPinAuth],
  );

  // Aucune session n'existe tant que l'email n'est pas confirmé (voir verifyEmail).
  const signUp = useCallback(async (email: string, pin: string, firstName: string, lastName: string) => {
    await api.signup(email, pin, firstName, lastName);
    pendingSignupPinLength.current = pinLengthOf(pin);
  }, []);

  const verifyEmail = useCallback(
    async (email: string, code: string) => {
      const res = await api.verifyEmailOtp(email, code);
      const signupPinLength = pendingSignupPinLength.current;
      pendingSignupPinLength.current = undefined;
      await acceptAuth(res, email, null, signupPinLength);
    },
    [acceptAuth],
  );

  const requestPinReset = useCallback(async (email: string) => {
    await api.requestPinReset(email);
  }, []);

  const verifyPinReset = useCallback(async (email: string, code: string) => {
    const { resetToken } = await api.verifyPinReset(email, code);
    return resetToken;
  }, []);

  const completePinReset = useCallback(
    async (email: string, resetToken: string, newPin: string) => {
      const res = await api.completePinReset(resetToken, newPin);
      await acceptAuth(res, email, null, pinLengthOf(newPin));
    },
    [acceptAuth],
  );

  const verifyCurrentPin = useCallback(async (pin: string) => {
    await api.verifyPin(pin);
  }, []);

  // Aucune reconnexion ni email : le serveur renvoie directement la nouvelle
  // session de cet appareil (les autres sont révoquées). Le nouveau code vient
  // d'être saisi -> nouvelle fenêtre de 60 minutes.
  const changePin = useCallback(
    async (currentPin: string, newPin: string) => {
      const res = await api.setPin(currentPin, newPin);
      await api.setTokens(res);
      markPinAuth();
      const current = profileRef.current;
      const pinLength = pinLengthOf(newPin);
      if (current && pinLength) {
        const updated: DeviceProfile = { ...current, pinLength };
        setProfiles(await rememberProfile(updated));
        setProfile(updated);
      }
    },
    [markPinAuth],
  );

  const switchUser = useCallback(async (target: DeviceProfile | null) => {
    const refreshToken = api.currentRefreshToken();
    if (refreshToken) await api.logout(refreshToken).catch(() => undefined);
    await api.clearTokens();
    clearCache();
    pendingCredential.current = null;
    pinAuthAt.current = null;
    setHouseholdId(null);
    setRelocked(false);
    await selectProfile(target?.userId ?? null);
    setProfile(target);
    setStatus(target ? 'locked' : 'signedOut');
  }, []);

  const signOut = useCallback(() => switchUser(null), [switchUser]);

  const createHousehold = useCallback(async (name: string) => {
    const res = await api.createHousehold(name);
    await api.setTokens(res);
    setHouseholdId(res.household.id);
    setStatus('signedIn');
  }, []);

  const joinHousehold = useCallback(async (code: string) => {
    const res = await api.joinHousehold(code);
    await api.setTokens(res);
    setHouseholdId(res.household.id);
    setStatus('signedIn');
  }, []);

  const switchActiveHousehold = useCallback(async (id: string) => {
    const res = await api.switchActiveHousehold(id);
    await api.setTokens(res);
    setHouseholdId(res.household.id);
    setStatus('signedIn');
  }, []);

  const locked = status === 'locked' || relocked;

  const value = useMemo(
    () => ({
      status,
      householdId,
      profile,
      profiles,
      locked,
      masked,
      pinSetupNeedsCurrent,
      signIn,
      unlock,
      setupPin,
      signUp,
      verifyEmail,
      requestPinReset,
      verifyPinReset,
      completePinReset,
      verifyCurrentPin,
      changePin,
      switchUser,
      signOut,
      createHousehold,
      joinHousehold,
      switchActiveHousehold,
    }),
    [
      status,
      householdId,
      profile,
      profiles,
      locked,
      masked,
      pinSetupNeedsCurrent,
      signIn,
      unlock,
      setupPin,
      signUp,
      verifyEmail,
      requestPinReset,
      verifyPinReset,
      completePinReset,
      verifyCurrentPin,
      changePin,
      switchUser,
      signOut,
      createHousehold,
      joinHousehold,
      switchActiveHousehold,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth() doit être appelé sous AuthProvider');
  return ctx;
}
