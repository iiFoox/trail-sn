import { describe, expect, it } from 'vitest';
import { investigate } from '../src/investigate';
import { evalCondition } from '../src/util';
import { recordTimeline } from '../src/timeline';
import { evalExpr, type Env } from '../src/scriptEval';
import { INC, T0, audit, br, build, scenario, shiftStr, tx } from './fixtures/builder';

/** Revisão de 06/12/2026 (1.4.9): achados de corretude do motor. */
describe('auditoria com mais linhas que o limite lido', () => {
  it('pede as linhas mais recentes primeiro', async () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', '2026-10-10 10:00:00', 'admin', 1);
    await investigate(build(s), { table: 'incident', number: INC.number, field: 'description' });
    const q = s.client.log.find((r) => r.table === 'sys_audit' && r.query.startsWith('tablename='))!.query;
    expect(q).toContain('ORDERBYDESCsys_created_on');
    expect(q).toContain('ORDERBYDESCrecord_checkpoint');
  });

  it('linhas chegam da mais nova para a mais velha: a mudança mostrada é a mais recente, e o corte fica avisado', async () => {
    const s = scenario();
    for (let i = 0; i < 1000; i++) audit(s, i % 100 === 0 ? 'description' : 'u_outro', `v${i}`, `v${i + 1}`, shiftStr('2026-01-01 00:00:00', i * 3600), 'admin', i + 1);
    const c = build(s);
    // Como a instância devolve com ORDERBYDESC: mais recentes primeiro.
    c.respond('sys_audit', (req) => [...s.audit].reverse().slice(0, req.limit));
    const r = await investigate(c, { table: 'incident', number: INC.number, field: 'description' });
    expect(r.auditTruncated).toBe(true);
    expect(r.changes[0]!.newValue).toBe('v901');
    expect(r.changes.at(-1)!.newValue).toBe('v1');
  });

  it('abaixo do limite: sem aviso de corte', async () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', '2026-10-10 10:00:00', 'admin', 1);
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'description' });
    expect(r.auditTruncated).toBeUndefined();
  });
});

describe('linha do tempo do registro', () => {
  it('com mais de 10 gravações espaçadas, as transações buscadas são as das gravações mais recentes', async () => {
    const s = scenario();
    // Datas de ontem: dentro da retenção do log de transações, qualquer que seja o dia em que o teste roda.
    const base = new Date(Date.now() - 864e5).toISOString().replace('T', ' ').slice(0, 19);
    s.record.sys_created_on = shiftStr(base, -864e3);
    const ats: string[] = [];
    for (let i = 0; i < 15; i++) {
      const at = shiftStr(base, i * 600);
      ats.push(at);
      audit(s, 'description', `v${i}`, `v${i + 1}`, at, 'admin', i + 1);
      tx(s, at, 'form', `/incident.do?sys_action=sysverb_update&sys_uniqueValue=${INC.sysId}`, 'admin');
    }
    const t = await recordTimeline(build(s), { table: 'incident', sysId: INC.sysId });
    const windows = s.client.log.filter((r) => r.table === 'syslog_transaction').map((r) => r.query);
    expect(windows.some((q) => q.includes(shiftStr(ats[14]!, -3)))).toBe(true);
    expect(windows.some((q) => q.includes(shiftStr(ats[0]!, -3)))).toBe(false);
    // A gravação mais recente (topo da tela) tem a origem resolvida.
    expect(t.saves[0]!.via).toBe('form');
  });

  it('auditoria sem resposta (500) não sai como linha do tempo vazia e limpa', async () => {
    const s = scenario();
    s.record.sys_created_on = shiftStr(T0, -3600);
    const c = build(s);
    c.respond('sys_audit', () => ({ rows: [], status: 500, access: 'unknown' }));
    const t = await recordTimeline(c, { table: 'incident', sysId: INC.sysId });
    expect(t.missing).toContain('sys_audit');
  });
});

describe('condição com || e && juntos', () => {
  const env = (rec: Record<string, string>): Env => ({ rec, old: rec, changed: new Set<string>() });

  it('"a || b && c" com c falso não é falsa: depende de a, que não dá para avaliar', () => {
    const v = evalExpr("gs.hasRole('x') || current.active == true && current.state == 6", env({ active: 'true', state: '2' }));
    expect(v).not.toBe(false);
  });

  it('"a && b" com b falso continua falsa', () => {
    expect(evalExpr("gs.hasRole('x') && current.state == 6", env({ state: '2' }))).toBe(false);
  });

  it('"a || b" com b verdadeiro continua verdadeira', () => {
    expect(evalExpr("gs.hasRole('x') || current.state == 2", env({ state: '2' }))).toBe(true);
  });
});

describe('sessão expirada (401) ao ler o registro', () => {
  it('não vira "registro não encontrado": a mensagem leva o 401 para o painel pedir novo login', async () => {
    const s = scenario();
    const c = build(s);
    c.respond('incident', () => ({ rows: [], status: 401, access: 'denied' }));
    await expect(investigate(c, { table: 'incident', number: INC.number, field: 'description' })).rejects.toThrow(/Record unavailable.*HTTP 401/);
    await expect(recordTimeline(c, { table: 'incident', sysId: INC.sysId })).rejects.toThrow(/Record unavailable.*HTTP 401/);
  });

  it('403 continua sendo "não encontrado ou sem leitura"', async () => {
    const s = scenario();
    const c = build(s);
    c.respond('incident', () => ({ rows: [], status: 403, access: 'denied' }));
    await expect(investigate(c, { table: 'incident', number: INC.number, field: 'description' })).rejects.toThrow(/Record not found/);
  });
});

describe('log de transações cortado na janela da mudança', () => {
  it('janela com o limite cheio: a resposta diz que a transação pode ter ficado de fora', async () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', T0, 'admin', 1);
    for (let i = 0; i < 205; i++) tx(s, T0, 'rest', `/api/now/table/outra_tabela/${i}`, 'outra.pessoa');
    // Desde a segunda parte da revisão (revisao149b.test.ts), a janela cheia ganha duas buscas dirigidas (pelo registro e
    // por quem gravou) e o aviso só fica se elas também vierem cheias: aqui a do autor vem cheia (100 linhas).
    for (let i = 0; i < 100; i++) tx(s, T0, 'rest', `/api/now/table/outra_tabela/a${i}`, 'admin');
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'description' });
    expect(r.changes[0]!.evidence[0]!.gaps.join(' | ')).toContain('log de transações desta janela veio cortado');
  });

  it('janela pequena: sem esse aviso', async () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', T0, 'admin', 1);
    tx(s, T0, 'rest', `/api/now/table/incident/${INC.sysId}`, 'admin');
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'description' });
    expect((r.changes[0]!.evidence[0]?.gaps ?? []).join(' | ')).not.toContain('veio cortado');
  });
});

describe('client script de tabela pai sem "Inherited"', () => {
  it('não entra como suspeito na tabela filha; com herança (ou sem o campo na resposta) entra', async () => {
    const { clientScriptsHere } = await import('../src/util');
    const rows = [
      { name: 'pai sem herança', table: 'task', applies_extended: 'false' },
      { name: 'pai com herança', table: 'task', applies_extended: 'true' },
      { name: 'da própria tabela', table: 'incident', applies_extended: 'false' },
      { name: 'resposta sem o campo', table: 'task' },
    ];
    expect(clientScriptsHere(rows, 'incident').map((r) => r.name)).toEqual(['pai com herança', 'da própria tabela', 'resposta sem o campo']);
  });
});

describe('regras negadas e o cache de metadados', () => {
  it('a segunda investigação seguida continua dizendo que sys_script está sem leitura', async () => {
    const store = new Map<string, unknown>();
    const cache = { get: async (t: string) => store.get(t) as never, set: async (t: string, m: unknown) => { store.set(t, m); } };
    const s = scenario();
    audit(s, 'description', 'a', 'b', T0, 'admin', 1);
    const c = build(s);
    c.deny('sys_script');
    const first = await investigate(c, { table: 'incident', number: INC.number, field: 'description' }, {}, cache);
    const second = await investigate(c, { table: 'incident', number: INC.number, field: 'description' }, {}, cache);
    expect(first.gaps).toContain('sys_script: denied');
    expect(second.gaps).toContain('sys_script: denied');
    expect(store.size).toBe(0);
  });
});

describe('linha do tempo montada pelos envios de formulário (sem auditoria)', () => {
  it('envios sem sys_modCount são gravações separadas; campo mandado vazio sem valor original não é mudança', async () => {
    const s = scenario();
    s.record.sys_created_on = shiftStr(T0, -3600);
    s.record.sys_updated_on = T0;
    tx(s, shiftStr(T0, -120), 'form', `/incident.do?sys_uniqueValue=${INC.sysId}&sys_original.incident.description=a&incident.description=b&incident.work_notes=`, 'pessoa');
    tx(s, shiftStr(T0, -60), 'form', `/incident.do?sys_uniqueValue=${INC.sysId}&sys_original.incident.description=b&incident.description=c`, 'pessoa');
    s.client.deny('sys_audit');
    const t = await recordTimeline(build(s), { table: 'incident', sysId: INC.sysId });
    expect(t.saves).toHaveLength(2);
    expect(t.saves.flatMap((x) => x.fields.map((f) => f.field))).not.toContain('work_notes');
  });
});

describe('retenção da instância no resultado', () => {
  it('vai em dias (o motor recebe em segundos)', async () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', T0, 'admin', 1);
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'description' }, { retention: { sysevent: 3 * 86400, syslog_transaction: 30 * 86400 } });
    expect(r.retentionDays).toEqual({ sysevent: 3, syslog_transaction: 30 });
  });
});

describe('vai e volta rápido no mesmo campo', () => {
  it('gravações 1→2, 2→1, 1→2, 2→1 em menos de 2 s são quatro mudanças, e a mais recente é a última', async () => {
    const s = scenario();
    audit(s, 'state', '1', '2', T0, 'admin', 1);
    audit(s, 'state', '2', '1', T0, 'admin', 2);
    audit(s, 'state', '1', '2', shiftStr(T0, 1), 'admin', 3);
    audit(s, 'state', '2', '1', shiftStr(T0, 1), 'admin', 4);
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'state' });
    expect(r.changes.map((c) => c.checkpoint)).toEqual([4, 3, 2, 1]);
  });

  it('a cópia que um update() numa regra "after" deixa no checkpoint seguinte continua fora', async () => {
    const s = scenario();
    audit(s, 'state', '1', '2', T0, 'admin', 1);
    audit(s, 'state', '1', '2', shiftStr(T0, 1), 'admin', 2);
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'state' });
    expect(r.changes.map((c) => c.checkpoint)).toEqual([1]);
  });
});

describe('condição com operador que o motor não calcula', () => {
  it('um termo falso decide, mesmo ao lado de "é (dinâmico)", comparação ou campo de outra tabela', () => {
    const rec = { state: '1', priority: '3' };
    expect(evalCondition('state=3^caller_idDYNAMIC90d1921e5f510100a9ad2572f2b477fe^EQ', rec)).toBe(false);
    expect(evalCondition('state=3^priority>=2', rec)).toBe(false);
    expect(evalCondition('state=3^caller_id.vip=true', rec)).toBe(false);
  });

  it('sem termo falso continua sem resposta; formato que não é termo continua tornando tudo não avaliável', () => {
    const rec = { state: '1' };
    expect(evalCondition('state=1^caller_idDYNAMIC90d1921e5f510100a9ad2572f2b477fe', rec)).toBeUndefined();
    expect(evalCondition('state=3^Alguma coisa solta', rec)).toBeUndefined();
  });
});

describe('rajada de gravações pela API no mesmo segundo', () => {
  it('cada gravação com a própria chamada: a regra que só cita o campo não passa à frente de quem gravou', async () => {
    const s = scenario();
    br(s, 'PT reabre', 'before', 'current.state = new TaskStateUtil(current).getDefaultWorkState();');
    br(s, 'PT fecha', 'before', 'current.state = new TaskStateUtil(current).getDefaultCloseState();');
    for (let i = 0; i < 6; i++) {
      audit(s, 'state', i % 2 ? '2' : '1', i % 2 ? '1' : '2', shiftStr(T0, Math.floor(i / 4)), 'admin', i + 1);
      tx(s, shiftStr(T0, Math.floor(i / 4)), 'rest', `/api/now/table/incident/${INC.sysId}`, 'admin');
    }
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'state' });
    expect(r.changes).toHaveLength(6);
    expect(r.changes[0]!.evidence[0]!.type).toBe('user_action');
    expect(r.changes[0]!.evidence.some((e) => e.facts.some((f) => f.kind === 'new_checkpoint_same_second'))).toBe(false);
  });
});
