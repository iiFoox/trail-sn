import { afterEach, describe, expect, it } from 'vitest';
import { parts } from '../src/sidepanel/format';
import { fmt, t } from '../src/shared/i18n';
import { setDisplayTimeZone } from '../src/shared/tz';

/** Revisão 1.4.9: mudança de outro ano aparecia só com dia e mês e lia-se como deste ano. */
describe('data das mudanças', () => {
  afterEach(() => setDisplayTimeZone(undefined));

  it('de outro ano leva o ano', () => {
    setDisplayTimeZone('UTC');
    expect(parts('2023-10-17 22:37:00').date).toContain('2023');
  });

  it('deste ano continua só com dia e mês', () => {
    setDisplayTimeZone('UTC');
    const y = new Date().getUTCFullYear();
    expect(parts(`${y}-03-05 12:00:00`).date).not.toContain(String(y));
  });
});

/** Revisão 1.4.9: "1 provas", "some em 1 dias". */
describe('singular e plural nos textos com contagem', () => {
  it('um é singular; zero e mais de um, plural', () => {
    expect(fmt(t('pt').p.nProofs, { n: 1 })).toBe('1 prova');
    expect(fmt(t('pt').p.nProofs, { n: 3 })).toBe('3 provas');
    expect(fmt(t('pt').p.nProofs, { n: 0 })).toBe('0 provas');
    expect(fmt(t('pt').p.expireIn, { n: 1 })).toBe('Rastro some em 1 dia');
    expect(fmt(t('en').p.expireIn, { n: 1 })).toBe('Trace expires in 1 day');
    expect(fmt(t('pt').timing, { calls: 1, ms: 80 })).toBe('1 chamada em 80 ms');
  });
});
