import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { formatDh } from '../formatMoney';
import { isNegativeAmount, NegativeBadge } from '../NegativeBadge';
import { AccountCard } from '../AccountCard';
import { colors } from '../theme';

describe('montants négatifs (enveloppes)', () => {
  it('formatDh : signe moins explicite, jamais « -0 DH »', () => {
    expect(formatDh(-100)).toBe('-100 DH');
    expect(formatDh(-2200)).toBe(`-${(2200).toLocaleString('fr-FR')} DH`);
    expect(formatDh(1100)).toBe(`${(1100).toLocaleString('fr-FR')} DH`);
    expect(formatDh(-0.4)).toBe('0 DH');
    expect(formatDh(0)).toBe('0 DH');
  });

  it('isNegativeAmount : basé sur le montant affiché (arrondi)', () => {
    expect(isNegativeAmount(-100)).toBe(true);
    expect(isNegativeAmount(-0.6)).toBe(true);
    expect(isNegativeAmount(-0.4)).toBe(false);
    expect(isNegativeAmount(0)).toBe(false);
    expect(isNegativeAmount(null)).toBe(false);
  });

  it('pastille « En négatif »', async () => {
    await render(<NegativeBadge testID="badge" />);
    expect(screen.getByText('En négatif')).toBeTruthy();
  });

  it('carte de compte : enveloppe négative en rouge avec signe moins, enveloppe positive inchangée', async () => {
    const account = {
      id: 'bp',
      name: 'BP',
      bank: null,
      type: 'COURANT',
      balance: 1100,
      nonAffecte: 0,
      subaccounts: [
        { id: 'a', accountId: 'bp', name: 'A', active: true, balance: -100 },
        { id: 'b', accountId: 'bp', name: 'B', active: true, balance: 1200 },
      ],
    } as any;
    await render(<AccountCard account={account} accountIdx={0} onPressAccount={jest.fn()} onPressSubaccount={jest.fn()} testIDPrefix="t" />);
    const negative = screen.getByTestId('t-subaccount-balance-a');
    const positive = screen.getByTestId('t-subaccount-balance-b');
    expect(negative.props.children).toBe('-100 DH');
    expect(negative.props.style).toEqual(expect.arrayContaining([expect.objectContaining({ color: colors.danger })]));
    expect(positive.props.style).not.toEqual(expect.arrayContaining([expect.objectContaining({ color: colors.danger })]));
  });
});
