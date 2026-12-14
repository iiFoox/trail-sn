/**
 * Revisão da 1.4.10 (motor): um bloco por achado. Cada teste falhava antes do conserto correspondente.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectAccess } from '../src/access';
import { batchCsv } from '../src/batch';
import { FakeQueryError, FakeRestClient, filterRows } from '../src/client/FakeRestClient';
import { FetchRestClient } from '../src/client/FetchRestClient';
import { classifyAccess, type QueryRequest, type QueryResult } from '../src/client/RestClient';
import { compareInstances } from '../src/compare';
import { scanTableConflicts, writtenFields } from '../src/conflicts';
import { fieldMap } from '../src/fieldMap';
import { investigate } from '../src/investigate';
import { previewChange } from '../src/preview';
import { foreignRecordVars, writesOf } from '../src/scriptEval';
import { SharedClient } from '../src/sharedClient';
import { recordTimeline } from '../src/timeline';
import type { Row } from '../src/types';
import { assignedLiterals, conditionFields } from '../src/util';
import { INC, T0, audit, br, build, formTx, scenario, shiftStr, tx } from './fixtures/builder';
import { freshBase, json, sleep } from './hardening145.helpers';

const HIER = [{ name: 'incident', 'super_class.name': 'task' }, { name: 'task', 'super_class.name': '' }];
const TABLES = ['incident', 'task'];
/** Regra do pai que fecha os filhos: grava em OUTROS incidentes, não no que disparou. */
const KIDS = "var gr = new GlideRecord('incident'); gr.addQuery('parent_incident', current.sys_id); gr.query(); while (gr.next()) { gr.state = 7; gr.setValue('close_code', 'x'); gr.update(); }";

// ---------------------------------------------------------------- Q2: cliente de testes
describe('Q2. FakeRestClient: ordena, entende NOTLIKE e falha alto no que não conhece', () => {
  const rows: Row[] = [
    { n: 'a', order: '10', at: '2026-01-02 00:00:00', short_description: 'INC parado' },
    { n: 'b', order: '9', at: '2026-01-03 00:00:00', short_description: 'outro' },
    { n: 'c', order: '100', at: '2026-01-01 00:00:00', short_description: '' },
  ];
  const names = (q: string) => filterRows(rows, q).map((r) => r.n);

  it('ORDERBY e ORDERBYDESC ordenam (número como número, data como texto), e o limite corta depois de ordenar', async () => {
    expect(names('ORDERBYorder')).toEqual(['b', 'a', 'c']);
    expect(names('ORDERBYDESCorder')).toEqual(['c', 'a', 'b']);
    expect(names('ORDERBYDESCat')).toEqual(['b', 'a', 'c']);
    expect(names('n!=b^ORDERBYat')).toEqual(['c', 'a']);
    const c = new FakeRestClient().rows('t', rows);
    expect((await c.query({ table: 't', query: 'ORDERBYDESCat', fields: ['n'], limit: 1 })).rows.map((r) => r.n)).toEqual(['b']);
  });

  it('NOTLIKE não cai mais em LIKE; NOT IN, ENDSWITH, ISEMPTY, > e < funcionam', () => {
    expect(names('short_descriptionNOTLIKEINC')).toEqual(['b', 'c']);
    expect(names('nNOT INa,b')).toEqual(['c']);
    expect(names('short_descriptionENDSWITHparado')).toEqual(['a']);
    expect(names('short_descriptionISEMPTY')).toEqual(['c']);
    expect(names('short_descriptionISNOTEMPTY')).toEqual(['a', 'b']);
    expect(names('at>2026-01-02 00:00:00')).toEqual(['b']);
    expect(names('at<2026-01-02 00:00:00')).toEqual(['c']);
  });

  it('valor em maiúsculas não vira operador: LIKEINC é LIKE, e não a lista IN', () => {
    expect(names('short_descriptionLIKEINC')).toEqual(['a']);
    expect(names('n=a^ORn=c^EQ')).toEqual(['a', 'c']);
  });

  it('operador desconhecido lança erro em vez de casar com tudo', async () => {
    for (const q of ['nBETWEENa@b', 'nVALCHANGES', 'nDYNAMICabc', 'nSAMEASorder', 'nINSTANCEOFtask', 'solto', 'ORDERBY', 'ORDERBYDESC']) expect(() => filterRows(rows, q), q).toThrow(FakeQueryError);
    const c = new FakeRestClient().rows('t', rows);
    await expect(c.query({ table: 't', query: 'n=a^nBETWEENa@b', fields: ['n'], limit: 5 })).rejects.toThrow(/não suportado "nBETWEENa@b"/);
  });
});

// ---------------------------------------------------------------- C5: 401 fora do registro
describe('C5. 401 numa fonte é sessão expirada, não recusa', () => {
  it('classifyAccess: 401 vira expired; 403 continua denied e no_filter', () => {
    expect(classifyAccess(401, [])).toBe('expired');
    expect(classifyAccess(403, [])).toBe('denied');
    expect(classifyAccess(403, [], 'Field(s) present in the query do not have permission')).toBe('no_filter');
  });

  it('FetchRestClient: o 401 não fica guardado (a consulta sai de novo); o 403 continua guardado', async () => {
    let status = 401;
    let n = 0;
    const f = (async (i: RequestInfo | URL) => { if (String(i).includes('/ui/meta/')) return json(403, {}); n++; return json(status, {}); }) as typeof fetch;
    const c = new FetchRestClient({ baseUrl: freshBase('exp'), getToken: async () => 't', fetchImpl: f });
    const req = { table: 'sys_script', query: 'active=true', fields: ['sys_id'], limit: 1 };
    const first = await c.query(req);
    expect([first.access, first.status]).toEqual(['expired', 401]);
    const before = n;
    expect((await c.query(req)).access).toBe('expired');
    expect(n).toBeGreaterThan(before); // foi à instância de novo
    status = 403;
    expect((await c.query(req)).access).toBe('denied');
    const afterDenied = n;
    expect((await c.query(req)).access).toBe('denied');
    expect(n).toBe(afterDenied); // a recusa de verdade continua guardada
  });

  it('SharedClient: a fonte fica como expirada (e não negada), e a consulta não fica guardada', async () => {
    let calls = 0;
    const inner = { calls: 0, async query(): Promise<QueryResult> { calls++; return calls === 1 ? { rows: [], status: 401, access: 'expired' } : { rows: [{ sys_id: 'x' }], status: 200, access: 'ok' }; } };
    const sc = new SharedClient(inner);
    const req = { table: 'sys_script', query: 'active=true', fields: ['sys_id'], limit: 1 };
    expect((await sc.query(req)).access).toBe('expired');
    expect(sc.expired()).toEqual(['sys_script']);
    expect(sc.slow()).toEqual(['sys_script']);
    expect(sc.denied()).toEqual([]);
    // Depois do login a mesma consulta volta a responder: não pode vir da memória.
    expect((await sc.query(req)).rows).toHaveLength(1);
  });

  it('mapa do campo: regras com 401 entram em `missing` (não respondeu), nunca em `denied`', async () => {
    const c = new FakeRestClient().rows('sys_db_object', HIER);
    for (const t of ['sys_script_client', 'sys_ui_policy', 'dl_definition_rel_set', 'sys_ui_action', 'sysauto_script', 'sys_transform_entry', 'sys_hub_trigger_instance_v2']) c.rows(t, []);
    c.respond('sys_script', () => ({ rows: [], status: 401, access: 'expired' }));
    const m = await fieldMap(c, { table: 'incident', field: 'state' });
    expect(m.missing).toEqual(['sys_script']);
    expect(m.denied).toBeUndefined();
  });

  it('detector de acesso: 401 marca sessionExpired, fica em slow e fora de denied', async () => {
    const c = new FakeRestClient();
    for (const t of ['sys_audit', 'syslog_transaction', 'sysevent', 'sysevent_script_action', 'sys_flow_context', 'wf_context', 'sys_script_include', 'sys_ui_action', 'sysauto_script', 'sys_db_object']) c.rows(t, [{ sys_id: 'x' }]);
    c.respond('sys_script', () => ({ rows: [], status: 401, access: 'expired' }));
    const r = await detectAccess(c);
    expect(r.sessionExpired).toBe(true);
    expect(r.denied).toEqual([]);
    expect(r.slow).toEqual(['sys_script']);
    expect(r.states.sys_script).toBe('expired');
    // Sem 401, o campo nem aparece.
    c.rows('sys_script', [{ sys_id: 'x' }]);
    expect((await detectAccess(c)).sessionExpired).toBeUndefined();
  });

  it('investigação: fonte de automação com 401 entra nas lacunas como "expired", não como "denied"', async () => {
    const s = scenario();
    audit(s, 'state', '1', '2', T0, 'admin', 1);
    formTx(s, T0, 'admin', { state: '2' });
    const c = build(s);
    c.respond('sysevent', () => ({ rows: [], status: 401, access: 'expired' }));
    const r = await investigate(c, { table: 'incident', number: INC.number, field: 'state' });
    expect(r.access.sysevent).toBe('expired');
    expect(r.gaps).toContain('sysevent: expired');
    expect(r.gaps).not.toContain('sysevent: denied');
  });
});

// ---------------------------------------------------------------- C8: cliente de verdade
describe('C8. FetchRestClient: a espera da repetição não segura a vaga; falha de ui/meta não fica 20 s', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('429 com Retry-After: enquanto as duas consultas esperam para repetir, uma terceira passa', async () => {
    let inFlight = 0, maxInFlight = 0;
    const seen = new Map<string, number>();
    const f = (async (i: RequestInfo | URL) => {
      const u = new URL(String(i));
      if (u.pathname.includes('/ui/meta/')) return json(403, {});
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await sleep(5);
        const t = u.pathname.split('/').pop()!;
        const k = (seen.get(t) ?? 0) + 1;
        seen.set(t, k);
        if (t !== 'problem' && k === 1) return new Response('{}', { status: 429, headers: { 'Retry-After': '1' } });
        return json(200, { result: [{ sys_id: t }] });
      } finally { inFlight--; }
    }) as typeof fetch;
    const c = new FetchRestClient({ baseUrl: freshBase('gate'), getToken: async () => 't', fetchImpl: f });
    const q = (table: string) => c.query({ table, query: 'active=true', fields: ['sys_id'], limit: 1 });
    const started = Date.now();
    const slow = Promise.all([q('incident'), q('task')]);
    await sleep(40); // as duas já receberam 429 e estão dormindo 1 s
    const third = await Promise.race([q('problem').then((r) => r.access), sleep(500).then(() => 'esperou a vaga')]);
    expect(third).toBe('ok');
    expect(Date.now() - started).toBeLessThan(700);
    // As duas repetem depois da espera, e a fila continua valendo (nunca mais de 2 no ar).
    expect((await slow).map((r) => r.access)).toEqual(['ok', 'ok']);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  }, 10_000);

  it('quem desiste durante a espera da repetição não fica com a vaga', async () => {
    const f = (async (i: RequestInfo | URL) => {
      const u = new URL(String(i));
      if (u.pathname.includes('/ui/meta/')) return json(403, {});
      return u.pathname.endsWith('/incident') ? new Response('{}', { status: 429, headers: { 'Retry-After': '1' } }) : json(200, { result: [{ sys_id: 'x' }] });
    }) as typeof fetch;
    const c = new FetchRestClient({ baseUrl: freshBase('gate'), getToken: async () => 't', fetchImpl: f });
    const ctrl = new AbortController();
    const dropped = Promise.all([1, 2].map(() => c.query({ table: 'incident', query: 'active=true', fields: ['sys_id'], limit: 1, signal: ctrl.signal })));
    await sleep(30);
    ctrl.abort();
    expect((await dropped).map((r) => r.access)).toEqual(['timeout', 'timeout']);
    const r = await Promise.race([Promise.all([1, 2, 3].map(() => c.query({ table: 'task', query: 'active=true', fields: ['sys_id'], limit: 1 }))).then((x) => x.map((y) => y.access).join()), sleep(1000).then(() => 'travou')]);
    expect(r).toBe('ok,ok,ok');
  }, 10_000);

  it('ui/meta que falhou é pedido de novo poucos segundos depois (antes a falha valia 20 s)', async () => {
    let metaOk = false;
    let metaCalls = 0;
    const f = (async (i: RequestInfo | URL) => {
      if (String(i).includes('/ui/meta/')) { metaCalls++; return metaOk ? json(200, { result: { columns: { state: { canmatch: true } } } }) : new Response('<html>login</html>', { status: 200 }); }
      return json(200, { result: [{ sys_id: 'x' }] });
    }) as typeof fetch;
    const c = new FetchRestClient({ baseUrl: freshBase('meta'), getToken: async () => 't', fetchImpl: f });
    const req = { table: 'incident', query: 'state=1', fields: ['sys_id'], limit: 1 };
    expect((await c.query(req)).access).toBe('timeout');
    // Na mesma rodada, a falha ainda vale: a consulta seguinte não repete o pedido que acabou de falhar.
    expect((await c.query(req)).access).toBe('timeout');
    expect(metaCalls).toBe(1);
    metaOk = true;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 3_000);
    expect((await c.query(req)).access).toBe('ok');
    expect(metaCalls).toBe(2);
  });
});

// ---------------------------------------------------------------- C15: prévia e flows com "changes"
describe('C15. prévia: flow com gatilho "muda" / "muda de" / "muda para"', () => {
  const trigger = (flow: string, name: string, condition: string): Row => ({ flow, 'flow.name': name, 'flow.active': 'true', 'flow.sys_class_name': 'sys_hub_flow', trigger_type: 'record_update',
    trigger_inputs: JSON.stringify([{ name: 'table', value: 'incident' }, { name: 'condition', value: condition }]) });
  const action = (flow: string, values: string): Row => ({ flow, order: '1', values: JSON.stringify([{ name: 'table_name', value: 'incident' }, { name: 'values', value: values }]) });
  const base = () => {
    const c = new FakeRestClient().rows('sys_db_object', HIER);
    c.rows('incident', [{ sys_id: 'rec1', category: 'inquiry', urgency: '3', impact: '3', short_description: 'x' }]);
    for (const t of ['sys_script', 'sys_script_client', 'sys_ui_policy', 'dl_definition_rel_match', 'sysrule_assignment']) c.rows(t, []);
    return c;
  };

  it('conditionFields reconhece os três operadores de mudança', () => {
    expect(conditionFields('categoryVALCHANGES^urgencyCHANGESFROM3^ORimpactCHANGESTO1^EQ')).toEqual(['category', 'urgency', 'impact']);
  });

  it('o flow que dispara com a mudança entra na prévia; o de outro campo e o de outro valor ficam de fora', async () => {
    const c = base();
    c.rows('sys_hub_trigger_instance_v2', [
      trigger('f1', 'Muda categoria', 'categoryVALCHANGES^EQ'),
      trigger('f2', 'Sai de inquiry', 'categoryCHANGESFROMinquiry^EQ'),
      trigger('f3', 'Vira network', 'categoryCHANGESTOnetwork^EQ'),
      trigger('f4', 'Muda urgência', 'urgencyVALCHANGES^EQ'),
      trigger('f5', 'Sai de hardware', 'categoryCHANGESFROMhardware^EQ'),
    ]);
    c.rows('sys_hub_action_instance_v2', [action('f1', 'impact=1'), action('f2', 'close_notes=saiu'), action('f3', 'short_description=rede'), action('f4', 'impact=2'), action('f5', 'impact=2')]);
    const p = await previewChange(c, { table: 'incident', sysId: 'rec1', field: 'category', value: 'network' });
    const flows = [...p.steps, ...p.uncertain].filter((s) => s.kind === 'flow');
    expect(flows.map((s) => [s.name, s.will])).toEqual([['Muda categoria', 'yes'], ['Sai de inquiry', 'yes'], ['Vira network', 'yes']]);
    expect(p.result.impact).toMatchObject({ to: '1', by: 'Muda categoria' });
    expect(p.result.close_notes).toMatchObject({ to: 'saiu', by: 'Sai de inquiry' });
  });
});

// ---------------------------------------------------------------- C6.2: regras negadas
describe('C6.2. regras negadas (403) viram lacuna explícita, não "nenhum"', () => {
  it('mapa do campo: `denied` traz sys_script; com tudo legível o campo não aparece', async () => {
    const all = ['sys_script', 'sys_script_client', 'sys_ui_policy', 'dl_definition_rel_set', 'sys_ui_action', 'sysauto_script', 'sys_transform_entry', 'sys_hub_trigger_instance_v2'];
    const open = new FakeRestClient().rows('sys_db_object', HIER);
    for (const t of all) open.rows(t, []);
    const ok = await fieldMap(open, { table: 'incident', field: 'state' });
    expect(ok.items).toEqual([]);
    expect(ok.denied).toBeUndefined();

    const shut = new FakeRestClient().rows('sys_db_object', HIER);
    for (const t of all) shut.rows(t, []);
    shut.deny('sys_script').deny('sys_script_client');
    const m = await fieldMap(shut, { table: 'incident', field: 'state' });
    expect(m.items).toEqual([]);
    expect(m.denied).toEqual(['sys_script', 'sys_script_client']);
    // Negado não é "não respondeu".
    expect(m.missing).toBeUndefined();
  });

  it('filtro recusado por Query ACL (no_filter) também conta como recusa', async () => {
    const c = new FakeRestClient().rows('sys_db_object', HIER);
    for (const t of ['sys_script_client', 'sys_ui_policy', 'dl_definition_rel_set', 'sys_ui_action', 'sysauto_script', 'sys_transform_entry', 'sys_hub_trigger_instance_v2']) c.rows(t, []);
    c.respond('sys_script', (req) => (req.optional ? [] : { rows: [], status: 403, access: 'no_filter' }));
    expect((await fieldMap(c, { table: 'incident', field: 'state' })).denied).toEqual(['sys_script']);
  });

  it('prévia: só as fontes de automação entram (rótulos e nomes negados não)', async () => {
    const c = new FakeRestClient().rows('sys_db_object', HIER);
    c.rows('incident', [{ sys_id: 'rec1', category: 'inquiry' }]);
    for (const t of ['sys_script_client', 'sys_ui_policy', 'dl_definition_rel_match', 'sysrule_assignment', 'sys_hub_trigger_instance_v2']) c.rows(t, []);
    c.deny('sys_script');
    // sys_dictionary, sys_documentation e sys_choice ficam sem fixture (negadas): não são fontes de automação.
    const p = await previewChange(c, { table: 'incident', sysId: 'rec1', field: 'category', value: 'network' });
    expect(p.steps).toEqual([]);
    expect(p.denied).toEqual(['sys_script']);
    expect(p.missing).toBeUndefined();
  });

  it('varredura de conflitos: `denied` traz a tabela de regras que não deu para ler', async () => {
    const c = new FakeRestClient().rows('sys_db_object', HIER).rows('sys_script_client', []);
    c.deny('sys_script');
    const r = await scanTableConflicts(c, 'incident');
    expect(r.conflicts).toEqual([]);
    expect(r.denied).toEqual(['sys_script']);
    const open = new FakeRestClient().rows('sys_db_object', HIER).rows('sys_script_client', []).rows('sys_script', []);
    expect((await scanTableConflicts(open, 'incident')).denied).toBeUndefined();
  });
});

// ---------------------------------------------------------------- C25c: CSV
describe('C25c. CSV: número negativo não ganha apóstrofo; o resto continua protegido', () => {
  it('"-1" e "-2,5" saem como números; texto que começa com - = + @ continua como texto', () => {
    const csv = batchCsv([{ sysId: 'x', display: 'INC1', status: 'done', title: '-1+cmd', oldDisplay: '-1', newDisplay: '-2,5', user: '=SUM(A1)', cause: { type: 'user_action', name: '+x', grade: '@y', score: -3 } }]);
    expect(csv.split('\n')[1]).toBe(`INC1;x;'-1+cmd;;-1;"-2,5";'=SUM(A1);'+x;user_action;'@y;-3;;done`);
    const more = batchCsv([{ sysId: 'x', display: 'INC1', status: 'done', oldDisplay: '-0.75', newDisplay: '-1e5', user: '-12abc', title: '--1' }]).split('\n')[1]!;
    expect(more).toBe(`INC1;x;'--1;;-0.75;'-1e5;'-12abc;;;;;;done`);
  });
});

// ---------------------------------------------------------------- C3: linha do tempo, janelas de transação
describe('C3. linha do tempo: a janela de transações filtra pelo registro e avisa o corte', () => {
  const noise = (s: ReturnType<typeof scenario>, n: number, at: string) => {
    for (let i = 0; i < n; i++) tx(s, at, 'form', `/problem.do?sys_uniqueValue=${String(i).padStart(32, 'f')}`, 'outro');
  };

  it('300 transações de outros registros no mesmo segundo não tiram a do registro da resposta', async () => {
    const s = scenario();
    audit(s, 'impact', '3', '1', T0, 'admin', 1);
    noise(s, 300, shiftStr(T0, -1));
    formTx(s, T0, 'admin', { impact: '1' });
    const c = build(s);
    const tl = await recordTimeline(c, { table: 'incident', number: INC.number });
    expect(tl.saves[0]!.via).toBe('form');
    expect(tl.missing).toBeUndefined();
    const q = c.log.find((x) => x.table === 'syslog_transaction')!.query;
    expect(q).toContain(`urlLIKE${INC.sysId}^ORurlSTARTSWITHJOB:^ORurlLIKE/sys.scripts.do`);
  });

  it('janela no limite mesmo com o filtro: syslog_transaction entra em `missing`', async () => {
    const s = scenario();
    audit(s, 'impact', '3', '1', T0, 'admin', 1);
    for (let i = 0; i < 200; i++) tx(s, shiftStr(T0, -1), 'scheduler', `JOB: rotina ${i}`, 'system');
    formTx(s, T0, 'admin', { impact: '1' });
    const tl = await recordTimeline(build(s), { table: 'incident', number: INC.number });
    expect(tl.missing).toEqual(['syslog_transaction']);
  });

  it('filtro pela URL barrado (Query ACL): cai na janela sem o filtro, e o corte dela também é avisado', async () => {
    const s = scenario();
    audit(s, 'impact', '3', '1', T0, 'admin', 1);
    formTx(s, T0, 'admin', { impact: '1' });
    const c = build(s);
    const rows = [...s.tx];
    c.respond('syslog_transaction', (req) => (req.query.includes('urlLIKE') ? { rows: [], status: 403, access: 'no_filter' } : filterRows(rows, req.query).slice(0, req.limit)));
    const tl = await recordTimeline(c, { table: 'incident', number: INC.number });
    expect(tl.saves[0]!.via).toBe('form');
    expect(tl.missing).toBeUndefined();
    // Sem o filtro, 300 transações alheias enchem o limite: agora isso aparece.
    const s2 = scenario();
    audit(s2, 'impact', '3', '1', T0, 'admin', 1);
    noise(s2, 300, shiftStr(T0, -1));
    const c2 = build(s2);
    const rows2 = [...s2.tx];
    c2.respond('syslog_transaction', (req) => (req.query.includes('urlLIKE') ? { rows: [], status: 403, access: 'no_filter' } : filterRows(rows2, req.query).slice(0, req.limit)));
    expect((await recordTimeline(c2, { table: 'incident', number: INC.number })).missing).toEqual(['syslog_transaction']);
  });
});

// ---------------------------------------------------------------- C18a: reconstrução pelos envios de formulário
describe('C18a. sem auditoria: a busca pelos envios de formulário não varre a vida toda do registro', () => {
  const old = () => {
    const s = scenario();
    s.record.sys_created_on = shiftStr(T0, -400 * 86400);
    s.record.sys_updated_on = T0;
    const url = (mod: number, a: string, b: string) => `/incident.do?sys_uniqueValue=${INC.sysId}&sys_modCount=${mod}&sys_original.incident.description=${a}&incident.description=${b}`;
    tx(s, shiftStr(T0, -30 * 86400), 'form', url(1, 'a', 'b'), 'pessoa');
    tx(s, shiftStr(T0, -60), 'form', url(2, 'b', 'c'), 'pessoa');
    return s;
  };
  const since = (c: FakeRestClient) => c.log.find((x) => x.table === 'syslog_transaction' && x.query.includes('type=form'))!.query.match(/sys_created_on>=([^^]+)/)![1];

  it('auditoria sem resposta: só os últimos 7 dias, e a lacuna continua avisada', async () => {
    const s = old();
    const c = build(s);
    c.respond('sys_audit', () => ({ rows: [], status: 0, access: 'timeout' }));
    const t = await recordTimeline(c, { table: 'incident', sysId: INC.sysId });
    expect(since(c)).toBe(shiftStr(T0, 60 - 7 * 86400));
    expect(t.fromTransactions).toBe(true);
    expect(t.saves.map((x) => x.fields[0]!.newValue)).toEqual(['c']);
    expect(t.missing).toContain('sys_audit');
  });

  it('auditoria negada: volta até a retenção do log (56 dias por padrão, ou a informada), não até a criação', async () => {
    const s = old();
    s.client.deny('sys_audit');
    const c = build(s);
    const t = await recordTimeline(c, { table: 'incident', sysId: INC.sysId });
    expect(since(c)).toBe(shiftStr(T0, 60 - 56 * 86400));
    expect(t.saves.map((x) => x.fields[0]!.newValue)).toEqual(['c', 'b']);
    const s2 = old();
    s2.client.deny('sys_audit');
    const c2 = build(s2);
    await recordTimeline(c2, { table: 'incident', sysId: INC.sysId }, { retentionDays: 14 });
    expect(since(c2)).toBe(shiftStr(T0, 60 - 14 * 86400));
  });

  it('registro novo: a janela começa na criação, como antes', async () => {
    const s = scenario();
    s.record.sys_created_on = shiftStr(T0, -3600);
    s.record.sys_updated_on = T0;
    s.client.deny('sys_audit');
    const c = build(s);
    await recordTimeline(c, { table: 'incident', sysId: INC.sysId });
    expect(since(c)).toBe(shiftStr(T0, -3600));
  });
});

// ---------------------------------------------------------------- C11: quem recebe a gravação
describe('C11. só o registro atual conta como gravado: GlideRecord da mesma tabela (ou da tabela-mãe) é outro registro', () => {
  const PARENT = "var t = new GlideRecord('task'); if (t.get(current.parent)) { t.state = 3; t.update(); }";

  it('a regra que fecha os filhos não "grava state" no registro atual', () => {
    expect([...foreignRecordVars(KIDS, TABLES)]).toEqual(['gr']);
    expect(writesOf(KIDS, 'state', TABLES)!.writes).toHaveLength(0);
    expect(writesOf(KIDS, 'state')!.writes).toHaveLength(0);
    expect(writtenFields(KIDS, undefined, TABLES)).toEqual([]);
    expect(assignedLiterals(KIDS, 'state', TABLES)).toBeUndefined();
    expect(assignedLiterals(KIDS, 'state')).toBeUndefined();
    expect(assignedLiterals(KIDS, 'close_code')).toBeUndefined();
    // Tabela-mãe aberta por outro registro (o pai).
    expect(writesOf(PARENT, 'state', TABLES)!.writes).toHaveLength(0);
    expect(assignedLiterals(PARENT, 'state', TABLES)).toBeUndefined();
  });

  it('assignedLiterals olha o receptor: fica só o que vai para o registro atual', () => {
    expect(assignedLiterals(`current.state = 6; ${KIDS}`, 'state')).toEqual(['6']);
    expect(assignedLiterals(`${KIDS} current.setValue('close_code', 'y');`, 'close_code')).toEqual(['y']);
  });

  it('continua contando: current, g_form, target, o próprio registro reaberto, parâmetro de função e script sem current', () => {
    expect(assignedLiterals("current.state = 7;", 'state')).toEqual(['7']);
    expect(assignedLiterals("g_form.setValue('state', '7');", 'state')).toEqual(['7']);
    expect(assignedLiterals('target.state = 3;', 'state')).toEqual(['3']);
    expect(assignedLiterals("var gr = new GlideRecord('incident'); if (gr.get(current.sys_id)) { gr.state = 7; gr.update(); }", 'state', TABLES)).toEqual(['7']);
    expect(assignedLiterals("var id = current.getUniqueValue(); var gr = new GlideRecord('incident'); if (gr.get(id)) { gr.state = 7; gr.update(); }", 'state', TABLES)).toEqual(['7']);
    expect(assignedLiterals("var gr = new GlideRecord('incident'); gr.addQuery('sys_id', current.sys_id); gr.query(); if (gr.next()) { gr.state = 7; gr.update(); }", 'state', TABLES)).toEqual(['7']);
    expect(assignedLiterals("function fecha(gr) { gr.state = 7; } var gr = new GlideRecord('incident'); fecha(current);", 'state', TABLES)).toEqual(['7']);
    // Job e script include não têm `current`: o GlideRecord da própria tabela é como eles gravam nos registros dela.
    const job = "var gr = new GlideRecord('incident'); gr.addQuery('active', true); gr.query(); while (gr.next()) { gr.state = 7; gr.update(); }";
    expect(assignedLiterals(job, 'state', TABLES)).toEqual(['7']);
    expect(writesOf(job, 'state', TABLES)!.writes).toHaveLength(1);
  });

  it('mapa do campo e prévia: a regra que grava nos filhos não aparece como quem grava neste registro', async () => {
    const rule = { sys_id: 'b1', name: 'Fecha os filhos', when: 'after', order: '100', collection: 'incident', active: 'true', action_update: 'true', action_insert: 'false', filter_condition: 'stateVALCHANGES^EQ', condition: '', template: '', script: KIDS };
    const c = new FakeRestClient().rows('sys_db_object', HIER).rows('sys_script', [rule]);
    for (const t of ['sys_script_client', 'sys_ui_policy', 'dl_definition_rel_set', 'dl_definition_rel_match', 'sys_ui_action', 'sysauto_script', 'sys_transform_entry', 'sys_hub_trigger_instance_v2', 'sysrule_assignment']) c.rows(t, []);
    c.rows('incident', [{ sys_id: 'rec1', state: '2', close_code: '' }]);
    expect((await fieldMap(c, { table: 'incident', field: 'close_code' })).items).toEqual([]);
    const p = await previewChange(c, { table: 'incident', sysId: 'rec1', field: 'state', value: '7' });
    expect([...p.steps, ...p.uncertain]).toEqual([]);
    expect(p.result.close_code).toBeUndefined();
  });
});

// ---------------------------------------------------------------- C24a: nome de campo em expressão regular
describe('C24a. mapa do campo: nome de campo com caractere de expressão regular', () => {
  const inst = (cs: Row[]) => {
    const c = new FakeRestClient().rows('sys_db_object', HIER).rows('sys_script_client', cs);
    for (const t of ['sys_script', 'sys_ui_policy', 'dl_definition_rel_set', 'sys_ui_action', 'sysauto_script', 'sys_transform_entry', 'sys_hub_trigger_instance_v2']) c.rows(t, []);
    return c;
  };

  it('"(" no nome não derruba o mapa', async () => {
    const c = inst([{ sys_id: 'c1', name: 'CS', type: 'onChange', field: 'u_a(b', table: 'incident', active: 'true', script: "g_form.setValue('x', '1');" }]);
    await expect(fieldMap(c, { table: 'incident', field: 'u_a(b' })).resolves.toMatchObject({ items: [] });
  });

  it('"." no nome não casa com qualquer caractere', async () => {
    const c = inst([{ sys_id: 'c1', name: 'CS', type: 'onLoad', field: '', table: 'incident', active: 'true', script: "g_form.setValue('uzx', '1'); // u.x" }]);
    expect((await fieldMap(c, { table: 'incident', field: 'u.x' })).items).toEqual([]);
  });
});

// ---------------------------------------------------------------- C24b/c: buscas por nome em lotes
describe('C24b/c. buscas por nome: em lotes, e "não sei" quando não deu para procurar', () => {
  const F = 'state';
  const SOURCES = ['sys_script', 'sys_script_client', 'sys_ui_policy', 'sys_ui_policy_action', 'sys_data_policy2', 'sys_data_policy_rule', 'dl_definition_rel_match', 'dl_definition_rel_set',
    'sys_ui_action', 'sys_script_include', 'sysrule_assignment', 'sys_hub_trigger_instance_v2', 'sys_hub_action_instance_v2', 'sysevent_email_action', 'contract_sla',
    'sysauto_script', 'sys_transform_entry', 'sys_documentation', 'sys_choice', 'sys_dictionary_override', 'sys_update_xml', 'sys_update_version', 'sys_update_set',
    'sys_hub_flow', 'dl_definition', 'sys_transform_map'];
  const dict: Row = { sys_id: 'd1', name: 'task', element: F, internal_type: 'integer', max_length: '40', reference: '', default_value: '1', mandatory: 'false', read_only: 'false', active: 'true', dependent: '', dependent_on_field: '', attributes: '', column_label: 'State', sys_updated_on: '2026-01-01 00:00:00', sys_updated_by: 'admin' };
  const inst = (rules: Row[]) => {
    const c = new FakeRestClient().rows('sys_db_object', HIER);
    for (const t of SOURCES) c.rows(t, []);
    c.rows('sys_dictionary', [dict]);
    c.rows('sys_script', rules);
    return c;
  };
  const rule = (o: Record<string, string>): Row => ({ active: 'true', collection: 'incident', when: 'before', order: '100', action_insert: 'false', action_update: 'true', action_delete: 'false', action_query: 'false',
    filter_condition: 'stateVALCHANGES^EQ', condition: '', template: '', script: "current.work_notes = 'mudou';", sys_updated_on: '2026-01-01 00:00:00', sys_updated_by: 'admin', ...o });
  const hex = (prefix: string, i: number) => `${prefix}${String(i).padStart(31, '0')}`;
  const run = (a: FakeRestClient, b: FakeRestClient) => compareInstances({ client: a, label: 'DEV' }, { client: b, label: 'PROD' }, { table: 'incident', field: F }, { versions: true });
  const byName = (c: FakeRestClient) => c.log.filter((x) => x.table === 'sys_script' && /(?:^|\^(?:OR)?)name=/.test(x.query));

  it('45 regras sem par pelo sys_id: a busca pelo nome sai em lotes de até 20 e todas casam', async () => {
    const a = inst(Array.from({ length: 45 }, (_, i) => rule({ sys_id: hex('a', i), name: `Regra ${i}` })));
    const b = inst(Array.from({ length: 45 }, (_, i) => rule({ sys_id: hex('b', i), name: `Regra ${i}` })));
    const c = await run(a, b);
    expect(c.counts).toMatchObject({ onlyA: 0, onlyB: 0, same: 45, unknown: 0 });
    const lookups = byName(b);
    expect(lookups.length).toBeGreaterThanOrEqual(3);
    for (const q of lookups) expect(q.query.split('name=').length - 1).toBeLessThanOrEqual(20);
  });

  it('nome com ^ não pode ser procurado do outro lado: "não sei", e não "só em DEV"', async () => {
    const a = inst([rule({ sys_id: hex('a', 1), name: 'Fecha ^ tudo' }), rule({ sys_id: hex('a', 2), name: 'Normal' })]);
    const c = await run(a, inst([]));
    const odd = c.rules.find((r) => r.name === 'Fecha ^ tudo')!;
    expect(odd).toMatchObject({ status: 'unknown', unknown: { side: 'b', reason: 'unchecked' } });
    expect(c.rules.find((r) => r.name === 'Normal')!.status).toBe('only_a');
    expect(c.counts).toMatchObject({ onlyA: 1, unknown: 1 });
    expect(c.differences.filter((d) => d.code === 'rule_only')).toHaveLength(1);
  });

  it('busca pelo nome que bate no limite: quem ficou sem par vira "não sei"', async () => {
    const a = inst([rule({ sys_id: hex('a', 1), name: 'Dup' }), rule({ sys_id: hex('a', 2), name: 'Sumida' })]);
    // 200 regras de mesmo nome em PROD que não citam o campo (não são indicadas por lá, mas respondem à busca pelo nome).
    const b = inst(Array.from({ length: 200 }, (_, i) => rule({ sys_id: hex('b', i), name: 'Dup', filter_condition: '', script: 'gs.log(1);' })));
    const c = await run(a, b);
    expect(c.rules.find((r) => r.name === 'Dup')!.matchedBy).toBe('name');
    expect(c.rules.find((r) => r.name === 'Sumida')).toMatchObject({ status: 'unknown', unknown: { side: 'b', reason: 'unchecked' } });
  });

  it('versões do que difere: `nameIN` em lotes de até 40 nomes, cobrindo todos', async () => {
    const mk = (script: string) => inst(Array.from({ length: 45 }, (_, i) => rule({ sys_id: hex('c', i), name: `Regra ${i}`, script })));
    const b = mk("current.work_notes = 'outra';");
    const c = await run(mk("current.work_notes = 'mudou';"), b);
    expect(c.counts.different).toBe(45);
    const qs = b.log.filter((x) => x.table === 'sys_update_xml').map((x) => x.query.match(/nameIN([^^]*)/)![1]!.split(','));
    expect(qs.length).toBeGreaterThanOrEqual(2);
    for (const names of qs) expect(names.length).toBeLessThanOrEqual(40);
    expect(new Set(qs.flat()).size).toBe(45);
  });

  it('investigação: script includes chamados pelas regras saem em lotes de até 50; lote no limite vira lacuna', async () => {
    const calls = Array.from({ length: 120 }, (_, i) => `new PtUtil${i}().x();`).join(' ');
    const mk = () => {
      const s = scenario();
      audit(s, 'state', '1', '2', T0, 'admin', 1);
      formTx(s, T0, 'admin', { state: '2' });
      br(s, 'PT muitos', 'before', `${calls} current.state = 2;`);
      return s;
    };
    const c = build(mk());
    await investigate(c, { table: 'incident', number: INC.number, field: 'state' });
    const qs = c.log.filter((x) => x.table === 'sys_script_include' && x.query.includes('nameIN')).map((x) => x.query.match(/nameIN([^^]*)/)![1]!.split(','));
    expect(qs.length).toBe(3);
    for (const names of qs) expect(names.length).toBeLessThanOrEqual(50);
    expect(new Set(qs.flat()).size).toBe(120);

    const c2 = build(mk());
    c2.respond('sys_script_include', (req: QueryRequest) => Array.from({ length: Math.min(200, req.limit) }, (_, i) => ({ sys_id: hex('e', i), name: `PtUtil${i}`, script: '' })));
    const r = await investigate(c2, { table: 'incident', number: INC.number, field: 'state' });
    expect(r.gaps).toContain('sys_script_include: timeout');
  });
});
