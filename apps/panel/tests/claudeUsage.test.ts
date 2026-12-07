import { describe, expect, it } from 'vitest';
import { applyRefresh, claudeUsoFromResponse } from '../src/electron/claudeUsage';

describe('applyRefresh', () => {
  const o = {
    accessToken: 'viejo',
    refreshToken: 'r-viejo',
    expiresAt: 1,
    scopes: ['user:inference'],
    subscriptionType: 'max',
  };

  it('rota tokens, recalcula expiresAt y conserva el resto', () => {
    const n = applyRefresh(
      o,
      { access_token: 'nuevo', refresh_token: 'r-nuevo', expires_in: 3600, scope: 'user:inference user:profile' },
      1000,
    );
    expect(n).toEqual({
      accessToken: 'nuevo',
      refreshToken: 'r-nuevo',
      expiresAt: 1000 + 3_600_000,
      scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'max',
    });
  });

  it('sin refresh_token nuevo mantiene el anterior', () => {
    expect(applyRefresh(o, { access_token: 'a', expires_in: 10 }, 0)?.refreshToken).toBe('r-viejo');
  });

  it('respuesta sin access_token o expires_in → null (no escribir)', () => {
    expect(applyRefresh(o, { error: 'invalid_grant' })).toBeNull();
    expect(applyRefresh(o, { access_token: 'a' })).toBeNull();
  });
});

describe('claudeUsoFromResponse', () => {
  it('five_hour / seven_day → 5h / Sem redondeado', () => {
    expect(
      claudeUsoFromResponse({
        five_hour: { utilization: 23.4, resets_at: '2026-12-07T15:00:00+00:00' },
        seven_day: { utilization: 40.6 },
      }),
    ).toEqual({
      cinco: '5h 23%',
      semana: 'Sem 41%',
      resetCinco: '2026-12-07T15:00:00.000Z',
      resetSemana: '',
    });
  });

  it('respuesta vacía o rara → guiones', () => {
    const vacio = { cinco: '5h -', semana: 'Sem -', resetCinco: '', resetSemana: '' };
    expect(claudeUsoFromResponse(null)).toEqual(vacio);
    expect(claudeUsoFromResponse({ five_hour: null, seven_day: { utilization: 'x' } })).toEqual(
      vacio,
    );
  });
});
