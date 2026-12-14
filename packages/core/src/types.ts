/**
 * Tipos do motor. Identificadores em inglês; os rótulos em PT/EN ficam na interface.
 */

/** Linha devolvida pela Table API (sysparm_display_value=false). */
export type Row = Record<string, string>;

export interface Target {
  /** Tabela do registro (ex.: incident). */
  table: string;
  /** sys_id do registro; se ausente, usa `number`. */
  sysId?: string;
  /** Número do registro (INC0010001), para tabelas com campo number. */
  number?: string;
  /** Campo investigado. */
  field: string;
}

export interface InvestigationOptions {
  /** Segundos antes da mudança incluídos na janela de rastros. */
  windowBefore: number;
  /** Segundos depois da mudança incluídos na janela de rastros. */
  windowAfter: number;
  /** Quantas mudanças recentes do campo analisar. */
  maxChanges: number;
  /** Tempo máximo por fonte, em ms; estourou vira lacuna, não erro. */
  sourceTimeoutMs: number;
  /** Idioma do usuário para os rótulos de campo; inglês quando não informado. */
  language?: string;
  /** Retenção (segundos) das tabelas de rastro, de sys_auto_flush; mudanças mais antigas ganham aviso. */
  retention?: Partial<Record<'syslog_transaction' | 'sysevent', number>>;
}

export const DEFAULT_OPTIONS: InvestigationOptions = {
  windowBefore: 3,
  windowAfter: 15,
  maxChanges: 10,
  sourceTimeoutMs: 3000,
};

export type Grade = 'confirmed' | 'probable' | 'candidate';

export type EvidenceType =
  | 'br_async'
  | 'br_before'
  | 'br_after'
  | 'br_via_script_include'
  /** Regra que roda ao salvar outro registro (o pai, um problema) e grava neste por GlideRecord. */
  | 'br_other_record'
  | 'script_action'
  | 'ui_action'
  | 'scheduled_job'
  | 'flow'
  | 'workflow'
  | 'background_script'
  | 'user_action'
  | 'server_change'
  | 'assignment_rule'
  | 'data_lookup'
  | 'client_script'
  | 'ui_policy'
  | 'import_set'
  | 'unknown_background';

/** Fato verificável que soma pontos. `kind` indexa o peso em scoring.ts. */
export type FactKind =
  | 'trace_names_artifact'
  | 'execution_in_window'
  | 'references_field'
  | 'references_table'
  | 'user_matches'
  | 'form_value_differs'
  | 'form_value_equals'
  | 'new_checkpoint_same_second'
  | 'trace_identifies_mechanism'
  | 'job_schedule_matches'
  | 'no_user_transaction'
  | 'condition_true'
  | 'condition_false'
  | 'client_side_possible'
  | 'sets_same_value'
  | 'sets_other_value'
  | 'reads_only'
  | 'last_writer'
  | 'overwritten_later'
  | 'reacts_to_change'
  | 'no_trace'
  | 'api_write_on_record'
  | 'no_competing_automation'
  | 'no_step_writes_field'
  | 'integration_user'
  | 'not_referenced'
  | 'recorded_context'
  | 'recorded_contradicts'
  | 'tie_with_same_type';

export interface Fact {
  kind: FactKind;
  /** Fonte do fato (tabela consultada). */
  source: string;
  /** Descrição curta e verificável, ex.: "transação JOB: ASYNC às 01:37:02". */
  detail: string;
  points: number;
}

export interface Artifact {
  name: string;
  sysId?: string;
  table?: string;
}

export interface Evidence {
  type: EvidenceType;
  artifact: Artifact;
  grade: Grade;
  score: number;
  facts: Fact[];
  /** O que não pôde ser verificado (falta de acesso ou de dados). */
  gaps: string[];
}

/** Um passo do que aconteceu no registro perto da mudança, para a aba Rastro. */
export type TraceKind = 'form' | 'ui_action' | 'async' | 'job' | 'api' | 'background_script' | 'event' | 'flow' | 'workflow' | 'change' | 'write';

/** Um campo gravado numa mesma atualização (checkpoint). */
export interface FieldWrite { field: string; oldValue: string; newValue: string }

export interface TraceItem {
  /** UTC, "YYYY-MM-DD HH:mm:ss". */
  at: string;
  kind: TraceKind;
  /** Nome legível: regra, job, evento, flow ou "antigo → novo". */
  label: string;
  user?: string;
  /** Tabela de onde veio. */
  source: string;
  /** Valor do campo enviado pelo formulário, quando houver. */
  sent?: string;
  /** Marca o passo ligado à causa mais provável. */
  cause?: boolean;
  /** Registro de origem na instância, para abrir o passo no ServiceNow. */
  ref?: { table: string; sysId?: string; query?: string };
  /** 'change' e 'write': outros campos gravados na mesma atualização. */
  fields?: FieldWrite[];
  /** 'write': checkpoint da atualização. */
  checkpoint?: number;
}

export interface Change {
  /** Instante da auditoria, UTC, "YYYY-MM-DD HH:mm:ss". */
  at: string;
  oldValue: string;
  newValue: string;
  user: string;
  checkpoint: number;
  evidence: Evidence[];
  /** Avisos sobre esta mudança, ex.: rastros de execução já expirados pela retenção. */
  notes: string[];
  /** O que rodou no registro de windowBefore a windowAfter segundos em volta da mudança, em ordem. */
  trace: TraceItem[];
  /** Passos da janela que ficaram fora do rastro por excesso (registros muito movimentados). */
  traceOmitted?: number;
}

export interface UnauditedUpdates {
  count: number;
  lastUpdatedOn: string;
  lastUpdatedBy: string;
  clues: string[];
  /** Fluxo que rodou no mesmo segundo da gravação (sys_flow_context do registro), quando há um só candidato exato. */
  flow?: { name: string; state: string; at: string };
  /** Mais de um fluxo no mesmo segundo: a ferramenta não escolhe, lista todos. */
  flowCandidates?: string[];
  /** Último valor do campo que o formulário gravou (log de transações), antes da gravação sem auditoria. */
  before?: string;
  /** Valor atual do campo no registro. */
  after?: string;
}

/** Um registro da instância perto da gravação sem auditoria. */
export interface UnauditedEvent {
  /** UTC, "AAAA-MM-DD hh:mm:ss". */
  at: string;
  /** form: envio de formulário; flow: fluxo do registro; value: mudança de valor sem formulário (intervalo, sem autor). */
  kind: 'form' | 'flow' | 'value';
  /** Quem enviou o formulário (user_name); vazio para fluxo. */
  who: string;
  /** Formulário: valor do campo ao abrir (texto exibido quando há). Ausente quando o envio não trouxe o campo. */
  from?: string;
  /** Formulário: valor enviado. Ausente quando o formulário não enviou o campo. */
  to?: string;
  /** Formulário: o valor enviado é diferente do valor ao abrir. */
  changed?: boolean;
  /** Fluxo: nome, estado e sys_id do contexto (link para o ServiceNow). */
  name?: string;
  state?: string;
  sysId?: string;
  /** Mudança sem formulário: valores crus (o texto vai em from/to), início do intervalo e fluxos que rodaram nele. */
  fromRaw?: string;
  toRaw?: string;
  since?: string;
  candidates?: { name: string; at: string; sysId?: string }[];
}

/**
 * Estado de uma fonte depois de uma consulta. `expired`: a instância respondeu 401 mesmo depois de renovar o token, ou
 * seja, a sessão acabou. Não é falta de permissão (`denied`, 403): a fonte volta a responder depois do login, e por isso
 * nunca fica guardada como recusa.
 */
export type AccessState = 'ok' | 'denied' | 'empty' | 'no_filter' | 'timeout' | 'unknown' | 'expired';

/** A fonte não respondeu (prazo, erro, sessão expirada): o resultado sem ela pode estar incompleto. Negado não entra. */
export function unanswered(access: AccessState | undefined): boolean {
  return access === 'timeout' || access === 'unknown' || access === 'expired';
}

export interface StaticSuspects {
  businessRules: { name: string; sysId: string; when: string; order: string; table: string }[];
  viaScriptInclude: { businessRule: string; scriptInclude: string; scriptIncludeSysId: string }[];
  scriptIncludes: { name: string; sysId: string }[];
  /** Client scripts que gravam o campo (setValue), da hierarquia de tabelas. */
  clientScripts?: { name: string; sysId: string; type: string; trigger: string; table: string }[];
  /** Data lookups que definem o campo. */
  dataLookups?: { name: string; sysId: string }[];
  /** Regras de atribuição ativas (só para assignment_group / assigned_to). */
  assignmentRules?: { name: string; sysId: string; table: string }[];
  /** UI actions cujo script referencia o campo. */
  uiActions?: { name: string; sysId: string; table: string }[];
}

export interface Investigation {
  target: Target & { sysId: string; display: string; title?: string };
  /** Rótulo legível de cada valor do campo (choice ou registro referenciado), quando a instância deixa ler. */
  labels: Record<string, string>;
  /** Rótulo do campo no formulário (ex.: business_service → Service). */
  fieldLabel?: string;
  /** Campo com dot-walking (u_solicitacao.number): o caminho pedido e as referências seguidas até o registro investigado. */
  dotWalk?: { from: { table: string; sysId: string }; path: string; via: { table: string; field: string }[] };
  /** Tabela referenciada, quando o campo é uma referência (os valores são sys_ids dela). */
  refTable?: string;
  /** Nomes como no formulário dos outros campos citados no rastro (rótulo, texto dos valores, tabela referenciada). */
  display?: import('./display').DisplayNames;
  tables: string[];
  changes: Change[];
  unaudited: UnauditedUpdates | null;
  suspects: StaticSuspects;
  access: Record<string, AccessState>;
  /** Fontes negadas ou vazias que limitam o resultado, por nome técnico. */
  gaps: string[];
  /**
   * De onde vieram as mudanças quando não foi da auditoria: 'history' = histórico do formulário (quem não lê
   * sys_audit). `historyFields` são os campos que esse histórico mostra; fora deles, o Trail não vê mudança nenhuma.
   */
  auditFrom?: 'history';
  historyFields?: string[];
  /** O campo investigado não aparece no histórico do formulário: sem auditoria, não há como ver as mudanças dele. */
  fieldNotInHistory?: boolean;
  /** As mudanças do campo vieram do histórico guardado do registro (sys_history_line), por estar fora do Activity Stream. */
  historyLines?: boolean;
  /**
   * As mudanças do campo foram reconstruídas a partir das gravações de formulário que a instância guardou, quando nem a
   * auditoria nem o histórico do formulário trazem o campo. Só mostra o que bate com o valor atual do registro; pode
   * faltar alguma gravação (fora do formulário clássico, ou com texto longo cortado).
   */
  transactionChain?: boolean;
  /** Sem auditoria: envios de formulário e fluxos do registro, em ordem (o que a instância registrou, sem conclusão). */
  recordEvents?: UnauditedEvent[];
  /** Mudanças mais antigas do campo que não foram analisadas (só as `maxChanges` mais recentes são). */
  olderChanges?: number;
  /** Retenção das fontes de rastro nesta instância, em dias (sys_auto_flush), quando foi lida. */
  retentionDays?: Partial<Record<string, number>>;
  /** A auditoria do registro tem mais linhas que o limite lido: só as mais recentes entraram na análise. */
  auditTruncated?: boolean;
  /** Regras ativas que gravam este campo com valores diferentes e podem rodar juntas. */
  conflicts?: import('./conflicts').RuleConflict[];
  /** Duas automações trocando o valor do campo entre si. */
  pingPong?: import('./pingpong').PingPong;
  timing: { totalMs: number; calls: number };
}

export class RecordNotFoundError extends Error {
  constructor(public readonly target: Target) {
    super('Record not found or not readable');
    this.name = 'RecordNotFoundError';
  }
}

/**
 * A consulta do registro não teve resposta útil (estourou o prazo ou a instância respondeu com erro, como 500).
 * Diferente de RecordNotFoundError: o registro pode existir e ser legível; vale tentar de novo.
 * A mensagem começa sempre com "Record unavailable" (é por ela que a extensão reconhece o caso).
 */
export class RecordUnavailableError extends Error {
  constructor(public readonly target: Target, public readonly reason: 'timeout' | 'error', public readonly status?: number) {
    super(`Record unavailable: the instance did not answer (${reason === 'timeout' ? 'timeout' : `HTTP ${status ?? '?'}`})`);
    this.name = 'RecordUnavailableError';
  }
}

/** Consulta do registro sem resposta útil: estourou o prazo ou veio erro que não é 401/403 (o 401 do registro tem tratamento próprio). */
export function recordUnanswered(access: AccessState): boolean {
  return access === 'timeout' || access === 'unknown';
}
