import type { HistoryResult, QueryRequest, QueryResult, RestClient } from './RestClient';
import type { Row } from '../types';

export type Responder = (req: QueryRequest) => QueryResult | Row[] | undefined | Promise<QueryResult | Row[] | undefined>;

/**
 * Cliente para testes: devolve fixtures por tabela. Cada tabela pode ter
 * uma lista fixa de linhas (filtrada e ordenada por `filterRows`) ou uma função.
 * Tabelas sem fixture devolvem acesso negado, para o teste declarar tudo que usa.
 */
export class FakeRestClient implements RestClient {
  calls = 0;
  readonly log: QueryRequest[] = [];
  private tables = new Map<string, Responder>();
  private denied = new Set<string>();

  rows(table: string, rows: Row[]): this {
    this.tables.set(table, (req) => filterRows(rows, req.query).slice(0, req.limit));
    return this;
  }

  respond(table: string, fn: Responder): this {
    this.tables.set(table, fn);
    return this;
  }

  deny(table: string): this {
    this.denied.add(table);
    return this;
  }

  /** Histórico do formulário (só existe se o teste declarar, como num cliente sem esse endpoint). */
  history?: RestClient['history'];
  withHistory(h: HistoryResult | null): this {
    this.history = async () => h;
    return this;
  }

  async query(req: QueryRequest): Promise<QueryResult> {
    this.calls++;
    this.log.push(req);
    if (this.denied.has(req.table)) return { rows: [], status: 403, access: 'denied' };
    const fn = this.tables.get(req.table);
    if (!fn) return { rows: [], status: 403, access: 'denied' };
    const out = await fn(req);
    if (!out) return { rows: [], status: 200, access: 'empty' };
    if (Array.isArray(out)) return { rows: out, status: 200, access: out.length ? 'ok' : 'empty' };
    return out;
  }
}

/**
 * Avaliador de encoded query para fixtures. Entende o que o motor envia: =, !=, IN, NOT IN, LIKE, NOTLIKE, STARTSWITH,
 * ENDSWITH, ISEMPTY, ISNOTEMPTY, >=, <=, >, <, ^ como E, ^OR como OU com o termo anterior, ^NQ como OU entre consultas,
 * ^EQ (fim, ignorado) e ORDERBY / ORDERBYDESC (ordenam o resultado, na ordem em que aparecem).
 *
 * Operador que o avaliador não conhece LANÇA erro. Antes casava com tudo: o teste passava com uma consulta que, na
 * instância, devolveria outras linhas (revisão de 12/2026). Quem precisar de um operador novo implementa aqui.
 */
export function filterRows(rows: Row[], query: string): Row[] {
  const order: { field: string; desc: boolean }[] = [];
  const blocks = query.split('^NQ').map((q) => {
    // "a^ORb" junta b ao termo anterior como alternativa (a OU b).
    const groups: string[][] = [];
    for (const t of q.split('^')) {
      if (!t || t === 'EQ') continue;
      const o = t.match(/^ORDERBY(DESC)?([a-z0-9_.]+)$/);
      if (o) { order.push({ field: o[2]!, desc: !!o[1] }); continue; }
      if (t.startsWith('ORDERBY')) throw new FakeQueryError(t, query);
      if (t.startsWith('OR') && groups.length) groups[groups.length - 1]!.push(t.slice(2));
      else groups.push([t]);
    }
    return groups;
  });
  const out = rows.filter((row) => blocks.some((groups) => groups.every((g) => g.some((t) => matchTerm(row, t, query)))));
  if (!order.length) return out;
  // Ordenação estável: empate fica na ordem das fixtures. Números comparam como números (order, record_checkpoint).
  const cmp = (a: string, b: string) => (NUMERIC.test(a) && NUMERIC.test(b) ? Number(a) - Number(b) : a < b ? -1 : a > b ? 1 : 0);
  return [...out].sort((x, y) => {
    for (const o of order) {
      const d = cmp(x[o.field] ?? '', y[o.field] ?? '');
      if (d) return o.desc ? -d : d;
    }
    return 0;
  });
}

/** Termo de consulta que o cliente de testes não sabe avaliar. */
export class FakeQueryError extends Error {
  constructor(public readonly term: string, public readonly query: string) {
    super(`FakeRestClient: termo de consulta não suportado "${term}" em "${query}"`);
    this.name = 'FakeQueryError';  }
}

const NUMERIC = /^-?\d+(?:\.\d+)?$/;
/** Campo (minúsculo, com dot-walking) + operador + valor. Operadores mais longos primeiro: NOT IN antes de IN, NOTLIKE antes de LIKE. */
const TERM = /^([a-z0-9_.]+)(NOT IN|NOTLIKE|NOT LIKE|ISNOTEMPTY|ISEMPTY|STARTSWITH|ENDSWITH|LIKE|IN|>=|<=|!=|>|<|=)([\s\S]*)$/;
/** INSTANCEOF começa por IN: sem isto, cairia na lista IN com o valor "STANCEOF...". */
const NOT_SUPPORTED = /^[a-z0-9_.]+INSTANCEOF/;

function matchTerm(row: Row, term: string, query: string): boolean {
  const m = NOT_SUPPORTED.test(term) ? null : term.match(TERM);
  if (!m) throw new FakeQueryError(term, query);
  const v = row[m[1]!] ?? '';
  const val = m[3]!;
  switch (m[2]) {
    case 'IN': return val.split(',').includes(v);
    case 'NOT IN': return !val.split(',').includes(v);
    case 'STARTSWITH': return v.startsWith(val);
    case 'ENDSWITH': return v.endsWith(val);
    case 'LIKE': return v.includes(val);
    case 'NOTLIKE': case 'NOT LIKE': return !v.includes(val);
    case 'ISEMPTY': return v === '';
    case 'ISNOTEMPTY': return v !== '';
    case '>=': return v >= val;
    case '<=': return v <= val;
    case '>': return v > val;
    case '<': return v < val;
    case '!=': return v !== val;
    default: return v === val;
  }
}
