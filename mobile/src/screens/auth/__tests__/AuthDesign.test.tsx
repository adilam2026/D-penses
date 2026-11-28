import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react-native';
import { CreatePinSteps } from '../CreatePinSteps';
import { LockScreen } from '../LockScreen';
import { LoginScreen } from '../LoginScreen';
import { PinInput, PinLengthHint } from '../../../ui/PinInput';

/**
 * Rendu de l'identité Auth (redesign visuel) : aucune logique testée ici,
 * uniquement ce qui doit être affiché — et ce qui ne doit jamais l'être.
 */
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: jest.fn() }),
}));

let mockAuth: Record<string, unknown> = {};
jest.mock('../../../auth/AuthContext', () => ({
  useAuth: () => mockAuth,
}));

const ADIL = { userId: 'u-adil', firstName: 'Adil', email: 'adil.taha@gmail.com' };
const LAMIAA = { userId: 'u-lamiaa', firstName: 'Lamiaa', email: 'lamiaa@example.com' };

beforeEach(() => {
  mockAuth = { profile: ADIL, profiles: [ADIL], unlock: jest.fn(), switchUser: jest.fn(), signIn: jest.fn() };
});

describe('champ de code (clavier numérique natif)', () => {
  it('masqué, clavier numérique, aucune autocomplétion ni copier/coller, 6 chiffres au plus', async () => {
    await render(<PinInput value="" onChange={jest.fn()} maxLength={6} />);
    const input = screen.getByTestId('pin-input');
    expect(input.props.secureTextEntry).toBe(true);
    expect(input.props.keyboardType).toBe('number-pad');
    expect(input.props.inputMode).toBe('numeric');
    expect(input.props.autoComplete).toBe('off');
    expect(input.props.autoCorrect).toBe(false);
    expect(input.props.contextMenuHidden).toBe(true);
    expect(input.props.maxLength).toBe(6);
    // Aucun bouton de pavé dessiné par l'application.
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('ne transmet que des chiffres, dans la limite de maxLength', async () => {
    const onChange = jest.fn();
    await render(<PinInput value="" onChange={onChange} maxLength={6} />);
    await fireEvent.changeText(screen.getByTestId('pin-input'), '12a3 4-567');
    expect(onChange).toHaveBeenLastCalledWith('123456');
  });

  it('rappel « 4 ou 6 chiffres », mis en évidence à 5 chiffres', async () => {
    const { rerender } = await render(<PinLengthHint length={4} />);
    expect(screen.getByText('4 ou 6 chiffres')).toBeTruthy();
    await rerender(<PinLengthHint length={5} />);
    expect(screen.getByText('Le code fait 4 ou 6 chiffres')).toBeTruthy();
  });
});

describe('création du code', () => {
  it('« Étape 1 sur 2 » + conseil discret, puis « Étape 2 sur 2 » sans conseil', async () => {
    await render(<CreatePinSteps onDone={jest.fn(async () => undefined)} />);
    expect(screen.getByText('Étape 1 sur 2')).toBeTruthy();
    expect(screen.getByText('Créez votre code')).toBeTruthy();
    expect(screen.getByText('Évitez 1234, 1111 ou 123456')).toBeTruthy();
    expect(screen.getByText('4 ou 6 chiffres')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('create-pin-input-create'), '730518');
    await fireEvent.press(screen.getByTestId('create-pin-submit'));
    expect(screen.getByText('Étape 2 sur 2')).toBeTruthy();
    expect(screen.getByText('Confirmez votre code')).toBeTruthy();
    expect(screen.getByText('6 chiffres')).toBeTruthy();
    expect(screen.queryByText('Évitez 1234, 1111 ou 123456')).toBeNull();
  });
});

describe('écran verrouillé', () => {
  it('identité discrète, initiale + prénom, champ de code natif + Valider, deux liens — jamais l’email', async () => {
    await render(<LockScreen />);
    expect(within(screen.getByTestId('auth-header')).getByText('Finance Maison')).toBeTruthy();
    expect(screen.getByText('A')).toBeTruthy();
    expect(screen.getByTestId('lock-name').props.children).toBe('Adil');
    expect(screen.getByTestId('pin-input').props.secureTextEntry).toBe(true);
    expect(screen.getByTestId('lock-submit')).toBeTruthy();
    expect(screen.queryByTestId('pin-pad')).toBeNull();
    expect(screen.getByText('Code oublié ?')).toBeTruthy();
    expect(screen.getByText("Changer d'utilisateur")).toBeTruthy();
    expect(screen.queryByText(/adil\.taha/)).toBeNull();
    expect(screen.queryByText('Bon retour')).toBeNull();
  });

  it('changer d’utilisateur : carte avec initiale + prénom, « Autre compte », « Annuler » hors carte', async () => {
    mockAuth = { ...mockAuth, profiles: [ADIL, LAMIAA] };
    await render(<LockScreen />);
    await fireEvent.press(screen.getByTestId('lock-switch-user'));
    const row = screen.getByTestId('lock-switch-to-u-lamiaa');
    expect(within(row).getByText('L')).toBeTruthy();
    expect(within(row).getByText('Lamiaa')).toBeTruthy();
    expect(screen.getByTestId('lock-switch-other')).toBeTruthy();
    expect(screen.getByTestId('lock-switch-cancel')).toBeTruthy();
    expect(screen.queryByText(/lamiaa@example\.com/)).toBeNull();
  });
});

describe('connexion', () => {
  it('carte « Bon retour » ; personne connue : initiale + prénom en premier, sans son email', async () => {
    mockAuth = { ...mockAuth, profiles: [LAMIAA] };
    await render(<LoginScreen />);
    expect(screen.getByText('Bon retour')).toBeTruthy();
    const known = screen.getByTestId('login-profile-u-lamiaa');
    expect(within(known).getByText('L')).toBeTruthy();
    expect(within(known).getByText('Lamiaa')).toBeTruthy();
    expect(screen.queryByText(/lamiaa@example\.com/)).toBeNull();
  });

  it('étape code : « Code oublié ? » en avant, ancien mot de passe toujours disponible', async () => {
    mockAuth = { ...mockAuth, profiles: [] };
    await render(<LoginScreen />);
    await fireEvent.changeText(screen.getByTestId('login-email'), 'adil.taha@gmail.com');
    await fireEvent.press(screen.getByTestId('login-continue'));
    expect(screen.getByText('Votre code')).toBeTruthy();
    expect(screen.getByText('Code oublié ?')).toBeTruthy();
    expect(screen.getByText('Première connexion avec votre ancien mot de passe ?')).toBeTruthy();
    expect(screen.getByTestId('pin-input').props.keyboardType).toBe('number-pad');
    expect(screen.queryByTestId('pin-pad')).toBeNull();
  });
});
