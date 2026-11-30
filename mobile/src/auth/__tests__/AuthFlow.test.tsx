jest.mock('@react-native-async-storage/async-storage', () => {
  const store = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      getItem: jest.fn(async (k: string) => store.get(k) ?? null),
      setItem: jest.fn(async (k: string, v: string) => void store.set(k, v)),
      removeItem: jest.fn(async (k: string) => void store.delete(k)),
      __store: store,
    },
  };
});

jest.mock('../../state/cache', () => ({ clearCache: jest.fn() }));

jest.mock('../../api/client', () => {
  class ApiError extends Error {
    status: number;
    code?: string;
    retryAfterSeconds?: number;
    constructor(status: number, message: string, errorCode?: string, retryAfterSeconds?: number) {
      super(message);
      this.status = status;
      this.code = errorCode;
      this.retryAfterSeconds = retryAfterSeconds;
    }
  }
  return {
    ApiError,
    loadStoredTokens: jest.fn(),
    getAuthSession: jest.fn(),
    getMe: jest.fn(),
    login: jest.fn(),
    unlock: jest.fn(),
    setPin: jest.fn(),
    verifyPin: jest.fn(),
    logout: jest.fn(async () => undefined),
    clearTokens: jest.fn(async () => undefined),
    setTokens: jest.fn(async () => undefined),
    currentRefreshToken: jest.fn(),
    onPinSetupRequired: jest.fn(),
    onSessionExpired: jest.fn(),
    requestPinReset: jest.fn(),
    verifyPinReset: jest.fn(),
    completePinReset: jest.fn(),
    signup: jest.fn(),
    verifyEmailOtp: jest.fn(),
  };
});

import React from 'react';
import { AppState, BackHandler, Text } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import * as api from '../../api/client';
import { clearCache } from '../../state/cache';
import { AuthProvider, UNLOCK_WINDOW_MS, useAuth } from '../AuthContext';
import { LockGate } from '../LockGate';
import { PinSetupScreen } from '../../screens/auth/PinSetupScreen';
import { readProfiles, rememberProfile } from '../secureStorage';

const mocked = api as jest.Mocked<typeof api>;
const secureStore = (SecureStore as unknown as { __store: Map<string, string> }).__store;

const ADIL = { userId: 'u-adil', firstName: 'Adil', email: 'adil.taha@gmail.com' };
const LAMIAA = { userId: 'u-lamiaa', firstName: 'Lamiaa', email: 'lamiaa@example.com' };
const tokens = (userId = ADIL.userId, firstName = 'Adil', mustSetPin = false) => ({
  accessToken: `access-${userId}`,
  refreshToken: `refresh-${userId}`,
  mustSetPin,
  user: { id: userId, firstName },
});

let appStateHandler: ((state: string) => void) | null = null;
let backHandlers: (() => boolean)[] = [];

function Harness() {
  const { status } = useAuth();
  return (
    <>
      <Text testID="status">{status}</Text>
      {status === 'mustSetPin' ? <PinSetupScreen /> : null}
      {status === 'signedIn' || status === 'needsHousehold' ? <Text testID="app-content">DONNÉES DU FOYER</Text> : null}
      <LockGate />
    </>
  );
}

async function start() {
  await render(
    <AuthProvider>
      <Harness />
    </AuthProvider>,
  );
}

// L'overlay verrouillé est modal pour l'accessibilité : ce qui est dessous est
// masqué aux lecteurs d'écran (voulu) — la sonde de test doit donc l'inclure.
const status = () => screen.getByTestId('status', { includeHiddenElements: true }).props.children as string;

/**
 * Code au clavier natif sur l'écran verrouillé : vérification automatique si
 * la longueur est connue sur l'appareil, sinon « Valider ».
 */
async function enterLockPin(digits: string) {
  await fireEvent.changeText(screen.getByTestId('pin-input'), digits);
  const submit = screen.queryByTestId('lock-submit');
  if (submit) await fireEvent.press(submit);
}

/** Nouveau code puis confirmation (CreatePinSteps), au clavier natif. */
async function createPin(digits: string, confirmation = digits) {
  await fireEvent.changeText(screen.getByTestId('create-pin-input-create'), digits);
  await fireEvent.press(screen.getByTestId('create-pin-submit'));
  await fireEvent.changeText(screen.getByTestId('create-pin-input-confirm'), confirmation);
  await fireEvent.press(screen.getByTestId('create-pin-submit'));
}

/** Ancien mot de passe (transition), au clavier natif. */
async function enterLegacyPassword(digits: string) {
  await fireEvent.changeText(screen.getByTestId('pin-setup-current-input'), digits);
  await fireEvent.press(screen.getByTestId('pin-setup-current-submit'));
}

/** Code reçu par EMAIL (« Code oublié ? ») : clavier natif, vérification automatique au 6e chiffre (inchangée). */
async function typeEmailCode(digits: string) {
  await fireEvent.changeText(screen.getByTestId('forgot-code-input'), digits);
}

/** Horloges simulées : heure réelle (Date.now) et horloge monotone (performance.now). */
function setClock(wall: number, mono: number = wall) {
  jest.spyOn(Date, 'now').mockReturnValue(wall);
  jest.spyOn(performance, 'now').mockReturnValue(mono);
}

beforeEach(() => {
  jest.clearAllMocks();
  secureStore.clear();
  appStateHandler = null;
  backHandlers = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_: string, handler: (s: string) => void) => {
    appStateHandler = handler;
    return { remove: jest.fn() };
  }) as never);
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation(((_: string, handler: () => boolean) => {
    backHandlers.push(handler);
    return { remove: () => (backHandlers = backHandlers.filter((h) => h !== handler)) };
  }) as never);
  mocked.loadStoredTokens.mockResolvedValue({ accessToken: null, refreshToken: null });
  mocked.currentRefreshToken.mockReturnValue(null);
  mocked.getMe.mockResolvedValue({ householdId: 'h1' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('démarrage', () => {
  it('appareil inconnu : connexion par email, aucun verrou', async () => {
    await start();
    await waitFor(() => expect(status()).toBe('signedOut'));
    expect(screen.queryByTestId('lock-gate')).toBeNull();
  });

  it('application tuée puis rouverte : verrouillée, prénom affiché, email JAMAIS affiché, aucune donnée montée', async () => {
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: false });
    await start();
    await waitFor(() => expect(screen.getByTestId('lock-gate')).toBeTruthy());
    expect(status()).toBe('locked');
    expect(screen.getByTestId('lock-name').props.children).toBe('Adil');
    expect(screen.queryByText(/adil\.taha@gmail\.com/)).toBeNull();
    expect(screen.queryByTestId('app-content', { includeHiddenElements: true })).toBeNull();
    expect(mocked.getMe).not.toHaveBeenCalled();
  });
});

describe('déverrouillage (code vérifié par le serveur)', () => {
  beforeEach(async () => {
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: false });
    mocked.currentRefreshToken.mockReturnValue('refresh-adil');
  });

  it('code à 6 chiffres + Valider -> /auth/unlock, puis application', async () => {
    mocked.unlock.mockResolvedValue(tokens());
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await enterLockPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.unlock).toHaveBeenCalledWith('refresh-adil', '730518');
    expect(screen.queryByTestId('lock-gate')).toBeNull();
    expect(screen.getByTestId('app-content')).toBeTruthy();
  });

  it('code à 4 chiffres + Valider -> /auth/unlock, puis application', async () => {
    mocked.unlock.mockResolvedValue(tokens());
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await enterLockPin('4829');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.unlock).toHaveBeenCalledWith('refresh-adil', '4829');
  });

  it('aucune validation automatique ; Valider actif à 4 et 6 chiffres, jamais à 3 ou 5', async () => {
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    const input = screen.getByTestId('pin-input');
    const disabled = () => screen.getByTestId('lock-submit').props.accessibilityState?.disabled;
    expect(input.props.secureTextEntry).toBe(true);
    expect(input.props.keyboardType).toBe('number-pad');
    for (const [text, isDisabled] of [['', true], ['482', true], ['4829', false], ['48291', true], ['482913', false]] as const) {
      await fireEvent.changeText(input, text);
      expect(disabled()).toBe(isDisabled);
    }
    expect(screen.getByTestId('pin-length-hint').props.children).toBe('4 ou 6 chiffres');
    await fireEvent.changeText(input, '48291');
    expect(screen.getByTestId('pin-length-hint').props.children).toBe('Le code fait 4 ou 6 chiffres');
    await fireEvent.press(screen.getByTestId('lock-submit'));
    expect(mocked.unlock).not.toHaveBeenCalled();
    // Lettres et caractères collés ignorés, 6 chiffres au maximum.
    await fireEvent.changeText(input, '4a8-2 9139');
    expect(screen.getByTestId('pin-input').props.value).toBe('482913');
    expect(mocked.unlock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('pin-pad')).toBeNull();
    expect(screen.queryByTestId('pin-key-1')).toBeNull();
  });

  it('mauvais code : message serveur, saisie effacée, toujours verrouillé', async () => {
    mocked.unlock.mockRejectedValue(new api.ApiError(401, 'Code incorrect', 'INVALID_PIN'));
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await enterLockPin('111112');
    await waitFor(() => expect(screen.getByTestId('lock-error').props.children).toBe('Code incorrect'));
    expect(screen.getByTestId('pin-input').props.value).toBe('');
    expect(status()).toBe('locked');
  });

  it('blocage serveur affiché tel quel (Trop de tentatives…)', async () => {
    mocked.unlock.mockRejectedValue(new api.ApiError(429, 'Trop de tentatives. Réessayez dans 5 minutes.', 'TOO_MANY_ATTEMPTS'));
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await enterLockPin('730518');
    await waitFor(() => expect(screen.getByTestId('lock-error').props.children).toBe('Trop de tentatives. Réessayez dans 5 minutes.'));
  });

  it('session expirée : même écran, reconnexion avec l’email mémorisé (jamais redemandé)', async () => {
    mocked.unlock.mockRejectedValue(new api.ApiError(401, 'Session expirée', 'SESSION_INVALID'));
    mocked.login.mockResolvedValue(tokens());
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await enterLockPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.login).toHaveBeenCalledWith(ADIL.email, '730518');
  });

  it('bouton Retour Android consommé tant que c’est verrouillé', async () => {
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    expect(backHandlers.length).toBeGreaterThan(0);
    expect(backHandlers.every((h) => h() === true)).toBe(true);
    expect(screen.getByTestId('lock-gate')).toBeTruthy();
  });
});

describe('fenêtre fixe de 60 minutes depuis la dernière saisie correcte du code', () => {
  const T0 = 1_000_000_000;
  const MIN = 60_000;

  let changePin: ((current: string, next: string) => Promise<void>) | undefined;
  function GrabChangePin() {
    changePin = useAuth().changePin;
    return null;
  }

  /** Code saisi (et accepté par le serveur) à T0. */
  async function unlockedAt(t = T0) {
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: false });
    mocked.currentRefreshToken.mockReturnValue('refresh-adil');
    mocked.unlock.mockResolvedValue(tokens());
    await render(
      <AuthProvider>
        <GrabChangePin />
        <Harness />
      </AuthProvider>,
    );
    await waitFor(() => screen.getByTestId('lock-gate'));
    setClock(t);
    await enterLockPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
  }

  async function leave() {
    await act(async () => appStateHandler!('background'));
  }
  /** Quitte puis revient au premier plan à l'instant donné (heure réelle + monotone). */
  async function returnAt(wall: number, mono: number = wall) {
    await leave();
    setClock(wall, mono);
    await act(async () => appStateHandler!('active'));
  }
  const isLocked = () => screen.queryByTestId('lock-gate') !== null;

  it('masque opaque immédiat dès que l’application quitte le premier plan', async () => {
    await unlockedAt();
    await leave();
    expect(screen.getByTestId('privacy-mask')).toBeTruthy();
  });

  it('retour après 20 min : pas de code', async () => {
    await unlockedAt();
    await returnAt(T0 + 20 * MIN);
    expect(isLocked()).toBe(false);
    expect(screen.queryByTestId('privacy-mask')).toBeNull();
  });

  it('retour après 59 min : pas de code', async () => {
    await unlockedAt();
    await returnAt(T0 + 59 * MIN);
    expect(isLocked()).toBe(false);
  });

  it('retour à exactement 60 min : code demandé, sans affichage fugitif des données', async () => {
    await unlockedAt();
    expect(UNLOCK_WINDOW_MS).toBe(60 * MIN);
    await returnAt(T0 + 60 * MIN);
    expect(isLocked()).toBe(true);
    expect(screen.queryByTestId('privacy-mask')).toBeNull();
    expect(screen.getByTestId('lock-name').props.children).toBe('Adil');
  });

  it('retour après 61 min : code demandé', async () => {
    await unlockedAt();
    await returnAt(T0 + 61 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('fenêtre FIXE : les retours et l’utilisation ne repoussent jamais l’échéance', async () => {
    await unlockedAt();
    await returnAt(T0 + 15 * MIN);
    await returnAt(T0 + 30 * MIN);
    await returnAt(T0 + 59 * MIN);
    expect(isLocked()).toBe(false);
    // Seulement 1 min depuis le dernier retour, mais 60 min depuis la saisie du code.
    await returnAt(T0 + 60 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('nouveau code saisi à l’échéance : nouvelle fenêtre de 60 min à partir de cette saisie', async () => {
    await unlockedAt();
    await returnAt(T0 + 60 * MIN);
    expect(isLocked()).toBe(true);
    await enterLockPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(isLocked()).toBe(false);
    await returnAt(T0 + 119 * MIN);
    expect(isLocked()).toBe(false);
    await returnAt(T0 + 120 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('heure du téléphone reculée : verrouillé par prudence', async () => {
    await unlockedAt();
    await returnAt(T0 - 1_000, T0 + 30 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('heure reculée pour prolonger la fenêtre (horloge monotone en avance) : verrouillé', async () => {
    await unlockedAt();
    // L'heure affichée prétend 10 min, l'horloge monotone en a compté 30.
    await returnAt(T0 + 10 * MIN, T0 + 30 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('horloge monotone ayant atteint 60 min : verrouillé même si l’heure réelle a été reculée', async () => {
    await unlockedAt();
    await returnAt(T0 + 59 * MIN, T0 + 60 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('veille profonde (horloge monotone en retard) : l’heure réelle fait foi, verrouillé après 60 min', async () => {
    await unlockedAt();
    await returnAt(T0 + 61 * MIN, T0 + 5 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('plusieurs changements d’état (inactive/background) : même règle, aucun prolongement', async () => {
    await unlockedAt();
    await leave();
    await act(async () => appStateHandler!('inactive'));
    setClock(T0 + 30 * MIN);
    await act(async () => appStateHandler!('active'));
    expect(isLocked()).toBe(false);
    await returnAt(T0 + 60 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('« Modifier mon code » : le nouveau code saisi ouvre une nouvelle fenêtre', async () => {
    mocked.setPin.mockResolvedValue(tokens());
    await unlockedAt();
    setClock(T0 + 50 * MIN);
    await act(async () => {
      await changePin!('730518', '4829');
    });
    expect(mocked.setPin).toHaveBeenCalledWith('730518', '4829');
    expect(mocked.setTokens).toHaveBeenLastCalledWith(tokens());
    // La longueur du nouveau code (4) remplace l'ancienne : prochain déverrouillage automatique au 4e chiffre.
    expect((await readProfiles()).find((p) => p.userId === ADIL.userId)?.pinLength).toBe(4);
    // Pas de reconnexion : toujours dans l'application.
    expect(status()).toBe('signedIn');
    expect(isLocked()).toBe(false);
    await returnAt(T0 + 109 * MIN);
    expect(isLocked()).toBe(false);
    await returnAt(T0 + 110 * MIN);
    expect(isLocked()).toBe(true);
  });

  it('session expirée/révoquée : verrou immédiat même dans la fenêtre, puis nouvelle fenêtre après le code', async () => {
    await unlockedAt();
    const handler = mocked.onSessionExpired.mock.calls.map(([h]) => h).filter(Boolean).pop() as () => void;
    mocked.currentRefreshToken.mockReturnValue(null);
    setClock(T0 + 5 * MIN);
    await act(async () => handler());
    expect(isLocked()).toBe(true);
    mocked.login.mockResolvedValue(tokens());
    await enterLockPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    await returnAt(T0 + 64 * MIN);
    expect(isLocked()).toBe(false);
    await returnAt(T0 + 65 * MIN);
    expect(isLocked()).toBe(true);
  });
});

describe('transition ancien mot de passe -> code personnel (4 ou 6 chiffres)', () => {
  it('déjà connecté à l’installation : ancien mot de passe redemandé, puis création + confirmation', async () => {
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: true });
    mocked.setPin.mockResolvedValue(tokens());
    await start();
    await waitFor(() => expect(status()).toBe('mustSetPin'));
    expect(screen.getByTestId('pin-setup-current')).toBeTruthy();
    // Pas encore mémorisé tant que le code n'est pas défini.
    expect(await readProfiles()).toEqual([]);

    await enterLegacyPassword('87654321');
    await createPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.setPin).toHaveBeenCalledWith('87654321', '730518');
    // Seule la LONGUEUR du nouveau code est mémorisée, jamais le code.
    expect(await readProfiles()).toEqual([{ ...ADIL, pinLength: 6 }]);
  });

  it('nouvel appareil : l’ancien mot de passe vient d’être saisi, seulement création + confirmation', async () => {
    mocked.login.mockResolvedValue(tokens(ADIL.userId, 'Adil', true));
    mocked.setPin.mockResolvedValue(tokens());
    let signIn: ((email: string, credential: string) => Promise<void>) | undefined;
    function Grab() {
      signIn = useAuth().signIn;
      return null;
    }
    await render(
      <AuthProvider>
        <Grab />
        <Harness />
      </AuthProvider>,
    );
    await waitFor(() => expect(status()).toBe('signedOut'));
    await act(async () => {
      await signIn!(ADIL.email, '987654321');
    });
    expect(status()).toBe('mustSetPin');
    expect(screen.queryByTestId('pin-setup-current')).toBeNull();
    await createPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.setPin).toHaveBeenCalledWith('987654321', '730518');
  });

  it('transition vers un code à 4 chiffres : création + confirmation', async () => {
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: true });
    mocked.setPin.mockResolvedValue(tokens());
    await start();
    await waitFor(() => expect(status()).toBe('mustSetPin'));
    await enterLegacyPassword('87654321');
    await createPin('4829');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.setPin).toHaveBeenCalledWith('87654321', '4829');
  });

  it('ancien mot de passe refusé par le serveur : retour à sa saisie', async () => {
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: true });
    mocked.setPin.mockRejectedValue(new api.ApiError(401, 'Code ou mot de passe actuel incorrect', 'INVALID_CREDENTIAL'));
    await start();
    await waitFor(() => expect(status()).toBe('mustSetPin'));
    await enterLegacyPassword('11112222');
    await createPin('730518');
    await waitFor(() => expect(screen.getByTestId('pin-setup-current')).toBeTruthy());
    expect(screen.getByText('Code ou mot de passe actuel incorrect')).toBeTruthy();
    expect(status()).toBe('mustSetPin');
  });
});

describe('changer d’utilisateur', () => {
  it('Adil -> Lamiaa : session fermée côté serveur, jetons et cache vidés, verrou au nom de Lamiaa, connexion avec SON email', async () => {
    await rememberProfile(LAMIAA);
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: false });
    mocked.currentRefreshToken.mockReturnValue('refresh-adil');
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));

    await fireEvent.press(screen.getByTestId('lock-switch-user'));
    await fireEvent.press(screen.getByTestId(`lock-switch-to-${LAMIAA.userId}`));
    await waitFor(() => expect(screen.getByTestId('lock-name').props.children).toBe('Lamiaa'));
    expect(mocked.logout).toHaveBeenCalledWith('refresh-adil');
    mocked.currentRefreshToken.mockReturnValue(null); // jetons effacés par clearTokens()
    expect(mocked.clearTokens).toHaveBeenCalled();
    expect(clearCache).toHaveBeenCalled();

    mocked.login.mockResolvedValue(tokens(LAMIAA.userId, 'Lamiaa'));
    await enterLockPin('205819');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.login).toHaveBeenCalledWith(LAMIAA.email, '205819');
    expect(mocked.unlock).not.toHaveBeenCalled();
    // Cache d'Adil vidé AVANT toute connexion de Lamiaa, puis de nouveau avant
    // le chargement de ses données (getMe) : jamais de donnée de l'un chez l'autre.
    const cacheClears = (clearCache as jest.Mock).mock.invocationCallOrder;
    const lamiaaLogin = mocked.login.mock.invocationCallOrder[0];
    const lamiaaData = mocked.getMe.mock.invocationCallOrder[mocked.getMe.mock.invocationCallOrder.length - 1];
    expect(cacheClears.some((order) => order < lamiaaLogin)).toBe(true);
    expect(cacheClears.some((order) => order > lamiaaLogin && order < lamiaaData)).toBe(true);
    // Aucun code de Lamiaa ni d'Adil conservé sur l'appareil.
    expect([...secureStore.values()].join('|')).not.toContain('205819');
  });

  it('personne inconnue de l’appareil : « Autre compte » -> parcours avec email', async () => {
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: false });
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await fireEvent.press(screen.getByTestId('lock-switch-user'));
    await waitFor(() => expect(status()).toBe('signedOut'));
    expect(screen.queryByTestId('lock-gate')).toBeNull();
  });
});

describe('« Code oublié ? » depuis l’écran verrouillé (récupération par email, inchangée)', () => {
  it('code email faux : message du serveur, champ vidé, on reste à l’étape du code', async () => {
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: null, refreshToken: null });
    mocked.requestPinReset.mockResolvedValue({ sent: true });
    mocked.verifyPinReset.mockRejectedValue(new api.ApiError(400, 'Code invalide'));
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await fireEvent.press(screen.getByTestId('lock-forgot'));
    await fireEvent.press(screen.getByTestId('forgot-send'));
    await waitFor(() => screen.getByTestId('forgot-code-input'));
    await typeEmailCode('135792');
    await waitFor(() => expect(screen.getByText('Code invalide')).toBeTruthy());
    expect(screen.getByTestId('forgot-code-input').props.value).toBe('');
    expect(mocked.completePinReset).not.toHaveBeenCalled();
  });

  it('email masqué, code email, nouveau code + confirmation -> application', async () => {
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: null, refreshToken: null });
    mocked.requestPinReset.mockResolvedValue({ sent: true });
    mocked.verifyPinReset.mockResolvedValue({ resetToken: 'reset-1' });
    mocked.completePinReset.mockResolvedValue(tokens());
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));

    await fireEvent.press(screen.getByTestId('lock-forgot'));
    const hint = screen.getByTestId('forgot-masked-email');
    expect(JSON.stringify(hint.props.children)).toContain('a•••@g•••.com');
    expect(screen.queryByText(/adil\.taha/)).toBeNull();

    await fireEvent.press(screen.getByTestId('forgot-send'));
    await waitFor(() => expect(mocked.requestPinReset).toHaveBeenCalledWith(ADIL.email));
    // Clavier numérique natif, chiffres visibles (pas le code personnel), aucun pavé dessiné.
    const codeInput = screen.getByTestId('forgot-code-input');
    expect(codeInput.props.keyboardType).toBe('number-pad');
    expect(codeInput.props.secureTextEntry).toBe(false);
    expect(codeInput.props.textContentType).toBe('oneTimeCode');
    expect(screen.queryByTestId('pin-pad')).toBeNull();
    // Rien n'est envoyé avant le 6e chiffre.
    await typeEmailCode('24681');
    expect(mocked.verifyPinReset).not.toHaveBeenCalled();
    await typeEmailCode('246810');
    await waitFor(() => expect(mocked.verifyPinReset).toHaveBeenCalledWith(ADIL.email, '246810'));
    await createPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.completePinReset).toHaveBeenCalledWith('reset-1', '730518');
  });
});

it('aucun code ni mot de passe dans le stockage sécurisé après les parcours', async () => {
  mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
  mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: true });
  mocked.setPin.mockResolvedValue(tokens());
  await start();
  await waitFor(() => expect(status()).toBe('mustSetPin'));
  await enterLegacyPassword('87654321');
  await createPin('730518');
  await waitFor(() => expect(status()).toBe('signedIn'));
  const stored = [...secureStore.values()].join('|');
  expect(stored).not.toContain('730518');
  expect(stored).not.toContain('87654321');
});

describe('session devenue invalide pendant l’utilisation', () => {
  // Le client API a déjà effacé les jetons et appelle le gestionnaire enregistré.
  function expireSession() {
    const handler = mocked.onSessionExpired.mock.calls.map(([h]) => h).filter(Boolean).pop() as () => void;
    mocked.currentRefreshToken.mockReturnValue(null);
    return act(async () => handler());
  }

  async function unlockedApp() {
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: false });
    mocked.currentRefreshToken.mockReturnValue('refresh-adil');
    mocked.unlock.mockResolvedValue(tokens());
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await enterLockPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    [mocked.unlock, mocked.login, mocked.setTokens, clearCache as jest.Mock].forEach((m) => m.mockClear());
  }

  it('application ouverte : retour immédiat à l’écran verrouillé au prénom, données démontées, cache vidé', async () => {
    await unlockedApp();
    await expireSession();
    expect(status()).toBe('locked');
    expect(screen.getByTestId('lock-gate')).toBeTruthy();
    expect(screen.getByTestId('lock-name').props.children).toBe('Adil');
    expect(screen.queryByText(/adil\.taha@gmail\.com/)).toBeNull();
    expect(screen.queryByTestId('app-content', { includeHiddenElements: true })).toBeNull();
    expect(clearCache).toHaveBeenCalled();
    // L'identité connue reste mémorisée sur l'appareil.
    expect((await readProfiles()).map((p) => p.userId)).toEqual([ADIL.userId]);
  });

  it('code saisi ensuite : /auth/login avec l’email mémorisé (jamais /auth/unlock ni l’email redemandé), puis application', async () => {
    await unlockedApp();
    await expireSession();
    mocked.login.mockResolvedValue(tokens());
    await enterLockPin('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.unlock).not.toHaveBeenCalled();
    expect(mocked.login).toHaveBeenCalledWith(ADIL.email, '730518');
    expect(mocked.setTokens).toHaveBeenCalledWith(tokens());
    expect(screen.queryByTestId('login-email')).toBeNull();
  });

  it('pendant la création du code (mustSetPin) : retour à l’écran de connexion, jamais au verrou', async () => {
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: true });
    await start();
    await waitFor(() => expect(status()).toBe('mustSetPin'));
    await expireSession();
    expect(status()).toBe('signedOut');
    expect(screen.queryByTestId('lock-gate')).toBeNull();
    expect(screen.queryByTestId('pin-setup-screen')).toBeNull();
  });

  it('écran déjà verrouillé : signal ignoré (aucun changement d’état)', async () => {
    await rememberProfile(ADIL);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: false });
    await start();
    await waitFor(() => expect(status()).toBe('locked'));
    await expireSession();
    expect(status()).toBe('locked');
    expect(screen.getByTestId('lock-name').props.children).toBe('Adil');
  });
});

describe('validation automatique du code (connexion et déverrouillage)', () => {
  async function lockedWith(profile: typeof ADIL & { pinLength?: 4 | 6 }) {
    await rememberProfile(profile);
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    mocked.getAuthSession.mockResolvedValue({ ...ADIL, mustSetPin: false });
    mocked.currentRefreshToken.mockReturnValue('refresh-adil');
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
  }
  const type = (digits: string) => fireEvent.changeText(screen.getByTestId('pin-input'), digits);

  it('longueur connue 4 : vérification au 4e chiffre, sans bouton « Valider »', async () => {
    mocked.unlock.mockResolvedValue(tokens());
    await lockedWith({ ...ADIL, pinLength: 4 });
    expect(screen.queryByTestId('lock-submit')).toBeNull();
    expect(screen.getByTestId('pin-input').props.maxLength).toBe(4);
    await type('482');
    expect(mocked.unlock).not.toHaveBeenCalled();
    await type('4829');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.unlock).toHaveBeenCalledTimes(1);
    expect(mocked.unlock).toHaveBeenCalledWith('refresh-adil', '4829');
  });

  it('longueur connue 6 : AUCUNE tentative au 4e chiffre, vérification au 6e', async () => {
    mocked.unlock.mockResolvedValue(tokens());
    await lockedWith({ ...ADIL, pinLength: 6 });
    expect(screen.getByTestId('pin-input').props.maxLength).toBe(6);
    await type('7305');
    await type('73051');
    expect(mocked.unlock).not.toHaveBeenCalled();
    await type('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.unlock).toHaveBeenCalledTimes(1);
  });

  it('une seule requête par tentative : toute saisie pendant la vérification est ignorée', async () => {
    let resolve: (v: unknown) => void = () => undefined;
    mocked.unlock.mockImplementation(() => new Promise((r) => (resolve = r)) as never);
    await lockedWith({ ...ADIL, pinLength: 4 });
    await type('4829');
    expect(screen.getByTestId('pin-input').props.editable).toBe(false);
    await type('4829');
    await fireEvent(screen.getByTestId('pin-input'), 'submitEditing');
    expect(mocked.unlock).toHaveBeenCalledTimes(1);
    await act(async () => resolve(tokens()));
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.unlock).toHaveBeenCalledTimes(1);
  });

  it('code incorrect : erreur claire, champ vidé, nouvelle saisie automatique possible ; longueur mémorisée conservée', async () => {
    mocked.unlock.mockRejectedValueOnce(new api.ApiError(401, 'Code incorrect', 'INVALID_PIN')).mockResolvedValueOnce(tokens());
    await lockedWith({ ...ADIL, pinLength: 4 });
    await type('1357');
    await waitFor(() => expect(screen.getByTestId('lock-error').props.children).toBe('Code incorrect'));
    expect(screen.getByTestId('pin-input').props.value).toBe('');
    expect(screen.getByTestId('pin-input').props.editable).toBe(true);
    expect((await readProfiles())[0].pinLength).toBe(4); // une erreur ne supprime jamais la longueur
    await type('4829');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.unlock).toHaveBeenCalledTimes(2);
  });

  it('compte bloqué (429) : message du serveur, saisie désactivée pendant le blocage', async () => {
    mocked.unlock.mockRejectedValue(new api.ApiError(429, 'Trop de tentatives. Réessayez dans 1 minute.', 'TOO_MANY_ATTEMPTS', 60));
    await lockedWith({ ...ADIL, pinLength: 4 });
    await type('1357');
    await waitFor(() => expect(screen.getByTestId('lock-error').props.children).toBe('Trop de tentatives. Réessayez dans 1 minute.'));
    expect(screen.getByTestId('pin-input').props.editable).toBe(false);
    await type('4829');
    expect(mocked.unlock).toHaveBeenCalledTimes(1);
  });

  it('longueur inconnue (nouvel appareil) : « Valider » à 4 ou 6 chiffres, puis longueur mémorisée', async () => {
    mocked.unlock.mockResolvedValue(tokens());
    await lockedWith(ADIL);
    const submit = () => screen.getByTestId('lock-submit');
    await type('48291');
    expect(submit().props.accessibilityState.disabled).toBe(true);
    await type('4829');
    expect(mocked.unlock).not.toHaveBeenCalled(); // jamais automatique sans longueur connue
    await fireEvent.press(submit());
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect((await readProfiles())[0].pinLength).toBe(4);
  });

  it('« Code de longueur différente ? » : saisie manuelle 4 ou 6 + Valider, aucun essai automatique, nouvelle longueur mémorisée', async () => {
    mocked.unlock.mockResolvedValue(tokens());
    await lockedWith({ ...ADIL, pinLength: 6 });
    await fireEvent.press(screen.getByTestId('lock-other-length'));
    expect(screen.getByTestId('pin-input').props.maxLength).toBe(6);
    await type('4829');
    expect(mocked.unlock).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('lock-submit'));
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.unlock).toHaveBeenCalledWith('refresh-adil', '4829');
    expect((await readProfiles())[0].pinLength).toBe(4);
  });

  it('jamais le code dans le stockage sécurisé : seulement sa longueur', async () => {
    mocked.unlock.mockResolvedValue(tokens());
    await lockedWith({ ...ADIL, pinLength: 6 });
    await type('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    const stored = [...secureStore.values()].join('|');
    expect(stored).not.toContain('730518');
    expect(stored).toContain('"pinLength":6');
  });

  it('session expirée : reconnexion avec l’email mémorisé, longueur conservée puis confirmée', async () => {
    mocked.unlock.mockRejectedValue(new api.ApiError(401, 'Session expirée', 'SESSION_INVALID'));
    mocked.login.mockResolvedValue(tokens());
    await lockedWith({ ...ADIL, pinLength: 6 });
    await type('730518');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect(mocked.login).toHaveBeenCalledWith(ADIL.email, '730518');
    expect((await readProfiles())[0].pinLength).toBe(6);
  });

  it('« Code oublié ? » : la longueur du NOUVEAU code est mémorisée', async () => {
    await rememberProfile({ ...ADIL, pinLength: 6 });
    mocked.loadStoredTokens.mockResolvedValue({ accessToken: null, refreshToken: null });
    mocked.requestPinReset.mockResolvedValue({ sent: true });
    mocked.verifyPinReset.mockResolvedValue({ resetToken: 'reset-1' });
    mocked.completePinReset.mockResolvedValue(tokens());
    await start();
    await waitFor(() => screen.getByTestId('lock-gate'));
    await fireEvent.press(screen.getByTestId('lock-forgot'));
    await fireEvent.press(screen.getByTestId('forgot-send'));
    await waitFor(() => screen.getByTestId('forgot-code-input'));
    await fireEvent.changeText(screen.getByTestId('forgot-code-input'), '246810');
    await waitFor(() => screen.getByTestId('create-pin-input-create'));
    await createPin('4829');
    await waitFor(() => expect(status()).toBe('signedIn'));
    expect((await readProfiles())[0].pinLength).toBe(4);
  });
});

it('inscription : la longueur du code choisi est mémorisée une fois l’email confirmé (jamais le code)', async () => {
  mocked.signup.mockResolvedValue({ requiresEmailVerification: true } as never);
  mocked.verifyEmailOtp.mockResolvedValue(tokens());
  let auth: ReturnType<typeof useAuth> | undefined;
  function Grab() {
    auth = useAuth();
    return null;
  }
  await render(
    <AuthProvider>
      <Grab />
      <Harness />
    </AuthProvider>,
  );
  await waitFor(() => expect(status()).toBe('signedOut'));
  await act(async () => {
    await auth!.signUp(ADIL.email, '4829', 'Adil', 'Taha');
    await auth!.verifyEmail(ADIL.email, '135790');
  });
  expect(status()).toBe('signedIn');
  const stored = await readProfiles();
  expect(stored).toEqual([{ ...ADIL, pinLength: 4 }]);
  expect([...secureStore.values()].join('|')).not.toContain('4829');
});
