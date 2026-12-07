import { describe, expect, it } from 'vitest';
import { formatResetIn } from '../src/renderer/resetCountdown';

const NOW = Date.parse('2026-12-07T10:00:00Z');
const en = (ms: number) => new Date(NOW + ms).toISOString();

describe('formatResetIn', () => {
  it('minutos, horas y días en corto', () => {
    expect(formatResetIn(en(45 * 60_000), NOW)).toBe('45m');
    expect(formatResetIn(en((2 * 60 + 5) * 60_000), NOW)).toBe('2h05');
    expect(formatResetIn(en((3 * 24 + 4) * 3_600_000), NOW)).toBe('3d4h');
    expect(formatResetIn(en(2 * 24 * 3_600_000), NOW)).toBe('2d');
  });

  it('pasado, vacío o inválido → nada', () => {
    expect(formatResetIn(en(-1000), NOW)).toBe('');
    expect(formatResetIn('', NOW)).toBe('');
    expect(formatResetIn('x', NOW)).toBe('');
  });
});
