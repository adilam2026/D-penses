jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: { getItem: jest.fn(async () => null), setItem: jest.fn(async () => undefined), removeItem: jest.fn(async () => undefined) },
}));

jest.mock('../../state/cache', () => ({ clearCache: jest.fn() }));

const mockGoBack = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ goBack: mockGoBack, navigate: jest.fn() }),
}));

jest.mock('../../api/client', () => {
  class ApiError extends Error {
    status: number;
    code?: string;
    constructor(status: number, message: string, errorCode?: string) {
      super(message);
      this.status = status;
      this.code = errorCode;
    }
  }
  return {
    ApiError,
    loadStoredTokens: jest.fn(async () => ({ accessToken: null, refreshToken: null })),
    getAuthSession: jest.fn(),
    getMe: jest.fn(),
    login: jest.fn(),
    unlock: jest.fn(),
    setPin: jest.fn(),
    verifyPin: jest.fn(),
    logout: jest.fn(async () => undefined),
    clearTokens: jest.fn(async () => undefined),
    setTokens: jest.fn(async () => undefined),
    currentRefreshToken: jest.fn(() => null),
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
import { AppState } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import * as api from '../../api/client';
import { AuthProvider } from '../../auth/AuthContext';
import { ChangePinScreen } from '../ChangePinScreen';

const mocked = api as jest.Mocked<typeof api>;
const secureStore = (SecureStore as unknown as { __store: Map<string, string> }).__store;
const NEW_TOKENS = { accessToken: 'access-new', refreshToken: 'refresh-new', mustSetPin: false, user: { id: 'u-adil', firstName: 'Adil' } };

let appStateHandlers: ((s: string) => void)[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  secureStore.clear();
  appStateHandlers = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_: string, handler: (s: string) => void) => {
    appStateHandlers.push(handler);
    return { remove: jest.fn() };
  }) as never);
  mocked.verifyPin.mockResolvedValue({ valid: true });
  mocked.setPin.mockResolvedValue(NEW_TOKENS);
});

afterEach(() => jest.restoreAllMocks());

async function open() {
  await render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}>
      <AuthProvider>
        <ChangePinScreen />
      </AuthProvider>
    </SafeAreaProvider>,
  );
  await waitFor(() => screen.getByTestId('change-pin-current'));
}

async function enterCurrent(pin: string) {
  await fireEvent.changeText(screen.getByTestId('change-pin-current-input'), pin);
  await fireEvent.press(screen.getByTestId('change-pin-current-submit'));
}
async function enterNew(pin: string) {
  await fireEvent.changeText(screen.getByTestId('create-pin-input-create'), pin);
  await fireEvent.press(screen.getByTestId('create-pin-submit'));
}
async function confirm(pin: string) {
  await fireEvent.changeText(screen.getByTestId('create-pin-input-confirm'), pin);
  await fireEvent.press(screen.getByTestId('create-pin-submit'));
}

it('6 -> 4 chiffres : code actuel vérifié par le serveur, nouveau code, confirmation, « Code modifié avec succès »', async () => {
  await open();
  expect(screen.getByText('Étape 1 sur 3')).toBeTruthy();
  expect(screen.getByTestId('change-pin-current-input').props.secureTextEntry).toBe(true);
  expect(screen.getByTestId('change-pin-current-input').props.keyboardType).toBe('number-pad');

  await enterCurrent('730518');
  await waitFor(() => expect(screen.getByTestId('create-pin-create')).toBeTruthy());
  expect(mocked.verifyPin).toHaveBeenCalledWith('730518');
  expect(screen.getByText('Étape 2 sur 3')).toBeTruthy();

  await enterNew('4829');
  expect(screen.getByText('Étape 3 sur 3')).toBeTruthy();
  await confirm('4829');

  await waitFor(() => expect(screen.getByTestId('change-pin-success')).toBeTruthy());
  expect(screen.getByText('Code modifié avec succès')).toBeTruthy();
  expect(mocked.setPin).toHaveBeenCalledWith('730518', '4829');
  // Nouvelle session de cet appareil enregistrée directement : aucune reconnexion, aucun email.
  expect(mocked.setTokens).toHaveBeenCalledWith(NEW_TOKENS);
  expect(mocked.login).not.toHaveBeenCalled();
  expect(mocked.requestPinReset).not.toHaveBeenCalled();
  expect(mocked.verifyPinReset).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByTestId('change-pin-finish'));
  expect(mockGoBack).toHaveBeenCalled();
});

it('4 -> 6 chiffres', async () => {
  await open();
  await enterCurrent('4829');
  await waitFor(() => screen.getByTestId('create-pin-create'));
  await enterNew('730518');
  await confirm('730518');
  await waitFor(() => screen.getByTestId('change-pin-success'));
  expect(mocked.verifyPin).toHaveBeenCalledWith('4829');
  expect(mocked.setPin).toHaveBeenCalledWith('4829', '730518');
});

it('code actuel : Valider actif à 4 et 6 chiffres seulement, aucun envoi automatique', async () => {
  await open();
  const disabled = () => screen.getByTestId('change-pin-current-submit').props.accessibilityState?.disabled;
  for (const [text, isDisabled] of [['', true], ['482', true], ['4829', false], ['48291', true], ['482913', false]] as const) {
    await fireEvent.changeText(screen.getByTestId('change-pin-current-input'), text);
    expect(disabled()).toBe(isDisabled);
  }
  expect(mocked.verifyPin).not.toHaveBeenCalled();
});

it('code actuel incorrect : message du serveur, champ vidé, on reste à l’étape 1', async () => {
  mocked.verifyPin.mockRejectedValue(new api.ApiError(401, 'Code actuel incorrect', 'INVALID_PIN'));
  await open();
  await enterCurrent('111112');
  await waitFor(() => expect(screen.getByTestId('change-pin-error').props.children).toBe('Code actuel incorrect'));
  expect(screen.getByTestId('change-pin-current-input').props.value).toBe('');
  expect(screen.queryByTestId('create-pin-create')).toBeNull();
  expect(mocked.setPin).not.toHaveBeenCalled();
});

it('trop de tentatives : message du serveur affiché tel quel', async () => {
  mocked.verifyPin.mockRejectedValue(new api.ApiError(429, 'Trop de tentatives. Réessayez dans 5 minutes.', 'TOO_MANY_ATTEMPTS'));
  await open();
  await enterCurrent('730518');
  await waitFor(() => expect(screen.getByTestId('change-pin-error').props.children).toBe('Trop de tentatives. Réessayez dans 5 minutes.'));
});

it('nouveau code trop simple ou identique au code actuel : refusé avant tout envoi', async () => {
  await open();
  await enterCurrent('730518');
  await waitFor(() => screen.getByTestId('create-pin-create'));
  for (const trivial of ['1234', '1111', '123456', '987654']) {
    await enterNew(trivial);
    expect(screen.getByTestId('create-pin-error').props.children).toMatch(/trop simple/);
    expect(screen.getByTestId('create-pin-create')).toBeTruthy();
  }
  await enterNew('730518');
  expect(screen.getByTestId('create-pin-error').props.children).toBe('Choisissez un code différent du code actuel');
  expect(mocked.setPin).not.toHaveBeenCalled();
});

it('confirmation différente : on recommence le nouveau code, rien n’est enregistré', async () => {
  await open();
  await enterCurrent('730518');
  await waitFor(() => screen.getByTestId('create-pin-create'));
  await enterNew('4829');
  await confirm('4828');
  expect(screen.getByText('Les deux codes ne correspondent pas. Recommencez.')).toBeTruthy();
  expect(screen.getByTestId('create-pin-create')).toBeTruthy();
  expect(mocked.setPin).not.toHaveBeenCalled();
});

it('code actuel refusé à l’enregistrement (changé ailleurs entre-temps) : retour à l’étape 1 avec le message', async () => {
  mocked.setPin.mockRejectedValue(new api.ApiError(401, 'Code ou mot de passe actuel incorrect', 'INVALID_CREDENTIAL'));
  await open();
  await enterCurrent('730518');
  await waitFor(() => screen.getByTestId('create-pin-create'));
  await enterNew('4829');
  await confirm('4829');
  await waitFor(() => expect(screen.getByTestId('change-pin-error').props.children).toBe('Code ou mot de passe actuel incorrect'));
  expect(screen.getByTestId('change-pin-current')).toBeTruthy();
});

it('nouveau code refusé par le serveur (400) : message affiché, aucun succès', async () => {
  mocked.setPin.mockRejectedValue(new api.ApiError(400, 'Ce code est trop simple — évitez les chiffres identiques ou qui se suivent'));
  await open();
  await enterCurrent('730518');
  await waitFor(() => screen.getByTestId('create-pin-create'));
  await enterNew('4829');
  await confirm('4829');
  await waitFor(() => expect(screen.getByTestId('create-pin-error').props.children).toMatch(/trop simple/));
  expect(screen.queryByTestId('change-pin-success')).toBeNull();
});

it('application en arrière-plan pendant le parcours : code actuel oublié, retour à l’étape 1', async () => {
  await open();
  await enterCurrent('730518');
  await waitFor(() => screen.getByTestId('create-pin-create'));
  await act(async () => appStateHandlers.forEach((h) => h('background')));
  await waitFor(() => expect(screen.getByTestId('change-pin-current')).toBeTruthy());
  expect(mocked.setPin).not.toHaveBeenCalled();
});

it('aucun code (actuel ou nouveau) stocké sur l’appareil', async () => {
  await open();
  await enterCurrent('730518');
  await waitFor(() => screen.getByTestId('create-pin-create'));
  await enterNew('4829');
  await confirm('4829');
  await waitFor(() => screen.getByTestId('change-pin-success'));
  const stored = [...secureStore.values()].join('|');
  expect(stored).not.toContain('730518');
  expect(stored).not.toContain('4829');
});
