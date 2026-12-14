/**
 * Mapa de automações do campo: tudo que está ativo e pode gravar este campo, na ordem em que o ServiceNow roda.
 * Não depende de um registro: é o desenho da instância. Cada item diz quando roda (condição) e o que grava.
 */
import type { RestClient } from './client/RestClient';
import { writtenFields } from './conflicts';
import { assignedLiterals, clientScriptsHere, decodeFlowValues, escapeRegExp, GLOBAL_RULES_LIMIT, humanQuery, isDynamicFlowValue, parseFieldValues, trackedQuery, walkHierarchy, withGlobalRules } from './util';
import type { Row } from './types';

export type MapLane = 'client' | 'before' | 'after' | 'async' | 'other';
export interface MapItem {
  lane: MapLane;
  kind: 'client_script' | 'ui_policy' | 'data_lookup' | 'br_before' | 'br_after' | 'br_async' | 'br_via_script_include' | 'assignment_rule' | 'ui_action' | 'flow' | 'scheduled_job' | 'import_set';
  name: string;
  table: string;
  sysId?: string;
  /** Tabela da hierarquia a que pertence (incident, task...). */
  on?: string;
  order: number;
  /** Quando roda, em texto curto (filtro, condição, campo do onChange, gatilho). */
  when: string;
  /** Valores que grava, quando são fixos. */
  values: string[];
}
export interface FieldMap {
  table: string; field: string; tables: string[]; items: MapItem[];
  /** Fontes que não responderam (prazo, 5xx): o mapa pode estar incompleto. */
  missing?: string[];
  /**
   * Fontes que recusaram a leitura (403 ou filtro barrado): o que vem delas não entrou no mapa. Com `sys_script` aqui,
   * mapa vazio quer dizer "sem acesso às regras", não "nada grava este campo".
   */
  denied?: string[];
  timing: { totalMs: number; calls: number };
}

export interface SharedQuery {
  table: string; query: string; fields: string[]; limit: number;
  /** A lista de nomes da consulta passou do limite e veio cortada: quem consulta avisa que o resultado pode faltar. */
  cut?: boolean;
}
const BR_FIELDS = ['sys_id', 'name', 'when', 'order', 'collection', 'script', 'template', 'condition', 'filter_condition', 'action_insert', 'action_update', 'action_delete', 'action_query'];
/** Script includes chamados pelas regras que entram na consulta por nome. */
const SI_NAMES_MAX = 60;
/**
 * Consultas que o "Quem grava" e o "Quem depende" fazem iguais, para o `SharedClient` ler cada uma uma vez só.
 * São mais largas do que o "Quem grava" precisa (ex.: client scripts do onChange do campo, policies com o campo na
 * condição); o filtro fino fica no código de cada módulo.
 */
export function sharedQueries(tables: string[], field: string) {
  const inT = `IN${tables.join(',')}`;
  return {
    businessRules: { table: 'sys_script', query: `collection${inT}^active=true`, fields: BR_FIELDS, limit: 1000 },
    // Regras da pseudo-tabela `global` (instâncias antigas): rodam em toda tabela. Consulta à parte, para não tirarem as
    // regras da própria tabela do limite acima; é opcional (sem resposta, o resultado vale sem elas).
    globalRules: { table: 'sys_script', query: 'collection=global^active=true', fields: BR_FIELDS, limit: GLOBAL_RULES_LIMIT },
    clientScripts: { table: 'sys_script_client', query: `table${inT}^active=true^field=${field}^ORscriptLIKE${field}`, fields: ['sys_id', 'name', 'type', 'field', 'table', 'script', 'ui_type', 'applies_extended'], limit: 300 },
    uiPolicies: { table: 'sys_ui_policy', query: `table${inT}^active=true^conditionsLIKE${field}^ORscript_trueLIKE${field}^ORscript_falseLIKE${field}`, fields: ['sys_id', 'short_description', 'table', 'conditions', 'run_scripts', 'script_true', 'script_false', 'reverse_if_false', 'on_load', 'ui_type', 'order'], limit: 300 },
    uiActions: { table: 'sys_ui_action', query: `table${inT}^active=true^scriptLIKE${field}^ORconditionLIKE${field}`, fields: ['sys_id', 'name', 'table', 'script', 'condition', 'order'], limit: 300 },
    // Só os script includes que as regras chamam, pelo nome: por conteúdo (scriptLIKE<campo>), um campo como state casava
    // com milhares e vinham 200 scripts inteiros (vários MB). Os dois módulos acham os mesmos nomes nas mesmas regras.
    scriptIncludes: (brs: Row[]): SharedQuery | undefined => {
      const all = allCalledScriptIncludes(brs);
      const names = all.slice(0, SI_NAMES_MAX);
      return names.length ? { table: 'sys_script_include', query: `active=true^nameIN${names.join(',')}`, fields: ['sys_id', 'name', 'script'], limit: names.length, ...(all.length > SI_NAMES_MAX ? { cut: true } : {}) } : undefined;
    },
    assignmentRules: { table: 'sysrule_assignment', query: `active=true^table${inT}`, fields: ['sys_id', 'name', 'table', 'condition', 'group', 'user', 'order'], limit: 200 },
    flowTriggers: { table: 'sys_hub_trigger_instance_v2', query: 'flow.active=true^flow.sys_class_name=sys_hub_flow^trigger_typeSTARTSWITHrecord', fields: ['flow', 'flow.name', 'trigger_type', 'trigger_inputs'], limit: 200 },
    flowActions: (flow: string): SharedQuery => ({ table: 'sys_hub_action_instance_v2', query: `flow=${flow}^ORDERBYorder`, fields: ['order', 'values'], limit: 50 }),
  } satisfies Record<string, SharedQuery | ((x: string) => SharedQuery) | ((x: Row[]) => SharedQuery | undefined)>;
}

/** Classes do próprio ServiceNow e do JavaScript, que aparecem como `new X(` ou `X.y(` e nunca são script includes. */
const NOT_SI = /^(Glide|GlideRecord|GlideAggregate|GlideDateTime|GlideDuration|GlideSysAttachment|JSON|Math|Object|String|Array|Date|Number|RegExp|Boolean|Packages|XMLDocument2?|SNC|Class|ArrayUtil|TableUtils)$|^Glide/;
/** Nomes de script include citados nas regras (`new X(`, `X.metodo(`, com ou sem `global.`), em ordem, no máximo 60. */
export function calledScriptIncludes(brs: Row[]): string[] {
  return allCalledScriptIncludes(brs).slice(0, SI_NAMES_MAX);
}
/** Todos os nomes, sem o corte: quem consulta precisa saber quando o corte tirou algum. */
function allCalledScriptIncludes(brs: Row[]): string[] {
  const names = new Set<string>();
  for (const b of brs) for (const m of (b.script ?? '').matchAll(/(?:\bnew\s+|(?<![\w.]))(?:global\.)?([A-Z][A-Za-z0-9_]+)\s*(?:\(|\.\s*[a-zA-Z_]\w*\s*\()/g)) if (!NOT_SI.test(m[1]!)) names.add(m[1]!);
  return [...names].sort();
}

/** Sobe a hierarquia da tabela (incident → task). Com o `SharedClient`, as consultas são reaproveitadas. */
export async function tableHierarchy(q: (t: string, query: string, fields: string[], limit: number) => Promise<Row[]>, table: string): Promise<string[]> {
  return (await walkHierarchy(q, table)).tables;
}

export async function fieldMap(client: RestClient, target: { table: string; field: string }, opts: { /** Língua da interface: só as palavras da condição ("e", "muda") mudam; campos e valores ficam como na instância. */ lang?: 'pt' | 'en' } = {}): Promise<FieldMap> {
  const lang = opts.lang ?? 'pt';
  const started = Date.now();
  const calls0 = client.calls;
  // Fonte que não respondeu vira lista vazia, mas fica anotada: o painel avisa que o mapa pode estar incompleto.
  const { q, missing, denied, mark } = trackedQuery(client);
  const { table, field } = target;
  const { tables, gap } = await walkHierarchy(q, table);
  // Hierarquia cortada: o que vem das tabelas-mãe (regras de task) pode ter ficado de fora do mapa.
  if (gap) mark('sys_db_object');
  const isAssign = field === 'assignment_group' || field === 'assigned_to';
  const S = sharedQueries(tables, field);
  const run = (x: SharedQuery) => q(x.table, x.query, x.fields, x.limit);
  // Listas da tabela (regras, scripts, policies, botões, gatilhos de flow): no limite da consulta, o que passou dele não
  // entrou no mapa, e o painel avisa. Os gatilhos de flow são os da instância inteira, então 200 enche fácil.
  const whole = (x: SharedQuery) => run(x).then((rows) => { if (rows.length >= x.limit) mark(x.table); return rows; });
  const inT = `IN${tables.join(',')}`;
  // As regras vão uma vez só: delas saem os script includes que elas chamam. As da pseudo-tabela global entram junto,
  // por uma consulta opcional (direto no cliente: sem resposta, não vira fonte que faltou).
  const globalP = client.query({ ...S.globalRules, optional: true }).then((r) => r.rows, () => [] as Row[]);
  const brsP = Promise.all([whole(S.businessRules), globalP]).then(([own, global]) => withGlobalRules(own, global));
  const [brs, cs, pols, dls, rules, uas, sis, jobs, entries, triggers] = await Promise.all([
    brsP,
    whole(S.clientScripts).then((r) => clientScriptsHere(r, table)),
    whole(S.uiPolicies),
    q('dl_definition_rel_set', `source_table_field=${field}^dl_definition.active=true^dl_definition.source_table${inT}`, ['dl_definition', 'dl_definition.name', 'dl_definition.source_table', 'dl_definition.run_on_form_change', 'dl_definition.run_on_update'], 50),
    isAssign ? whole(S.assignmentRules) : Promise.resolve([] as Row[]),
    whole(S.uiActions),
    // Mais script includes chamados do que a consulta leva: parte ficou sem conferir.
    brsP.then((b) => { const x = S.scriptIncludes(b); if (x?.cut) mark('sys_script_include'); return x ? run(x) : []; }),
    q('sysauto_script', `active=true^scriptLIKE${field}^scriptLIKE${table}`, ['sys_id', 'name', 'script', 'run_type', 'run_time', 'run_dayofweek'], 50),
    q('sys_transform_entry', `target_table${inT}^target_field=${field}^map.active=true`, ['map', 'map.name', 'source_field', 'use_source_script', 'target_table'], 50),
    whole(S.flowTriggers),
  ]);
  const items: MapItem[] = [];
  // Com a hierarquia: `gr.setValue('campo', ...)` num GlideRecord de outra tabela não é gravação neste campo.
  const writes = (script: string | undefined, template?: string) => writtenFields(script, template, tables).includes(field);
  const lits = (script: string | undefined) => assignedLiterals(script, field, tables) ?? [];
  // O nome do campo vem de quem chama (a página, um campo com ponto): escapado, para não virar parte da expressão.
  const setsField = new RegExp(`setValue\\(\\s*['"]${escapeRegExp(field)}['"]`);
  const short = (s: string | undefined, n = 90) => { const t = (s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

  for (const c of cs) {
    if (!setsField.test(c.script ?? '')) continue;
    items.push({ lane: 'client', kind: 'client_script', name: c.name ?? '?', table: 'sys_script_client', ...(c.sys_id ? { sysId: c.sys_id } : {}), on: c.table ?? '', order: 0, when: c.type === 'onChange' ? `onChange de ${c.field}` : c.type ?? '', values: lits(c.script) });
  }
  for (const p of pols) {
    if (p.run_scripts !== 'true') continue;
    const both = [p.script_true, p.script_false].filter((x) => setsField.test(x ?? ''));
    if (!both.length) continue;
    items.push({ lane: 'client', kind: 'ui_policy', name: p.short_description ?? '?', table: 'sys_ui_policy', ...(p.sys_id ? { sysId: p.sys_id } : {}), on: p.table ?? '', order: Number(p.order ?? 100), when: short(humanQuery(p.conditions, lang)) || 'sempre', values: both.flatMap((x) => lits(x)) });
  }
  for (const d of dls) {
    const base = { name: d['dl_definition.name'] || 'Data lookup', table: 'dl_definition', ...(d.dl_definition ? { sysId: d.dl_definition } : {}), on: d['dl_definition.source_table'] ?? '', order: 0, values: [] as string[] };
    if (d['dl_definition.run_on_form_change'] === 'true') items.push({ ...base, lane: 'client', kind: 'data_lookup', when: 'ao mudar uma entrada no formulário' });
    if (d['dl_definition.run_on_update'] === 'true') items.push({ ...base, lane: 'before', kind: 'data_lookup', when: 'ao gravar' });
  }
  const siWriters = sis.filter((x) => writes(x.script) || setsField.test(x.script ?? ''));
  for (const b of brs) {
    const lane: MapLane = (b.when ?? '').startsWith('async') ? 'async' : b.when === 'after' ? 'after' : b.when === 'before' ? 'before' : 'other';
    const ops = [b.action_insert === 'true' ? 'insert' : '', b.action_update === 'true' ? 'update' : ''].filter(Boolean).join('/');
    const when = [ops, short(humanQuery(b.filter_condition, lang)), short(b.condition)].filter(Boolean).join(' · ') || 'sempre';
    if (writes(b.script, b.template)) {
      const tv = parseFieldValues(b.template)[field];
      items.push({ lane, kind: lane === 'async' ? 'br_async' : lane === 'after' ? 'br_after' : 'br_before', name: b.name ?? '?', table: 'sys_script', ...(b.sys_id ? { sysId: b.sys_id } : {}), on: b.collection ?? '', order: Number(b.order ?? 100), when, values: tv !== undefined ? [tv] : lits(b.script) });
      continue;
    }
    const si = siWriters.find((x) => x.name && (b.script ?? '').includes(x.name));
    if (si) items.push({ lane, kind: 'br_via_script_include', name: `${b.name} → ${si.name}`, table: 'sys_script_include', ...(si.sys_id ? { sysId: si.sys_id } : {}), on: b.collection ?? '', order: Number(b.order ?? 100), when, values: lits(si.script) });
  }
  for (const r of rules) {
    const v = field === 'assignment_group' ? r.group : r.user;
    if (!v) continue;
    items.push({ lane: 'before', kind: 'assignment_rule', name: r.name ?? '?', table: 'sysrule_assignment', ...(r.sys_id ? { sysId: r.sys_id } : {}), on: r.table ?? '', order: Number(r.order ?? 100), when: `${short(humanQuery(r.condition, lang)) || 'sempre'} · com o campo vazio`, values: [v] });
  }
  for (const u of uas) {
    if (!writes(u.script)) continue;
    items.push({ lane: 'other', kind: 'ui_action', name: u.name ?? '?', table: 'sys_ui_action', ...(u.sys_id ? { sysId: u.sys_id } : {}), on: u.table ?? '', order: Number(u.order ?? 100), when: `botão${u.condition ? ` · ${short(u.condition)}` : ''}`, values: lits(u.script) });
  }
  for (const j of jobs) {
    if (!writes(j.script) && !setsField.test(j.script ?? '')) continue;
    items.push({ lane: 'other', kind: 'scheduled_job', name: j.name ?? '?', table: 'sysauto_script', ...(j.sys_id ? { sysId: j.sys_id } : {}), order: 0, when: `${j.run_type ?? ''}${j.run_time ? ` ${j.run_time.slice(11, 16)}` : ''}`.trim(), values: lits(j.script) });
  }
  const maps = new Map<string, Row>();
  for (const e of entries) if (e.map && !maps.has(e.map)) maps.set(e.map, e);
  for (const [id, e] of maps) items.push({ lane: 'other', kind: 'import_set', name: e['map.name'] || 'Transform map', table: 'sys_transform_map', sysId: id, on: e.target_table ?? '', order: 0, when: e.use_source_script === 'true' ? 'importação (valor calculado por script)' : `importação (de ${e.source_field ?? '?'})`, values: [] });
  // Flows com gatilho de registro nesta tabela cujos passos gravam o campo.
  for (const t of triggers) {
    const inputs = (await decodeFlowValues(t.trigger_inputs)) ?? [];
    const pick = (n: string) => inputs.find((x) => x.name === n)?.value ?? '';
    if (!tables.includes(pick('table'))) continue;
    const acts = t.flow ? await run(S.flowActions(t.flow)) : [];
    const vals: string[] = [];
    let hit = false;
    for (const a of acts) {
      const ps = (await decodeFlowValues(a.values)) ?? [];
      const w = parseFieldValues(ps.find((x) => x.name === 'values')?.value || ps.find((x) => x.name === 'fields')?.value);
      if (field in w) { hit = true; if (!isDynamicFlowValue(w[field]!)) vals.push(w[field]!); }
    }
    if (hit) items.push({ lane: 'async', kind: 'flow', name: t['flow.name'] || 'Flow', table: 'sys_hub_flow', ...(t.flow ? { sysId: t.flow } : {}), on: pick('table'), order: 0, when: `${t.trigger_type ?? ''}${pick('condition') ? ` · ${short(humanQuery(pick('condition')))}` : ''}`, values: vals });
  }
  const laneOrder: Record<MapLane, number> = { client: 0, before: 1, after: 2, async: 3, other: 4 };
  items.sort((a, b) => laneOrder[a.lane] - laneOrder[b.lane] || a.order - b.order || a.name.localeCompare(b.name));
  const gone = missing();
  const refusedBy = denied();
  return { table, field, tables, items, ...(gone.length ? { missing: gone } : {}), ...(refusedBy.length ? { denied: refusedBy } : {}), timing: { totalMs: Date.now() - started, calls: client.calls - calls0 } };
}
