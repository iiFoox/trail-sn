import type { QueryRequest, QueryResult } from './client/RestClient';
import { foreignRecordVars, mask, receiverAt } from './scriptEval';
import { unanswered, type AccessState, type Row } from './types';
/** Datas da ServiceNow são "YYYY-MM-DD HH:mm:ss" em UTC. */
export function toMs(t: string): number {
  return new Date(t.replace(' ', 'T') + 'Z').getTime();
}

/**
 * Data deslocada em segundos. Data inválida volta vazia (não lança): o filtro com valor vazio é recusado pelo cliente,
 * em vez de derrubar a ferramenta ou sair sem janela.
 */
export function shift(t: string, seconds: number): string {
  const ms = toMs(t) + seconds * 1000;
  return Number.isFinite(ms) ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '';
}

/** Data no formato da ServiceNow ("AAAA-MM-DD hh:mm:ss") e que existe no calendário. */
export function validDate(t: string | undefined): t is string {
  return !!t && SN_DATE.test(t) && Number.isFinite(toMs(t)) && new Date(toMs(t)).toISOString().slice(0, 19).replace('T', ' ') === t;
}

export function timeOfDay(t: string | undefined): string {
  return t ? t.slice(11, 19) : '';
}

/**
 * Diferença em ms entre duas horas do dia, ignorando a data. O dia é um círculo: 23:59:58 e 00:00:03 estão a 5 s, não a
 * quase 24 h (um job das 00:00 cuja gravação saiu 2 s antes da meia-noite ficava de fora).
 */
export function timeOfDayDiffMs(a: string, b: string): number {
  const d = Math.abs(toMs('1970-01-01 ' + timeOfDay(a)) - toMs('1970-01-01 ' + timeOfDay(b)));
  return Math.min(d, 864e5 - d);
}

/**
 * O texto referencia o campo? Cobre `current.state`, `'state'`, `"state"`,
 * `state=` no início de linha e `^state=` em encoded queries/templates.
 */
export function refsField(text: string | undefined, field: string): boolean {
  if (!text) return false;
  const f = escapeRegExp(field);
  const re = new RegExp(`(\\.${f}\\b|['"]${f}['"]|^${f}=|\\^${f}=)`, 'm');
  return re.test(text);
}

export function refsAnyTable(text: string | undefined, tables: string[]): string | null {
  if (!text) return null;
  for (const t of tables) {
    if (new RegExp(`['"]${escapeRegExp(t)}['"]`).test(text)) return t;
  }
  return null;
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Executa uma promessa com limite de tempo; estourou devolve `fallback`. */
export function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); resolve(fallback); });
  });
}

const SN_DATE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * Filtro "campo dentro de qualquer uma destas janelas" (janelas fundidas, unidas por ^NQ), com `extra` repetido em cada
 * bloco. Mantém a consulta nos minutos que importam em vez de um intervalo único da primeira à última mudança.
 * Só datas no formato da ServiceNow entram; sem nenhuma, volta vazio e quem chama não consulta (sem janela, a consulta
 * varreria a tabela inteira).
 */
export function windowsFilter(field: string, instants: string[], before: number, after: number, extra = ''): string {
  const ws = mergeWindows(instants.filter(validDate).map((t) => ({ from: shift(t, -before), to: shift(t, after) })));
  return ws.map((w) => `${extra ? `${extra}^` : ''}${field}>=${w.from}^${field}<=${w.to}`).join('^NQ');
}

/**
 * Valores livres (gravados em campos, nomes de usuário) para uma lista IN. Vírgula separa a lista e ^ separa termos:
 * um valor com eles mudaria o sentido da consulta, então fica de fora (perde-se só aquela pista).
 */
export function inList(values: string[]): string {
  return values.filter(safeValue).join(',');
}

/**
 * Valor livre que pode entrar num filtro: sem `,` `^` nem quebra de linha (mudariam o filtro) e sem "javascript:" (a
 * instância executa o texto no servidor, na sessão de quem usa o Trail; quem edita um nome poderia gravar um).
 */
export function safeValue(v: string | undefined): v is string {
  return !!v && !/[,^\r\n]/.test(v) && !/javascript:/i.test(v);
}

/**
 * Quanto uma consulta pode esperar a vez na fila de um cliente que avisa (`onGate`), em prazos (`ms`): com 2 vagas, dá
 * para 40 consultas na frente, cada uma gastando o prazo inteiro. Só protege de fila travada; a consulta que desiste
 * sai da fila sem ir à instância.
 */
const QUEUE_WAIT_FACTOR = 20;

/**
 * Consulta com prazo do servidor (`ms`, contado quando a consulta sai) e um teto de segurança por fora (`ms * 5`), para
 * cliente sem prazo próprio (testes). O resultado de prazo estourado é `timeout`.
 *
 * O teto não conta o tempo de fila: uma investigação dispara de 25 a 30 consultas e a instância atende 2 por vez, então
 * as últimas esperavam a vez por mais que `ms * 5` e saíam como "a fonte não respondeu" sem nunca terem ido à
 * instância (revisão de 06/12/2026). O cliente que tem fila avisa por `onGate`: 'queued' quando recebe a consulta (a
 * espera pode ir até `ms * QUEUE_WAIT_FACTOR`) e 'sent' quando ela ganha a vaga (o teto de `ms * 5` recomeça dali).
 * Cliente que não avisa (FakeRestClient) fica como antes: `ms * 5` desde a chamada.
 */
export function timedQuery(client: { query: (r: QueryRequest) => Promise<QueryResult> }, req: QueryRequest, ms: number): Promise<QueryResult> {
  // Desistiu de esperar: a consulta sai da fila e não vai mais à instância.
  const ctrl = new AbortController();
  const lost: QueryResult = { rows: [], status: 0, access: 'timeout' as AccessState };
  return new Promise<QueryResult>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: QueryResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (r.access === 'timeout') ctrl.abort();
      resolve(r);
    };
    const arm = (limit: number) => { clearTimeout(timer); if (!done) timer = setTimeout(() => finish(lost), limit); };
    arm(ms * 5);
    const onGate = (phase: 'queued' | 'sent') => {
      arm(phase === 'queued' ? ms * QUEUE_WAIT_FACTOR : ms * 5);
      // Quem chamou também pode estar contando prazo (timedQuery sobre um cliente que já usa timedQuery).
      req.onGate?.(phase);
    };
    client.query({ ...req, timeoutMs: ms, signal: ctrl.signal, onGate }).then(finish, () => finish(lost));
  });
}

/** Funde janelas [from,to] que se sobrepõem, para consultar uma vez só. */
export function mergeWindows(windows: { from: string; to: string }[]): { from: string; to: string }[] {
  const sorted = [...windows].sort((a, b) => a.from.localeCompare(b.from));
  const out: { from: string; to: string }[] = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && w.from <= last.to) {
      if (w.to > last.to) last.to = w.to;
    } else {
      out.push({ ...w });
    }
  }
  return out;
}

type Tri = boolean | undefined;
type Changes = { set: Set<string>; old: Record<string, string> };

/** E de três valores: um falso decide; senão, um "não sei" contamina. */
function and3(vals: Tri[]): Tri {
  if (vals.some((v) => v === false)) return false;
  return vals.some((v) => v === undefined) ? undefined : true;
}
/** OU de três valores: um verdadeiro decide; senão, um "não sei" contamina. */
function or3(vals: Tri[]): Tri {
  if (vals.some((v) => v === true)) return true;
  return vals.some((v) => v === undefined) ? undefined : false;
}

/** Marca de termo que o motor não sabe ler (operador ou formato desconhecido). Torna a condição inteira não avaliável. */
const UNKNOWN = Symbol('unknown');
/** Termo de operador conhecido que o motor não calcula: vale "não sei", e só deixa a condição decidir quando dá falso. */
const UNEVALUATED = Symbol('unevaluated');
const KNOWN_UNEVALUATED = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*(?:DYNAMIC|BETWEEN|NSAMEAS|SAMEAS|GT_OR_EQUALS_FIELD|LT_OR_EQUALS_FIELD|GT_FIELD|LT_FIELD|ANYTHING|EMPTYSTRING|NOTON|ON|RELATIVE[A-Z]{2}|DATEPART|MORETHAN|LESSTHAN|INSTANCEOF|ISNOTEMPTY|ISEMPTY|STARTSWITH|ENDSWITH|NOTLIKE|LIKE|NOT IN|IN|>=|<=|>|<|!=|=)/;

function evalTerm(term: string, rec: Record<string, string>, skipField: string | undefined, changes: Changes | undefined): Tri | typeof UNKNOWN | typeof UNEVALUATED {
  if (/javascript:/.test(term)) return UNKNOWN;
  const c = term.match(/^([a-z0-9_]+)(VALCHANGES|CHANGESTO|CHANGESFROM)(.*)$/);
  if (c) {
    if (!changes) return undefined;
    const [, f, op, val] = c as unknown as [string, string, string, string];
    if (!changes.set.has(f)) return false;
    if (op === 'VALCHANGES') return true;
    if (op === 'CHANGESTO') { if (f === skipField || !(f in rec)) return undefined; return rec[f] === val; }
    if (!(f in changes.old)) return undefined;
    return changes.old[f] === val;
  }
  const m = term.match(/^([a-z0-9_]+)(ISNOTEMPTY|ISEMPTY|STARTSWITH|ENDSWITH|NOTLIKE|LIKE|NOT IN|IN|!=|=)(.*)$/);
  // Operador conhecido da plataforma que o motor não calcula ("é (dinâmico)", comparações, datas), ou campo de outra
  // tabela (a.b): é um termo só, de resultado desconhecido. Antes deixava a condição inteira sem resposta, e uma regra
  // com `state=3^caller_idDYNAMIC…` não era descartada num registro com state=1. Só o falso passa a decidir: com um
  // termo desses, a condição nunca sai verdadeira (continua "não sei", como antes).
  if (!m) return KNOWN_UNEVALUATED.test(term) ? UNEVALUATED : UNKNOWN;
  const [, field, op, raw] = m as unknown as [string, string, string, string];
  if (field === skipField || !(field in rec)) return undefined;
  const v = rec[field] ?? '';
  const val = raw ?? '';
  switch (op) {
    case 'ISEMPTY': return v === '';
    case 'ISNOTEMPTY': return v !== '';
    case 'STARTSWITH': return v.startsWith(val);
    case 'ENDSWITH': return v.endsWith(val);
    case 'LIKE': return v.includes(val);
    case 'NOTLIKE': return !v.includes(val);
    case 'IN': return val.split(',').includes(v);
    case 'NOT IN': return !val.split(',').includes(v);
    case '!=': return v !== val;
    default: return v === val;
  }
}

/**
 * Avalia uma encoded query contra o registro, com a semântica da ServiceNow:
 * - `^` é E; `^OR` é OU com o termo anterior (o OU liga mais forte que o E: `a^b^ORc` = a E (b OU c));
 * - `^NQ` começa uma nova consulta, e o resultado é o OU dos blocos;
 * - `^EQ` e `ORDERBY…` são ignorados.
 *
 * Lógica de três valores: true/false quando dá para decidir, undefined quando depende de algo que não sabemos
 * (campo ausente do registro, `skipField`, mudança sem `changes`). Um termo com operador ou formato desconhecido (ou
 * `javascript:`) deixa a condição inteira não avaliável, como antes. `changes` diz o que mudou na gravação avaliada
 * (para VALCHANGES, CHANGESTO e CHANGESFROM); sem ele, esses termos ficam "não avaliados".
 */
export function evalCondition(cond: string | undefined, rec: Record<string, string>, skipField?: string, changes?: Changes): boolean | undefined {
  if (!cond) return undefined;
  const blocks: Tri[] = [];
  let unevaluated = false;
  for (const q of cond.split('^NQ')) {
    const groups: Tri[][] = [];
    for (const part of q.split('^')) {
      if (!part || part === 'EQ' || part.startsWith('ORDERBY')) continue;
      // Campos são minúsculos: "OR" maiúsculo no começo é sempre o OU da encoded query.
      const isOr = part.startsWith('OR') && groups.length > 0;
      const r0 = evalTerm(isOr ? part.slice(2) : part, rec, skipField, changes);
      if (r0 === UNKNOWN) return undefined;
      if (r0 === UNEVALUATED) unevaluated = true;
      const r: Tri = r0 === UNEVALUATED ? undefined : r0;
      if (isOr) groups[groups.length - 1]!.push(r);
      else groups.push([r]);
    }
    if (groups.length) blocks.push(and3(groups.map(or3)));
  }
  if (!blocks.length) return undefined;
  const out = or3(blocks);
  return unevaluated && out === true ? undefined : out;
}

/**
 * Campos citados numa encoded query (para buscar só o necessário do registro). Entram também os de "muda"
 * (VALCHANGES), "muda de" (CHANGESFROM) e "muda para" (CHANGESTO): sem os dois primeiros, o flow com gatilho "changes"
 * não era reconhecido como reação à mudança do campo e ficava fora da prévia (revisão da 1.4.10).
 */
export function conditionFields(cond: string | undefined): string[] {
  if (!cond) return [];
  return [...new Set(cond.split(/\^(?:OR|NQ)?/).map((t) => t.match(/^([a-z0-9_]+)(?:VALCHANGES|CHANGESFROM|CHANGESTO|ISNOTEMPTY|ISEMPTY|STARTSWITH|ENDSWITH|NOTLIKE|LIKE|NOT IN|IN|!=|=)/)?.[1]).filter((x): x is string => !!x))];
}

/**
 * Valores literais que um script grava no campo (`x.campo = 'v'`, `x.campo = 2`, `setValue('campo', 'v')`).
 * undefined quando o script não grava o campo de forma reconhecível ou grava algo não literal (variável, expressão).
 *
 * Olha quem recebe a gravação: a que vai para outro registro (`var gr = new GlideRecord(...)` que não reabre o
 * `current`, ver `foreignRecordVars`) não conta. Antes contava qualquer `.campo =`, e a regra que fecha os filhos saía
 * como "grava state = 7" no registro atual. `tables` (a tabela do registro e as tabelas-mãe), quando quem chama sabe.
 */
export function assignedLiterals(script: string | undefined, field: string, tables?: string[]): string[] | undefined {
  if (!script) return undefined;
  const f = escapeRegExp(field);
  const lit = String.raw`\s*(?:(['"])((?:(?!\1).)*)\1|(-?\d+(?:\.\d+)?))\s*(?=[;)\n}]|$)`;
  const anyAssign = new RegExp(String.raw`(?:\.${f}\s*=(?!=)|setValue\(\s*['"]${f}['"]\s*,)`, 'g');
  const litAssign = new RegExp(String.raw`(?:\.${f}\s*=(?!=)|setValue\(\s*['"]${f}['"]\s*,)` + lit, 'g');
  const masked = mask(script);
  const foreign = foreignRecordVars(script, tables, masked);
  const mine = (m: RegExpMatchArray) => !foreign.size || !foreign.has(receiverAt(masked, m.index ?? 0) ?? '');
  const total = [...script.matchAll(anyAssign)].filter(mine).length;
  if (!total) return undefined;
  const vals = [...script.matchAll(litAssign)].filter(mine).map((m) => m[2] ?? m[3] ?? '');
  return vals.length === total ? vals : undefined;
}

/**
 * Valores de uma ação de flow (sys_hub_action_instance_v2.values): JSON puro ou JSON em gzip+base64 ("H4sI...").
 * Devolve a lista de parâmetros, ou undefined se não der para ler.
 */
export async function decodeFlowValues(raw: string | undefined): Promise<{ name?: string; value?: string }[] | undefined> {
  if (!raw) return undefined;
  try {
    let text = raw.trim();
    if (!text.startsWith('[') && !text.startsWith('{')) {
      const bin = atob(text);
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      text = await new Response(stream).text();
    }
    const v = JSON.parse(text) as unknown;
    return Array.isArray(v) ? (v as { name?: string; value?: string }[]) : undefined;
  } catch { return undefined; }
}

/**
 * Valor de um campo numa ação de flow que não é fixo: pílula (`{{Trigger.current.x}}`) ou script. No PDI (21/10/2026) o
 * valor calculado por script aparece literalmente como `fd-scripted` em `values` ("close_notes=fd-scripted").
 */
export const isDynamicFlowValue = (v: string): boolean => v.includes('{{') || v.trim() === 'fd-scripted';

/** "notify=3^urgency=1" → { notify: '3', urgency: '1' } (campos que a ação de flow grava). */
export function parseFieldValues(q: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (q ?? '').split('^')) {
    const i = part.indexOf('=');
    if (i > 0 && part !== 'EQ') out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

/**
 * Botão clicado no formulário: o parâmetro sys_action traz o sys_id da UI action ou, quando ela tem
 * action_name, o próprio action_name (ex.: "resolve_incident"). Os botões de salvar (sysverb_*) ficam de fora.
 */
export function uiActionRef(url: string | undefined): string | undefined {
  // Workspace: o botão roda como /api/now/ui/ui_action/<sys_id>?sysparm_table=...&sysparm_sys_id=...
  const ws = (url ?? '').match(/\/api\/now\/ui\/ui_action\/([0-9a-f]{32})/);
  if (ws) return ws[1];
  const m = (url ?? '').match(/[?&]sys_action=([^&]+)/);
  if (!m) return undefined;
  let v = m[1]!;
  try { v = decodeURIComponent(v); } catch { /* fica como veio */ }
  return v && !/^sysverb_/.test(v) && v !== 'none' ? v : undefined;
}
export const isSysId = (v: string): boolean => /^[0-9a-f]{32}$/.test(v);
/** Consulta de sys_ui_action para as referências vistas nas transações (sys_id ou action_name). */
export function uiActionQuery(refs: string[], tables: string[]): string {
  const ids = refs.filter(isSysId);
  const names = refs.filter((r) => !isSysId(r) && /^[\w.-]+$/.test(r));
  const parts: string[] = [];
  if (ids.length) parts.push(`sys_idIN${ids.join(',')}`);
  if (names.length) parts.push(`action_nameIN${names.join(',')}^tableIN${[...tables, 'global'].join(',')}`);
  return parts.join('^NQ');
}
/** A UI action corresponde à referência da transação? */
export const uiActionMatches = (ua: Row | undefined, ref: string | undefined): boolean => !!ua && !!ref && (ua.sys_id === ref || (!isSysId(ref) && ua.action_name === ref));

/** Campo booleano: a auditoria grava "1"/"0" e o script ou o formulário usam "true"/"false". */
const BOOL: Record<string, number> = { true: 1, '1': 1, false: 0, '0': 0 };
const DT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
/**
 * De onde vêm os dois valores comparados em `sameVal`:
 *  - 'stored': os dois são valores guardados ou escritos por regra (auditoria, registro, literal de script, template,
 *    passo de flow). Data e hora comparam exatas.
 *  - 'sent': um dos lados chegou pelo formulário (ou como texto de fora, no fuso de quem enviou) e o outro está em UTC.
 *    Só aqui a diferença de fuso conta como o mesmo instante.
 */
export type ValueOrigin = 'stored' | 'sent';
/**
 * Os dois valores são o mesmo? Quem chama diz a origem (`from`): antes a folga de fuso valia para qualquer comparação,
 * e uma regra que levava due_date das 10:00 para as 13:00 saía como "não muda nada" (revisão de 06/12/2026).
 */
export function sameVal(a: string | undefined, b: string | undefined, from: ValueOrigin): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  // Campo HTML: o editor guarda <p>texto</p>; o script grava só o texto.
  const tag = /<\/?[a-z][^>]*>/i;
  if (tag.test(a) || tag.test(b)) {
    const txt = (x: string) => x.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
    if (txt(a) === txt(b)) return true;
  }
  // Data e hora: o formulário envia no fuso do usuário e a auditoria guarda em UTC. Diferença de fuso (múltiplo de
  // 15 min, até 14 h) é o mesmo instante, mas só quando um dos lados veio do formulário; entre valores guardados, não.
  if (DT.test(a) && DT.test(b)) { if (from !== 'sent') return false; const d = Math.abs(toMs(a) - toMs(b)); return d <= 14 * 3600e3 && d % (15 * 60e3) === 0; }
  const x = BOOL[a], y = BOOL[b];
  return x !== undefined && y !== undefined && x === y && (a.length > 1 || b.length > 1);
}

/** Prefixo da transação de uma regra de negócio assíncrona no log de transações. */
export const ASYNC_JOB = 'JOB: ASYNC: ';

/**
 * A transação "JOB: ASYNC: <nome>" é de uma regra assíncrona desta tabela? `asyncRules` são os nomes das regras
 * assíncronas ativas da hierarquia (e da pseudo-tabela global). A transação é criada por `system`, e não por quem
 * disparou (medido em 06/12/2026): só o nome a liga à tabela. Sem a lista (negada, prazo, 5xx), não conta: numa
 * instância movimentada, um job assíncrono qualquer cai nos mesmos segundos de uma gravação.
 */
export function asyncRuleOf(url: string | undefined, asyncRules: ReadonlySet<string> | undefined): string | undefined {
  const u = url ?? '';
  if (!u.startsWith(ASYNC_JOB)) return undefined;
  const name = u.slice(ASYNC_JOB.length).trim();
  return name && asyncRules?.has(name) ? name : undefined;
}

/**
 * Filtro de URL das transações que podem explicar uma gravação deste registro: as que citam o sys_id (formulário, API,
 * botão do Workspace), os jobs ("JOB: ...", sem sys_id na URL) e o Scripts - Background. Vai sempre junto de uma janela
 * de horário (só por URL a consulta não usa índice). Sem ele, a janela trazia as transações de toda a instância e, numa
 * instância movimentada, o limite da consulta cortava justamente a deste registro. sys_id fora do padrão: sem filtro.
 */
export function recordTxFilter(sysId: string): string | undefined {
  return isSysId(sysId) ? `urlLIKE${sysId}^ORurlSTARTSWITHJOB:^ORurlLIKE/sys.scripts.do` : undefined;
}

/** Transação de um botão do Workspace (inclui o Salvar). */
export const isWorkspaceAction = (url: string | undefined): boolean => /\/api\/now\/ui\/ui_action\/[0-9a-f]{32}/.test(url ?? '');

/**
 * Chamadas `new SI(...).metodo(..., 'campo', valor)` em que o nome do campo vai como texto.
 * Devolve o SI, o trecho da chamada e o valor literal logo depois do nome do campo, se houver.
 */
export function siCallsWithField(script: string | undefined, field: string): { si: string; call: string; value?: string }[] {
  const out: { si: string; call: string; value?: string }[] = [];
  const f = escapeRegExp(field);
  const re = /new\s+(?:global\.)?([A-Za-z_]\w*)\s*\([^()]*\)\s*\.\s*\w+\s*\(((?:[^()]|\([^()]*\))*)\)/g;
  for (const m of (script ?? '').matchAll(re)) {
    const args = m[2] ?? '';
    const a = args.match(new RegExp(String.raw`(['"])${f}\1\s*(?:,\s*(?:(['"])((?:(?!\2).)*)\2|(-?\d+(?:\.\d+)?)))?`));
    if (!a) continue;
    const value = a[3] ?? a[4];
    out.push({ si: m[1]!, call: m[0], ...(value !== undefined ? { value } : {}) });
  }
  return out;
}

/**
 * Transação que GRAVA neste registro: envio do formulário, Table API no próprio registro ou botão do Workspace.
 * Leituras que só citam o sys_id (listas, auditoria, a própria análise do Trail) não contam.
 */
/** Chamada da Batch API (/api/now/v1/batch): várias requisições num lote; a URL não diz quais registros gravou. */
export function isBatchCall(url: string | undefined): boolean {
  return /\/api\/now\/(?:v\d+\/)?batch(?:[?/]|$)/.test(url ?? '');
}

/** Lote da Batch API da mesma pessoa no instante da mudança (até 3 s). */
export function batchAt(tx: { url?: string; sys_created_by?: string; sys_created_on?: string }[], user: string, at: string): typeof tx {
  const t0 = Date.parse(at.replace(' ', 'T') + 'Z');
  return tx.filter((t) => t.sys_created_by === user && isBatchCall(t.url) && Math.abs(Date.parse((t.sys_created_on ?? '').replace(' ', 'T') + 'Z') - t0) <= 3000);
}

/**
 * Envio de formulário que grava este registro: o formulário dele (sys_uniqueValue) ou o "Update Selected"/"Update All"
 * da lista, que envia os valores uma vez para vários registros (sysparm_checked_items=sys_idIN...).
 */
export function isFormSubmitFor(url: string | undefined, sysId: string): boolean {
  const u = url ?? '';
  if (!sysId || !u.includes(sysId)) return false;
  if (u.includes(`sys_uniqueValue=${sysId}`)) return true;
  return isMultiUpdate(u);
}

/**
 * Valor que o formulário clássico enviou para `table.field`, lido da URL da transação (ou null se não foi enviado).
 * - A instância guarda só os primeiros 999 caracteres de cada valor e acrescenta "..." (medido no PDI: script include de
 *   1.914 caracteres). `cut` diz que só o começo pode ser comparado; os "..." saem do valor.
 * - A URL é guardada já decodificada: um "+" do valor é "+" mesmo (o URLSearchParams o trocaria por espaço, e um script
 *   com `a + b` parecia "o formulário enviou outro valor"). Um "&" dentro do valor corta a leitura: vira começo do valor,
 *   que a comparação por prefixo já aceita.
 */
export function formSent(url: string | undefined, table: string, field: string, newValue?: string): { value: string; cut: boolean } | null {
  const q = (url ?? '').split('?').slice(1).join('?');
  const key = `${table}.${field}`;
  const part = q.split('&').find((p) => p === key || p.startsWith(`${key}=`));
  if (part === undefined) return null;
  const read = (value: string) => (value.length > 999 && value.endsWith('...') ? { value: value.slice(0, -3), cut: true } : { value, cut: false });
  const raw = read(part.slice(key.length + 1));
  // Também a leitura decodificada (URL guardada codificada, como nos testes e em versões antigas): fica a que bate.
  const decoded = read(new URLSearchParams(q).get(key) ?? '');
  if (newValue === undefined) return decoded;
  return sentMatches(raw, newValue) ? raw : decoded;
}

/** O valor enviado (ou o começo dele, quando cortado) bate com o gravado. Quebra de linha \r\n e \n contam igual. */
export function sentMatches(sent: { value: string; cut: boolean }, value: string): boolean {
  const n = (s: string) => s.replace(/\r\n/g, '\n');
  if (sameVal(sent.value, value, 'sent') || n(sent.value) === n(value)) return true;
  return sent.value.length >= 3 && sent.value.length < value.length && n(value).startsWith(n(sent.value));
}

/**
 * Gravação de OUTRO registro nesta URL de transação (envio de formulário ou PUT/PATCH da Table API): a tabela e o
 * sys_id dele. Uma regra que roda nessa gravação pode gravar neste registro (pai que atualiza os filhos).
 */
export function otherRecordWrite(url: string | undefined, sysId: string): { table: string; sysId: string } | null {
  const u = url ?? '';
  const api = u.match(/\/api\/now\/(?:v\d+\/)?table\/([a-z0-9_]+)\/([0-9a-f]{32})(?:[?/]|$)/);
  if (api) return api[2] !== sysId ? { table: api[1]!, sysId: api[2]! } : null;
  const form = u.match(/^\/([a-z0-9_]+)\.do\?/);
  const id = u.match(/[?&]sys_uniqueValue=([0-9a-f]{32})/)?.[1];
  return form && id && id !== sysId ? { table: form[1]!, sysId: id } : null;
}

/**
 * Campos pelos quais um script busca os registros ligados ao atual: `gr.addQuery('parent_incident', current.sys_id)`
 * (também `getUniqueValue()` e `getValue('sys_id')`). O registro investigado é "filho" do salvo quando tem esse campo
 * igual ao sys_id dele.
 */
export function linkFields(script: string | undefined): string[] {
  const re = /\.addQuery\(\s*['"]([a-z0-9_]+)['"]\s*,\s*(?:['"]=['"]\s*,\s*)?current\.(?:sys_id|getUniqueValue\(\s*\)|getValue\(\s*['"]sys_id['"]\s*\))\s*\)/g;
  return [...new Set([...(script ?? '').matchAll(re)].map((m) => m[1]!))];
}

/** Atualização de vários registros de uma vez pela lista. */
export function isMultiUpdate(url: string | undefined): boolean {
  // O envio vai para <tabela>.do com sys_action=sysverb_post_update; abrir o formulário de atualização (<tabela>_update.do) não grava.
  // A URL pode vir cortada no fim (sys_action some), então basta o destino <tabela>.do com a lista de registros.
  const u = url ?? '';
  return /[?&]sysparm_checked_items=/.test(u) && (/[?&]sys_action=sysverb_post_update(?:&|$)/.test(u) || /^\/[a-z0-9_]+\.do\?/.test(u) && !/_update\.do\?/.test(u));
}

export function isRecordWrite(url: string | undefined, sysId: string): boolean {
  const u = url ?? '';
  if (!sysId || !u.includes(sysId)) return false;
  if (isFormSubmitFor(u, sysId)) return true;
  if (new RegExp(`/api/now/(?:v\\d+/)?table/[a-z0-9_]+/${sysId}(?:[?/]|$)`).test(u)) return true;
  return isWorkspaceAction(u);
}

/** Encoded query em texto curto: "category=network^urgencyVALCHANGES^EQ" → "category = network e urgency muda". */
export function humanQuery(q: string | undefined, lang: 'pt' | 'en' = 'pt'): string {
  if (!q) return '';
  const pt = lang === 'pt';
  const ops: [RegExp, (f: string, v: string) => string][] = [
    [/^([a-z0-9_.]+)VALCHANGES$/, (f) => `${f} ${pt ? 'muda' : 'changes'}`],
    [/^([a-z0-9_.]+)CHANGESTO(.*)$/, (f, v) => `${f} ${pt ? 'muda para' : 'changes to'} ${v}`],
    [/^([a-z0-9_.]+)CHANGESFROM(.*)$/, (f, v) => `${f} ${pt ? 'deixa de ser' : 'changes from'} ${v}`],
    [/^([a-z0-9_.]+)ISEMPTY$/, (f) => `${f} ${pt ? 'vazio' : 'empty'}`],
    [/^([a-z0-9_.]+)ISNOTEMPTY$/, (f) => `${f} ${pt ? 'preenchido' : 'not empty'}`],
    [/^([a-z0-9_.]+)STARTSWITH(.*)$/, (f, v) => `${f} ${pt ? 'começa com' : 'starts with'} "${v}"`],
    [/^([a-z0-9_.]+)NOTLIKE(.*)$/, (f, v) => `${f} ${pt ? 'não contém' : 'does not contain'} "${v}"`],
    [/^([a-z0-9_.]+)LIKE(.*)$/, (f, v) => `${f} ${pt ? 'contém' : 'contains'} "${v}"`],
    [/^([a-z0-9_.]+)NOT IN(.*)$/, (f, v) => `${f} ${pt ? 'fora de' : 'not in'} ${v}`],
    [/^([a-z0-9_.]+)IN(.*)$/, (f, v) => `${f} ${pt ? 'em' : 'in'} ${v}`],
    [/^([a-z0-9_.]+)!=(.*)$/, (f, v) => `${f} ≠ ${v}`],
    [/^([a-z0-9_.]+)=(.*)$/, (f, v) => `${f} = ${v}`],
  ];
  const term = (t: string) => { for (const [re, fn] of ops) { const m = t.match(re); if (m) return fn(m[1]!, m[2] ?? ''); } return t; };
  return q.split('^NQ').map((block) => block.split('^').filter((t) => t && t !== 'EQ' && !t.startsWith('ORDERBY'))
    .map((t, i) => (t.startsWith('OR') && i > 0 ? `${pt ? 'ou' : 'or'} ${term(t.slice(2))}` : term(t)))
    .reduce((acc, t) => (!acc ? t : /^(ou|or) /.test(t) ? `${acc} ${t}` : `${acc} ${pt ? 'e' : 'and'} ${t}`), '')).join(pt ? '; ou ' : '; or ');
}

type RowQuery = (table: string, query: string, fields: string[], limit: number) => Promise<Row[]>;

/**
 * Sobe a hierarquia da tabela (incident → task). Toda tabela tem a sua linha em sys_db_object: passo sem linha é falha
 * (no PDI, dois 500 seguidos do balanceador) ou leitura negada, e repete uma vez. Se faltar de novo, `gap`: a
 * hierarquia pode ter ficado cortada, e com ela as regras e as opções herdadas (de task, por exemplo).
 */
export async function walkHierarchy(q: RowQuery, table: string, max = 10): Promise<{ tables: string[]; gap: boolean }> {
  const tables: string[] = [];
  let gap = false;
  let cur: string | undefined = table;
  for (let i = 0; cur && i < max; i++) {
    tables.push(cur);
    let rows = await q('sys_db_object', `name=${cur}`, ['super_class.name'], 1);
    if (!rows.length) rows = await q('sys_db_object', `name=${cur}`, ['super_class.name'], 1);
    if (!rows.length) gap = true;
    cur = rows[0]?.['super_class.name'] || undefined;
  }
  return { tables, gap };
}

/**
 * Consultas que anotam as fontes que não responderam (prazo, 5xx, rede, página de login), para módulos que antes
 * tratavam a falha como lista vazia e mostravam um resultado incompleto sem avisar. Negado não entra em `missing`: é
 * o perfil, não uma falha. Vai à parte, em `denied` (403 ou filtro recusado): sem isso, a tela mostrava "nenhuma regra"
 * para quem só não pode ler as regras (revisão da 1.4.10). A mesma consulta que responde numa segunda tentativa sai
 * das duas listas.
 */
export function trackedQuery(client: { query: (r: QueryRequest) => Promise<QueryResult> }): { q: RowQuery; missing: () => string[]; denied: () => string[]; mark: (table: string) => void } {
  const log = failureLog();
  const q: RowQuery = async (table, query, fields, limit) => {
    const r = await client.query({ table, query, fields, limit }).catch(() => ({ rows: [] as Row[], status: 0, access: 'unknown' as AccessState }));
    log.note({ table, query, fields, limit }, r.access);
    return r.rows;
  };
  return { q, missing: log.missing, denied: log.denied, mark: log.mark };
}

/** A fonte recusou a leitura (403, ou filtro barrado por Query ACL). Sessão expirada (401) não é recusa. */
export const refused = (a: AccessState | undefined): boolean => a === 'denied' || a === 'no_filter';

/** Regras lidas da pseudo-tabela `global` (consulta à parte, para não tirarem as da tabela do limite delas). */
export const GLOBAL_RULES_LIMIT = 200;

/**
 * Junta as regras da pseudo-tabela `global` às da hierarquia. Só entra linha que é mesmo de `global` e que ainda não
 * está na lista: se o filtro da consulta for ignorado, as regras de outras tabelas não entram como se valessem aqui.
 */
export function withGlobalRules(rules: Row[], globals: Row[]): Row[] {
  const seen = new Set(rules.map((r) => r.sys_id ?? ''));
  return [...rules, ...globals.filter((g) => (g.collection ?? 'global') === 'global' && (!g.sys_id || !seen.has(g.sys_id)))];
}

/**
 * Regras de negócio ativas da pseudo-tabela `global`: em instâncias antigas há regras nela, e rodam em toda tabela.
 * Consulta opcional, direto no cliente: negada ou sem resposta, volta vazia e não entra nas fontes que faltaram (o
 * resultado vale sem ela). `extra` repete o resto do filtro de quem chama (por exemplo `^action_update=true`).
 */
export async function globalRules(client: { query: (r: QueryRequest) => Promise<{ rows: Row[] }> }, fields: string[], extra = ''): Promise<Row[]> {
  try {
    return (await client.query({ table: 'sys_script', query: `collection=global^active=true${extra}`, fields, limit: GLOBAL_RULES_LIMIT, optional: true })).rows;
  } catch { return []; }
}

/** Anota, por consulta, as que ficaram sem resposta; a mesma consulta que responde depois sai. `missing`: as fontes. */
/**
 * Client script de tabela pai só vale na filha com "Inherited" marcado (applies_extended). Antes o campo nem era lido
 * e um script de `task` sem herança aparecia como causa em `incident`. Resposta sem o campo: o script continua valendo.
 */
export function clientScriptsHere<T extends { table?: string; applies_extended?: string }>(rows: T[], recordTable: string): T[] {
  return rows.filter((c) => !c.table || c.table === recordTable || c.applies_extended !== 'false');
}

export function failureLog(): {
  note: (req: { table: string; query: string; fields: string[]; limit: number }, a: AccessState) => void; mark: (table: string) => void; missing: () => string[];
  /** Fontes que recusaram a leitura (403 ou filtro barrado). `only`: só estas tabelas (as que sustentam o resultado). */
  denied: (only?: readonly string[]) => string[];
} {
  const failing = new Map<string, string>();
  const refusing = new Map<string, string>();
  const marked = new Set<string>();
  return {
    note: (req, a) => {
      const key = `${req.table}|${req.query}|${req.fields.join(',')}|${req.limit}`;
      if (unanswered(a)) failing.set(key, req.table); else failing.delete(key);
      if (refused(a)) refusing.set(key, req.table); else refusing.delete(key);
    },
    mark: (t) => { marked.add(t); },
    missing: () => [...new Set([...failing.values(), ...marked])].sort(),
    denied: (only) => [...new Set(refusing.values())].filter((t) => !only || only.includes(t)).sort(),
  };
}
