import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { LoginScreen } from '../LoginScreen';
import { ApiError } from '../../../api/client';

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

const mockSignIn = jest.fn();
const mockSwitchUser = jest.fn();
let mockProfiles: { userId: string; firstName: string; email: string }[] = [];
jest.mock('../../../auth/AuthContext', () => ({
  useAuth: () => ({ signIn: mockSignIn, profiles: mockProfiles, switchUser: mockSwitchUser }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockProfiles = [];
});

async function enterCode(digits: string) {
  await fireEvent.changeText(screen.getByTestId('pin-input'), digits);
}

async function goToCredential() {
  await render(<LoginScreen />);
  await fireEvent.changeText(screen.getByTestId('login-email'), ' adil@example.com ');
  await fireEvent.press(screen.getByTestId('login-continue'));
}

const submitDisabled = () => screen.getByTestId('login-submit').props.accessibilityState?.disabled;

it('code au clavier numérique natif : masqué, chiffres uniquement, aucune validation automatique', async () => {
  await goToCredential();
  const input = screen.getByTestId('pin-input');
  expect(input.props.secureTextEntry).toBe(true);
  expect(input.props.keyboardType).toBe('number-pad');
  expect(input.props.maxLength).toBe(6);
  expect(screen.queryByTestId('pin-pad')).toBeNull();
  expect(screen.queryByTestId('pin-key-1')).toBeNull();
  await enterCode('730518');
  expect(mockSignIn).not.toHaveBeenCalled();
  await enterCode('7a3-05 18');
  expect(screen.getByTestId('pin-input').props.value).toBe('730518');
});

it('Valider : actif à 4 et 6 chiffres, désactivé à 3 et 5', async () => {
  await goToCredential();
  for (const [text, disabled] of [['', true], ['482', true], ['4829', false], ['48291', true], ['482913', false]] as const) {
    await enterCode(text);
    expect(submitDisabled()).toBe(disabled);
  }
  await enterCode('48291');
  await fireEvent.press(screen.getByTestId('login-submit'));
  expect(mockSignIn).not.toHaveBeenCalled();
});

it('code à 4 chiffres + Valider -> connexion', async () => {
  mockSignIn.mockResolvedValue(undefined);
  await goToCredential();
  await enterCode('4829');
  await fireEvent.press(screen.getByTestId('login-submit'));
  await waitFor(() => expect(mockSignIn).toHaveBeenCalledWith('adil@example.com', '4829'));
});

it('code à 6 chiffres + Valider -> connexion', async () => {
  mockSignIn.mockResolvedValue(undefined);
  await goToCredential();
  await enterCode('730518');
  await fireEvent.press(screen.getByTestId('login-submit'));
  await waitFor(() => expect(mockSignIn).toHaveBeenCalledWith('adil@example.com', '730518'));
});

it('mauvais code : message serveur, saisie effacée', async () => {
  mockSignIn.mockRejectedValue(new ApiError(401, 'Identifiants invalides'));
  await goToCredential();
  await enterCode('730518');
  await fireEvent.press(screen.getByTestId('login-submit'));
  await waitFor(() => expect(screen.getByTestId('login-error').props.children).toBe('Identifiants invalides'));
  expect(screen.getByTestId('pin-input').props.value).toBe('');
});

it('transition : ancien mot de passe 8/9 chiffres saisi en entier puis « Se connecter »', async () => {
  mockSignIn.mockResolvedValue(undefined);
  await goToCredential();
  await fireEvent.press(screen.getByTestId('login-toggle-legacy'));
  expect(screen.getByTestId('pin-input').props.maxLength).toBe(12);
  await enterCode('987654321');
  expect(mockSignIn).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByTestId('login-submit'));
  await waitFor(() => expect(mockSignIn).toHaveBeenCalledWith('adil@example.com', '987654321'));
});

it('personnes déjà connues : proposées par leur prénom (sans afficher leur email)', async () => {
  mockProfiles = [{ userId: 'u-lamiaa', firstName: 'Lamiaa', email: 'lamiaa@example.com' }];
  await render(<LoginScreen />);
  expect(screen.getByText('Continuer en tant que Lamiaa')).toBeTruthy();
  expect(screen.queryByText(/lamiaa@example\.com/)).toBeNull();
  await fireEvent.press(screen.getByTestId('login-profile-u-lamiaa'));
  expect(mockSwitchUser).toHaveBeenCalledWith(mockProfiles[0]);
});
