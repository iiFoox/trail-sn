import type { QueryRequest, RestClient } from './client/RestClient';
import { documentation, fieldLabels, languageRank, refTexts } from './display';
import { fieldPair, parseSubmit } from './txLog';
import { historyToAudit } from './history';
import { RecordNotFoundError, RecordUnavailableError, recordUnanswered, type AccessState, type Row, type Target } from './types';
import { ASYNC_JOB, asyncRuleOf, failureLog, isFormSubmitFor, isWorkspaceAction, recordTxFilter, shift, toMs, uiActionMatches, uiActionQuery, uiActionRef, timedQuery, walkHierarchy, withTimeout } from './util';

/**
 * Linha do tempo do registro inteiro: cada gravação (checkpoint da auditoria) com quem gravou,
 * por onde entrou (formulário, API, job, automação...) e os campos que mudaram.
 * É a visão panorâmica; o porquê de um campo específico continua sendo `investigate`.
 */

export type SaveVia =
  | 'form'        // envio de formulário do registro
  | 'api'         // REST / Table API
  | 'ui_action'   // botão do formulário com script próprio
  | 'async'       // job ASYNC (BR assíncrona)
  | 'job'         // job agendado
  | 'background'  // Scripts - Background
  | 'chained'     // gravação no mesmo segundo da anterior, sem transação própria (BR after/async, script include)
  | 'system'      // usuário system sem transação identificada (job, integração, motor)
  | 'created'     // criação do registro
  | 'expired'     // rastros de transação já expiraram
  | 'unknown';

export interface TimelineField { field: string; label: string; oldValue: string; newValue: string; oldDisplay: string; newDisplay: string; journal: boolean; /** Tabela referenciada (os valores são sys_ids dela). */ ref?: string }
export interface TimelineSave {
  checkpoint: number;
  at: string;
  user: string;
  via: SaveVia;
  /** Nome do botão, do job, da BR assíncrona ou caminho da API, quando o rastro diz. */
  detail?: string;
  fields: TimelineField[];
}
export interface Timeline {
  target: { table: string; sysId: string; display: string; title?: string };
  saves: TimelineSave[];
  /** Mais gravações existem do que as carregadas. */
  truncated: boolean;
  /** Mudanças lidas do histórico do formulário (quem não lê sys_audit); só os campos de `historyFields`. */
  auditFrom?: 'history';
  historyFields?: string[];
  /** Gravações reconstruídas dos envios de formulário (sem auditoria nem histórico): só o que o formulário enviou. */
  fromTransactions?: boolean;
  /** O usuário não lê sys_audit (e não houve histórico do formulário): a tela avisa que a auditoria não está disponível. */
  auditDenied?: boolean;
  /** Fontes que não responderam (prazo, 5xx, página de login): o resultado pode estar incompleto. */
  missing?: string[];
  timing: { totalMs: number; calls: number };
}

const JOURNAL = new Set(['work_notes', 'comments', 'comments_and_work_notes']);
const MAX_AUDIT = 600;
const MAX_TX_SAVES = 30;
/** Transações lidas por janela de gravações; no limite, a linha do tempo avisa que o log de transações veio cortado. */
const TX_WINDOW_LIMIT = 200;
/** Envios de formulário lidos quando não há auditoria nem histórico. */
const TX_FORMS_LIMIT = 200;
/**
 * Até onde a reconstrução pelos envios de formulário volta no tempo quando a auditoria NÃO RESPONDEU (dias). A consulta
 * filtra pela URL (sem índice) e a instância já está lenta: varrer a vida toda do registro só piorava. Quando a
 * auditoria é negada (o caminho normal de quem não é admin), vale a retenção do log de transações.
 */
const TX_FALLBACK_DAYS_AFTER_TIMEOUT = 7;
/** Nomes de regras assíncronas lidos para conferir os jobs da janela (só o nome; uma hierarquia tem poucas dezenas). */
const ASYNC_RULES_LIMIT = 200;

export async function recordTimeline(client: RestClient, target: Omit<Target, 'field'>, opts: { sourceTimeoutMs?: number; retentionDays?: number; language?: string } = {}): Promise<Timeline> {
  const started = Date.now();
  const callsBefore = client.calls;
  const timeout = opts.sourceTimeoutMs ?? 4000;
  const q = async (table: string, query: string, fields: string[], limit = 100): Promise<Row[]> => {
    const req: QueryRequest = { table, query, fields, limit };
    const r = await timedQuery(client, req, timeout);
    fails.note(req, r.access);
    return r.rows;
  };
  // Fonte sem resposta vira lista vazia, mas fica anotada: a linha do tempo avisa que pode estar incompleta.
  const fails = failureLog();

  // ---------- registro e hierarquia ----------
  const recQuery = target.sysId ? `sys_id=${target.sysId}` : `number=${target.number ?? ''}`;
  const recReq: QueryRequest = { table: target.table, query: recQuery, fields: ['sys_id', 'number', 'name', 'short_description', 'sys_created_on', 'sys_created_by', 'sys_updated_on'], limit: 1 };
  const recTimeout = { rows: [] as Row[], status: 0, access: 'timeout' as AccessState };
  const [recFirst, tables] = await Promise.all([
    timedQuery(client, recReq, timeout),
    hierarchy(target.table),
  ]);
  // Sem resposta útil (prazo ou 5xx): uma segunda tentativa com mais folga antes de desistir.
  const recRes = !recFirst.rows[0] && recordUnanswered(recFirst.access) ? await timedQuery(client, recReq, timeout * 3) : recFirst;
  const rec = recRes.rows[0];
  if (!rec) {
    if (recordUnanswered(recRes.access)) throw new RecordUnavailableError({ ...target, field: '' }, recRes.access === 'timeout' ? 'timeout' : 'error', recRes.status);
    if (recRes.status === 401) throw new RecordUnavailableError({ ...target, field: '' }, 'error', 401);
    throw new RecordNotFoundError({ ...target, field: '' });
  }
  const sysId = rec.sys_id ?? '';

  // ---------- auditoria completa (mais recentes primeiro) ----------
  const auditReq = { table: 'sys_audit', query: `tablename=${target.table}^documentkey=${sysId}^ORDERBYDESCsys_created_on`,
    fields: ['fieldname', 'oldvalue', 'newvalue', 'user', 'sys_created_on', 'record_checkpoint'], limit: MAX_AUDIT };
  const auditRes = await timedQuery(client, auditReq, timeout);
  // Auditoria que não respondeu (prazo, 500) entra em `missing`: sem isso a linha do tempo saía vazia e sem aviso,
  // e lia-se "nunca mudou".
  fails.note(auditReq, auditRes.access);
  let audit = auditRes.rows;
  // Quem não lê sys_audit vê o histórico no formulário: a linha do tempo sai dele (mais recentes primeiro, como a auditoria).
  let fromHistory: { auditFrom: 'history'; historyFields: string[] } | undefined;
  if (auditRes.access === 'denied' && client.history) {
    const h = await client.history(target.table, sysId).catch(() => null);
    if (h) { audit = (await historyToAudit(h, tables, q, rec.sys_created_on)).reverse(); fromHistory = { auditFrom: 'history', historyFields: h.fields }; }
  }
  // Sem auditoria e sem histórico do formulário: as gravações vêm dos envios de formulário que a instância guardou
  // (syslog_transaction). Só aparece o que o formulário enviou; gravação de fluxo, regra ou script não aparece.
  // Texto exibido no formulário (sys_display): vale para valor de referência que a tabela não deixou ler.
  const formDisplay: Record<string, Record<string, string>> = {};
  let fromTx = false;
  if (!audit.length && (auditRes.access === 'denied' || auditRes.access === 'timeout') && rec.sys_created_on) {
    const fieldsTx = ['url', 'type', 'sys_created_on', 'start_process_at', 'sys_created_by'];
    const to = shift(rec.sys_updated_on || rec.sys_created_on, 60);
    // A janela não é mais a vida toda do registro: fica nos últimos dias antes da última gravação. Com a auditoria
    // negada, os dias da retenção do log (antes disso não há linha para achar). Com a auditoria sem resposta, só 7 dias:
    // a instância já está lenta, e a lacuna continua avisada (sys_audit em `missing`).
    const days = auditRes.access === 'timeout' ? Math.min(TX_FALLBACK_DAYS_AFTER_TIMEOUT, opts.retentionDays ?? 56) : opts.retentionDays ?? 56;
    const floor = shift(to, -days * 86400);
    const from = floor > rec.sys_created_on ? floor : rec.sys_created_on;
    const first = await timedQuery(client, { table: 'syslog_transaction', query: `urlLIKE${sysId}^type=form^sys_created_on>=${from}^sys_created_on<=${to}^ORDERBYsys_created_on`, fields: fieldsTx, limit: TX_FORMS_LIMIT }, timeout);
    let rows = first.rows;
    // No limite: há mais envios do que os lidos (os mais novos ficaram de fora), e a linha do tempo avisa.
    if (rows.length >= TX_FORMS_LIMIT) fails.mark('syslog_transaction');
    // Filtro pela URL barrado para o usuário: janela de datas, que a instância aceita, e o sys_id conferido aqui.
    if (first.access === 'no_filter') {
      const byWindow = await timedQuery(client, { table: 'syslog_transaction', query: `sys_created_on>=${from}^sys_created_on<=${to}^ORDERBYsys_created_on`, fields: fieldsTx, limit: 1000 }, timeout);
      if (byWindow.rows.length >= 1000) fails.mark('syslog_transaction');
      rows = byWindow.rows.filter((x) => x.type === 'form' && (x.url ?? '').includes(sysId));
    }
    const built: Row[] = [];
    let lastCp = 1;
    for (const x of rows) {
      const startMs = toMs(x.start_process_at || x.sys_created_on || '');
      const s = parseSubmit(x.url ?? '', target.table, startMs);
      if (!s || Number.isNaN(startMs)) continue;
      const at = new Date(startMs).toISOString().slice(0, 19).replace('T', ' ');
      // Envio sem sys_modCount na URL (cortada, ou formulário que não manda): cada um é uma gravação própria, na ordem em
      // que aconteceu. Antes todos recebiam o mesmo número e viravam uma gravação só.
      const cp = s.insert ? 1 : s.sysModCount !== undefined ? Math.max(2, s.sysModCount + 1) : Math.max(2, lastCp + 1);
      lastCp = Math.max(lastCp, cp);
      for (const c of s.changes) {
        // Campo com ponto é de outro registro mostrado no formulário (dot-walking), não deste.
        if (c.field.includes('.')) continue;
        // Campo que o formulário mandou vazio e sem valor original (anotações em branco), ou igual ao que já estava: não é mudança.
        if ((c.oldValue === undefined && !c.newValue) || c.oldValue === c.newValue) continue;
        built.push({ fieldname: c.field, oldvalue: c.oldValue ?? '', newvalue: c.newValue ?? '', user: x.sys_created_by ?? '', sys_created_on: at, record_checkpoint: String(cp) });
        const p = fieldPair(x.url ?? '', target.table, c.field);
        const m = (formDisplay[c.field] ??= {});
        if (p.orig && p.origShown && p.origShown !== p.orig) m[p.orig] = p.origShown;
        if (p.sent && p.sentShown && p.sentShown !== p.sent) m[p.sent] = p.sentShown;
      }
    }
    if (built.length) { audit = built.sort((a, b) => (b.sys_created_on ?? '').localeCompare(a.sys_created_on ?? '')); fromTx = true; }
  }
  const truncated = audit.length >= MAX_AUDIT;
  const byCp = new Map<number, Row[]>();
  for (const a of audit) {
    const cp = Number(a.record_checkpoint ?? 0);
    if (!byCp.has(cp)) byCp.set(cp, []);
    byCp.get(cp)!.push(a);
  }
  const cps = [...byCp.keys()].sort((a, b) => b - a);
  const fields = [...new Set(audit.map((a) => a.fieldname ?? '').filter(Boolean))];

  // ---------- rótulos dos campos e dos valores ----------
  const [dict, docs, choices] = await Promise.all([
    fields.length ? q('sys_dictionary', `nameIN${tables.join(',')}^elementIN${fields.join(',')}`, ['name', 'element', 'column_label', 'internal_type', 'reference'], 300) : Promise.resolve([]),
    documentation(q, tables, fields, opts.language),
    fields.length ? q('sys_choice', `nameIN${tables.join(',')}^elementIN${fields.join(',')}^inactive=false`, ['name', 'element', 'value', 'label', 'language'], 1000) : Promise.resolve([]),
  ]);
  const rank = (t: string | undefined) => { const i = tables.indexOf(t ?? ''); return i < 0 ? 99 : i; };
  const colLabel = fieldLabels(docs, dict, tables, opts.language);
  const refTable: Record<string, string> = {};
  for (const d of [...dict].sort((a, b) => rank(a.name) - rank(b.name))) {
    const el = d.element ?? '';
    if (!(el in refTable) && d.internal_type === 'reference' && d.reference) refTable[el] = d.reference;
  }
  const choiceLabel: Record<string, Record<string, string>> = {};
  // Idioma do usuário antes do inglês (antes o inglês ganhava sempre, mesmo com `language` informado).
  const lang = languageRank(opts.language);
  for (const c of [...choices].sort((a, b) => rank(a.name) - rank(b.name) || lang(a.language) - lang(b.language))) {
    const m = (choiceLabel[c.element ?? ''] ??= {});
    if (c.value && c.label && !(c.value in m)) m[c.value] = c.label;
  }
  // Referências: um GET por tabela referenciada (no máximo 6), com os sys_ids que aparecem na auditoria.
  const refIds: Record<string, Set<string>> = {};
  for (const a of audit) {
    const t = refTable[a.fieldname ?? ''];
    if (!t) continue;
    for (const v of [a.oldvalue, a.newvalue]) if (v && /^[0-9a-f]{32}$/.test(v)) (refIds[t] ??= new Set()).add(v);
  }
  const refDisplay: Record<string, string> = {};
  await Promise.all(Object.entries(refIds).slice(0, 6).map(async ([t, ids]) => {
    Object.assign(refDisplay, await refTexts(q, t, [...ids]));
  }));
  const display = (field: string, v: string) => (v ? choiceLabel[field]?.[v] ?? refDisplay[v] ?? formDisplay[field]?.[v] ?? v : '');

  // ---------- transações das gravações mais recentes (janelas fundidas) ----------
  const recent = cps.slice(0, MAX_TX_SAVES).map((cp) => byCp.get(cp)![0]!.sys_created_on ?? '').filter(Boolean);
  const windows = merge(recent.map((at) => ({ from: shift(at, -3), to: shift(at, 3) })));
  // `merge` devolve as janelas da mais antiga para a mais nova: ficam as 10 mais recentes (as que aparecem no topo).
  // Cada janela traz só o que a classificação usa: as transações que citam este registro, os jobs e o Scripts -
  // Background (`recordTxFilter`). Sem esse filtro vinham as transações da instância inteira e, com as janelas fundidas
  // (até 60 s entre uma gravação e outra), o limite cortava a consulta sem aviso numa instância movimentada. A fusão
  // fica como está: com o filtro ela não infla mais a resposta, e desfazê-la multiplicaria as consultas (ou deixaria as
  // gravações mais antigas sem transação, já que só 10 janelas saem). No limite, a fonte entra em `missing`.
  const txFields = ['sys_created_on', 'type', 'url', 'sys_created_by'];
  const onlyRecord = recordTxFilter(sysId);
  const txWindow = async (w: { from: string; to: string }): Promise<Row[]> => {
    const range = `sys_created_on>=${w.from}^sys_created_on<=${w.to}`;
    const wide: QueryRequest = { table: 'syslog_transaction', query: `${range}^ORDERBYsys_created_on`, fields: txFields, limit: TX_WINDOW_LIMIT };
    let req: QueryRequest = onlyRecord ? { ...wide, query: `${range}^${onlyRecord}^ORDERBYsys_created_on` } : wide;
    let r = await timedQuery(client, req, timeout);
    // Filtro pela URL barrado para o usuário (Query ACL): a janela sem ele, como antes, com o mesmo aviso de corte.
    if (onlyRecord && r.access === 'no_filter') { req = wide; r = await timedQuery(client, req, timeout); }
    fails.note(req, r.access);
    if (r.rows.length >= TX_WINDOW_LIMIT) fails.mark('syslog_transaction');
    return r.rows;
  };
  const tx = (await Promise.all(windows.slice(-10).map(txWindow))).flat();
  const retentionMs = (opts.retentionDays ?? 56) * 864e5;
  const uiIds = [...new Set(tx.filter((t) => (t.url ?? '').includes(sysId)).map((t) => uiActionRef(t.url) ?? '').filter(Boolean))];
  const uiRows = uiActionQuery(uiIds, [target.table]) ? await q('sys_ui_action', uiActionQuery(uiIds, [target.table]), ['sys_id', 'name', 'action_name'], 30) : [];
  // Transação "JOB: ASYNC: <nome>" na janela só explica a gravação se <nome> for uma regra assíncrona ativa desta
  // tabela (ou das tabelas-mãe, ou da pseudo-tabela global). A transação é criada por `system`, e não por quem
  // disparou (medido em 06/12/2026), então nada mais a liga ao registro: numa instância movimentada, a edição de uma
  // pessoa pela lista saía como "via job X" só por coincidir nos segundos. Uma consulta, e só quando há job assim na
  // janela. Sem a lista (negada, prazo, 5xx), a gravação não é atribuída à regra assíncrona.
  let asyncRules: Set<string> | undefined;
  if (tx.some((t) => (t.url ?? '').startsWith(ASYNC_JOB))) {
    const req: QueryRequest = { table: 'sys_script', query: `collectionIN${[...tables, 'global'].join(',')}^whenINasync,async_always^active=true`, fields: ['name'], limit: ASYNC_RULES_LIMIT };
    const r = await timedQuery(client, req, timeout);
    fails.note(req, r.access);
    if (r.access === 'ok' || r.access === 'empty') asyncRules = new Set(r.rows.map((b) => (b.name ?? '').trim()).filter(Boolean));
    // Lista no limite: uma regra pode ter ficado de fora, e a linha do tempo avisa.
    if (r.rows.length >= ASYNC_RULES_LIMIT) fails.mark('sys_script');
  }

  // ---------- classificação de cada gravação ----------
  // Cada transação explica uma gravação só: a mais antiga do segundo fica com o formulário/API, as seguintes são encadeadas.
  const used = new Set<Row>();
  const ordered = cps.map((cp, i) => ({ cp, i })).reverse();
  const byIndex = new Map<number, TimelineSave>();
  for (const { cp, i } of ordered) byIndex.set(i, classify(cp, i));
  const saves: TimelineSave[] = cps.map((_cp, i) => byIndex.get(i)!);
  function classify(cp: number, i: number): TimelineSave {
    const rows = byCp.get(cp)!;
    const at = rows[0]!.sys_created_on ?? '';
    const user = rows[0]!.user ?? '';
    const prevAt = byCp.get(cps[i + 1] ?? -1)?.[0]?.sys_created_on;
    const near = (t: Row, before: number, after: number) => { const d = toMs(t.sys_created_on ?? '') - toMs(at); return d >= -before * 1000 && d <= after * 1000; };
    const mine = tx.filter((t) => !used.has(t) && (t.url ?? '').includes(sysId) && near(t, 3, 2));
    const form = mine.find((t) => isFormSubmitFor(t.url, sysId));
    const api = mine.find((t) => /\/api\//.test(t.url ?? ''));
    const jobs = tx.filter((t) => /^JOB: /.test(t.url ?? '') && near(t, 1, 2));
    const scripts = tx.find((t) => (t.url ?? '').includes('/sys.scripts.do') && t.sys_created_by === user && near(t, 3, 2));
    let via: SaveVia = 'unknown';
    let detail: string | undefined;
    if (form) used.add(form);
    if (api) used.add(api);
    const chained = !!prevAt && Math.abs(toMs(prevAt) - toMs(at)) <= 2000 && !form && !api;
    // Job no mesmo instante não basta: a regra assíncrona tem de ser desta tabela, e o job comum tem de ter rodado como
    // quem aparece na gravação (a transação "JOB: <nome>" é criada por `system` ou pelo usuário do "executar como").
    const async = jobs.find((t) => !!asyncRuleOf(t.url, asyncRules));
    const job = jobs.find((t) => !(t.url ?? '').startsWith(ASYNC_JOB) && (t.sys_created_by ?? '') === user);
    if (form) {
      const action = uiActionRef(form.url);
      const ua = uiRows.find((u) => uiActionMatches(u, action));
      via = ua && !/^sysverb_/.test(ua.action_name ?? '') ? 'ui_action' : 'form';
      detail = ua?.name || undefined;
    } else if (api && isWorkspaceAction(api.url)) {
      // Workspace: o Salvar e os botões rodam como /api/now/ui/ui_action/<id>.
      const ua = uiRows.find((u) => uiActionMatches(u, uiActionRef(api.url)));
      via = ua && !/^sysverb_/.test(ua.action_name ?? '') ? 'ui_action' : 'form';
      detail = ua && via === 'ui_action' ? `Workspace · ${ua.name}` : 'Workspace';
    } else if (api) { via = 'api'; detail = (api.url ?? '').split('?')[0]; }
    else if (chained && async) { via = 'async'; detail = (async.url ?? '').slice(12).trim(); }
    else if (chained) via = 'chained';
    else if (async) { via = 'async'; detail = (async.url ?? '').slice(12).trim(); }
    else if (job) { via = 'job'; detail = (job.url ?? '').slice(5).trim(); }
    else if (scripts) via = 'background';
    else if (!truncated && i === cps.length - 1 && rows.every((r) => !r.oldvalue)) via = 'created';
    else if (Date.now() - toMs(at) > retentionMs || i >= MAX_TX_SAVES) via = 'expired';
    else if (user === 'system') via = 'system';
    const fields: TimelineField[] = rows.map((r) => {
      const f = r.fieldname ?? '';
      return { field: f, label: colLabel[f] ?? f, oldValue: r.oldvalue ?? '', newValue: r.newvalue ?? '', oldDisplay: display(f, r.oldvalue ?? ''), newDisplay: display(f, r.newvalue ?? ''), journal: JOURNAL.has(f), ...(refTable[f] ? { ref: refTable[f] } : {}) };
    }).sort((a, b) => Number(a.journal) - Number(b.journal) || a.label.localeCompare(b.label));
    return { checkpoint: cp, at, user, via, ...(detail ? { detail } : {}), fields };
  }

  return {
    target: { table: target.table, sysId, display: rec.number || rec.name || sysId, ...(rec.short_description ? { title: rec.short_description } : {}) },
    saves,
    truncated,
    ...(fromHistory ?? {}),
    ...(fromTx ? { fromTransactions: true } : {}),
    ...(auditRes.access === 'denied' && !fromHistory ? { auditDenied: true } : {}),
    ...(fails.missing().length ? { missing: fails.missing() } : {}),
    timing: { totalMs: Date.now() - started, calls: client.calls - callsBefore },
  };

  async function hierarchy(table: string): Promise<string[]> {
    const h = await walkHierarchy(q, table, 6);
    // Hierarquia cortada (sys_db_object sem resposta ou sem leitura): os rótulos e as opções herdados das tabelas-mãe
    // podem faltar, e a linha do tempo avisa.
    if (h.gap) fails.mark('sys_db_object');
    return h.tables;
  }
}

function merge(ws: { from: string; to: string }[]): { from: string; to: string }[] {
  const s = [...ws].sort((a, b) => a.from.localeCompare(b.from));
  const out: { from: string; to: string }[] = [];
  for (const w of s) {
    const last = out[out.length - 1];
    if (last && w.from <= shift(last.to, 60)) { if (w.to > last.to) last.to = w.to; } else out.push({ ...w });
  }
  return out;
}

export interface SaveDiffRow {
  field: string;
  label: string;
  /** Valor logo depois da gravação A (o mais antigo dos dois pontos). */
  fromValue: string; fromDisplay: string;
  /** Valor logo depois da gravação B. */
  toValue: string; toDisplay: string;
  /** Quantas gravações entre A (exclusive) e B (inclusive) mexeram no campo, e por quem. */
  touches: number;
  users: string[];
  /** O campo mudou e voltou ao valor de A no meio do caminho. */
  reverted: boolean;
}
export interface SaveDiff { from: TimelineSave; to: TimelineSave; rows: SaveDiffRow[]; saves: number; journal: number }

/**
 * Compara o registro em dois pontos da linha do tempo: o estado logo depois da gravação `a`
 * e o estado logo depois da gravação `b` (a ordem dos argumentos não importa).
 * Usa só a auditoria: para cada campo mexido entre as duas, o valor de partida é o `oldValue`
 * da primeira mudança depois de A e o de chegada é o `newValue` da última até B.
 */
export function compareSaves(tl: Timeline, a: number, b: number): SaveDiff | undefined {
  const sa = tl.saves.find((s) => s.checkpoint === a);
  const sb = tl.saves.find((s) => s.checkpoint === b);
  if (!sa || !sb) return undefined;
  const [from, to] = sa.checkpoint <= sb.checkpoint ? [sa, sb] : [sb, sa];
  const between = tl.saves.filter((s) => s.checkpoint > from.checkpoint && s.checkpoint <= to.checkpoint).sort((x, y) => x.checkpoint - y.checkpoint);
  const acc = new Map<string, { first: TimelineField; last: TimelineField; touches: number; users: Set<string>; seenFrom: boolean }>();
  let journal = 0;
  for (const s of between) for (const f of s.fields) {
    if (f.journal) { journal++; continue; }
    const cur = acc.get(f.field);
    if (!cur) acc.set(f.field, { first: f, last: f, touches: 1, users: new Set([s.user]), seenFrom: false });
    else { if (f.newValue === cur.first.oldValue) cur.seenFrom = true; cur.last = f; cur.touches++; cur.users.add(s.user); }
  }
  const rows: SaveDiffRow[] = [];
  for (const [field, x] of acc) {
    const changed = x.first.oldValue !== x.last.newValue;
    if (!changed && x.touches < 2) continue;
    rows.push({ field, label: x.first.label, fromValue: x.first.oldValue, fromDisplay: x.first.oldDisplay, toValue: x.last.newValue, toDisplay: x.last.newDisplay, touches: x.touches, users: [...x.users], reverted: !changed });
  }
  rows.sort((p, q) => Number(p.reverted) - Number(q.reverted) || p.label.localeCompare(q.label));
  return { from, to, rows, saves: between.length, journal };
}
