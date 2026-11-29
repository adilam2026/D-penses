import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SubaccountDetailScreen } from '../SubaccountDetailScreen';

const mockNavigate = jest.fn();
const mockReplace = jest.fn();
const mockGoBack = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, replace: mockReplace, goBack: mockGoBack }),
  useRoute: () => ({ params: { id: 'voiture' } }),
  useFocusEffect: (cb: () => void) => {
    const React = require('react');
    React.useEffect(() => cb(), []);
  },
}));

const mockListAccounts = jest.fn();
const mockListFinancialOperations = jest.fn();
const mockListGoals = jest.fn();
jest.mock('../../api/client', () => ({
  listAccounts: () => mockListAccounts(),
  listFinancialOperations: (...args: unknown[]) => mockListFinancialOperations(...args),
  listGoals: () => mockListGoals(),
  renameSubaccount: jest.fn(),
}));

const TEST_INSET_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function renderWithSafeArea(ui: React.ReactElement) {
  return render(<SafeAreaProvider initialMetrics={TEST_INSET_METRICS}>{ui}</SafeAreaProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockListFinancialOperations.mockResolvedValue([]);
  mockListGoals.mockResolvedValue([]);
});

it('affiche "Solde" + "Rattaché à {compte}" (jamais "Disponible"), quel que soit le solde', async () => {
  mockListAccounts.mockResolvedValue([
    { id: 'cih', name: 'CIH', bank: null, type: 'COURANT', ownerMemberId: null, ownerLabel: null, balance: 20000, nonAffecte: 15000, subaccounts: [{ id: 'voiture', accountId: 'cih', name: 'CIH-Voiture', active: true, balance: 5000 }] },
  ]);
  renderWithSafeArea(<SubaccountDetailScreen />);
  await waitFor(() => expect(screen.getByText('CIH-Voiture')).toBeTruthy());
  expect(screen.getByText('Rattaché à CIH')).toBeTruthy();
  expect(screen.getByText('Solde')).toBeTruthy();
  expect(screen.queryByText('Disponible')).toBeNull();
  expect(screen.queryByTestId('subaccount-negative-badge')).toBeNull();
  expect(screen.getByTestId('subaccount-balance').props.style).not.toEqual(expect.arrayContaining([expect.objectContaining({ color: '#C14343' })]));
});

it('menu ⋯ propose "Ajouter de l\'argent" en plus de Modifier/Ajouter une transaction', async () => {
  mockListAccounts.mockResolvedValue([
    { id: 'cih', name: 'CIH', bank: null, type: 'COURANT', ownerMemberId: null, ownerLabel: null, balance: 20000, nonAffecte: 15000, subaccounts: [{ id: 'voiture', accountId: 'cih', name: 'CIH-Voiture', active: true, balance: 5000 }] },
  ]);
  renderWithSafeArea(<SubaccountDetailScreen />);
  await waitFor(() => screen.getByTestId('subaccount-detail-menu'));
  fireEvent.press(screen.getByTestId('subaccount-detail-menu'));
  await waitFor(() => screen.getByTestId('subaccount-detail-choice-sheet-option-add-money'));
  fireEvent.press(screen.getByTestId('subaccount-detail-choice-sheet-option-add-money'));
  expect(mockNavigate).toHaveBeenCalledWith('Tabs', {
    screen: 'Ajouter',
    params: { prefill: { kind: 'SAVINGS_CONTRIBUTION', destinationAccountId: 'cih', destinationSubaccountId: 'voiture' } },
  });
});

it('le sous-compte "Santé" redirige vers Health (jamais cet écran générique)', async () => {
  mockListAccounts.mockResolvedValue([
    { id: 'cih', name: 'CIH', bank: null, type: 'COURANT', ownerMemberId: null, ownerLabel: null, balance: 3000, nonAffecte: 0, subaccounts: [{ id: 'voiture', accountId: 'cih', name: 'CIH-Santé', active: true, balance: 3000 }] },
  ]);
  renderWithSafeArea(<SubaccountDetailScreen />);
  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('Health', { id: 'voiture' }));
});

it('enveloppe négative : montant avec signe moins, pastille « En négatif » et explication', async () => {
  mockListAccounts.mockResolvedValue([
    { id: 'bp', name: 'BP', bank: null, type: 'COURANT', ownerMemberId: null, ownerLabel: null, balance: 1100, nonAffecte: 0, subaccounts: [{ id: 'voiture', accountId: 'bp', name: 'Enveloppe A', active: true, balance: -100 }] },
  ]);
  renderWithSafeArea(<SubaccountDetailScreen />);
  await waitFor(() => screen.getByTestId('subaccount-balance'));
  expect(screen.getByTestId('subaccount-balance').props.children).toBe('-100 DH');
  expect(screen.getByTestId('subaccount-balance').props.style).toEqual(expect.arrayContaining([expect.objectContaining({ color: '#C14343' })]));
  expect(screen.getByText('Solde')).toBeTruthy();
  expect(screen.queryByText('Disponible')).toBeNull();
  expect(screen.getByTestId('subaccount-negative-badge')).toBeTruthy();
  expect(screen.getByText('En négatif')).toBeTruthy();
  expect(screen.getByText('Dépenses au-delà de la provision de cette enveloppe.')).toBeTruthy();
});

it('enveloppe positive ou à zéro : aucune pastille « En négatif »', async () => {
  mockListAccounts.mockResolvedValue([
    { id: 'bp', name: 'BP', bank: null, type: 'COURANT', ownerMemberId: null, ownerLabel: null, balance: 1100, nonAffecte: 1100, subaccounts: [{ id: 'voiture', accountId: 'bp', name: 'Enveloppe A', active: true, balance: -0.4 }] },
  ]);
  renderWithSafeArea(<SubaccountDetailScreen />);
  await waitFor(() => screen.getByTestId('subaccount-balance'));
  expect(screen.getByTestId('subaccount-balance').props.children).toBe('0 DH');
  expect(screen.queryByTestId('subaccount-negative-badge')).toBeNull();
});

it('objectif sur une enveloppe négative : jauge bornée à 0 % et pastille « En négatif »', async () => {
  mockListAccounts.mockResolvedValue([
    { id: 'bp', name: 'BP', bank: null, type: 'COURANT', ownerMemberId: null, ownerLabel: null, balance: 1100, nonAffecte: 0, subaccounts: [{ id: 'voiture', accountId: 'bp', name: 'Enveloppe A', active: true, balance: -100 }] },
  ]);
  mockListGoals.mockResolvedValue([{ id: 'g1', subaccountId: 'voiture', accountId: null, targetAmount: 1000, current: -100, percent: 0, targetDate: null, label: null }]);
  renderWithSafeArea(<SubaccountDetailScreen />);
  await waitFor(() => screen.getByTestId('subaccount-goal-card'));
  expect(screen.getByText('0%')).toBeTruthy();
  expect(screen.getByText('-100 DH / 1 000 DH')).toBeTruthy();
  expect(screen.getByTestId('subaccount-negative-badge')).toBeTruthy();
});
