import { describe, expect, it } from 'vitest';
import { batchCsv, batchItemFrom, groupBatch, type BatchItem } from '../src/batch';
import { FakeRestClient, filterRows } from '../src/client/FakeRestClient';
import { FetchRestClient } from '../src/client/FetchRestClient';
import { compareInstances } from '../src/compare';
import type { QueryRequest, QueryResult } from '../src/client/RestClient';
import { tableAutomations } from '../src/automations';
import { findConflicts, scanTableConflicts, writtenFields } from '../src/conflicts';
import { resolveDisplay } from '../src/display';
import { fieldMap } from '../src/fieldMap';
import { investigate } from '../src/investigate';
import { previewChange } from '../src/preview';
import { saveTiming } from '../src/saveTiming';
import { writesOf } from '../src/scriptEval';
import { recordTimeline } from '../src/timeline';
import type { Investigation, Row } from '../src/types';
import { sameVal, timedQuery, timeOfDayDiffMs } from '../src/util';
import { INC, T0, audit, br, build, formTx, scenario, shiftStr, tx } from './fixtures/builder';
import { freshBase, json, sleep } from './hardening145.helpers';

/** Revisão de 06/12/2026 (1.4.9), segunda parte: achados de corretude do motor, itens 1 a 10. */

/** Ontem: dentro da retenção do log de transações, qualquer que seja o dia em que o teste roda. */
const ontem = () => new Date(Date.now() - 864e5).toISOString().replace('T', ' ').slice(0, 19);
const kinds = (facts: { kind: string }[]) => facts.map((f) => f.kind);

describe('1. linha do tempo: job que só coincide nos segundos não explica a gravação', () => {
  /** Uma gravação de `user` (sem transação própria, como a edição pela lista) e um job no mesmo instante. */
  const cena = (user: string, jobUrl: string, jobBy = 'system') => {
    const s = scenario();
    const at = ontem();
    s.record.sys_created_on = shiftStr(at, -864e3);
    audit(s, 'state', '1', '2', at, user, 2);
    tx(s, at, 'other', jobUrl, jobBy);
    return s;
  };
  const via = async (c: FakeRestClient) => (await recordTimeline(c, { table: 'incident', sysId: INC.sysId })).saves[0]!;

  it('JOB: ASYNC de uma regra que não é desta tabela: a gravação da pessoa não sai como "via job"', async () => {
    const s = cena('beth', 'JOB: ASYNC: Regra de outra tabela');
    br(s, 'PT Async state', 'async', 'current.state = 2;');
    const save = await via(build(s));
    expect(save.via).toBe('unknown');
    expect(save.detail).toBeUndefined();
  });

  it('JOB: ASYNC de regra assíncrona ativa da hierarquia: continua "async", com o nome da regra', async () => {
    const s = cena('beth', 'JOB: ASYNC: PT Async state');
    br(s, 'PT Async state', 'async', 'current.state = 2;', 'task');
    const save = await via(build(s));
    expect([save.via, save.detail]).toEqual(['async', 'PT Async state']);
    // Uma consulta só, pelo nome, com a hierarquia e a pseudo-tabela global.
    const asked = s.client.log.filter((r) => r.table === 'sys_script');
    expect(asked).toHaveLength(1);
    expect(asked[0]!.query).toBe('collectionINincident,task,global^whenINasync,async_always^active=true');
    expect(asked[0]!.fields).toEqual(['name']);
  });

  it('regra de mesmo nome que não é assíncrona não conta', async () => {
    const s = cena('beth', 'JOB: ASYNC: PT Async state');
    br(s, 'PT Async state', 'after', 'current.state = 2;');
    expect((await via(build(s))).via).toBe('unknown');
  });

  it('lista de regras negada: não atribui à regra assíncrona; sem resposta (500): idem, e a fonte entra em missing', async () => {
    const s = cena('beth', 'JOB: ASYNC: PT Async state');
    br(s, 'PT Async state', 'async', 'current.state = 2;');
    const negada = build(s);
    negada.deny('sys_script');
    expect((await via(negada)).via).toBe('unknown');

    const s2 = cena('beth', 'JOB: ASYNC: PT Async state');
    br(s2, 'PT Async state', 'async', 'current.state = 2;');
    const c = build(s2);
    c.respond('sys_script', () => ({ rows: [], status: 500, access: 'unknown' }));
    const tl = await recordTimeline(c, { table: 'incident', sysId: INC.sysId });
    expect(tl.saves[0]!.via).toBe('unknown');
    expect(tl.missing).toContain('sys_script');
  });

  it('JOB comum só conta quando rodou como quem aparece na gravação', async () => {
    expect((await via(build(cena('beth', 'JOB: Limpeza noturna', 'system')))).via).toBe('unknown');
    const doJob = await via(build(cena('system', 'JOB: Limpeza noturna', 'system')));
    expect([doJob.via, doJob.detail]).toEqual(['job', 'Limpeza noturna']);
    const runAs = await via(build(cena('svc.integracao', 'JOB: Limpeza noturna', 'svc.integracao')));
    expect(runAs.via).toBe('job');
  });

  it('sem job assíncrono na janela, a lista de regras nem é consultada', async () => {
    const s = cena('beth', 'JOB: Limpeza noturna');
    await via(build(s));
    expect(s.client.log.filter((r) => r.table === 'sys_script')).toHaveLength(0);
  });
});

describe('2. data e hora: a folga de fuso só vale para valor enviado pelo formulário', () => {
  it('sameVal: entre valores guardados compara exato; com valor do formulário aceita a diferença de fuso', () => {
    expect(sameVal('2026-12-01 10:00:00', '2026-12-01 13:00:00', 'stored')).toBe(false);
    expect(sameVal('2026-12-01 10:00:00', '2026-12-01 10:00:00', 'stored')).toBe(true);
    expect(sameVal('2026-12-01 10:00:00', '2026-12-01 13:00:00', 'sent')).toBe(true);
    expect(sameVal('2026-12-01 10:00:00', '2026-12-01 13:07:00', 'sent')).toBe(false);
    // O resto não muda com a origem: booleano e texto de campo HTML.
    expect(sameVal('true', '1', 'stored')).toBe(true);
    expect(sameVal('texto', '<p>texto</p>', 'stored')).toBe(true);
  });

  it('prévia: regra que leva due_date das 10:00 para as 13:00 aparece (antes era descartada como "não muda")', async () => {
    const c = new FakeRestClient();
    c.rows('sys_db_object', [{ name: 'incident', 'super_class.name': 'task' }, { name: 'task', 'super_class.name': '' }]);
    c.rows('incident', [{ sys_id: 'rec1', state: '1', due_date: '2026-12-01 10:00:00' }]);
    c.rows('sys_script', [{ sys_id: 'b1', name: 'Empurra prazo', when: 'before', order: '100', collection: 'incident', active: 'true', action_update: 'true', filter_condition: 'stateVALCHANGES^EQ', template: 'due_date=2026-12-01 13:00:00', script: '' }]);
    const p = await previewChange(c, { table: 'incident', sysId: 'rec1', field: 'state', value: '2' });
    expect(p.steps.map((x) => x.name)).toEqual(['Empurra prazo']);
    expect(p.result.due_date).toEqual({ from: '2026-12-01 10:00:00', to: '2026-12-01 13:00:00', by: 'Empurra prazo' });
  });

  it('investigação: regra que grava 10:00 não "grava o mesmo valor" quando ficou 13:00', async () => {
    const s = scenario();
    audit(s, 'due_date', '2026-12-01 10:00:00', '2026-12-01 13:00:00', T0, 'admin', 1);
    tx(s, T0, 'rest', `/api/now/table/incident/${INC.sysId}`, 'admin');
    br(s, 'PT prazo fixo', 'before', "current.due_date = '2026-12-01 10:00:00';");
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'due_date' });
    const regra = r.changes[0]!.evidence.find((e) => e.artifact.name === 'PT prazo fixo')!;
    expect(kinds(regra.facts)).toContain('sets_other_value');
    expect(kinds(regra.facts)).not.toContain('sets_same_value');
  });

  it('formulário que enviou 10:00 (fuso da pessoa) e auditoria com 13:00 (UTC) continuam sendo o mesmo valor', async () => {
    const s = scenario();
    audit(s, 'due_date', '', '2026-12-01 13:00:00', T0, 'admin', 1);
    formTx(s, T0, 'admin', { due_date: '2026-12-01 10:00:00' });
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'due_date' });
    const top = r.changes[0]!.evidence[0]!;
    expect(top.type).toBe('user_action');
    expect(kinds(top.facts)).toContain('form_value_equals');
  });
});

describe('3. gravação num GlideRecord de outra tabela não é gravação no registro atual', () => {
  const TABLES = ['incident', 'task'];
  const SLA = "var gr = new GlideRecord('task_sla'); gr.addQuery('task', current.sys_id); gr.query(); while (gr.next()) { gr.setValue('state', 3); gr.stage = 'cancelled'; gr.update(); }";

  it('com a hierarquia, gr.setValue e gr.campo = em GlideRecord de outra tabela não contam', () => {
    expect(writesOf(SLA, 'state', TABLES)!.writes).toHaveLength(0);
    expect(writesOf(SLA, 'stage', TABLES)!.writes).toHaveLength(0);
    expect(writtenFields(SLA, undefined, TABLES)).toEqual([]);
  });

  // Revisão da 1.4.10: num script que tem `current`, o GlideRecord que não reabre o registro atual é outro registro,
  // com ou sem a hierarquia (antes, sem ela, contava). Em script sem `current` (job), sem a hierarquia fica como antes.
  it('sem a hierarquia: script com current descarta o outro registro; script sem current fica como antes', () => {
    expect(writesOf(SLA, 'state')!.writes).toHaveLength(0);
    expect(writtenFields(SLA)).toEqual([]);
    const job = "var gr = new GlideRecord('task_sla'); gr.query(); while (gr.next()) { gr.setValue('state', 3); gr.update(); }";
    expect(writesOf(job, 'state')!.writes).toHaveLength(1);
    expect(writtenFields(job)).toEqual(['state']);
    expect(writesOf(job, 'state', TABLES)!.writes).toHaveLength(0);
  });

  it('o próprio registro reaberto por GlideRecord continua contando (padrão do F1-SEQ)', () => {
    const seq = 'var gr = new GlideRecord("incident"); if (gr.get(current.sys_id)) { gr.impact = 1; gr.update(); }';
    expect(writesOf(seq, 'impact', TABLES)!.writes.map((w) => w.expr)).toEqual(['1']);
    // Tabela-mãe da hierarquia também é o próprio registro.
    expect(writesOf("var t = new GlideRecord('task'); t.get(current.sys_id); t.setValue('state', 3); t.update();", 'state', TABLES)!.writes).toHaveLength(1);
  });

  it('na dúvida, conta: current, g_form, parâmetro de função, variável reaproveitada, tabela em variável, get(current.sys_id)', () => {
    const conta = (script: string) => writesOf(script, 'state', TABLES)!.writes.length;
    expect(conta('current.state = 3;')).toBe(1);
    expect(conta("g_form.setValue('state', 3);")).toBe(1);
    expect(conta("var gr = new GlideRecord('task_sla'); function fecha(gr) { gr.state = 3; }")).toBe(1);
    expect(conta("var gr = new GlideRecord('task_sla'); gr = current; gr.state = 3;")).toBe(1);
    expect(conta("var gr = new GlideRecord(tabela); gr.state = 3;")).toBe(1);
    expect(conta("var gr = new GlideRecord('u_filha'); gr.get(current.sys_id); gr.state = 3; gr.update();")).toBe(1);
    expect(conta("var a = new GlideRecord('task_sla'); a.query(); this.rec.state = 3;")).toBe(1);
    // GlideRecord citado só num comentário ou num texto não descarta nada.
    expect(conta("// var gr = new GlideRecord('task_sla');\nvar gr = current; gr.state = 3;")).toBe(1);
  });

  it('investigação: a regra de incident que fecha as SLAs só "cita" state, e a pessoa não ganha concorrente', async () => {
    const s = scenario();
    audit(s, 'state', '1', '3', T0, 'admin', 1);
    tx(s, T0, 'rest', `/api/now/table/incident/${INC.sysId}`, 'admin');
    br(s, 'PT fecha SLAs', 'before', SLA);
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'state' });
    const regra = r.changes[0]!.evidence.find((e) => e.artifact.name === 'PT fecha SLAs')!;
    expect(kinds(regra.facts)).toContain('reads_only');
    expect(kinds(regra.facts)).not.toContain('sets_same_value');
    expect(r.changes[0]!.evidence[0]!.type).toBe('user_action');
  });
});

describe('4. regras de negócio da pseudo-tabela global', () => {
  const cache = () => {
    const store = new Map<string, unknown>();
    return { store, cache: { get: async (t: string) => store.get(t) as never, set: async (t: string, m: unknown) => { store.set(t, m); } } };
  };
  const cena = () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', T0, 'admin', 1);
    tx(s, T0, 'rest', `/api/now/table/incident/${INC.sysId}`, 'admin');
    br(s, 'Global legado', 'before', "current.description = 'x';", 'global');
    br(s, 'Da tabela', 'before', "current.description = 'y';");
    return s;
  };
  const target = { table: 'incident', number: INC.number, field: 'description' };

  it('são lidas por uma consulta à parte (limite próprio) e entram como suspeitas', async () => {
    const s = cena();
    const r = await investigate(build(s), target);
    expect(r.suspects.businessRules.map((b) => [b.name, b.table])).toEqual([['Da tabela', 'incident'], ['Global legado', 'global']]);
    const g = s.client.log.find((q) => q.table === 'sys_script' && q.query === 'collection=global^active=true')!;
    expect(g.limit).toBe(200);
    // A consulta das regras da tabela continua a mesma, com o limite dela.
    expect(s.client.log.find((q) => q.table === 'sys_script' && q.query === 'collectionINincident,task^active=true')!.limit).toBe(500);
  });

  it('consulta das globais sem resposta (500): sem lacuna e sem "incompleto", mas os metadados não vão para o cache', async () => {
    const s = cena();
    const c = build(s);
    c.respond('sys_script', (req) => (req.query.startsWith('collection=global') ? { rows: [], status: 500, access: 'unknown' } : filterRows(s.brs, req.query).slice(0, req.limit)));
    const { store, cache: mc } = cache();
    const r = await investigate(c, target, {}, mc);
    expect(r.gaps.filter((g) => g.startsWith('sys_script'))).toEqual([]);
    expect(r.suspects.businessRules.map((b) => b.name)).toEqual(['Da tabela']);
    // A regra da tabela grava outro valor: a pessoa segue sem concorrente, e isso só se afirma com metadados completos.
    expect(JSON.stringify(r.changes)).toContain('no_competing_automation');
    expect(store.size).toBe(0);
  });

  it('consulta das globais negada: sem lacuna, e o cache guarda normalmente', async () => {
    const s = cena();
    const c = build(s);
    c.respond('sys_script', (req) => (req.query.startsWith('collection=global') ? { rows: [], status: 403, access: 'denied' } : filterRows(s.brs, req.query).slice(0, req.limit)));
    const { store, cache: mc } = cache();
    const r = await investigate(c, target, {}, mc);
    expect(r.gaps.filter((g) => g.startsWith('sys_script'))).toEqual([]);
    expect(store.size).toBe(1);
  });

  it('com cache, a conferência "alguma regra mudou?" inclui a pseudo-tabela global', async () => {
    const s = cena();
    const c = build(s);
    const { cache: mc } = cache();
    await investigate(c, target, {}, mc);
    await investigate(c, target, {}, mc);
    expect(c.log.some((q) => q.table === 'sys_script' && q.query.startsWith('collectionINincident,task,global^sys_updated_on>='))).toBe(true);
  });

  it('"Quem grava" (fieldMap) também mostra a regra global; se a consulta dela falhar, nada entra em missing', async () => {
    const regras: Row[] = [
      { sys_id: 'g1', name: 'Global legado', when: 'before', order: '100', collection: 'global', active: 'true', script: 'current.state = 7;' },
      { sys_id: 'b1', name: 'Da tabela', when: 'before', order: '50', collection: 'incident', active: 'true', script: 'current.state = 2;' },
    ];
    const base = () => {
      const c = new FakeRestClient();
      c.rows('sys_db_object', [{ name: 'incident', 'super_class.name': 'task' }, { name: 'task', 'super_class.name': '' }]);
      for (const t of ['sys_script_client', 'sys_ui_policy', 'dl_definition_rel_set', 'sys_ui_action', 'sysauto_script', 'sys_transform_entry', 'sys_hub_trigger_instance_v2']) c.rows(t, []);
      return c;
    };
    const ok = base();
    ok.rows('sys_script', regras);
    const m = await fieldMap(ok, { table: 'incident', field: 'state' });
    expect(m.items.map((i) => [i.name, i.on])).toEqual([['Da tabela', 'incident'], ['Global legado', 'global']]);
    expect(m.missing).toBeUndefined();

    const falha = base();
    falha.respond('sys_script', (req) => (req.query.startsWith('collection=global') ? { rows: [], status: 500, access: 'unknown' } : filterRows(regras, req.query)));
    const m2 = await fieldMap(falha, { table: 'incident', field: 'state' });
    expect(m2.items.map((i) => i.name)).toEqual(['Da tabela']);
    expect(m2.missing).toBeUndefined();
  });
});

describe('5. janela do log de transações cheia: buscas dirigidas pelo registro e por quem gravou', () => {
  /** 205 transações de outra pessoa no instante e, depois delas (fora das 200 lidas), a gravação de admin no registro. */
  const cena = () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', T0, 'admin', 1);
    for (let i = 0; i < 205; i++) tx(s, T0, 'rest', `/api/now/table/outra_tabela/${i}`, 'outra.pessoa');
    tx(s, T0, 'rest', `/api/now/table/incident/${INC.sysId}`, 'admin');
    return s;
  };
  const target = { table: 'incident', number: INC.number, field: 'description' };
  const seguintes = (log: QueryRequest[]) => log.filter((q) => q.table === 'syslog_transaction' && (q.query.startsWith(`urlLIKE${INC.sysId}^sys_created_on>=`) || q.query.startsWith('sys_created_by=')));

  it('a transação que ficou além do limite é achada, e o aviso de janela cortada some', async () => {
    const s = cena();
    const r = await investigate(build(s), target);
    const extra = seguintes(s.client.log);
    expect(extra.map((q) => [q.query.split('^')[0], q.limit])).toEqual([[`urlLIKE${INC.sysId}`, 50], ['sys_created_by=admin', 100]]);
    const top = r.changes[0]!.evidence[0]!;
    expect(top.type).toBe('user_action');
    expect(kinds(top.facts)).toContain('api_write_on_record');
    expect(top.gaps.join(' | ')).not.toContain('veio cortado');
    // A mesma transação veio pelas duas buscas e entra uma vez só no rastro.
    expect(r.changes[0]!.trace!.filter((t) => t.kind === 'api')).toHaveLength(1);
  });

  it('filtro pela URL barrado (no_filter): não vira lacuna nova, a busca por quem gravou ainda acha, e o aviso antigo fica', async () => {
    const s = cena();
    const c = build(s);
    c.respond('syslog_transaction', (req) => (req.query.startsWith('urlLIKE') ? { rows: [], status: 403, access: 'no_filter' } : filterRows(s.tx, req.query).slice(0, req.limit)));
    const r = await investigate(c, target);
    expect(r.gaps.filter((g) => g.startsWith('syslog_transaction'))).toEqual([]);
    expect(r.changes[0]!.trace!.some((t) => t.kind === 'api')).toBe(true);
    expect(r.changes[0]!.evidence[0]!.gaps.join(' | ')).toContain('log de transações desta janela veio cortado');
  });

  it('busca dirigida sem resposta (500): o aviso fica e a fonte entra nas lacunas', async () => {
    const s = cena();
    const c = build(s);
    c.respond('syslog_transaction', (req) => (req.query.startsWith('sys_created_by=') ? { rows: [], status: 500, access: 'unknown' } : filterRows(s.tx, req.query).slice(0, req.limit)));
    const r = await investigate(c, target);
    expect(r.changes[0]!.evidence[0]!.gaps.join(' | ')).toContain('veio cortado');
    expect(r.gaps).toContain('syslog_transaction: timeout');
  });

  it('janela que não veio cheia: nenhuma busca a mais', async () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', T0, 'admin', 1);
    tx(s, T0, 'rest', `/api/now/table/incident/${INC.sysId}`, 'admin');
    await investigate(build(s), target);
    expect(seguintes(s.client.log)).toHaveLength(0);
  });
});

describe('6. o prazo por fora de uma consulta não conta o tempo de fila', () => {
  const req = { table: 'rapida', query: 'a=1', fields: ['sys_id'], limit: 1 };

  it('FetchRestClient: consulta que esperou a vez mais que ms*5 ainda vai à instância e responde', async () => {
    const f = (async (i: RequestInfo | URL) => {
      const u = String(i);
      if (u.includes('/ui/meta/')) return json(403, {});
      if (u.includes('/lenta?')) await sleep(350);
      return json(200, { result: [{ sys_id: '1' }] });
    }) as typeof fetch;
    const c = new FetchRestClient({ baseUrl: freshBase('fila'), getToken: async () => 't', fetchImpl: f, timeoutMs: 5000 });
    // As duas vagas da instância ficam ocupadas por 350 ms; o teto antigo (40 ms * 5 = 200 ms desde a chamada) estourava na fila.
    const lentas = [1, 2].map((n) => c.query({ table: 'lenta', query: `a=${n}`, fields: ['sys_id'], limit: 1 }));
    const r = await timedQuery(c, req, 40);
    expect(r.access).toBe('ok');
    expect(r.rows).toHaveLength(1);
    await Promise.all(lentas);
  });

  it('cliente que avisa: o teto de ms*5 só começa no "sent"', async () => {
    const client = { query: async (r: QueryRequest): Promise<QueryResult> => { r.onGate?.('queued'); await sleep(130); r.onGate?.('sent'); return { rows: [{ sys_id: '1' }], status: 200, access: 'ok' }; } };
    expect((await timedQuery(client, req, 15)).access).toBe('ok');
  });

  it('fila travada: a consulta desiste (ms*20), vira timeout e sai da fila', async () => {
    let saiu = false;
    const client = { query: (r: QueryRequest) => { r.onGate?.('queued'); r.signal?.addEventListener('abort', () => { saiu = true; }); return new Promise<QueryResult>(() => undefined); } };
    const t0 = Date.now();
    const r = await timedQuery(client, req, 5);
    expect(r.access).toBe('timeout');
    expect(saiu).toBe(true);
    // Passou do teto antigo (25 ms) e parou perto do novo (100 ms).
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
  });

  it('cliente que não avisa (FakeRestClient e afins): ms*5 desde a chamada, como antes', async () => {
    const t0 = Date.now();
    const r = await timedQuery({ query: () => new Promise<QueryResult>(() => undefined) }, req, 10);
    expect(r.access).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(150);
  });
});

describe('7. cortes e hierarquia que faltou deixam de passar calados', () => {
  const instancia = () => {
    const c = new FakeRestClient();
    c.rows('sys_db_object', [{ name: 'incident', 'super_class.name': 'task' }, { name: 'task', 'super_class.name': '' }]);
    for (const t of ['sys_script', 'sys_script_client', 'sys_ui_policy', 'dl_definition_rel_set', 'sys_ui_action', 'sys_script_include', 'sysauto_script', 'sys_transform_entry', 'sys_hub_trigger_instance_v2']) c.rows(t, []);
    return c;
  };

  it('fieldMap: gatilhos de flow no limite da consulta (200) entram em missing', async () => {
    const c = instancia();
    c.rows('sys_hub_trigger_instance_v2', Array.from({ length: 200 }, (_, i) => ({ flow: `f${i}`, 'flow.name': `F${i}`, 'flow.active': 'true', 'flow.sys_class_name': 'sys_hub_flow', trigger_type: 'record_update', trigger_inputs: JSON.stringify([{ name: 'table', value: 'problem' }]) })));
    expect((await fieldMap(c, { table: 'incident', field: 'state' })).missing).toEqual(['sys_hub_trigger_instance_v2']);
    // Abaixo do limite: sem aviso.
    expect((await fieldMap(instancia(), { table: 'incident', field: 'state' })).missing).toBeUndefined();
  });

  it('fieldMap: mais de 60 script includes chamados pelas regras entram em missing', async () => {
    const c = instancia();
    const chamadas = Array.from({ length: 61 }, (_, i) => `new Util${String(i).padStart(2, '0')}().run();`).join(' ');
    c.rows('sys_script', [{ sys_id: 'b1', name: 'Chama muitos', when: 'before', order: '100', collection: 'incident', active: 'true', script: chamadas }]);
    const m = await fieldMap(c, { table: 'incident', field: 'state' });
    expect(m.missing).toEqual(['sys_script_include']);
    expect(c.log.find((q) => q.table === 'sys_script_include')!.query.split(',')).toHaveLength(60);
  });

  it('investigação: 500 regras (o limite da consulta) viram lacuna e metadados incompletos', async () => {
    const s = scenario();
    audit(s, 'description', 'a', 'b', T0, 'admin', 1);
    tx(s, T0, 'rest', `/api/now/table/incident/${INC.sysId}`, 'admin');
    for (let i = 0; i < 500; i++) br(s, `R${i}`, 'before', '');
    const r = await investigate(build(s), { table: 'incident', number: INC.number, field: 'description' });
    expect(r.gaps).toContain('sys_script: timeout');
    expect(JSON.stringify(r.changes)).not.toContain('no_competing_automation');
  });

  it('saveTiming: pede a auditoria da mais nova para a mais velha e acha a última gravação mesmo assim', async () => {
    const ID = 'a'.repeat(32);
    const AT = '2026-10-21 12:00:00';
    const c = new FakeRestClient();
    c.rows('sys_db_object', [{ name: 'incident', 'super_class.name': 'task' }, { name: 'task', 'super_class.name': '' }]);
    c.rows('incident', [{ sys_id: ID, sys_created_on: '2026-10-20 09:00:00', sys_updated_on: AT, sys_updated_by: 'beth' }]);
    // Como a instância devolve com ORDERBYDESC: a mais recente primeiro.
    c.rows('sys_audit', [
      { fieldname: 'state', oldvalue: '1', newvalue: '2', user: 'beth', sys_created_on: AT, record_checkpoint: '3', tablename: 'incident', documentkey: ID },
      { fieldname: 'priority', oldvalue: '3', newvalue: '1', user: 'abel', sys_created_on: shiftStr(AT, -7200), record_checkpoint: '2', tablename: 'incident', documentkey: ID },
    ]);
    for (const t of ['sys_dictionary', 'syslog_transaction', 'sys_script', 'syslog', 'sysevent', 'sys_flow_context']) c.rows(t, []);
    const t = await saveTiming(c, { table: 'incident', sysId: ID });
    expect(c.log.find((q) => q.table === 'sys_audit')!.query).toContain('ORDERBYDESCsys_created_on');
    expect([t.at, t.checkpoint]).toEqual([AT, 3]);
  });

  it('comparar instâncias: opções no limite da consulta (1000) ficam como "não sei", em vez de "só existe no outro lado"', async () => {
    const lado = (opcoes: number) => {
      const c = new FakeRestClient();
      c.rows('sys_db_object', [{ name: 'incident', 'super_class.name': 'task' }, { name: 'task', 'super_class.name': '' }]);
      c.rows('sys_dictionary', [{ sys_id: 'd1', name: 'task', element: 'state', internal_type: 'integer', active: 'true' }]);
      c.rows('sys_documentation', []);
      c.rows('sys_choice', Array.from({ length: opcoes }, (_, i) => ({ name: 'incident', element: 'state', value: String(i), label: `Opção ${i}`, language: 'en', inactive: 'false' })));
      return c;
    };
    const cheio = await compareInstances({ client: lado(1000), label: 'DEV' }, { client: lado(3), label: 'PROD' }, { table: 'incident', field: 'state' });
    expect(cheio.definition.choices).toMatchObject({ status: 'unknown', unknown: { side: 'a', reason: 'slow' } });
    const normal = await compareInstances({ client: lado(4), label: 'DEV' }, { client: lado(3), label: 'PROD' }, { table: 'incident', field: 'state' });
    expect(normal.definition.choices.status).toBe('different');
  });

  it('"o que roda neste registro": 500 regras (o limite) e hierarquia sem leitura entram em missing; varredura de conflitos também', async () => {
    const c = new FakeRestClient();
    c.rows('sys_db_object', [{ name: 'incident', 'super_class.name': '' }]);
    c.rows('sys_script', Array.from({ length: 500 }, (_, i) => ({ sys_id: `b${i}`, name: `R${i}`, when: 'before', order: '100', collection: 'incident', active: 'true', script: '' })));
    expect((await tableAutomations(c, { table: 'incident' })).missing).toEqual(['sys_script']);

    const semHierarquia = new FakeRestClient();
    semHierarquia.rows('sys_script', []);
    expect((await tableAutomations(semHierarquia, { table: 'incident' })).missing).toEqual(['sys_db_object']);
    expect((await scanTableConflicts(semHierarquia, 'incident')).missing).toEqual(['sys_db_object']);
  });

  it('hierarquia sem leitura (sys_db_object negada): linha do tempo, prévia e mapa avisam', async () => {
    const s = scenario();
    const at = ontem();
    s.record.sys_created_on = shiftStr(at, -864e3);
    audit(s, 'state', '1', '2', at, 'beth', 2);
    const c = build(s);
    c.deny('sys_db_object');
    expect((await recordTimeline(c, { table: 'incident', sysId: INC.sysId })).missing).toContain('sys_db_object');

    const p = new FakeRestClient();
    p.rows('incident', [{ sys_id: 'rec1', state: '1' }]);
    expect((await previewChange(p, { table: 'incident', sysId: 'rec1', field: 'state', value: '2' })).missing).toContain('sys_db_object');

    const m = instancia();
    m.deny('sys_db_object');
    expect((await fieldMap(m, { table: 'incident', field: 'state' })).missing).toContain('sys_db_object');
  });
});

describe('8. pequenos', () => {
  it('(a) diferença de hora do dia dá a volta na meia-noite', () => {
    expect(timeOfDayDiffMs('2026-01-01 23:59:58', '2026-01-02 00:00:03')).toBe(5000);
    expect(timeOfDayDiffMs('2026-01-01 00:00:03', '2026-01-01 23:59:58')).toBe(5000);
    expect(timeOfDayDiffMs('2026-01-01 10:00:00', '2026-01-09 10:00:04')).toBe(4000);
    expect(timeOfDayDiffMs('2026-01-01 00:00:00', '2026-01-01 12:00:00')).toBe(12 * 3600e3);
  });

  it('(b) nome de campo com "(" vindo do template de uma regra não derruba a prévia', async () => {
    const c = new FakeRestClient();
    c.rows('sys_db_object', [{ name: 'incident', 'super_class.name': '' }]);
    c.rows('incident', [{ sys_id: 'rec1', state: '1', priority: '3' }]);
    c.rows('sys_script', [
      { sys_id: 'b1', name: 'Template estranho', when: 'before', order: '100', collection: 'incident', active: 'true', action_update: 'true', filter_condition: 'stateVALCHANGES^EQ', template: 'u_x(y=1', script: '' },
      { sys_id: 'b2', name: 'Outra', when: 'before', order: '200', collection: 'incident', active: 'true', action_update: 'true', script: 'current.priority = 1;' },
    ]);
    const p = await previewChange(c, { table: 'incident', sysId: 'rec1', field: 'state', value: '2' });
    expect(p.steps.map((x) => x.name)).toEqual(['Template estranho']);
  });

  it('(b) findConflicts com nome de campo fora do padrão e client script: sem exceção', () => {
    expect(() => findConflicts('u_x(y', [], [{ name: 'CS', script: "g_form.setValue('a', '1');" }], {})).not.toThrow();
  });

  it('(c) lote: regras de mesmo nome e artefatos diferentes não se fundem; sem artefato, a chave não muda', () => {
    const item = (sysId: string, cause: BatchItem['cause']): BatchItem => ({ sysId, display: sysId, status: 'done', cause });
    const causa = (id?: string) => ({ type: 'br_before', name: 'Define prioridade', grade: 'confirmed', score: 80, ...(id ? { sysId: id, table: 'sys_script' } : {}) });
    const g = groupBatch([item('a', causa('r1')), item('b', causa('r2')), item('c', causa('r1'))]);
    expect(g.map((x) => [x.sysId, x.count])).toEqual([['r1', 2], ['r2', 1]]);
    expect(groupBatch([item('a', causa()), item('b', causa())]).map((x) => [x.key, x.count])).toEqual([['br_before|Define prioridade', 2]]);
  });

  it('(c) lote: investigação sem `labels` não lança', () => {
    const r = { target: { table: 'incident', field: 'state', sysId: 'x', display: 'INC1' }, changes: [{ at: T0, oldValue: '1', newValue: '2', user: 'admin', checkpoint: 1, evidence: [], notes: [] }], unaudited: null } as unknown as Investigation;
    expect(batchItemFrom(r)).toMatchObject({ status: 'done', oldDisplay: '1', newDisplay: '2' });
  });
});

describe('9. rótulo de opção: idioma do usuário, depois inglês, depois qualquer um', () => {
  const opcao = (label: string, language: string): Row => ({ name: 'incident', element: 'state', value: '2', label, language, inactive: 'false' });
  const q = (rows: Row[]) => async (table: string): Promise<Row[]> => (table === 'sys_choice' ? rows : []);
  const rotulo = async (rows: Row[], language?: string) => (await resolveDisplay(q(rows), ['incident', 'task'], { state: ['2'] }, language)).values.state?.['2'];

  it('resolveDisplay', async () => {
    const duas = [opcao('In Progress', 'en'), opcao('Em andamento', 'pt')];
    expect(await rotulo(duas, 'pt')).toBe('Em andamento');
    expect(await rotulo([...duas].reverse(), 'pt')).toBe('Em andamento');
    expect(await rotulo([...duas].reverse())).toBe('In Progress');
    // Idioma pedido sem rótulo: inglês; sem inglês: o que houver.
    expect(await rotulo([opcao('En curso', 'es'), opcao('In Progress', 'en')], 'pt')).toBe('In Progress');
    expect(await rotulo([opcao('En curso', 'es')], 'pt')).toBe('En curso');
  });

  it('linha do tempo e investigação usam o idioma passado', async () => {
    const s = scenario();
    const at = ontem();
    s.record.sys_created_on = shiftStr(at, -864e3);
    audit(s, 'state', '1', '2', at, 'beth', 2);
    const c = build(s);
    c.rows('sys_choice', [opcao('In Progress', 'en'), opcao('Em andamento', 'pt')]);
    const tl = await recordTimeline(c, { table: 'incident', sysId: INC.sysId }, { language: 'pt' });
    expect(tl.saves[0]!.fields[0]!.newDisplay).toBe('Em andamento');
    expect((await recordTimeline(c, { table: 'incident', sysId: INC.sysId })).saves[0]!.fields[0]!.newDisplay).toBe('In Progress');
    const r = await investigate(c, { table: 'incident', sysId: INC.sysId, field: 'state' }, { language: 'pt' });
    expect(r.labels['2']).toBe('Em andamento');
    expect((await investigate(c, { table: 'incident', sysId: INC.sysId, field: 'state' })).labels['2']).toBe('In Progress');
  });
});

describe('10. CSV do lote: títulos, separador e horário configuráveis, com a saída padrão intacta', () => {
  const item: BatchItem = { sysId: 'abc', display: 'INC1', status: 'done', at: '2026-10-20 10:00:00', oldValue: '', newValue: 'x', user: 'admin', cause: { type: 'br_before', name: 'R1', grade: 'confirmed', score: 80 } };

  it('sem opções, sai exatamente como antes', () => {
    const csv = batchCsv([item]);
    expect(csv).toBe('﻿registro;sys_id;titulo;quando (UTC);antes;depois;usuario;causa;tipo;certeza;pontos;mudancas;situacao\nINC1;abc;;2026-10-20 10:00:00;;x;admin;R1;br_before;confirmed;80;;done\n');
    expect(batchCsv([item], undefined, {})).toBe(csv);
    // Títulos por posição, como a extensão já passa.
    const en = ['record', 'sys_id', 'title', 'when (UTC)', 'before', 'after', 'user', 'cause', 'type', 'certainty', 'points', 'changes', 'status'];
    expect(batchCsv([item], en).split('\n')[0]).toBe(`﻿${en.join(';')}`);
  });

  it('separador, título por coluna e formatador do horário', () => {
    const csv = batchCsv([{ ...item, title: 'a,b' }], undefined, { separator: ',', headers: { at: 'quando (Brasília)' }, time: (utc) => `${utc.slice(0, 10)} 07:00` });
    const [head, row] = csv.split('\n');
    expect(head).toBe('﻿registro,sys_id,titulo,quando (Brasília),antes,depois,usuario,causa,tipo,certeza,pontos,mudancas,situacao');
    expect(row).toBe('INC1,abc,"a,b",2026-10-20 07:00,,x,admin,R1,br_before,confirmed,80,,done');
    // Célula com o separador escolhido vai entre aspas (tabulação não estava na lista fixa).
    expect(batchCsv([{ ...item, title: 'a\tb' }], undefined, { separator: '\t' }).split('\n')[1]).toContain('"a\tb"');
    // Item sem horário (registro sem mudança) não chama o formatador.
    expect(() => batchCsv([{ sysId: 'z', display: 'z', status: 'unchanged' }], undefined, { time: () => { throw new Error('não devia'); } })).not.toThrow();
  });
});
