import { findConflicts } from './conflicts';
import { detectPingPong } from './pingpong';
import { documentation, fieldLabels, languageRank, resolveDisplay } from './display';
import type { QueryRequest, QueryResult, RestClient } from './client/RestClient';
import { historyToAudit, mergeHistoryLines } from './history';
import { scoreAll, THRESHOLDS } from './scoring';
import { fieldsRead, writesOf } from './scriptEval';
import { clientScriptsHere, siCallsWithField } from './util';
import { chainField, fieldPair, normalizeValue, parseSubmit, type TxSubmit } from './txLog';
import { runSignatures, type ChangeContext, type TableMeta, type Traces } from './signatures';
import {
  DEFAULT_OPTIONS,
  RecordNotFoundError,
  RecordUnavailableError,
  recordUnanswered,
  type AccessState,
  type Change,
  type Investigation,
  type InvestigationOptions,
  type UnauditedEvent,
  type Row,
  type Target,
  type TraceItem,
  unanswered,
} from './types';
import { isSaveButton } from './signatures/uiAction';
import { formSubmitOf } from './signatures/sameTransaction';
import { decodeFlowValues, formSent, linkFields, otherRecordWrite, isBatchCall, isFormSubmitFor, isMultiUpdate, isRecordWrite, isWorkspaceAction, parseFieldValues, uiActionMatches, uiActionQuery, uiActionRef } from './util';
import { conditionFields, GLOBAL_RULES_LIMIT, inList, mergeWindows, refsField, safeValue, shift, timedQuery, toMs, windowsFilter, withGlobalRules, withTimeout } from './util';

/** Cache de metadados por tabela (hierarquia, BRs, script includes). A extensão guarda em chrome.storage.session. */
export interface MetaCache {
  get(table: string): Promise<TableMeta | undefined>;
  set(table: string, meta: TableMeta): Promise<void>;
}

export const noCache: MetaCache = { get: async () => undefined, set: async () => {} };
/** Linhas do log de transações lidas por janela de mudança. */
const TX_WINDOW_LIMIT = 200;
/** Janela cheia: linhas lidas na busca pelas transações que citam o registro, e na de cada autor (até 3 autores). */
const TX_RECORD_LIMIT = 50;
const TX_USER_LIMIT = 100;
const TX_USERS_MAX = 3;
/** Regras de negócio ativas lidas da hierarquia da tabela (as da pseudo-tabela `global` vão em consulta à parte). */
const RULES_LIMIT = 500;
/** Script includes chamados pelas regras: nomes por consulta (`nameIN...`) e linhas por consulta. */
const SI_BATCH = 50;
const SI_LIMIT = 200;
/** Linhas de auditoria lidas por registro (as mais recentes). Acima disso o resultado avisa que a auditoria veio cortada. */
const AUDIT_LIMIT = 1000;
/** Quanto antes do processamento um evento pode ter sido criado (agendado) e ainda entrar na busca. */
const EVENT_LOOKBACK_S = 86400;
/** Fontes de automação: se uma delas não respondeu, a pessoa não sai "confirmada" como autora. */
const AUTOMATION_SOURCES = ['sys_script', 'sys_script_include', 'sys_ui_action', 'sysrule_assignment', 'dl_definition_rel_set', 'sys_script_client', 'sys_ui_policy', 'sys_flow_context', 'wf_context', 'sysevent', 'sysevent_script_action', 'sysauto_script'];
/**
 * Quanto antes da mudança a abertura da lista pela pessoa ainda conta como pista de edição na célula. Cada minuto a mais
 * é mais syslog_transaction lido (a tabela que mais cresce numa instância); quem edita pela lista costuma abrir,
 * filtrar e editar em poucos minutos.
 */
const LIST_LOOKBACK_S = 600;

/**
 * Pipeline de uma investigação, em três rodadas de chamadas paralelas:
 *  1. registro + auditoria, e metadados da tabela (do cache ou da instância);
 *  2. rastros por mudança, com janelas próximas fundidas numa consulta só;
 *  3. artefatos citados pelos rastros (jobs por nome, script actions por evento, UI actions por sys_id).
 * As assinaturas recebem tudo carregado e não fazem chamada própria.
 */
export async function investigate(
  client: RestClient,
  target: Target,
  options: Partial<InvestigationOptions> = {},
  cache: MetaCache = noCache,
): Promise<Investigation> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  // Tabela, campo e registro entram nas consultas: fora do padrão, nada sai (a extensão já confere; aqui é a segunda trava).
  const badTarget = !/^[a-z0-9_]+$/.test(target.table) || !/^[a-z0-9_]+$/.test(target.field)
    || (target.sysId ? !/^[0-9a-f]{32}$/.test(target.sysId) : !/^[A-Za-z0-9_.-]+$/.test(target.number ?? ''));
  if (badTarget) throw new RecordNotFoundError(target);
  const started = Date.now();
  const callsBefore = client.calls;
  const access: Record<string, AccessState> = {};

  const q = async (table: string, query: string, fields: string[], limit = 100, tag = table): Promise<Row[]> => (await qr(table, query, fields, limit, tag)).rows;
  /** A mesma consulta rastreada de `q`, para quem precisa saber também se a fonte respondeu. */
  const qr = async (table: string, query: string, fields: string[], limit = 100, tag = table): Promise<QueryResult> => {
    const req: QueryRequest = { table, query, fields, limit };
    const r = await timedQuery(client, req, opts.sourceTimeoutMs);
    const prev = access[tag];
    if (!prev || prev === 'empty' || prev === 'unknown' || (prev === 'timeout' && r.access !== 'timeout')) access[tag] = r.access;
    // Sessão expirada (401) numa consulta à fonte fica como o estado dela, mesmo que outra consulta tenha respondido antes.
    if (r.access === 'expired' && prev !== 'denied' && prev !== 'no_filter') access[tag] = 'expired';
    // Falha por consulta: a janela que respondeu não apaga a que não respondeu (no PDI, syslog_transaction de uma janela
    // estourou, a outra respondeu, e a fonte saía "ok" com a prova rebaixada). A mesma consulta repetida com sucesso sai.
    const key = `${table}|${query}|${fields.join(',')}|${limit}`;
    if (unanswered(r.access)) failed.set(key, tag); else failed.delete(key);
    return r;
  };
  const failed = new Map<string, string>();
  /** Alguma leitura dos metadados da tabela ficou sem resposta nesta investigação: eles não vão para o cache. */
  let metaVolatile = false;

  // Consultas opcionais (rótulos, tabelas que podem não existir): recusa não entra no relatório de acesso. Mas fonte de
  // automação que não respondeu (prazo, 5xx) entra: no PDI, data lookups em 500 passavam calados.
  const quiet = async (table: string, query: string, fields: string[], limit = 100): Promise<Row[]> => {
    const r = await timedQuery(client, { table, query, fields, limit }, opts.sourceTimeoutMs);
    if (AUTOMATION_SOURCES.includes(table) && unanswered(r.access)) failed.set(`${table}|${query}|${fields.join(',')}|${limit}`, table);
    return r.rows;
  };

  /**
   * Linhas de staging que gravaram neste registro perto dos instantes dados. As tabelas de staging vêm dos transform maps
   * que gravam nesta tabela (sys_transform_map, tabela pequena), e em cada uma só o minuto em volta de cada mudança.
   * Não usa o cabeçalho sys_import_set: a API de importação reaproveita o mesmo import set o dia inteiro.
   */
  const importRowsNear = async (tables: string[], instants: string[]): Promise<Row[]> => {
    const maps = await quiet('sys_transform_map', `target_tableIN${tables.join(',')}`, ['sys_id', 'source_table'], 50);
    const sources = unique(maps.map((m) => m.source_table ?? '').filter((t) => /^[a-z0-9_]+$/.test(t))).slice(0, 10);
    const near = windowsFilter('sys_updated_on', instants, 60, 60, `sys_target_sys_id=${sysId}`);
    if (!near) return [];
    const rows = await Promise.all(sources.map(async (table) => (await quiet(table,
      `${near}^ORDERBYDESCsys_updated_on`,
      ['sys_id', 'sys_import_set', 'sys_import_set.number', 'sys_transform_map', 'sys_transform_map.name', 'sys_import_state', 'sys_updated_on', 'sys_updated_by'], 30))
      .map((r): Row => ({ ...r, sys_class_name: table }))));
    return rows.flat().sort((a, b) => toMs(b.sys_updated_on ?? '') - toMs(a.sys_updated_on ?? ''));
  };

  // ---------- rodada 1: registro, auditoria e metadados ----------
  const recQuery = target.sysId ? `sys_id=${target.sysId}` : `number=${target.number ?? ''}`;
  const recReq: QueryRequest = { table: target.table, query: recQuery, fields: unique(['sys_id', 'number', 'name', 'short_description', 'sys_mod_count', 'sys_created_on', 'sys_updated_on', 'sys_updated_by', target.field]), limit: 1 };
  const recTimeout = { rows: [] as Row[], status: 0, access: 'timeout' as AccessState };
  const [recFirst, metaOrNull] = await Promise.all([
    timedQuery(client, recReq, opts.sourceTimeoutMs),
    loadMeta(target.table, target.field),
  ]);
  // Sem resposta útil (prazo estourado ou erro 5xx): tenta de novo uma vez, com mais folga, como nas regras de negócio.
  const recRes = !recFirst.rows[0] && recordUnanswered(recFirst.access)
    ? await timedQuery(client, recReq, opts.sourceTimeoutMs * 3)
    : recFirst;
  access.record = recRes.access;
  const rec = recRes.rows[0];
  if (!rec) {
    // Vazio por falta de resposta não é "não encontrado": o registro pode existir.
    if (recordUnanswered(recRes.access)) throw new RecordUnavailableError(target, recRes.access === 'timeout' ? 'timeout' : 'error', recRes.status);
    // 401 depois de renovar o token é sessão expirada: o registro pode existir; quem lê a mensagem pede para entrar de novo.
    if (recRes.status === 401) throw new RecordUnavailableError(target, 'error', 401);
    throw new RecordNotFoundError(target);
  }
  const sysId = rec.sys_id ?? '';
  const meta = metaOrNull;

  // Rótulo do campo junto com a auditoria: não acrescenta rodada.
  const [auditRows, dict, docs] = await Promise.all([
    q(
      'sys_audit',
      // As mais recentes primeiro: num registro com mais linhas de auditoria que o limite, as que ficam de fora são as
      // mais antigas (antes vinham as mais antigas e as "últimas mudanças" mostradas eram velhas).
      `tablename=${target.table}^documentkey=${sysId}^ORDERBYDESCsys_created_on^ORDERBYDESCrecord_checkpoint`,
      ['sys_id', 'fieldname', 'oldvalue', 'newvalue', 'user', 'sys_created_on', 'record_checkpoint'],
      AUDIT_LIMIT,
    ),
    quiet('sys_dictionary', `element=${target.field}^nameIN${meta.tables.join(',')}`, ['name', 'internal_type', 'reference', 'column_label', 'element'], 30),
    documentation(quiet, meta.tables, [target.field], opts.language),
  ]);
  // Quem não é admin quase nunca lê sys_audit, mas vê o histórico no formulário: usa esse histórico.
  // De volta à ordem de sempre (da mais antiga para a mais nova), qualquer que seja a ordem em que a instância devolveu.
  const auditTruncated = auditRows.length >= AUDIT_LIMIT;
  let audit = [...auditRows].sort((a, b) => (toMs(a.sys_created_on ?? '') || 0) - (toMs(b.sys_created_on ?? '') || 0) || Number(a.record_checkpoint ?? 0) - Number(b.record_checkpoint ?? 0));
  let auditFrom: 'audit' | 'history' = 'audit';
  let historyFields: string[] | undefined;
  let historyUnavailable = false;
  let historyLinesUsed = false;
  // Linhas do campo no histórico guardado. Filtro pelo sys_id do registro no set (`set.id`): na Zurich foi o único
  // consistente; `set.document_key` era ignorado e vinham linhas de outros registros. Se a instância ignorar o filtro,
  // descarta tudo: linha de outro set, de mais de um set (o itil não lê sys_history_set e `set.id` volta omitido, mas a
  // coluna `set` vem), ou com horário fora da vida do registro.
  const historyLines = async (id: string, from: string, to: string, modCount?: string): Promise<Row[]> => {
    const rows = await quiet('sys_history_line', `set.id=${id}^field=${target.field}^ORDERBYupdate_time`,
      ['field', 'label', 'type', 'old', 'new', 'old_value', 'new_value', 'user', 'user_id', 'update_time', 'update', 'set', 'set.id'], 200);
    const sets = new Set(rows.map((r) => r.set ?? ''));
    const inLife = (t: string) => !Number.isNaN(toMs(t)) && (!from || toMs(t) >= toMs(from) - 2000) && (!to || toMs(t) <= toMs(to) + 2000);
    // Gravação de número maior que as do registro também é de outro (no controle da Zurich, um incidente nunca alterado
    // recebeu uma linha de outro set pelo filtro ignorado).
    const beyond = (u?: string) => !!modCount && /^\d+$/.test(modCount) && Number(u ?? 0) > Number(modCount);
    const foreign = rows.some((r) => (r['set.id'] && r['set.id'] !== id) || !inLife(r.update_time ?? '') || beyond(r.update));
    return foreign || sets.size > 1 ? [] : rows;
  };
  // Reconstrução a partir das gravações de formulário guardadas: cada submit vira uma linha de auditoria, e a cadeia
  // precisa bater com o valor atual do registro; senão nada entra. Valor cortado pela instância fica marcado.
  // Envios de formulário do registro (a busca no log de transações), feita uma vez só por investigação.
  let submitsMemo: Promise<{ parsed: { s: TxSubmit; user: string }[]; windowLimited: boolean; forms: { ms: number; user: string; url: string }[] }> | undefined;
  const loadSubmits = (id: string, r: Row) => (submitsMemo ??= (async () => {
    const from = r.sys_created_on ?? '';
    const to = shift(r.sys_updated_on ?? '', 60);
    const fields = ['url', 'type', 'sys_created_on', 'start_process_at', 'sys_created_by'];
    // 1ª tentativa: filtro pela URL (o sys_id do registro). Se o cliente barrar esse filtro (no_filter: a coluna
    // não aceita filtro para o usuário), vai para a janela de datas, que a instância aceita, e confere o sys_id no código.
    const first = await timedQuery(client, { table: 'syslog_transaction', query: `urlLIKE${id}^type=form^sys_created_on>=${from}^sys_created_on<=${to}^ORDERBYsys_created_on`, fields, limit: 200 }, opts.sourceTimeoutMs);
    let logRows = first.rows;
    let access2 = first.access;
    let windowLimited = false;
    if (first.access === 'no_filter') {
      const byWindow = await timedQuery(client, { table: 'syslog_transaction', query: `sys_created_on>=${from}^sys_created_on<=${to}^ORDERBYsys_created_on`, fields, limit: 1000 }, opts.sourceTimeoutMs);
      access2 = byWindow.access;
      logRows = byWindow.rows.filter((x) => x.type === 'form' && (x.url ?? '').includes(id));
      windowLimited = byWindow.rows.length >= 1000;
    }
    access.syslog_transaction = access2;
    const parsed = logRows.flatMap((x) => {
      const s = parseSubmit(x.url ?? '', target.table, toMs(x.start_process_at || x.sys_created_on || ''));
      return s ? [{ s, user: x.sys_created_by ?? '' }] : [];
    });
    // Todos os envios de formulário do registro, com ou sem mudança: a linha do tempo mostra o valor original e o enviado.
    const forms = logRows.map((x) => ({ ms: toMs(x.start_process_at || x.sys_created_on || ''), user: x.sys_created_by ?? '', url: x.url ?? '' }));
    return { parsed, windowLimited, forms };
  })());
  const txChanges = async (id: string, r: Row): Promise<{ rows: Row[]; gap?: string }> => {
    const from = r.sys_created_on ?? '';
    const to = shift(r.sys_updated_on ?? '', 60);
    if (!from || !to || !(target.field in r)) return { rows: [] };
    const { parsed, windowLimited } = await loadSubmits(id, r);
    if (!parsed.length) return { rows: [] };
    const chain = chainField(parsed.map((p) => p.s), target.field, r[target.field] ?? '');
    if (!chain.matchesCurrent || !chain.changes.length) return { rows: [] };
    const rows: Row[] = chain.changes.map((c, i) => {
      const src = parsed.find((p) => p.s.startMs === c.at);
      return {
        sys_id: `tx${i}`,
        fieldname: target.field,
        oldvalue: c.oldValue ?? '',
        newvalue: c.newValue ?? '',
        user: src?.user ?? '',
        sys_created_on: new Date(c.at).toISOString().slice(0, 19).replace('T', ' '),
        // Envio de formulário de registro que já existe nunca é criação: o checkpoint fica ≥ 2, senão a tela mostrava
        // "Criado como Sim" para uma mudança de (vazio) para Sim. sys_modCount é o do formulário aberto; o envio soma 1.
        record_checkpoint: src?.s.insert ? '1' : String(Math.max(2, (src?.s.sysModCount ?? 0) + 1)),
      };
    });
    const gap = [
      ...chain.gaps,
      ...(chain.changes.some((c) => c.truncated) ? ['valor longo cortado: aparece só o começo'] : []),
      ...(windowLimited ? ['janela com muitas gravações: parte pode ter ficado de fora'] : []),
    ];
    return { rows, ...(gap.length ? { gap: gap.join('; ') } : {}) };
  };
  // Mudanças que nenhum formulário enviou (fluxo, regra, script): saem da sequência dos valores observados no log de
  // transações. Cada formulário mostra o valor ao abrir e, se o campo mudou, o valor enviado; no fim vem o valor atual.
  // Cada formulário abre depois do envio anterior, então uma mudança entre duas observações aconteceu nesse intervalo.
  // Viram linhas como as da auditoria, para seguirem o caminho normal (abas, prova, rastro, nomes de referência):
  // - tx f*: mudança enviada pelo formulário, quando a cadeia do formulário não fechou com o valor atual (senão ela já
  //   aparece pelo txChanges);
  // - txv*: mudança deduzida, sem autor. Horário: o do único fluxo do registro no intervalo, ou o fim do intervalo.
  const inferredKeys = new Set<string>();
  // Valor cortado pela instância (~1000 caracteres, com ou sem "...") é o mesmo valor que o completo.
  const sameValue = (a: string, b: string) => {
    if (normalizeValue(a) === normalizeValue(b)) return true;
    const [s, l] = a.length <= b.length ? [a, b] : [b, a];
    if (s.endsWith('...') && l.startsWith(s.slice(0, -3))) return true;
    return s.length >= 900 && l.startsWith(s);
  };
  const valueRows = async (id: string, r: Row, includeForm: boolean): Promise<Row[]> => {
    if (!(target.field in r) || !r.sys_updated_on) return [];
    const { forms } = await loadSubmits(id, r);
    type Obs = { ms: number; raw: string; kind: 'open' | 'sent' | 'now'; user: string; mc?: number };
    const obs: Obs[] = [];
    for (const f of [...forms].sort((a, b) => a.ms - b.ms)) {
      const p = fieldPair(f.url, target.table, target.field);
      const m = /(?:^|[?&])sys_modCount=(\d+)/.exec(f.url)?.[1];
      const mc = m !== undefined ? Number(m) : undefined;
      if (p.orig !== undefined) obs.push({ ms: f.ms - 1, raw: p.orig, kind: 'open', user: f.user, ...(mc !== undefined ? { mc } : {}) });
      if (p.sent !== undefined && p.orig !== undefined && !sameValue(p.sent, p.orig)) obs.push({ ms: f.ms, raw: p.sent, kind: 'sent', user: f.user, ...(mc !== undefined ? { mc: mc + 1 } : {}) });
    }
    if (!obs.length) return [];
    const mcNow = Number(r.sys_mod_count ?? '');
    const seq: Obs[] = [...obs, { ms: toMs(r.sys_updated_on), raw: r[target.field] ?? '', kind: 'now', user: '', ...(Number.isNaN(mcNow) ? {} : { mc: mcNow }) }];
    const flows = await quiet('sys_flow_context', `source_record=${id}^sys_created_on>=${shift(r.sys_created_on ?? r.sys_updated_on, -5)}^sys_created_on<=${shift(r.sys_updated_on, 60)}^ORDERBYsys_created_on`, ['sys_created_on'], 200);
    const sec = (ms: number) => Math.floor(ms / 1000) * 1000;
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const out: Row[] = [];
    for (let k = 1; k < seq.length; k++) {
      const a = seq[k - 1]!;
      const b = seq[k]!;
      if (sameValue(a.raw, b.raw)) continue;
      if (b.kind === 'sent') {
        // O formulário enviou o valor novo: mudança com autor.
        if (includeForm) out.push({ sys_id: `txf${k}`, fieldname: target.field, oldvalue: a.raw, newvalue: b.raw, user: b.user, sys_created_on: iso(b.ms), record_checkpoint: String(Math.max(2, b.mc ?? 0)) });
        continue;
      }
      // Depois de um envio, o valor do servidor é o enviado: a mudança veio depois dele. Depois de uma abertura, a mudança
      // pode ter vindo a qualquer momento depois da observação anterior (o formulário abriu depois dela).
      const lower = a.kind === 'sent' ? a.ms : k >= 2 ? seq[k - 2]!.ms : toMs(r.sys_created_on ?? '');
      if (Number.isNaN(lower) || Number.isNaN(b.ms)) continue;
      const upper = b.kind === 'now' ? b.ms + 999 : sec(b.ms) - 1;
      const inWin = flows.map((f) => toMs(f.sys_created_on ?? '')).filter((m) => m >= sec(lower) && m <= upper);
      const atMs = inWin.length === 1 ? inWin[0]! : b.kind === 'now' ? b.ms : b.ms - 1000;
      const cp = Math.max(2, b.mc ?? 0);
      out.push({ sys_id: `txv${k}`, fieldname: target.field, oldvalue: a.raw, newvalue: b.raw, user: '', sys_created_on: iso(atMs), record_checkpoint: String(cp) });
      inferredKeys.add(`${cp}|${b.raw}`);
    }
    return out;
  };
  // Auditoria que não respondeu (prazo ou 500; não negada): o histórico entra no lugar, mas não mostra tudo o que as regras gravaram.
  // Na matriz de falhas (27/10/2026), com o ui/meta de sys_audit em 500, a BR assíncrona sumia e a pessoa saía confirmada.
  const auditTimedOut = unanswered(access.sys_audit);
  // Auditoria que não respondeu (no PDI, o 500 ao acaso na conferência do ui/meta) também tenta o histórico: é a
  // mesma informação, e sem ele a tela ficava só com "auditoria lenta" (bloco C, 24/10/2026: 6 de 300 para itil).
  if ((access.sys_audit === 'denied' || auditTimedOut) && client.history) {
    // No PDI (21/10/2026) o histórico às vezes não volta (1 em ~300 investigações por perfil): uma segunda tentativa, e
    // se ainda falhar, a lacuna aparece em vez de "nenhuma mudança".
    const ask = () => client.history!(target.table, sysId).catch(() => null);
    let h = (await ask()) ?? (await ask());
    if (!h) historyUnavailable = true;
    if (h) {
      // Campo fora do Activity Stream: tenta o histórico guardado do registro (sys_history_line), só leitura.
      if (!h.fields.includes(target.field)) {
        const lines = await historyLines(sysId, rec.sys_created_on ?? '', rec.sys_updated_on ?? '', rec.sys_mod_count);
        if (lines.length) {
          const merged = mergeHistoryLines(h, target.field, lines);
          const withLines = await historyToAudit(merged, meta.tables, quiet, rec.sys_created_on);
          // A última mudança das linhas tem de deixar o valor que o registro tem hoje; senão as linhas não são deste
          // registro e ficam de fora. Vale o valor interno ou o exibido da linha de maior `update` (e o convertido):
          // caixa de seleção vem "1"/"true", referência vem pelo nome (na 147c, 16 mudanças certas eram descartadas).
          // Referência cujo nome não virou sys_id não dá para comparar: fica (as outras conferências já passaram).
          const top = lines.filter((l) => l.update !== '0').sort((a, b) => Number(a.update ?? 0) - Number(b.update ?? 0) || (a.update_time ?? '').localeCompare(b.update_time ?? '')).at(-1);
          const lastAt = withLines.filter((a) => a.fieldname === target.field).map((a) => a.sys_created_on ?? '').sort().at(-1);
          const norm = (v?: string) => { const x = (v ?? '').replace(/\r\n/g, '\n').trim(); return x === '1' ? 'true' : x === '0' ? 'false' : x; };
          const seen = [top?.new_value, top?.new, ...withLines.filter((a) => a.fieldname === target.field && a.sys_created_on === lastAt).map((a) => a.newvalue)].map(norm);
          const cur = norm(rec[target.field]);
          const isId = (v: string) => /^[0-9a-f]{32}$/.test(v);
          const fits = !(target.field in rec) || seen.includes(cur) || (isId(cur) && !seen.some(isId));
          if (fits) { h = merged; historyLinesUsed = true; }
        }
      }
      audit = await historyToAudit(h, meta.tables, quiet, rec.sys_created_on);
      auditFrom = 'history';
      historyFields = h.fields;
    }
  }
  // Sem auditoria e sem o campo no histórico do formulário: reconstrói pelos submits de formulário que a instância
  // guardou (syslog_transaction, janela do próprio registro). Só entra o que bate com o valor atual do registro.
  let transactionChain = false;
  const txGaps: string[] = [];
  const noFieldHistory = auditFrom === 'audit' || !historyFields?.includes(target.field);
  if ((access.sys_audit === 'denied' || auditTimedOut) && !historyLinesUsed && noFieldHistory) {
    const rebuilt = await txChanges(sysId, rec);
    if (rebuilt.rows.length) {
      audit = [...audit.filter((a) => a.fieldname !== target.field), ...rebuilt.rows];
      transactionChain = true;
      if (rebuilt.gap) txGaps.push(rebuilt.gap);
    }
    const inferred = await valueRows(sysId, rec, !rebuilt.rows.length);
    if (inferred.length) {
      audit = [...audit, ...inferred];
      transactionChain = true;
    }
  }
  const checkpoints: Record<string, Row[]> = {};
  for (const a of audit) (checkpoints[a.record_checkpoint ?? '0'] ??= []).push(a);
  // Mudanças deduzidas (txv*) não explicam uma gravação específica: não contam para a gravação sem auditoria.
  const maxCheckpoint = Math.max(0, ...Object.entries(checkpoints).filter(([, rows]) => rows.some((a) => !(a.sys_id ?? '').startsWith('txv'))).map(([k]) => Number(k)));
  // Um update() numa BR after regrava na auditoria as mudanças que ainda estão em "previous": a mesma
  // mudança aparece de novo no checkpoint seguinte, segundos depois. Essa cópia não é uma mudança nova.
  // Duas gravações do mesmo campo no mesmo segundo (a pessoa grava 2→4 e uma regra devolve 4→2): o horário empata e
  // quem desempata é o checkpoint. Sem isso a ordem vinha ao acaso e a mudança da regra podia aparecer como a da pessoa.
  const ownAudit = audit.filter((a) => a.fieldname === target.field)
    .sort((a, b) => toMs(a.sys_created_on ?? '') - toMs(b.sys_created_on ?? '') || Number(a.record_checkpoint ?? 0) - Number(b.record_checkpoint ?? 0));
  // A cópia vem logo depois da original, sem outra mudança do campo no meio. Vai e volta rápido (uma integração
  // gravando 1→2, 2→1, 1→2 em menos de 2 s) não é cópia: antes a terceira gravação era descartada como repetição da
  // primeira, e de 60 gravações seguidas sobravam 2, com a segunda aparecendo como a mais recente.
  const allFieldChanges = ownAudit.filter((a, i) => {
    for (let j = i - 1; j >= 0; j--) {
      const p = ownAudit[j]!;
      if (p.oldvalue !== a.oldvalue || p.newvalue !== a.newvalue) return true;
      if (Number(p.record_checkpoint) < Number(a.record_checkpoint) && Math.abs(toMs(a.sys_created_on ?? '') - toMs(p.sys_created_on ?? '')) <= 2000) return false;
    }
    return true;
  });
  // Só as mais recentes são analisadas (cada uma custa consultas); as mais antigas ficam contadas para o painel avisar.
  const fieldChanges = allFieldChanges.slice(-opts.maxChanges).reverse();
  const olderChanges = allFieldChanges.length - fieldChanges.length;

  // Regras desativadas depois da mudança: quem investiga costuma desligar a regra suspeita antes de perguntar quem
  // mudou o campo, e a busca só de regras ativas a escondia. Entram as inativas alteradas depois da mudança mais antiga.
  const firstChange = fieldChanges.at(-1)?.sys_created_on;
  const inactiveP = firstChange
    ? quiet('sys_script', `collectionIN${[...meta.tables, 'global'].join(',')}^active=false^sys_updated_on>=${firstChange}`, ['sys_id', 'name', 'when', 'order', 'collection', 'script', 'template', 'condition', 'filter_condition', 'action_insert', 'action_update', 'sys_updated_on'], 20)
      .then((rows) => rows.filter((b) => refsField(b.script, target.field) || refsField(b.template, target.field)))
    : Promise.resolve([] as Row[]);
  // O mesmo para client scripts e UI policies (no PDI, um client script [PT] preencheu a descrição e foi desligado em
  // seguida: a mudança saía como da pessoa). Consultas à parte: uma recusa aqui não derruba a lista das ativas.
  const offSince = firstChange ? `^active=false^sys_updated_on>=${firstChange}` : '';
  const inactiveClientP = firstChange
    ? quiet('sys_script_client', `tableIN${meta.tables.join(',')}${offSince}^scriptLIKE${target.field}`, ['sys_id', 'name', 'type', 'field', 'table', 'script', 'ui_type', 'active', 'sys_updated_on', 'applies_extended'], 20).then((r) => clientScriptsHere(r, target.table))
    : Promise.resolve([] as Row[]);
  const inactivePolicyP = firstChange
    ? quiet('sys_ui_policy', `tableIN${meta.tables.join(',')}${offSince}^run_scripts=true^script_trueLIKE${target.field}^ORscript_falseLIKE${target.field}`, ['sys_id', 'short_description', 'table', 'conditions', 'script_true', 'script_false', 'ui_type', 'reverse_if_false', 'active', 'sys_updated_on'], 20)
    : Promise.resolve([] as Row[]);

  // ---------- rodada 2: rastros por mudança (janelas fundidas) ----------
  const windows = fieldChanges.map((c) => ({ from: shift(c.sys_created_on ?? '', -opts.windowBefore), to: shift(c.sys_created_on ?? '', opts.windowAfter) }));
  const merged = mergeWindows(windows);
  const values = unique(fieldChanges.flatMap((c) => [c.oldvalue ?? '', c.newvalue ?? '']).filter(Boolean));
  const refTable = dict.find((d) => d.internal_type === 'reference' && d.reference)?.reference;
  // Rótulo do campo como aparece no formulário (business_service → Service): a tabela mais específica ganha.
  const fieldLabel = fieldLabels(docs, dict, meta.tables, opts.language)[target.field];
  /** Alguma mudança sem gravação da própria pessoa, fora de rotina, na janela: aí vale procurar rotinas e importações. */
  // A transação só explica a mudança se vier antes da gravação seguinte do registro: no PDI (F13-IMP3), a importação
  // gravou às 20:00:40 e um PATCH do mesmo admin às 20:00:45 caía na janela e escondia a importação.
  const writeTimes = unique(audit.map((a) => a.sys_created_on ?? '')).map(toMs).filter((t) => !Number.isNaN(t)).sort((a, b) => a - b);
  const beforeNextWrite = (t: Row, c: Row) => toMs(t.sys_created_on ?? '') < (writeTimes.find((w) => w > toMs(c.sys_created_on ?? '')) ?? Infinity);
  const unexplained = (tx: Row[]) => fieldChanges.some((c) => !tx.some((t) => t.sys_created_by === c.user && !/^JOB: /.test(t.url ?? '') && isRecordWrite(t.url, sysId) && inWindow(t, c, opts) && beforeNextWrite(t, c)));
  const changeUsers = unique(fieldChanges.map((c) => c.user ?? '').filter(Boolean));
  // Janela que devolve o limite cheio veio cortada: em instância movimentada a transação da mudança pode estar além dele.
  // Só nessas janelas, duas buscas dirigidas trazem o que interessa e pode ter ficado de fora: as transações que citam
  // este registro e as de quem aparece como autor das mudanças da janela (até 3 pessoas). A janela só continua "cortada"
  // (com o aviso na resposta) se alguma dessas buscas também vier cheia ou não responder. Filtro pela URL barrado ou
  // negado para o usuário não vira lacuna nova: a fonte já respondeu pela janela, e o aviso antigo continua valendo.
  const cutWindows: { from: string; to: string }[] = [];
  const txFields = ['sys_id', 'sys_created_on', 'type', 'url', 'sys_created_by'];
  const txP = Promise.all(merged.map((w) => q('syslog_transaction', `sys_created_on>=${w.from}^sys_created_on<=${w.to}^ORDERBYsys_created_on`, txFields, TX_WINDOW_LIMIT)))
    .then(async (r) => {
      const more = await Promise.all(r.map(async (rows, i): Promise<Row[]> => {
        if (rows.length < TX_WINDOW_LIMIT) return [];
        const w = merged[i]!;
        const range = `sys_created_on>=${w.from}^sys_created_on<=${w.to}^ORDERBYsys_created_on`;
        const users = unique(fieldChanges.filter((c) => between(c.sys_created_on, w.from, w.to)).map((c) => c.user ?? '').filter(Boolean));
        const asked = users.filter(safeValue).slice(0, TX_USERS_MAX);
        const [byRecord, ...byUser] = await Promise.all([
          qr('syslog_transaction', `urlLIKE${sysId}^${range}`, txFields, TX_RECORD_LIMIT),
          ...asked.map((u) => qr('syslog_transaction', `sys_created_by=${u}^${range}`, txFields, TX_USER_LIMIT)),
        ]);
        const whole = (a: QueryResult, limit: number) => (a.access === 'ok' || a.access === 'empty') && a.rows.length < limit;
        if (!whole(byRecord!, TX_RECORD_LIMIT) || asked.length < users.length || byUser.some((a) => !whole(a, TX_USER_LIMIT))) cutWindows.push(w);
        return [...byRecord!.rows, ...byUser.flatMap((a) => a.rows)];
      }));
      // A mesma transação pode vir pela janela e pelas buscas dirigidas: entra uma vez, na ordem do horário.
      const seen = new Set<string>();
      const all = [...r.flat(), ...more.flat()].filter((t) => { const k = t.sys_id ?? ''; if (!k) return true; if (seen.has(k)) return false; seen.add(k); return true; });
      return more.some((m) => m.length) ? all.sort((a, b) => (a.sys_created_on ?? '').localeCompare(b.sys_created_on ?? '')) : all;
    });
  const [txAll, evAll, flowsAll, wfAll, labelRows, importRows, userRows, recordedAll] = await Promise.all([
    txP,
    // Um dia de folga em sys_created_on (eventos agendados): numa instância grande, cada dia de sysevent são milhões de
    // linhas, e a consulta abandonada aqui continua no servidor, prendendo a sessão de quem usa o Trail.
    Promise.all(merged.map((w) => q('sysevent', `instance=${sysId}^sys_created_on>=${shift(w.from, -EVENT_LOOKBACK_S)}^sys_created_on<=${shift(w.to, 1)}^processed>=${shift(w.from, -1)}^processed<=${shift(w.to, 1)}`, ['sys_id', 'name', 'processed', 'sys_created_on'], 50))).then((r) => r.flat()),
    fieldChanges.length ? q('sys_flow_context', `source_record=${sysId}`, ['sys_id', 'name', 'state', 'flow', 'sys_created_on', 'sys_updated_on'], 50) : Promise.resolve([]),
    fieldChanges.length ? q('wf_context', `id=${sysId}`, ['sys_id', 'workflow_version.name', 'state', 'started', 'ended'], 50) : Promise.resolve([]),
    !values.length ? Promise.resolve([])
      // Texto da referência: a coluna de exibição da tabela (dicionário, display=true), e depois name/number/user_name.
      // Tabela customizada costuma exibir outra coluna (no DEV do dono, o Status saía como sys_id, 05/11/2026).
      : refTable ? (values.some((v) => /^[0-9a-f]{32}$/.test(v))
        ? quiet('sys_dictionary', `name=${refTable}^display=true`, ['element'], 1).then((d) => {
          const df = /^[a-z0-9_]+$/.test(d[0]?.element ?? '') ? d[0]!.element! : '';
          return quiet(refTable, `sys_idIN${values.filter((v) => /^[0-9a-f]{32}$/.test(v)).join(',')}`, unique(['sys_id', 'name', 'number', 'user_name', ...(df ? [df] : [])]), 50)
            .then((rows) => rows.map((r) => ({ value: r.sys_id ?? '', label: (df && r[df]) || r.name || r.number || r.user_name || '' })));
        })
        : Promise.resolve([] as { value: string; label: string }[]))
      : quiet('sys_choice', `nameIN${meta.tables.join(',')}^element=${target.field}^inactive=false`, ['name', 'value', 'label', 'language'], 300)
        // A tabela mais específica ganha (incident.state 2 = In Progress; task.state 2 = Work in Progress); depois o
        // idioma do usuário e, na falta dele, o inglês.
        .then((rows) => { const lang = languageRank(opts.language); return rows.sort((a, b) => (meta.tables.indexOf(a.name ?? '') - meta.tables.indexOf(b.name ?? '')) || (lang(a.language) - lang(b.language))); }),
    // Importação: linhas de import set que gravaram neste registro. Nunca pela tabela base sys_import_set_row: ela junta
    // todas as tabelas de staging da instância (milhões de linhas em produção) e sys_target_sys_id não tem índice.
    // Só quando alguma mudança não tem gravação de pessoa que a explique (como as rotinas, abaixo): as tabelas de
    // staging costumam ser enormes e sem índice nos campos do filtro.
    fieldChanges.length ? txP.then((tx) => (unexplained(tx) ? importRowsNear(meta.tables, fieldChanges.map((c) => c.sys_created_on ?? '')) : [])) : Promise.resolve([]),
    // Quem gravou: usuário só de API ou de integração interna é uma integração, não uma pessoa.
    inList(changeUsers) ? quiet('sys_user', `user_nameIN${inList(changeUsers)}`, ['sys_id', 'user_name', 'name', 'web_service_access_only', 'internal_integration_user'], 20) : Promise.resolve([]),
    meta.recorder && fieldChanges.length ? quiet(meta.recorder, `u_registro=${sysId}^sys_created_on>=${shift(fieldChanges[fieldChanges.length - 1]?.sys_created_on ?? '', -5)}^ORDERBYsys_created_on`, ['sys_created_on', 'u_campos', 'u_servidor', 'u_usuario', 'u_transacao', 'u_origem'], 200) : Promise.resolve([] as Row[]),
  ]);
  const labels: Record<string, string> = {};
  for (const r of labelRows) if (r.value && r.label && !(r.value in labels)) labels[r.value] = r.label;
  // Texto que o próprio formulário exibia (sys_display no log de transações): vale para valor que a tabela não deixou ler.
  if (transactionChain && submitsMemo) {
    const { forms } = await submitsMemo;
    for (const f of forms) {
      const p = fieldPair(f.url, target.table, target.field);
      if (p.orig && p.origShown && p.origShown !== p.orig && !(p.orig in labels)) labels[p.orig] = p.origShown;
      if (p.sent && p.sentShown && p.sentShown !== p.sent && !(p.sent in labels)) labels[p.sent] = p.sentShown;
    }
  }

  // ---------- rodada 3: artefatos citados pelos rastros ----------
  const jobNames = unique(txAll.filter((t) => /^JOB: /.test(t.url ?? '') && !/^JOB: ASYNC: /.test(t.url ?? '')).map((t) => (t.url ?? '').slice(5).trim()));
  const eventNames = unique(evAll.map((e) => e.name ?? '').filter(Boolean));
  const uiActionIds = unique(txAll.filter((t) => (t.url ?? '').includes(sysId)).map((t) => uiActionRef(t.url) ?? '').filter(Boolean));
  // Só transações DESTE registro contam: o mesmo usuário mexendo em outras telas na hora não explica a mudança.
  const needsJobScan = unexplained(txAll);

  const isAssignmentField = target.field === 'assignment_group' || target.field === 'assigned_to';
  const flowIds = unique(flowsAll.map((f) => f.flow ?? '').filter(Boolean));
  const mapIds = unique(importRows.map((r) => r.sys_transform_map ?? '').filter(Boolean));
  const listWindows = inList(changeUsers) ? windowsFilter('sys_created_on', fieldChanges.map((c) => c.sys_created_on ?? ''), LIST_LOOKBACK_S, 5, `type=list^sys_created_byIN${inList(changeUsers)}`) : '';
  const [jobsByName, scriptActions, uiActions, jobsByScript, assignmentRules, lookupSets, clientRows, uiActionSuspects, flowActionRows, transformEntries, transformScripts, policyRows, listViews] = await Promise.all([
    inList(jobNames) ? q('sysauto_script', `nameIN${inList(jobNames)}`, ['sys_id', 'name', 'script'], 50) : Promise.resolve([]),
    inList(eventNames) ? q('sysevent_script_action', `active=true^event_nameIN${inList(eventNames)}`, ['sys_id', 'name', 'event_name', 'script'], 50) : Promise.resolve([]),
    uiActionQuery(uiActionIds, meta.tables) ? q('sys_ui_action', uiActionQuery(uiActionIds, meta.tables), ['sys_id', 'name', 'script', 'table', 'action_name'], 20) : Promise.resolve([]),
    needsJobScan ? q('sysauto_script', `scriptLIKE${target.field}^scriptLIKE${target.table}`, ['sys_id', 'name', 'script', 'run_type', 'run_start', 'run_time', 'run_as.user_name', 'active'], 50) : Promise.resolve([]),
    isAssignmentField ? q('sysrule_assignment', `active=true^tableIN${meta.tables.join(',')}`, ['sys_id', 'name', 'table', 'condition', 'group', 'user', 'order'], 50) : Promise.resolve([]),
    quiet('dl_definition_rel_set', `source_table_field=${target.field}^dl_definition.active=true^dl_definition.source_tableIN${meta.tables.join(',')}`, ['dl_definition', 'dl_definition.name', 'dl_definition.run_on_form_change', 'dl_definition.run_on_update', 'dl_definition.matcher_table', 'matcher_table_field'], 20),
    quiet('sys_script_client', `tableIN${meta.tables.join(',')}^active=true^scriptLIKE${target.field}`, ['sys_id', 'name', 'type', 'field', 'table', 'script', 'ui_type', 'applies_extended'], 30).then((r) => clientScriptsHere(r, target.table)),
    // Só para a lista de "outras regras": UI actions da hierarquia que citam o campo.
    quiet('sys_ui_action', `tableIN${meta.tables.join(',')}^active=true^scriptLIKE${target.field}`, ['sys_id', 'name', 'table', 'script'], 30),
    // Passos dos flows que rodaram no registro: dizem qual ação grava o campo.
    flowIds.length ? (async () => {
      const fields = ['flow', 'order', 'comment', 'values', 'action_type.name'];
      const rows = await quiet('sys_hub_action_instance_v2', `flowIN${flowIds.join(',')}^ORDERBYorder`, fields, 100);
      // Subflows chamados pelo flow (até 2 níveis): os passos deles também gravam no registro.
      let parents = flowIds.map((id) => ({ id, root: id, prefix: '', via: '' }));
      for (let depth = 0; depth < 2 && parents.length; depth++) {
        const subs = await quiet('sys_hub_sub_flow_instance_v2', `flowIN${parents.map((x) => x.id).join(',')}^ORDERBYorder`, ['flow', 'order', 'subflow', 'subflow.name'], 50);
        const next = subs.filter((x) => x.subflow).map((x) => { const p = parents.find((y) => y.id === x.flow) ?? parents[0]!; return { id: x.subflow!, root: p.root, prefix: `${p.prefix}${x.order ?? ''}.`, via: x['subflow.name'] || 'subflow' }; });
        if (!next.length) break;
        const acts = await quiet('sys_hub_action_instance_v2', `flowIN${unique(next.map((x) => x.id)).join(',')}^ORDERBYorder`, fields, 100);
        for (const n of next) for (const a of acts.filter((x) => x.flow === n.id)) rows.push({ ...a, flow: n.root, order: n.prefix + (a.order ?? ''), subflow: n.via });
        parents = next;
      }
      return rows;
    })() : Promise.resolve([] as Row[]),
    mapIds.length ? quiet('sys_transform_entry', `mapIN${mapIds.join(',')}^target_field=${target.field}`, ['map', 'source_field', 'target_field', 'use_source_script', 'source_script'], 30) : Promise.resolve([]),
    // UI policies com "Run scripts" cujo script cita o campo (rodam no navegador, como client scripts).
    // Scripts do transform map (onBefore, onAfter...) e o script do próprio mapa que citam o campo.
    mapIds.length ? quiet('sys_transform_script', `mapIN${mapIds.join(',')}^active=true^scriptLIKE${target.field}`, ['map', 'when', 'script'], 30).then(async (rows) => [
      ...rows, ...(await quiet('sys_transform_map', `sys_idIN${mapIds.join(',')}^run_script=true^scriptLIKE${target.field}`, ['sys_id', 'script'], 10)).map((m): Row => ({ map: m.sys_id ?? '', when: 'map', script: m.script ?? '' }))]) : Promise.resolve([] as Row[]),
    quiet('sys_ui_policy', `tableIN${meta.tables.join(',')}^active=true^run_scripts=true^script_trueLIKE${target.field}^ORscript_falseLIKE${target.field}`, ['sys_id', 'short_description', 'table', 'conditions', 'script_true', 'script_false', 'ui_type', 'reverse_if_false'], 20),
    // Edição direto na lista (célula) não registra transação: a última abertura da lista da tabela pela pessoa é a pista.
    // Dez minutos antes de cada mudança, em janelas separadas: um intervalo único da primeira à última mudança podia
    // cobrir meses de syslog_transaction.
    needsJobScan && listWindows ? quiet('syslog_transaction', `${listWindows}^ORDERBYDESCsys_created_on`, ['sys_created_on', 'sys_created_by', 'url', 'type'], 50)
      .then((rows) => rows.filter((t) => meta.tables.some((tb) => (t.url ?? '').includes(`${tb}_list.do`)))) : Promise.resolve([] as Row[]),
  ]);

  // ---------- rodada 4 (só quando precisa): entradas dos data lookups e valores atuais para avaliar condições ----------
  const lookupIds = unique(lookupSets.map((r) => r.dl_definition ?? '').filter(Boolean));
  const condFields = unique([
    ...meta.brField.flatMap((b) => conditionFields(b.filter_condition)),
    ...meta.brViaSi.flatMap((x) => conditionFields(x.br.filter_condition)),
    ...assignmentRules.flatMap((r) => conditionFields(r.condition)),
    // Campos que os scripts candidatos leem (if, condição em script, valor calculado): avaliados com o valor da gravação.
    ...meta.brField.flatMap((b) => [...fieldsRead(b.script), ...fieldsRead(b.condition)]),
    ...meta.brViaSi.flatMap((x) => fieldsRead(x.br.condition)),
    ...clientRows.flatMap((c) => fieldsRead(c.script)),
    ...policyRows.flatMap((p) => [...conditionFields(p.conditions), ...fieldsRead(p.script_true), ...fieldsRead(p.script_false)]),
  ]).filter((f) => f !== target.field && !f.includes('.')).slice(0, 40);
  // Linhas da tabela do lookup que produzem os valores gravados (para saber se o lookup PODE ter dado aquele valor).
  const newValues = unique(fieldChanges.map((c) => c.newvalue ?? '').filter(Boolean));
  // Valores que chegaram na linha de staging (o que a importação mandou para o campo).
  const stageQueries = unique(importRows.map((r) => r.sys_class_name ?? '').filter((c) => c && c !== 'sys_import_set_row')).map((cls) => {
    const fields = unique(transformEntries.map((e) => e.source_field ?? '').filter(Boolean));
    const ids = importRows.filter((r) => r.sys_class_name === cls).map((r) => r.sys_id ?? '');
    return fields.length ? quiet(cls, `sys_idIN${ids.join(',')}`, ['sys_id', ...fields], 30) : Promise.resolve([] as Row[]);
  });
  const stageRowsP = Promise.all(stageQueries).then((r) => r.flat());
  const [lookupMatches, recCond, ...matcherRows] = await Promise.all([
    lookupIds.length ? quiet('dl_definition_rel_match', `dl_definitionIN${lookupIds.join(',')}`, ['dl_definition', 'source_table_field', 'matcher_table_field', 'exact_match'], 50) : Promise.resolve([]),
    // Com data lookup, o registro vem inteiro: os campos de entrada só são conhecidos depois desta rodada.
    condFields.length || lookupIds.length ? quiet(target.table, `sys_id=${sysId}`, lookupIds.length ? [] : condFields, 1) : Promise.resolve([]),
    ...lookupIds.map((id) => {
      const r = lookupSets.find((x) => x.dl_definition === id)!;
      const mt = r['dl_definition.matcher_table'];
      const col = r.matcher_table_field || target.field;
      return mt && inList(newValues) && /^[a-z0-9_]+$/.test(col) ? quiet(mt, `active=true^${col}IN${inList(newValues)}`, [], 50) : Promise.resolve(null);
    }),
  ]);
  const dataLookups = lookupIds.map((id, i) => {
    const r = lookupSets.find((x) => x.dl_definition === id)!;
    const rows = matcherRows[i] ?? null;
    return {
      name: r['dl_definition.name'] || 'Data lookup', sysId: id,
      runOnForm: r['dl_definition.run_on_form_change'] === 'true', runOnUpdate: r['dl_definition.run_on_update'] === 'true',
      inputs: lookupMatches.filter((m) => m.dl_definition === id).map((m) => m.source_table_field ?? '').filter(Boolean),
      match: lookupMatches.filter((m) => m.dl_definition === id).map((m) => ({ source: m.source_table_field ?? '', matcher: m.matcher_table_field || m.source_table_field || '', exact: m.exact_match === 'true' })),
      setColumn: r.matcher_table_field || target.field,
      rows,
    };
  });
  const flowSteps = await Promise.all(flowActionRows.map(async (a) => {
    const params = (await decodeFlowValues(a.values)) ?? [];
    const pick = (n: string) => params.find((p) => p.name === n)?.value ?? '';
    return { flow: a.flow ?? '', order: a.order ?? '', action: a['action_type.name'] || a.comment || 'Ação', table: pick('table_name'), writes: parseFieldValues(pick('values') || pick('fields')), ...(a.subflow ? { subflow: a.subflow } : {}) };
  }));
  const [inactiveClient, inactivePolicy] = await Promise.all([inactiveClientP, inactivePolicyP]);
  clientRows.push(...inactiveClient);
  policyRows.push(...inactivePolicy);
  const clientScripts = clientRows.filter((c) => new RegExp(`setValue\\(\\s*['"]${target.field}['"]`).test(c.script ?? ''));
  const setsField = (sc: string | undefined) => new RegExp(`setValue\\(\\s*['"]${target.field}['"]`).test(sc ?? '');
  const uiPolicies: Row[] = policyRows.flatMap((p) => [
    ...(setsField(p.script_true) ? [{ ...p, name: p.short_description ?? '', script: p.script_true ?? '', branch: 'true' }] : []),
    ...(setsField(p.script_false) && p.reverse_if_false !== 'false' ? [{ ...p, name: p.short_description ?? '', script: p.script_false ?? '', branch: 'false' }] : []),
  ]);
  // Campo ausente na resposta (sem acesso ao campo, ou inexistente) fica de fora: condição vira "não avaliada", nunca falsa.
  const recFields = unique([...condFields, ...dataLookups.flatMap((d) => d.match.map((m) => m.source))]).filter((f) => f && f !== target.field);
  const record: Record<string, string> = recCond[0] ? Object.fromEntries(recFields.filter((f) => f in recCond[0]!).map((f) => [f, recCond[0]![f] ?? ''])) : {};

  const stageRows = await stageRowsP;

  // ---------- assinaturas e pontuação ----------
  // Transações de job (síncronas com a escrita) são atribuídas à mudança mais próxima no tempo,
  // para que um job logo após a mudança N+1 não seja creditado também à mudança N.
  const isJobTx = (t: Row) => /^JOB: /.test(t.url ?? '');
  const nearestChange = new Map<string, number>();
  for (const t of txAll.filter(isJobTx)) {
    let best = -1;
    let bestDist = Infinity;
    fieldChanges.forEach((c, i) => {
      const d = Math.abs(toMs(t.sys_created_on ?? '') - toMs(c.sys_created_on ?? ''));
      if (d < bestDist || (d === bestDist && toMs(c.sys_created_on ?? '') <= toMs(t.sys_created_on ?? ''))) { best = i; bestDist = d; }
    });
    nearestChange.set(t.sys_id ?? `${t.sys_created_on}|${t.url}`, best);
  }
  // Valores do registro como estavam naquela gravação: o valor atual, voltado para trás pela auditoria
  // (a primeira mudança posterior de cada campo guarda, no oldvalue, o valor que valia na hora).
  const recordAt = (cp: number): Record<string, string> => {
    const out = { ...record };
    for (const f of Object.keys(out)) {
      const later = audit.find((a) => a.fieldname === f && Number(a.record_checkpoint ?? 0) > cp);
      if (later) out[f] = later.oldvalue ?? '';
    }
    return out;
  };
  // Outro registro de outra tabela salvo no instante (problema que resolve os incidentes): as regras dele que abrem esta
  // tabela por GlideRecord e citam o campo. Só quando há essa gravação; as da própria hierarquia já estão nos metadados.
  const otherTables = unique(txAll.map((t) => otherRecordWrite(t.url, sysId)?.table ?? '').filter((t) => t && !meta.tables.includes(t))).slice(0, 5);
  const crossRules = otherTables.length
    // Ativas, e as desligadas depois da mudança mais antiga (no PDI, a regra do problema foi desligada logo após o teste).
    ? (await quiet('sys_script', [`active=true`, ...(firstChange ? [`active=false^sys_updated_on>=${firstChange}`] : [])].map((a) => `collectionIN${otherTables.join(',')}^${a}^scriptLIKEGlideRecord^scriptLIKE${target.field}`).join('^NQ'), ['sys_id', 'name', 'when', 'order', 'collection', 'script', 'condition', 'filter_condition', 'action_insert', 'action_update', 'active', 'sys_updated_on'], 50))
      .filter((b) => refsField(b.script, target.field))
    : [];
  // Campo de vínculo das regras que gravam outros registros (parent_incident, problem_id...): lido deste registro só
  // quando outro registro foi salvo na janela, para saber se este é mesmo "filho" do salvo.
  if (txAll.some((t) => otherRecordWrite(t.url, sysId))) {
    const need = unique([...meta.businessRules, ...crossRules].flatMap((b) => linkFields(b.script))).filter((f) => !(f in record)).slice(0, 10);
    const row = need.length ? (await quiet(target.table, `sys_id=${sysId}`, need, 1))[0] : undefined;
    if (row) for (const f of need) if (f in row) record[f] = row[f] ?? '';
  }
  const inactive = await inactiveP;
  // Só para mudanças anteriores à alteração da regra: depois dela, a regra já podia estar desligada.
  const metaAt = (at: string): TableMeta => {
    const off = inactive.filter((b) => (b.sys_updated_on ?? '') > at);
    return off.length ? { ...meta, brField: [...meta.brField, ...off] } : meta;
  };
  const changes: Change[] = fieldChanges.map((c, index) => {
    const at = c.sys_created_on ?? '';
    const from = shift(at, -opts.windowBefore);
    const to = shift(at, opts.windowAfter);
    const traces: Traces = {
      transactions: txAll.filter((t) => between(t.sys_created_on, from, to) && (!isJobTx(t) || nearestChange.get(t.sys_id ?? `${t.sys_created_on}|${t.url}`) === index)),
      events: evAll.filter((e) => between(e.processed, shift(at, -1), shift(at, 1))),
      scriptActions,
      flows: flowsAll.filter((f) => (f.sys_created_on ?? '') <= shift(at, 2) && (f.sys_updated_on ?? '') >= shift(at, -2)),
      workflows: wfAll.filter((w) => (w.started ?? '') <= to && (!w.ended || w.ended >= from)),
      jobsByName,
      uiActions,
      jobsByScript,
      listViews: listViews.filter((t) => t.sys_created_by === c.user && (t.sys_created_on ?? '') <= shift(at, 2) && (t.sys_created_on ?? '') >= shift(at, -LIST_LOOKBACK_S)),
      assignmentRules,
      // Desligado hoje só conta para mudanças anteriores à alteração dele.
      clientScripts: clientScripts.filter((x) => x.active !== 'false' || (x.sys_updated_on ?? '') > at),
      uiPolicies: uiPolicies.filter((x) => x.active !== 'false' || (x.sys_updated_on ?? '') > at),
      crossRules,
      recorded: recordedAll.filter((r) => Math.abs(toMs(r.sys_created_on ?? '') - toMs(at)) <= 5000),
      dataLookups,
      flowSteps,
      importRows: importRows.filter((r) => Math.abs(toMs(r.sys_updated_on ?? '') - toMs(at)) <= 30_000),
      transformEntries,
      transformScripts,
      stageRows,
      transformMapsLoaded: mapIds.length > 0,
      users: Object.fromEntries(userRows.map((u) => [u.user_name ?? '', { sysId: u.sys_id ?? '', name: u.name || u.user_name || '', integration: u.web_service_access_only === 'true' || u.internal_integration_user === 'true' }])),
    };
    const ctx: ChangeContext = {
      table: target.table, field: target.field, sysId, audit: c, at, user: c.user ?? '',
      checkpoint: Number(c.record_checkpoint ?? 0), checkpoints, meta: metaAt(at), traces, opts, record: recordAt(Number(c.record_checkpoint ?? 0)),
      // Criação do registro (insert) ou atualização: decide quais BRs rodaram (action_insert / action_update).
      // Um PATCH logo depois da criação ainda é atualização: na criação a auditoria não tem valor anterior.
      operation: rec.sys_created_on && Math.abs(toMs(rec.sys_created_on) - toMs(at)) <= 2000 && !(c.oldvalue ?? '') ? 'insert' : 'update',
      ...(access.syslog_transaction === 'denied' ? { txDenied: true } : {}),
    };
    const notes: string[] = [];
    const ageSec = (Date.now() - toMs(at)) / 1000;
    for (const t of ['syslog_transaction', 'sysevent'] as const) {
      const keep = opts.retention?.[t];
      if (keep && ageSec > keep) notes.push(`traces_expired:${t}`);
    }
    const evidence = scoreAll(runSignatures(ctx));
    for (const e of evidence) {
      const off = [...inactive, ...inactiveClient, ...inactivePolicy].find((b) => b.sys_id && b.sys_id === e.artifact.sysId);
      if (off) e.gaps.push(`está desativado hoje; foi alterado em ${off.sys_updated_on}, depois da mudança (confira se estava ativo na hora)`);
    }
    const trace = buildTrace(ctx, evidence[0]);
    return {
      at, oldValue: c.oldvalue ?? '', newValue: c.newvalue ?? '', user: c.user ?? '', checkpoint: ctx.checkpoint,
      evidence, notes, trace,
      ...((trace as { omitted?: number }).omitted ? { traceOmitted: (trace as { omitted?: number }).omitted } : {}),
    };
  });

  // Fonte de automação que não respondeu (prazo, 5xx): "foi a pessoa" não pode ser confirmado, porque a automação que
  // faltou pode ter feito a mudança. Na B-441 (F9-B6), com sysrule_assignment em 500, saía "system, certeza alta".
  const failedTags = new Set(failed.values());
  const silent = AUTOMATION_SOURCES.filter((t) => access[t] === 'timeout' || (failedTags.has(t) && access[t] !== 'denied' && access[t] !== 'no_filter'));
  if (silent.length) {
    for (const c of changes) {
      const top = c.evidence[0];
      if (!top || top.type !== 'user_action' || top.grade !== 'confirmed') continue;
      top.grade = 'probable';
      top.score = Math.min(top.score, THRESHOLDS.confirmed - 1);
      top.gaps.push(`${silent.join(', ')} não respondeu: uma automação dessa fonte pode ter feito a mudança`);
    }
  }
  // Log de transações cortado na janela da mudança: a lacuna fica dita na resposta, em vez de a falta sair calada
  // ("nenhuma transação do usuário") numa instância com muito tráfego.
  for (const c of changes) {
    const top = c.evidence[0];
    if (top && cutWindows.some((w) => c.at >= w.from && c.at <= w.to)) top.gaps.push(`o log de transações desta janela veio cortado (${TX_WINDOW_LIMIT} linhas): a transação que fez a mudança pode ter ficado de fora`);
  }
  // Só rebaixa quando a reconstrução tem lacuna (texto cortado, cadeia quebrada, janela grande). Envio de formulário que
  // bate exatamente com o valor atual é prova direta de quem gravou (teste do dono no DEV, 05/11/2026).
  // Mudança deduzida da sequência de valores (sem formulário): nunca é "certeza alta", e diz por quê.
  if (inferredKeys.size) {
    for (const c of changes) {
      if (!inferredKeys.has(`${c.checkpoint}|${c.newValue}`)) continue;
      const top = c.evidence[0];
      if (!top) continue;
      if (top.grade === 'confirmed') { top.grade = 'probable'; top.score = Math.min(top.score, THRESHOLDS.confirmed - 1); }
      top.gaps.push('mudança deduzida: nenhum formulário enviou este valor; o horário é o do fluxo do intervalo, ou o fim do intervalo');
    }
  }
  if (transactionChain && txGaps.length) {
    for (const c of changes) {
      const top = c.evidence[0];
      if (!top || top.type !== 'user_action' || top.grade !== 'confirmed') continue;
      top.grade = 'probable';
      top.score = Math.min(top.score, THRESHOLDS.confirmed - 1);
      top.gaps.push('reconstruída a partir das gravações de formulário guardadas: pode faltar alguma gravação');
    }
  }
  if (auditTimedOut && auditFrom === 'history') {
    for (const c of changes) {
      const top = c.evidence[0];
      if (!top || top.type !== 'user_action' || top.grade !== 'confirmed') continue;
      top.grade = 'probable';
      top.score = Math.min(top.score, THRESHOLDS.confirmed - 1);
      top.gaps.push('a auditoria (sys_audit) não respondeu e foi usado o histórico do formulário, que não mostra tudo o que as regras gravaram');
    }
  }

  // ---------- atualizações sem auditoria (setWorkflow(false) etc.) ----------
  let unaudited: Investigation['unaudited'] = null;
  const mods = Number(rec.sys_mod_count ?? 0);
  if (mods > maxCheckpoint) {
    const clues: string[] = [];
    const lastAudit = audit.length ? audit[audit.length - 1]?.sys_created_on ?? null : null;
    const updatedOn = rec.sys_updated_on ?? '';
    if (updatedOn && (!lastAudit || toMs(updatedOn) > toMs(lastAudit) + 1000)) {
      const [tx, evs] = await Promise.all([
        q('syslog_transaction', `sys_created_on>=${shift(updatedOn, -3)}^sys_created_on<=${shift(updatedOn, 5)}`, ['sys_created_on', 'type', 'url', 'sys_created_by'], 50),
        // Eventos do próprio registro no instante (ex.: sla.warning.breach no task_sla): dizem qual motor mexeu nele.
        quiet('sysevent', `instance=${sysId}^sys_created_on>=${shift(updatedOn, -3)}^sys_created_on<=${shift(updatedOn, 5)}`, ['sys_created_on', 'name'], 20),
      ]);
      for (const t of tx) {
        // Só pista ligada a este registro: chamada de API de outra pessoa ou outro registro no mesmo segundo é ruído.
        const u = t.url ?? '';
        if (/^JOB: |\/sys\.scripts\.do/.test(u) || (u.includes('/api/') && u.includes(sysId))) clues.push(`${t.sys_created_on} ${t.type} ${(t.url ?? '').split('?')[0]?.slice(0, 80)} (${t.sys_created_by})`);
      }
      for (const e of evs) clues.push(`${e.sys_created_on} evento ${e.name ?? ''} neste registro`);
    }
    // Quem gravou no mesmo segundo: fluxo (sys_flow_context) do registro. Só vale com horário exato; mais de um candidato
    // não escolhe. Antes: último valor que o formulário gravou no campo (log de transações). Depois: o valor atual.
    let flow: { name: string; state: string; at: string } | undefined;
    let flowCandidates: string[] | undefined;
    let before: string | undefined;
    if (updatedOn) {
      const flowsNear = await q('sys_flow_context', `source_record=${sysId}^sys_created_on>=${shift(updatedOn, -1)}^sys_created_on<=${shift(updatedOn, 1)}^ORDERBYsys_created_on`, ['name', 'state', 'sys_created_on'], 20, 'sys_flow_context');
      const exact = flowsNear.filter((f) => toMs(f.sys_created_on ?? '') === toMs(updatedOn));
      if (exact.length === 1) flow = { name: exact[0]!.name ?? '', state: exact[0]!.state ?? '', at: exact[0]!.sys_created_on ?? '' };
      else if (exact.length > 1) flowCandidates = exact.map((f) => `${f.name ?? ''} (${f.state ?? ''})`);
      if (target.field in rec) {
        const { parsed: subs } = await loadSubmits(sysId, rec);
        const sent = subs.filter((p) => p.s.startMs <= toMs(updatedOn) + 2000).flatMap((p) => p.s.changes.filter((c) => c.field === target.field).map((c) => c.newValue));
        before = sent.at(-1);
      }
    }
    unaudited = {
      count: mods - maxCheckpoint, lastUpdatedOn: updatedOn, lastUpdatedBy: rec.sys_updated_by ?? '', clues,
      ...(flow ? { flow } : {}),
      ...(flowCandidates ? { flowCandidates } : {}),
      ...(before !== undefined ? { before, after: rec[target.field] ?? '' } : {}),
    };
  }

  // Envios de formulário e fluxos do registro, em ordem, sem concluir quem gravou: cada envio com o valor do campo ao
  // abrir e o enviado (texto exibido quando há), e cada fluxo com nome, estado e link. Vale sempre que a auditoria não é
  // legível, mesmo sem gravação sem auditoria (quando as mudanças deduzidas explicam todas as gravações).
  let recordEvents: UnauditedEvent[] | undefined;
  if ((access.sys_audit === 'denied' || auditTimedOut) && rec.sys_updated_on) {
    const flowsAll = await q('sys_flow_context', `source_record=${sysId}^sys_created_on>=${shift(rec.sys_created_on ?? rec.sys_updated_on, -5)}^sys_created_on<=${shift(rec.sys_updated_on, 60)}^ORDERBYsys_created_on`, ['sys_id', 'name', 'state', 'sys_created_on'], 200, 'sys_flow_context');
    const { forms } = await loadSubmits(sysId, rec);
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
    const shown = (v?: string, label?: string) => (v === undefined ? undefined : label && label !== v ? label : v);
    const formEvents: UnauditedEvent[] = forms.flatMap((f) => {
      const p = fieldPair(f.url, target.table, target.field);
      if (p.orig === undefined && p.sent === undefined) return [];
      const changed = p.sent !== undefined && p.orig !== undefined && p.sent !== p.orig;
      return [{ at: iso(f.ms), kind: 'form' as const, who: f.user, ...(p.orig !== undefined ? { from: shown(p.orig, p.origShown) } : {}), ...(p.sent !== undefined ? { to: shown(p.sent, p.sentShown) } : {}), changed }];
    });
    const flowEvents: UnauditedEvent[] = flowsAll.map((f) => ({ at: f.sys_created_on ?? '', kind: 'flow' as const, who: '', name: f.name ?? '', state: f.state ?? '', ...(f.sys_id ? { sysId: f.sys_id } : {}) }));
    recordEvents = [...formEvents, ...flowEvents].sort((a, b) => toMs(a.at) - toMs(b.at));
  }

  // Nomes como no formulário para os outros campos que aparecem no rastro (gravados junto ou perto da mudança).
  const wanted: Record<string, string[]> = {};
  for (const c of changes) for (const t of c.trace ?? []) for (const f of t.fields ?? []) (wanted[f.field] ??= []).push(f.oldValue, f.newValue);
  const display = Object.keys(wanted).length ? await resolveDisplay(quiet, meta.tables, wanted, opts.language) : undefined;
  // Valor do campo investigado sem texto da tabela: o texto que o formulário mostrava (labels, do log de transações).
  if (display && transactionChain) {
    const m = (display.values[target.field] ??= {});
    for (const [v, l] of Object.entries(labels)) if (!(v in m)) m[v] = l;
  }

  // Fonte com alguma consulta sem resposta (prazo, 500, página de login) vira lenta, mesmo que outra consulta a ela tenha
  // respondido: antes, um 500 ('unknown') ou uma janela perdida passava calado e a perícia saía incompleta.
  for (const tag of new Set(failed.values())) if (access[tag] !== 'denied' && access[tag] !== 'no_filter' && access[tag] !== 'expired') access[tag] = 'timeout';
  const gaps = Object.entries(access)
    .filter(([k, s]) => (s === 'denied' || s === 'timeout' || s === 'no_filter' || s === 'expired') && !(k === 'sys_audit' && auditFrom === 'history' && !auditTimedOut))
    .map(([k, s]) => `${k}: ${s}`);
  if (historyUnavailable) gaps.push('list_history: unavailable');
  for (const g of txGaps) gaps.push(`reconstrução: ${g}`);

  return {
    target: { ...target, sysId, display: rec.number || rec.name || sysId, ...(rec.short_description ? { title: rec.short_description } : rec.number && rec.name ? { title: rec.name } : {}) },
    labels,
    ...(fieldLabel ? { fieldLabel } : {}),
    ...(refTable ? { refTable } : {}),
    ...(display ? { display } : {}),
    tables: meta.tables,
    changes,
    unaudited,
    suspects: {
      businessRules: meta.brField.map((b) => ({ name: b.name ?? '', sysId: b.sys_id ?? '', when: b.when ?? '', order: b.order ?? '', table: b.collection ?? '' })),
      viaScriptInclude: meta.brViaSi.map((x) => ({ businessRule: x.br.name ?? '', scriptInclude: x.si.name ?? '', scriptIncludeSysId: x.si.sys_id ?? '' })),
      scriptIncludes: meta.siField.map((s) => ({ name: s.name ?? '', sysId: s.sys_id ?? '' })),
      clientScripts: clientScripts.map((c) => ({ name: c.name ?? '', sysId: c.sys_id ?? '', type: c.type ?? '', trigger: c.field ?? '', table: c.table ?? '' })),
      dataLookups: dataLookups.map((d) => ({ name: d.name, sysId: d.sysId })),
      assignmentRules: assignmentRules.map((r) => ({ name: r.name ?? '', sysId: r.sys_id ?? '', table: r.table ?? '' })),
      uiActions: uiActionSuspects.filter((u) => refsField(u.script, target.field)).map((u) => ({ name: u.name ?? '', sysId: u.sys_id ?? '', table: u.table ?? '' })),
    },
    access,
    gaps,
    ...(olderChanges > 0 ? { olderChanges } : {}),
    ...(auditTruncated ? { auditTruncated: true } : {}),
    // `opts.retention` vem em segundos (sys_auto_flush); o resultado leva em dias, que é como a tela conta.
    ...(opts.retention && Object.keys(opts.retention).length ? { retentionDays: Object.fromEntries(Object.entries(opts.retention).filter(([, v]) => typeof v === 'number' && v > 0).map(([k, v]) => [k, (v as number) / 86400])) } : {}),
    ...(auditFrom === 'history' ? { auditFrom, historyFields, ...(historyFields && !historyFields.includes(target.field) ? { fieldNotInHistory: true } : {}), ...(historyLinesUsed ? { historyLines: true } : {}) } : {}),
    ...(transactionChain ? { transactionChain: true } : {}),
    ...(recordEvents?.length ? { recordEvents } : {}),
    conflicts: findConflicts(target.field, meta.brField, clientRows.filter((x) => x.active !== 'false'), { ...record, sys_id: sysId }),
    ...(() => { const pp = detectPingPong(changes); return pp ? { pingPong: pp } : {}; })(),
    timing: { totalMs: Date.now() - started, calls: client.calls - callsBefore },
  };

  // ---------- metadados da tabela ----------
  async function loadMeta(table: string, field: string): Promise<TableMeta> {
    let cached = await cache.get(table);
    // Regra criada, ativada, desativada ou editada depois que o cache foi guardado (10 min na extensão): no PDI, uma BR
    // ativada para um teste ficava de fora. Uma consulta mínima pergunta se alguma regra da tabela mudou desde então.
    if (cached?.loadedAt) {
      // Com a pseudo-tabela global: as regras dela também estão no cache.
      const r = await timedQuery(client, { table: 'sys_script', query: `collectionIN${[...cached.tables, 'global'].join(',')}^sys_updated_on>=${shift(cached.loadedAt, -120)}`, fields: ['sys_id'], limit: 1 }, opts.sourceTimeoutMs);
      // Sem resposta, não dá para saber se alguma regra mudou: recarrega.
      if (r.rows.length || unanswered(r.access)) cached = undefined;
    }
    const base = cached ?? (await loadMetaBase(table));
    // Metadados incompletos (consulta de regras estourou o tempo) não vão para o cache: senão o erro se repetiria.
    // Guardar é só economia: armazenamento cheio (cota da sessão do navegador) não derruba a investigação.
    // Regras negadas também não vão para o cache: guardada a lista vazia, a investigação seguinte não refazia a consulta
    // e a recusa sumia das fontes sem leitura (visto na PDI, 06/12/2026). A recusa já é lembrada pelo cliente, sem rede.
    const rulesRefused = access.sys_script === 'denied' || access.sys_script === 'no_filter';
    // `metaVolatile`: alguma leitura dos metadados ficou sem resposta (inclusive a das regras globais, que é opcional e
    // não torna os metadados incompletos): não guarda, para a próxima investigação tentar de novo.
    if (!cached && !metaVolatile && !rulesRefused) await Promise.resolve(cache.set(table, base)).catch(() => undefined);
    // Lista de regras no limite da consulta (vale também para a lista guardada no cache): as regras que passaram dele
    // não foram lidas. A fonte entra nas lacunas como incompleta, em vez de o corte passar calado.
    if (base.rulesCut) failed.set('sys_script|limite', 'sys_script');
    if (base.siCut) failed.set('sys_script_include|limite', 'sys_script_include');
    // O que depende do campo é recalculado a partir do cache (barato, sem rede).
    const brField = base.businessRules.filter((b) => refsField(b.script, field) || refsField(b.template, field));
    const siField = base.scriptIncludes.filter((s) => refsField(s.script, field));
    const brViaSi: TableMeta['brViaSi'] = [];
    for (const br of base.businessRules) for (const si of siField) if ((br.script ?? '').includes(si.name ?? '\u0000')) brViaSi.push({ br, si });
    // SI genérico: a BR chama new X().metodo(..., 'campo', 'valor') e o SI grava por nome dinâmico (setValue(campo, ...)).
    for (const br of base.businessRules) {
      for (const c of siCallsWithField(br.script, field)) {
        const si = base.scriptIncludes.find((x) => x.name === c.si);
        if (!si || siField.includes(si)) continue;
        if (!writesOf(si.script, field)?.dynamic) continue;
        brViaSi.push({ br, si, arg: { call: c.call, ...(c.value !== undefined ? { value: c.value } : {}) } });
      }
    }
    return { ...base, brField, siField, brViaSi };
  }

  async function loadMetaBase(table: string): Promise<TableMeta> {
    const startedAt = Date.now();
    const tables: string[] = [];
    let cur: string | undefined = table;
    // Passo da hierarquia sem resposta (no PDI, dois 500 seguidos do balanceador): a tabela pareceria sem pai e o
    // incident perderia as regras e as opções de task (urgency sem rótulo). Tenta mais uma vez; se faltar de novo, os
    // metadados ficam incompletos e não vão para o cache.
    let hierarchyGap = false;
    for (let i = 0; cur && i < 10; i++) {
      tables.push(cur);
      const req = { table: 'sys_db_object', query: `name=${cur}`, fields: ['super_class.name'], limit: 1 };
      let r = await timedQuery(client, req, opts.sourceTimeoutMs);
      if (unanswered(r.access)) r = await timedQuery(client, req, opts.sourceTimeoutMs);
      const prev = access.sys_db_object;
      if (!prev || prev === 'empty' || prev === 'unknown' || (prev === 'timeout' && r.access !== 'timeout')) access.sys_db_object = r.access;
      // Sem resposta nas duas: vira fonte lenta (entra nas lacunas e o painel avisa), não 'unknown', que passaria calado.
      if (unanswered(r.access)) { hierarchyGap = true; access.sys_db_object = 'timeout'; }
      cur = r.rows[0]?.['super_class.name'] || undefined;
    }
    const brFields = ['sys_id', 'name', 'when', 'order', 'collection', 'script', 'template', 'condition', 'filter_condition', 'action_insert', 'action_update'];
    const brReq = { table: 'sys_script', query: `collectionIN${tables.join(',')}^active=true`, fields: brFields, limit: RULES_LIMIT };
    // As regras são a base de tudo: se a consulta estourar o tempo, tenta de novo com mais folga antes de seguir sem elas.
    // 500, rede ou página de login ('unknown') também: sem as regras, a pessoa saía "confirmada" por falta de concorrente.
    // Regras da pseudo-tabela `global` (instâncias antigas): rodam em toda tabela e nunca eram lidas. Consulta à parte,
    // para não tirarem as regras da própria tabela do limite, e opcional: negada ou sem resposta, não entra no relatório
    // de acesso nem torna os metadados incompletos (só não vão para o cache, para a próxima investigação tentar de novo).
    // As duas saem juntas (a da tabela primeiro), para a das regras globais não somar espera.
    const brFirst = timedQuery(client, brReq, opts.sourceTimeoutMs);
    const globalP = timedQuery(client, { table: 'sys_script', query: 'collection=global^active=true', fields: brFields, limit: GLOBAL_RULES_LIMIT, optional: true }, opts.sourceTimeoutMs);
    let brRes = await brFirst;
    if (unanswered(brRes.access)) brRes = await timedQuery(client, brReq, opts.sourceTimeoutMs * 3);
    if (!access.sys_script || unanswered(access.sys_script)) access.sys_script = brRes.access === 'unknown' ? 'timeout' : brRes.access;
    const globalRes = await globalP;
    const businessRules = withGlobalRules(brRes.rows, globalRes.rows);
    // No limite da consulta, as regras que passaram dele não foram lidas: "nenhuma automação concorrente" não se afirma.
    const rulesCut = brRes.rows.length >= RULES_LIMIT;
    // Script includes citados pelas BRs (por nome; buscar por conteúdo traz centenas de scripts nativos).
    const siNames = new Set<string>();
    for (const b of businessRules) (b.script ?? '').replace(/new\s+(?:global\.)?([A-Z][A-Za-z0-9_]+)\s*\(/g, (_m, n: string) => { siNames.add(n); return _m; });
    // Em lotes: num `nameIN` só, uma hierarquia com muitas regras estourava a URL e o limite valia para todos os nomes.
    // Lote no limite: algum script include pode não ter vindo, e os metadados ficam incompletos (fora do cache).
    const scriptIncludes: Row[] = [];
    let siCut = false;
    const siList = [...siNames];
    for (let i = 0; i < siList.length; i += SI_BATCH) {
      const rows = await q('sys_script_include', `active=true^nameIN${siList.slice(i, i + SI_BATCH).join(',')}`, ['sys_id', 'name', 'script'], SI_LIMIT);
      scriptIncludes.push(...rows);
      if (rows.length >= SI_LIMIT) siCut = true;
    }
    // Sem resposta, as BRs que delegam a script include não mostram o que gravam: metadados incompletos, fora do cache
    // (no cache, a falha ficava calada nas investigações seguintes). Achado na Zurich (27/10/2026).
    const siMissing = [...failed.values()].includes('sys_script_include');
    const incomplete = unanswered(brRes.access) || hierarchyGap || siMissing || rulesCut || siCut;
    metaVolatile = unanswered(brRes.access) || hierarchyGap || siMissing || unanswered(globalRes.access);
    // App do Trail na instância (ou o protótipo da fase 18): tabela com o contexto gravado na hora.
    const recorder = (await quiet('sys_db_object', 'nameINx_trail_context,u_pt_trail_contexto^ORDERBYDESCname', ['name'], 2))[0]?.name;
    const loadedAt = new Date(startedAt).toISOString().slice(0, 19).replace('T', ' ');
    return { tables, businessRules, scriptIncludes, brField: [], siField: [], brViaSi: [], loadedAt, ...(recorder ? { recorder } : {}), ...(incomplete ? { incomplete } : {}), ...(rulesCut ? { rulesCut } : {}), ...(siCut ? { siCut } : {}) };
  }
}

/**
 * Monta a sequência do que aconteceu no registro perto da mudança. Transações de outras
 * telas ficam de fora; jobs, scripts de fundo e chamadas de API entram porque podem ter escrito no registro.
 */
function buildTrace(ctx: ChangeContext, top: Change['evidence'][number] | undefined): TraceItem[] {
  const items: TraceItem[] = [];
  const name = top?.artifact.name ?? '';
  const submit = formSubmitOf(ctx);
  for (const t of ctx.traces.transactions) {
    const url = t.url ?? '';
    const at = t.sys_created_on ?? '';
    const user = t.sys_created_by ?? '';
    const ref = t.sys_id ? { table: 'syslog_transaction', sysId: t.sys_id } : undefined;
    const base = { at, user, source: 'syslog_transaction', ...(ref ? { ref } : {}) };
    if (url.startsWith('JOB: ASYNC: ')) { const n = url.slice(12).trim(); items.push({ ...base, kind: 'async', label: n, cause: !!name && name === n }); continue; }
    if (url.startsWith('JOB: ')) { const n = url.slice(5).trim(); items.push({ ...base, kind: 'job', label: n, cause: !!name && name === n }); continue; }
    if (url.includes('/sys.scripts.do')) { items.push({ ...base, kind: 'background_script', label: 'Scripts - Background', cause: top?.type === 'background_script' }); continue; }
    if (isBatchCall(url) && user === ctx.user && Math.abs(toMs(at) - toMs(ctx.at)) <= 3000) {
      items.push({ ...base, kind: 'api', label: 'Batch API ' + (url.split('?')[0] ?? url), cause: top?.type === 'user_action' });
      continue;
    }
    if (!url.includes(ctx.sysId)) continue;
    const action = uiActionRef(url);
    const ua = action ? ctx.traces.uiActions.find((u) => uiActionMatches(u, action)) : undefined;
    if (action && !isSaveButton(ua)) {
      items.push({ ...base, kind: 'ui_action', label: ua?.name ?? action, cause: top?.type === 'ui_action' && !!ua && top.artifact.sysId === ua.sys_id });
      continue;
    }
    if (isWorkspaceAction(url)) {
      const wsCause = !!top && ['user_action', 'br_before', 'server_change', 'assignment_rule', 'data_lookup', 'client_script', 'ui_policy'].includes(top.type) && Math.abs(toMs(at) - toMs(ctx.at)) <= 3000;
      items.push({ ...base, kind: 'form', label: 'Workspace', cause: wsCause });
      continue;
    }
    if (url.includes('/api/')) {
      // Só conta como gravação a chamada ao próprio registro (/api/now/table/<tabela>/<sys_id>). Leituras que só citam o
      // sys_id na consulta (ex.: /api/now/table/wf_context?sysparm_query=id=<sys_id>) são consultas, inclusive as do próprio
      // Trail ou de outras extensões, e não entram no rastro como "Gravação via API".
      const path = url.split('?')[0] ?? url;
      if (!path.includes(ctx.sysId)) continue;
      // Leituras da própria interface com o sys_id no caminho (o editor de scripts busca os pontos de depuração em
      // /api/now/js/debugpoints/script/<tabela>/<sys_id>; ui/meta, UX framework, GraphQL) não gravam o registro.
      if (/\/api\/now\/(?:v\d+\/)?(?:js|ui|uxf|graphql|sp|cxs|ais|form|related_list)\//.test(path)) continue;
      items.push({ ...base, kind: 'api', label: path.slice(0, 80) });
      continue;
    }
    // Só envios de formulário contam; o recarregamento da página depois de salvar (GET ?sys_id=) não.
    if (!isFormSubmitFor(url, ctx.sysId)) continue;
    const sent = formSent(url, ctx.table, ctx.field, ctx.audit.newvalue ?? '')?.value ?? null;
    // Só o envio que gravou esta mudança é causa; outros salvamentos na janela (antes ou depois) são só contexto.
    const formCause = !!top && ['user_action', 'br_before', 'server_change', 'assignment_rule', 'data_lookup', 'client_script', 'ui_policy'].includes(top.type);
    items.push({ ...base, kind: 'form', label: isMultiUpdate(url) ? 'Update Selected (lista)' : ua?.name ?? url.split('?')[0] ?? url, ...(sent !== null ? { sent } : {}), cause: formCause && sent !== null && t === submit });
  }
  const sref = (table: string, sysId?: string) => (sysId ? { ref: { table, sysId } } : {});
  // Eventos de infraestrutura (indexação, motor de notificação) não explicam mudança de campo: ficam fora, e repetidos no mesmo segundo viram um só.
  const seenEv = new Set<string>();
  const events = ctx.traces.events.filter((e) => {
    const key = `${e.name}|${(e.processed ?? '').slice(0, 19)}`;
    if (/^(text_index|notification_engine\.|glide\.)/.test(e.name ?? '') || seenEv.has(key)) return false;
    seenEv.add(key); return true;
  });
  for (const e of events) items.push({ at: e.processed ?? e.sys_created_on ?? '', kind: 'event', label: e.name ?? '', source: 'sysevent', cause: top?.type === 'script_action', ...sref('sysevent', e.sys_id) });
  for (const f of ctx.traces.flows) items.push({ at: f.sys_created_on ?? '', kind: 'flow', label: f.name ?? '', source: 'sys_flow_context', cause: top?.type === 'flow' && name === f.name, ...sref('sys_flow_context', f.sys_id) });
  for (const w of ctx.traces.workflows) items.push({ at: w.started ?? '', kind: 'workflow', label: w['workflow_version.name'] ?? '', source: 'wf_context', cause: top?.type === 'workflow', ...sref('wf_context', w.sys_id) });

  // Registro inteiro: as outras gravações auditadas do registro na mesma janela, agrupadas por checkpoint.
  const from = shift(ctx.at, -ctx.opts.windowBefore);
  const to = shift(ctx.at, ctx.opts.windowAfter);
  const auditRef = (cp: number) => ({ table: 'sys_audit', query: `documentkey=${ctx.sysId}^record_checkpoint=${cp}` });
  const writes = (rows: Row[], keepField = false) => rows.filter((r) => keepField || r.fieldname !== ctx.field).map((r) => ({ field: r.fieldname ?? '', oldValue: r.oldvalue ?? '', newValue: r.newvalue ?? '' }));
  for (const [cpKey, rows] of Object.entries(ctx.checkpoints)) {
    const cp = Number(cpKey);
    if (cp === ctx.checkpoint) continue;
    const at = rows[0]?.sys_created_on ?? '';
    if (!between(at, from, to)) continue;
    // Nas outras gravações, o próprio campo investigado vem primeiro (ex.: a pessoa salvou de novo trocando o valor).
    const fields = writes(rows, true).sort((a, b) => Number(b.field === ctx.field) - Number(a.field === ctx.field));
    // Gravação reconstruída pelo log de transações (linhas tx*): a origem não é a auditoria.
    const rowsFromTx = rows.some((a) => (a.sys_id ?? '').startsWith('tx'));
    if (fields.length) items.push({ at, kind: 'write', label: '', user: rows[0]?.user ?? '', source: rowsFromTx ? 'syslog_transaction' : 'sys_audit', fields, checkpoint: cp, ref: rowsFromTx ? { table: 'syslog_transaction', query: `urlLIKE${ctx.sysId}^type=form` } : auditRef(cp) });
  }
  const same = writes(ctx.checkpoints[String(ctx.checkpoint)] ?? []);
  // Mudança reconstruída pelo log de transações (linhas tx*): a origem é o envio do formulário, não a auditoria.
  const fromTx = (ctx.checkpoints[String(ctx.checkpoint)] ?? []).some((a) => (a.sys_id ?? '').startsWith('tx'));
  items.push({ at: ctx.at, kind: 'change', label: '', user: ctx.user, source: fromTx ? 'syslog_transaction' : 'sys_audit', ref: fromTx ? { table: 'syslog_transaction', query: `urlLIKE${ctx.sysId}^type=form` } : auditRef(ctx.checkpoint), ...(same.length ? { fields: same } : {}) });
  // O syslog_transaction registra a transação quando ela TERMINA; um job que gravou às 01:37:01 aparece às 01:37:02.
  // A causa que terminou até 3 s depois da mudança é posta antes dela, mantendo o horário real.
  const sortAt = (t: TraceItem) => (t.cause && t.source === 'syslog_transaction' && t.at > ctx.at && toMs(t.at) - toMs(ctx.at) <= 3000 ? ctx.at : t.at);
  const rank = (t: TraceItem) => (t.kind === 'change' || t.kind === 'write' ? 1 : 0) - (t.cause ? 0.5 : 0);
  const sorted = items.sort((a, b) => { const x = sortAt(a), y = sortAt(b); return x < y ? -1 : x > y ? 1 : rank(a) - rank(b); });
  // Registro muito movimentado: fica com os passos mais próximos da mudança, sempre incluindo causa e a própria mudança.
  if (sorted.length <= TRACE_MAX) return sorted;
  const dist = (t: TraceItem) => (t.kind === 'change' || t.cause ? -1 : Math.abs(toMs(t.at) - toMs(ctx.at)));
  const keep = new Set([...sorted].sort((a, b) => dist(a) - dist(b)).slice(0, TRACE_MAX));
  const kept = sorted.filter((t) => keep.has(t));
  (kept as TraceItem[] & { omitted?: number }).omitted = sorted.length - kept.length;
  return kept;
}

const TRACE_MAX = 14;

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

function between(t: string | undefined, from: string, to: string): boolean {
  return !!t && t >= from && t <= to;
}

function inWindow(t: Row, c: Row, opts: InvestigationOptions): boolean {
  const at = c.sys_created_on ?? '';
  return between(t.sys_created_on, shift(at, -opts.windowBefore), shift(at, opts.windowAfter));
}

