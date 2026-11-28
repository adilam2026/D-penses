import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { SignupScreen } from '../SignupScreen';
import { ApiError } from '../../../api/client';

/**
 * Corrections UI/UX finales §17 (bug bloquant) — jamais "Erreur interne du
 * serveur" affiché tel quel : messages explicites selon le cas (email déjà
 * utilisé, email invalide, mot de passe trop court, champ manquant, erreur
 * réseau) et un message générique dédié pour une vraie panne serveur (5xx).
 */
const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

const mockSignUp = jest.fn();
jest.mock('../../../auth/AuthContext', () => ({
  useAuth: () => ({ signUp: mockSignUp }),
}));

beforeEach(() => {
  jest.clearAllMocks();
});

async function enterNewPin(digits: string) {
  await fireEvent.changeText(screen.getByTestId('create-pin-input-create'), digits);
  await fireEvent.press(screen.getByTestId('create-pin-submit'));
}

async function confirmPin(digits: string) {
  await fireEvent.changeText(screen.getByTestId('create-pin-input-confirm'), digits);
  await fireEvent.press(screen.getByTestId('create-pin-submit'));
}

async function goToPin() {
  await render(<SignupScreen />);
  await fireEvent.changeText(screen.getByPlaceholderText('Prénom'), 'Test');
  await fireEvent.changeText(screen.getByPlaceholderText('Nom'), 'User');
  await fireEvent.changeText(screen.getByPlaceholderText('Email'), 'test.user@example.com');
  await fireEvent.press(screen.getByTestId('signup-continue'));
}

async function fillAndSubmit(pin = '482913', confirm = pin) {
  await goToPin();
  await enterNewPin(pin);
  await confirmPin(confirm);
}

it('plus de mot de passe : champ absent, le code à 6 chiffres est créé puis confirmé au clavier natif', async () => {
  mockSignUp.mockResolvedValue(undefined);
  await render(<SignupScreen />);
  expect(screen.queryByPlaceholderText(/Mot de passe/)).toBeNull();
  await fireEvent.changeText(screen.getByPlaceholderText('Prénom'), 'Test');
  await fireEvent.changeText(screen.getByPlaceholderText('Nom'), 'User');
  await fireEvent.changeText(screen.getByPlaceholderText('Email'), 'test.user@example.com');
  await fireEvent.press(screen.getByTestId('signup-continue'));
  expect(screen.getByText('Créez votre code')).toBeTruthy();
  expect(screen.getByTestId('create-pin-input-create').props.secureTextEntry).toBe(true);
  expect(screen.getByTestId('create-pin-input-create').props.keyboardType).toBe('number-pad');
  expect(screen.queryByTestId('pin-pad')).toBeNull();
  await enterNewPin('482913');
  expect(screen.getByText('Confirmez votre code')).toBeTruthy();
  await confirmPin('482913');
  await waitFor(() => expect(mockSignUp).toHaveBeenCalledWith('test.user@example.com', '482913', 'Test', 'User'));
});

it('code à 4 chiffres créé puis confirmé', async () => {
  mockSignUp.mockResolvedValue(undefined);
  await goToPin();
  await enterNewPin('4829');
  // Confirmation : exactement la longueur choisie (4).
  expect(screen.getByTestId('create-pin-input-confirm').props.maxLength).toBe(4);
  await confirmPin('4829');
  await waitFor(() => expect(mockSignUp).toHaveBeenCalledWith('test.user@example.com', '4829', 'Test', 'User'));
});

it('création : Valider actif à 4 et 6 chiffres seulement (5 refusé), aucune validation automatique', async () => {
  await goToPin();
  const disabled = () => screen.getByTestId('create-pin-submit').props.accessibilityState?.disabled;
  for (const [text, isDisabled] of [['', true], ['482', true], ['4829', false], ['48291', true], ['482913', false]] as const) {
    await fireEvent.changeText(screen.getByTestId('create-pin-input-create'), text);
    expect(disabled()).toBe(isDisabled);
  }
  expect(screen.getByTestId('create-pin-create')).toBeTruthy();
});

it('confirmation d’une autre longueur impossible : Valider inactif tant que la longueur diffère', async () => {
  await goToPin();
  await enterNewPin('482913');
  const disabled = () => screen.getByTestId('create-pin-submit').props.accessibilityState?.disabled;
  await fireEvent.changeText(screen.getByTestId('create-pin-input-confirm'), '4829');
  expect(disabled()).toBe(true);
  await fireEvent.changeText(screen.getByTestId('create-pin-input-confirm'), '482913');
  expect(disabled()).toBe(false);
});

it('codes différents : rien n’est envoyé, on recommence la création', async () => {
  await fillAndSubmit('482913', '482914');
  expect(mockSignUp).not.toHaveBeenCalled();
  expect(screen.getByText('Les deux codes ne correspondent pas. Recommencez.')).toBeTruthy();
  expect(screen.getByText('Créez votre code')).toBeTruthy();
});

it.each(['123456', '111111', '654321', '1234', '1111', '4321', '0123', '9876'])('code trivial refusé immédiatement (%s)', async (pin) => {
  await goToPin();
  await enterNewPin(pin);
  expect(screen.getByTestId('create-pin-error')).toBeTruthy();
  expect(screen.getByTestId('create-pin-create')).toBeTruthy();
  expect(mockSignUp).not.toHaveBeenCalled();
});

it('inscription réussie → navigue vers VerifyEmail avec l\'email saisi', async () => {
  mockSignUp.mockResolvedValue(undefined);
  await fillAndSubmit();

  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('VerifyEmail', { email: 'test.user@example.com' }));
});

it('email déjà utilisé (409) → message backend affiché tel quel', async () => {
  mockSignUp.mockRejectedValue(new ApiError(409, 'Un compte existe déjà avec cet email'));
  await fillAndSubmit();

  await waitFor(() => expect(screen.getByText('Un compte existe déjà avec cet email')).toBeTruthy());
});

it('email invalide (400) → message backend affiché tel quel', async () => {
  mockSignUp.mockRejectedValue(new ApiError(400, 'Adresse email invalide'));
  await fillAndSubmit();

  await waitFor(() => expect(screen.getByText('Adresse email invalide')).toBeTruthy());
});

it('code refusé par le serveur (400) → message backend affiché tel quel', async () => {
  mockSignUp.mockRejectedValue(new ApiError(400, 'Ce code est trop simple — évitez les chiffres identiques ou qui se suivent'));
  await fillAndSubmit();

  await waitFor(() => expect(screen.getByText('Ce code est trop simple — évitez les chiffres identiques ou qui se suivent')).toBeTruthy());
});

it('erreur serveur réelle (500) → jamais "Erreur interne du serveur", message générique dédié', async () => {
  mockSignUp.mockRejectedValue(new ApiError(500, 'Erreur interne du serveur'));
  await fillAndSubmit();

  await waitFor(() => expect(screen.getByText('Impossible de créer le compte pour le moment. Réessayez.')).toBeTruthy());
  expect(screen.queryByText('Erreur interne du serveur')).toBeNull();
});

it('erreur réseau (fetch échoue avant réponse HTTP) → message réseau dédié', async () => {
  mockSignUp.mockRejectedValue(new TypeError('Network request failed'));
  await fillAndSubmit();

  await waitFor(() => expect(screen.getByText('Erreur réseau — vérifiez votre connexion et réessayez.')).toBeTruthy());
});
