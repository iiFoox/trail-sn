/**
 * Investigação em lote: o mesmo campo em vários registros (selecionados numa lista).
 * Cada registro é investigado normalmente; aqui só se resume a causa da mudança mais recente de cada um
 * e se monta o CSV. O motor de cada investigação é o mesmo (e compartilha o cache de metadados da tabela).
 */
import type { Investigation } from './types';

export interface BatchItem {
  sysId: string;
  /** No modo "registro inteiro": o campo investigado (cada item é um campo do mesmo registro). */
  field?: string;
  display: string;
  title?: string;
  status: 'pending' | 'done' | 'error' | 'unchanged' | 'unaudited';
  error?: string;
  at?: string;
  oldValue?: string;
  newValue?: string;
  user?: string;
  /** Rótulo do campo (modo registro inteiro). */
  label?: string;
  /** Valores como aparecem no formulário (choice ou nome do registro referenciado). */
  oldDisplay?: string;
  newDisplay?: string;
  /** Tabela referenciada pelo campo: os valores viram links. */
  refTable?: string;
  cause?: { type: string; name: string; grade: string; score: number; sysId?: string; table?: string };
  /** Quantas vezes o campo mudou no período lido. */
  changes?: number;
}

export interface BatchGroup { key: string; type: string; name: string; sysId?: string; table?: string; count: number; items: string[]; grades: Record<string, number> }

/** Resume uma investigação no item do lote (a mudança mais recente do campo). */
export function batchItemFrom(r: Investigation): BatchItem {
  const c = r.changes[0];
  const base = { sysId: r.target.sysId, display: r.target.display, ...(r.target.title ? { title: r.target.title } : {}), ...(r.fieldLabel ? { label: r.fieldLabel } : {}), ...(r.refTable ? { refTable: r.refTable } : {}) };
  if (!c) return { ...base, status: r.unaudited ? 'unaudited' : 'unchanged', changes: 0 };
  const top = c.evidence[0];
  // Resultado guardado por uma versão antiga (ou montado à mão) pode vir sem `labels`: o valor cru serve.
  const labels: Record<string, string> = r.labels ?? {};
  return {
    ...base, status: 'done', at: c.at, oldValue: c.oldValue, newValue: c.newValue, oldDisplay: c.oldValue ? labels[c.oldValue] ?? c.oldValue : '', newDisplay: c.newValue ? labels[c.newValue] ?? c.newValue : '', user: c.user, changes: r.changes.length,
    ...(top ? { cause: { type: top.type, name: top.artifact.name, grade: top.grade, score: top.score, ...(top.artifact.sysId ? { sysId: top.artifact.sysId } : {}), ...(top.artifact.table ? { table: top.artifact.table } : {}) } } : {}),
  };
}

/**
 * Agrupa por causa. Pessoas pelo formulário ou pela API viram um grupo por tipo ("pessoas"), não um por usuário,
 * para o resumo responder "quantos foram regra X, quantos foram pessoas".
 */
export function groupBatch(items: BatchItem[]): BatchGroup[] {
  const groups = new Map<string, BatchGroup>();
  for (const it of items) {
    if (it.status !== 'done') continue;
    const type = it.cause?.type ?? 'unknown';
    const person = type === 'user_action';
    // Duas regras de mesmo nome em tabelas diferentes (incident e task) são causas diferentes: a tabela e o sys_id do
    // artefato entram na chave quando existem. Sem eles (causa sem artefato), a chave fica como sempre foi.
    const where = [it.cause?.table, it.cause?.sysId].filter(Boolean).join('|');
    const key = person ? 'user_action' : `${type}|${it.cause?.name ?? '?'}${where ? `|${where}` : ''}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, type, name: person ? '' : it.cause?.name ?? '?', ...(!person && it.cause?.sysId ? { sysId: it.cause.sysId } : {}), ...(!person && it.cause?.table ? { table: it.cause.table } : {}), count: 0, items: [], grades: {} }));
    g.count++;
    g.items.push(it.field ?? it.sysId); // no modo registro inteiro, o item é o campo
    const grade = it.cause?.grade ?? 'none';
    g.grades[grade] = (g.grades[grade] ?? 0) + 1;
  }
  return [...groups.values()].sort((a, b) => b.count - a.count); // empate: ordem em que apareceram
}

/** Número puro, com sinal de menos e vírgula ou ponto decimal: não precisa da proteção contra fórmula. */
const PLAIN_NUMBER = /^-?\d+([.,]\d+)?$/;
const csvCell = (v: string | number | undefined, separator: string) => {
  // Texto da instância começando com = + - @ vira fórmula no Excel: vai como texto. Número puro negativo ("-1",
  // "-2,5") não é fórmula e fica como está: com o apóstrofo, a planilha deixava de somar a coluna.
  const s = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) && !PLAIN_NUMBER.test(v) ? `'${v}` : String(v ?? '');
  return /[",;\n]/.test(s) || s.includes(separator) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Colunas do CSV do lote, na ordem em que saem. */
export const BATCH_CSV_COLUMNS = ['record', 'sys_id', 'title', 'at', 'before', 'after', 'user', 'cause', 'type', 'grade', 'score', 'changes', 'status'] as const;
export type BatchCsvColumn = typeof BATCH_CSV_COLUMNS[number];
const CSV_HEADER_PT = ['registro', 'sys_id', 'titulo', 'quando (UTC)', 'antes', 'depois', 'usuario', 'causa', 'tipo', 'certeza', 'pontos', 'mudancas', 'situacao'];

export interface BatchCsvOptions {
  /** Troca o título de colunas pelo nome (as outras ficam com o de `header`). */
  headers?: Partial<Record<BatchCsvColumn, string>>;
  /** Separador das colunas. Padrão `;` (abre direto no Excel em português); `,` para o Excel em inglês. */
  separator?: string;
  /** Formata o horário da mudança, que chega em UTC ("AAAA-MM-DD hh:mm:ss"). Padrão: sai como chegou. */
  time?: (utc: string) => string;
}

/**
 * CSV do lote. Sem `opts` sai como sempre saiu: separador `;`, títulos de `header` (em português, se não vier outro) e
 * horário em UTC. Quem exporta para outro idioma ou fuso passa os títulos, o separador e o formatador do horário.
 */
export function batchCsv(items: BatchItem[], header: string[] = CSV_HEADER_PT, opts: BatchCsvOptions = {}): string {
  const sep = opts.separator || ';';
  const head = BATCH_CSV_COLUMNS.map((c, i) => opts.headers?.[c] ?? header[i] ?? CSV_HEADER_PT[i]!);
  const when = (at: string | undefined) => (at && opts.time ? opts.time(at) : at);
  const rows = items.map((i) => [i.field ? `${i.display} · ${i.label ?? i.field}` : i.display, i.sysId, i.title, when(i.at), i.oldDisplay ?? i.oldValue, i.newDisplay ?? i.newValue, i.user, i.cause?.name, i.cause?.type, i.cause?.grade, i.cause?.score, i.changes, i.status === 'error' ? `erro: ${i.error ?? ''}` : i.status]);
  return '\uFEFF' + [head, ...rows].map((r) => r.map((v) => csvCell(v, sep)).join(sep)).join('\n') + '\n';
}
