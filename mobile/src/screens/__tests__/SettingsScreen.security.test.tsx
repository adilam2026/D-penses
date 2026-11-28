import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { SettingsScreen } from '../SettingsScreen';

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate, goBack: jest.fn() }),
  useFocusEffect: () => undefined,
}));

jest.mock('../../api/client', () => ({
  getMyHousehold: jest.fn(() => new Promise(() => undefined)),
  getMe: jest.fn(() => new Promise(() => undefined)),
  updateHouseholdSettings: jest.fn(),
}));

it('Paramètres > Sécurité > « Modifier mon code d’accès » ouvre le parcours dans l’application', async () => {
  await render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}>
      <SettingsScreen />
    </SafeAreaProvider>,
  );
  expect(screen.getByText('SÉCURITÉ')).toBeTruthy();
  expect(screen.getByText("Modifier mon code d'accès")).toBeTruthy();
  await fireEvent.press(screen.getByTestId('settings-change-pin-row'));
  expect(mockNavigate).toHaveBeenCalledWith('ChangePin');
});
