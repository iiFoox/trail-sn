import { afterEach, describe, expect, it } from 'vitest';
import { captureCombo, DEFAULT_PANEL_KEY } from '../src/shared/prefs';
import { gapLabel, sourceLabel } from '../src/shared/engineText';
import { fmt, t } from '../src/shared/i18n';
import { setDisplayTimeZone } from '../src/shared/tz';
import { dateLocale, parts, tzLabel, when } from '../src/sidepanel/format';
import { nextInTrap } from '../src/sidepanel/focusTrap';

/** Revisão 1.4.10 (painel): datas, atalho, nomes das fontes, plurais e foco preso nos diálogos. */

type Mods = { ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean; altGraph?: boolean };
function key(code: string, m: Mods = {}): KeyboardEvent {
  return {
    code, ctrlKey: !!m.ctrlKey, altKey: !!m.altKey, shiftKey: !!m.shiftKey, metaKey: !!m.metaKey,
    getModifierState: (k: string) => k === 'AltGraph' && !!m.altGraph,
  } as unknown as KeyboardEvent;
}

describe('U2a: uma implementação só das datas, com o ano quando é de outro ano', () => {
  afterEach(() => setDisplayTimeZone(undefined));

  it('"quando" (cabeçalho, lote, linha do tempo, texto copiado e PDF) leva o ano de outro ano', () => {
    setDisplayTimeZone('UTC');
    expect(when('2023-10-17 22:37:00')).toContain('2023');
    expect(parts('2023-10-17 22:37:00').date).toBe('17/10/2023');
  });

  it('deste ano continua sem o ano', () => {
    setDisplayTimeZone('UTC');
    const y = new Date().getUTCFullYear();
    expect(when(`${y}-03-05 12:00:00`)).not.toContain(String(y));
  });

  it('data inválida sai como veio, sem quebrar', () => {
    expect(parts('não é data').date).toBe('não é data');
  });
});

describe('U2c: interface em inglês usa o inglês do navegador', () => {
  it('navegador en-GB: en-GB (dia/mês); navegador que não é inglês: en-US', () => {
    expect(dateLocale('en', 'en-GB')).toBe('en-GB');
    expect(dateLocale('en', 'en-AU')).toBe('en-AU');
    expect(dateLocale('en', 'en')).toBe('en');
    expect(dateLocale('en', 'pt-BR')).toBe('en-US');
    expect(dateLocale('en', '')).toBe('en-US');
    expect(dateLocale('en', 'entrada-invalida')).toBe('en-US');
  });

  it('interface em português: sempre pt-BR', () => {
    expect(dateLocale('pt', 'en-GB')).toBe('pt-BR');
  });
});

describe('U2b: rótulo do fuso para o PDF e o CSV', () => {
  afterEach(() => setDisplayTimeZone(undefined));

  it('com o fuso do ServiceNow: o nome e a diferença para o UTC naquela data', () => {
    setDisplayTimeZone('America/Sao_Paulo');
    expect(tzLabel(new Date('2026-06-01T12:00:00Z'))).toBe('America/Sao_Paulo (GMT-3)');
    setDisplayTimeZone('UTC');
    expect(tzLabel(new Date('2026-06-01T12:00:00Z'))).toContain('UTC');
  });

  it('sem o fuso do ServiceNow: o do navegador, nunca vazio', () => {
    expect(tzLabel().length).toBeGreaterThan(0);
  });
});

describe('P13b: gravação do atalho do painel', () => {
  it('aceita dois modificadores e uma tecla, ou um modificador com tecla de função', () => {
    expect(captureCombo(key('KeyP', { altKey: true, shiftKey: true }))).toEqual({ combo: DEFAULT_PANEL_KEY });
    expect(captureCombo(key('KeyY', { ctrlKey: true, shiftKey: true }))).toEqual({ combo: 'Ctrl+Shift+Y' });
    expect(captureCombo(key('F8', { altKey: true }))).toEqual({ combo: 'Alt+F8' });
    expect(captureCombo(key('KeyK', { ctrlKey: true, altKey: true, shiftKey: true }))).toEqual({ combo: 'Ctrl+Alt+Shift+K' });
  });

  it('recusa o que o navegador já usa: copiar, colar, recortar, selecionar tudo, desfazer, salvar, localizar, imprimir, recarregar, nova aba, nova janela, fechar', () => {
    for (const k of ['C', 'V', 'X', 'A', 'Z', 'S', 'F', 'P', 'R', 'T', 'N', 'W']) {
      expect(captureCombo(key(`Key${k}`, { ctrlKey: true })), `Ctrl+${k}`).toEqual({ refused: 'reserved' });
      expect(captureCombo(key(`Key${k}`, { metaKey: true })), `Cmd+${k}`).toEqual({ refused: 'reserved' });
    }
    for (const k of ['T', 'N', 'W', 'I', 'J', 'C', 'R', 'V', 'Z']) expect(captureCombo(key(`Key${k}`, { ctrlKey: true, shiftKey: true })), `Ctrl+Shift+${k}`).toEqual({ refused: 'reserved' });
    expect(captureCombo(key('F4', { altKey: true }))).toEqual({ refused: 'reserved' });
    expect(captureCombo(key('F5', { ctrlKey: true }))).toEqual({ refused: 'reserved' });
  });

  it('recusa AltGr (ABNT2): pela tecla AltGraph ou por Ctrl+Alt sem Shift', () => {
    expect(captureCombo(key('KeyQ', { ctrlKey: true, altKey: true }))).toEqual({ refused: 'altgr' });
    expect(captureCombo(key('KeyW', { ctrlKey: true, altKey: true, altGraph: true }))).toEqual({ refused: 'altgr' });
    expect(captureCombo(key('Digit2', { altKey: true, shiftKey: true, altGraph: true }))).toEqual({ refused: 'altgr' });
  });

  it('recusa combinação fraca (um modificador só com letra ou número)', () => {
    expect(captureCombo(key('KeyP', { altKey: true }))).toEqual({ refused: 'weak' });
    expect(captureCombo(key('Digit1', { altKey: true }))).toEqual({ refused: 'weak' });
  });

  it('só modificadores, ou tecla sem Ctrl, Alt ou Meta: ainda não é combinação', () => {
    expect(captureCombo(key('ShiftLeft', { altKey: true, shiftKey: true }))).toBeNull();
    expect(captureCombo(key('AltRight', { ctrlKey: true, altKey: true, altGraph: true }))).toBeNull();
    expect(captureCombo(key('KeyP'))).toBeNull();
    expect(captureCombo(key('KeyP', { shiftKey: true }))).toBeNull();
  });

  it('cada motivo de recusa tem texto em pt e en', () => {
    for (const l of ['pt', 'en'] as const) for (const k of ['stKeyReserved', 'stKeyAltGr', 'stKeyWeak'] as const) expect(t(l)[k].length).toBeGreaterThan(10);
  });
});

describe('U1: fontes com nome de gente e o nome técnico entre parênteses', () => {
  it('as mais comuns ganham nome; o nome técnico continua', () => {
    expect(sourceLabel('sys_audit', 'pt')).toBe('auditoria (sys_audit)');
    expect(sourceLabel('sys_script', 'pt')).toBe('regras de negócio (sys_script)');
    expect(sourceLabel('syslog_transaction', 'pt')).toBe('log de transações (syslog_transaction)');
    expect(sourceLabel('sys_flow_context', 'en')).toBe('flow runs (sys_flow_context)');
    expect(sourceLabel('list_history', 'pt')).toBe('histórico do formulário');
  });

  it('fonte desconhecida (ou nome de propriedade de objeto) sai como veio', () => {
    expect(sourceLabel('u_tabela_nova', 'pt')).toBe('u_tabela_nova');
    expect(sourceLabel('constructor', 'pt')).toBe('constructor');
    expect(sourceLabel('', 'en')).toBe('');
  });

  it('sessão expirada (401) é dita como sessão expirada, não como falta de acesso nem lentidão', () => {
    expect(gapLabel('sys_script: expired', 'pt')).toBe('regras de negócio (sys_script): sessão expirada');
    expect(gapLabel('sys_script: expired', 'en')).toBe('business rules (sys_script): session expired');
    expect(t('pt').state.expired).toBe('Sessão expirada');
    expect(t('en').state.expired).toBe('Session expired');
  });

  it('lacuna de um tipo novo não quebra: sai o texto que veio', () => {
    expect(gapLabel('sys_script: estado_que_nao_existe', 'pt')).toBe('regras de negócio (sys_script): estado_que_nao_existe');
    expect(gapLabel('fonte_nova: toString', 'en')).toBe('fonte_nova: toString');
    expect(gapLabel('frase solta sem dois pontos', 'pt')).toBe('frase solta sem dois pontos');
    expect(gapLabel('', 'pt')).toBe('');
  });
});

describe('I2: singular e plural no fim do lote e do registro inteiro', () => {
  it('pt', () => {
    expect(fmt(t('pt').p.btRecDone, { changed: 1, n: 1, s: 2 })).toBe('1 campo mudou · analisado em 2 s');
    expect(fmt(t('pt').p.btRecDone, { changed: 3, n: 8, s: 2 })).toBe('3 campos mudaram · analisados em 2 s');
    expect(fmt(t('pt').p.btDone, { changed: 1, n: 1, s: 1 })).toBe('1 de 1 registro mudou · analisado em 1 s');
    expect(fmt(t('pt').p.btDone, { changed: 2, n: 5, s: 4 })).toBe('2 de 5 registros mudaram · analisados em 4 s');
    expect(fmt(t('pt').p.btDone, { changed: 0, n: 5, s: 4 })).toBe('0 de 5 registros mudaram · analisados em 4 s');
  });

  it('en', () => {
    expect(fmt(t('en').p.btRecDone, { changed: 1, n: 1, s: 2 })).toBe('1 field changed · analyzed in 2 s');
    expect(fmt(t('en').p.btRecDone, { changed: 3, n: 8, s: 2 })).toBe('3 fields changed · analyzed in 2 s');
    expect(fmt(t('en').p.btDone, { changed: 1, n: 1, s: 1 })).toBe('1 of 1 record changed · analyzed in 1 s');
    expect(fmt(t('en').p.btDone, { changed: 2, n: 5, s: 4 })).toBe('2 of 5 records changed · analyzed in 4 s');
  });
});

describe('U7b e I4j: os mesmos nomes na gaveta de Configurações e na página de opções', () => {
  it('tema, onde abrir e as três opções têm o mesmo texto nos dois lugares', () => {
    for (const l of ['pt', 'en'] as const) {
      const s = t(l);
      expect(s.stMode).toBe(s.panelMode);
      expect(s.stModeFloat).toBe(s.panelFloat);
      expect(s.stModeSide).toBe(s.panelSide);
      expect(s.stModeWindow).toBe(s.panelWindow);
      expect(s.stSystem).toBe(s.themeSystem);
    }
  });

  it('em português não sobra "deu pra" nem "perícia" fora do subtítulo do produto', () => {
    const all = JSON.stringify(t('pt'));
    expect(all).not.toMatch(/deu pra /i);
    expect(all).not.toMatch(/perícia/i);
  });
});

describe('A4: foco preso no diálogo', () => {
  const a = { id: 'a' } as unknown as HTMLElement, b = { id: 'b' } as unknown as HTMLElement, c = { id: 'c' } as unknown as HTMLElement;

  it('Tab no último volta ao primeiro; Shift+Tab no primeiro vai ao último', () => {
    expect(nextInTrap([a, b, c], c, false)).toBe(a);
    expect(nextInTrap([a, b, c], a, true)).toBe(c);
  });

  it('no meio da lista o navegador resolve sozinho', () => {
    expect(nextInTrap([a, b, c], b, false)).toBeNull();
    expect(nextInTrap([a, b, c], b, true)).toBeNull();
    expect(nextInTrap([a, b, c], a, false)).toBeNull();
  });

  it('foco fora do diálogo entra por uma das pontas; diálogo sem nada focável não faz nada', () => {
    expect(nextInTrap([a, b, c], null, false)).toBe(a);
    expect(nextInTrap([a, b, c], null, true)).toBe(c);
    expect(nextInTrap([], null, false)).toBeNull();
  });
});
