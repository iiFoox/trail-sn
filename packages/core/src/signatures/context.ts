import type { Evidence, EvidenceType, Artifact, Fact, InvestigationOptions, Row } from '../types';

/** Metadados da tabela, carregados uma vez e cacheáveis por instância+tabela. */
export interface TableMeta {
  tables: string[];
  /** Tabela onde a instância grava o contexto de cada gravação (app do Trail), se existir. */
  recorder?: string;
  businessRules: Row[];
  /** BRs cujo script ou template referencia o campo. */
  brField: Row[];
  scriptIncludes: Row[];
  /** Script includes que referenciam o campo. */
  siField: Row[];
  /** Pares BR → script include quando a BR instancia um SI que escreve no campo. */
  /** `arg`: a BR passa o nome do campo como texto para um método genérico do SI (que grava por nome dinâmico). */
  /** As regras da tabela não carregaram por inteiro (tempo esgotado): "nenhuma automação concorrente" não pode ser afirmado. */
  incomplete?: boolean;
  /** A lista de regras bateu no limite da consulta: há regras da tabela que não foram lidas (e `incomplete` vem junto). */
  rulesCut?: boolean;
  /** A busca dos script includes chamados pelas regras bateu no limite: algum pode não ter sido lido (`incomplete` vem junto). */
  siCut?: boolean;
  /** Quando as regras foram lidas da instância (UTC, "AAAA-MM-DD hh:mm:ss"): o cache confere se alguma mudou depois. */
  loadedAt?: string;
  brViaSi: { br: Row; si: Row; arg?: { call: string; value?: string } }[];
}

/** Rastros de execução carregados para uma mudança. */
export interface Traces {
  transactions: Row[];
  events: Row[];
  /** Script actions dos eventos encontrados (por event_name). */
  scriptActions: Row[];
  flows: Row[];
  workflows: Row[];
  /** Jobs resolvidos a partir de transações "JOB: <nome>". */
  jobsByName: Row[];
  /** UI actions resolvidas a partir de sys_action=<sys_id> nas transações de formulário. */
  uiActions: Row[];
  /** Jobs que citam a tabela e o campo (só consultados quando não há transação do usuário). */
  jobsByScript: Row[];
  /** Regras de atribuição ativas da hierarquia (só para assignment_group / assigned_to). */
  assignmentRules: Row[];
  /** Client scripts ativos da hierarquia que citam o campo (só carregados quando houve formulário). */
  clientScripts: Row[];
  /** Contexto gravado na hora pela própria instância (app do Trail / protótipo): linhas desta gravação. */
  recorded?: Row[];
  /** BRs das tabelas de outros registros salvos no instante que abrem esta tabela por GlideRecord e citam o campo. */
  crossRules?: Row[];
  /** Aberturas da lista da tabela pela pessoa nos 30 min antes da mudança (edição na lista não registra transação). */
  listViews?: Row[];
  /** UI policies com script (Run scripts) que gravam o campo: uma linha por ramo (`branch` 'true' ou 'false'). */
  uiPolicies?: Row[];
  /** Data lookups ativos que definem o campo, com os campos de entrada. */
  /** Passos dos flows que rodaram no registro (definição): o que cada um grava. */
  /** Linhas de import set transformadas neste registro perto da mudança. */
  importRows?: Row[];
  /** Mapeamentos do transform map para o campo investigado (sys_transform_entry). */
  transformEntries?: Row[];
  transformMapsLoaded?: boolean;
  /** Scripts do transform map que citam o campo (onBefore etc.; `when: 'map'` = script do próprio mapa). */
  transformScripts?: Row[];
  /** Linhas de staging (valores de origem) das importações do registro. */
  stageRows?: Row[];
  /** Usuários da auditoria: nome e se é conta de integração (só API / integração interna). */
  users?: Record<string, { name: string; integration: boolean; sysId?: string }>;
  flowSteps?: { flow: string; order: string; action: string; table: string; writes: Record<string, string>; subflow?: string }[];
  dataLookups: {
    name: string; sysId: string; runOnForm: boolean; runOnUpdate: boolean; inputs: string[];
    /** Campos de entrada: no registro (source) e na tabela do lookup (matcher); exact=false aceita coluna vazia como curinga. */
    match?: { source: string; matcher: string; exact: boolean }[];
    /** Coluna da tabela do lookup que define o campo investigado. */
    setColumn?: string;
    /** Linhas ativas da tabela do lookup cujo valor definido é um dos valores gravados; null = não consultado. */
    rows?: Row[] | null;
  }[];
}

export interface ChangeContext {
  table: string;
  field: string;
  sysId: string;
  /** Linha de sys_audit da mudança. */
  audit: Row;
  at: string;
  user: string;
  checkpoint: number;
  /** Auditoria agrupada por checkpoint, para detectar atualizações encadeadas. */
  checkpoints: Record<string, Row[]>;
  meta: TableMeta;
  traces: Traces;
  opts: InvestigationOptions;
  /** Valores atuais do registro para os campos citados nas condições das BRs candidatas. */
  record: Record<string, string>;
  /** A gravação criou o registro (insert) ou alterou (update). */
  operation?: 'insert' | 'update';
  /** Quem investiga não lê syslog_transaction: a falta de transação não prova nada (não é "segundo plano"). */
  txDenied?: boolean;
}

/** Uma assinatura recebe os dados carregados e devolve evidências. Nunca faz chamada própria. */
export type Signature = (ctx: ChangeContext) => Evidence[];

export function evidence(type: EvidenceType, artifact: Artifact, facts: Fact[], gaps: string[] = []): Evidence {
  return { type, artifact, facts, gaps, grade: 'candidate', score: 0 };
}

export const isSystemUser = (u: string): boolean => !u || u === 'system' || u === 'guest';
