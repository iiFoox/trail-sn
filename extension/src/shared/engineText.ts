/**
 * O motor (packages/core) escreve as lacunas em português e os estados das fontes em código ("denied", "timeout").
 * Aqui esses textos viram o que a pessoa lê: em inglês quando a interface está em inglês, e os códigos em palavras nas
 * duas línguas. Frase que o motor ganhar e não estiver aqui aparece como veio (em português), sem quebrar nada.
 *
 * Além das lacunas, entram os detalhes dos fatos (`facts[].detail`), os motivos da previsão (`why` do "E se?"), os
 * pedaços de "quando roda" do mapa do campo (`when`) e os poucos nomes que o motor inventa ("(desconhecido)").
 * Horários ficam como vieram (grupo capturado): quem chama (`localizeTimes`) põe no fuso de quem lê depois.
 */
import { getPrefs, type Lang } from './prefs';

/** Texto em inglês: com `$1`, `$2`... no lugar dos valores, ou uma função quando um valor também precisa de tradução. */
type Rep = string | ((...g: string[]) => string);

/** Nome que o motor dá à ação de um passo de flow sem tipo nem comentário (investigate.ts, `flowSteps`). */
const action = (a: string) => (a === 'Ação' ? 'Action' : a);
/** Valor vazio gravado por um passo de flow (flowAndWorkflow.ts). */
const stepValue = (v: string) => (v === 'vazio' ? 'empty' : v);

/**
 * Frases do motor, agrupadas pelo arquivo que as escreve. Dentro de cada grupo, a mais específica vem antes da mais
 * geral; o que é geral demais para ficar no grupo do seu arquivo está no fim da lista.
 */
const SENTENCES: [RegExp, Rep][] = [
  // ---------- investigate.ts ----------
  [/^está desativado hoje; foi alterado em (.+), depois da mudança \(confira se estava ativo na hora\)$/, 'is inactive today; it was changed on $1, after the change (check whether it was active at the time)'],
  [/^(.+) não respondeu: uma automação dessa fonte pode ter feito a mudança$/, '$1 did not respond: an automation from this source may have made the change'],
  [/^o log de transações desta janela veio cortado \((\d+) linhas\): a transação que fez a mudança pode ter ficado de fora$/, 'the transaction log for this window was cut off ($1 rows): the transaction that made the change may have been left out'],
  [/^mudança deduzida: nenhum formulário enviou este valor; o horário é o do fluxo do intervalo, ou o fim do intervalo$/, 'inferred change: no form sent this value; the time is that of the flow in the interval, or the end of the interval'],
  [/^reconstruída a partir das gravações de formulário guardadas: pode faltar alguma gravação$/, 'rebuilt from the stored form saves: a save may be missing'],
  [/^a auditoria \(sys_audit\) não respondeu e foi usado o histórico do formulário, que não mostra tudo o que as regras gravaram$/, 'the audit (sys_audit) did not respond and the form history was used, which does not show everything the rules wrote'],
  [/^janela com muitas gravações: parte pode ter ficado de fora$/, 'window with many saves: some may have been left out'],
  // Rótulo de um passo do rastro (`trace[].label`).
  [/^Update Selected \(lista\)$/, 'Update Selected (list)'],

  // ---------- txLog.ts ----------
  [/^dois submits com sys_modCount (\S+)$/, 'two submits with sys_modCount $1'],
  [/^submit sem valor original$/, 'submit without the original value'],
  [/^o valor original não é o que o submit anterior deixou$/, 'the original value is not what the previous submit left'],
  [/^valor longo cortado: aparece só o começo$/, 'long value cut off: only the beginning is shown'],
  [/^o último valor não bate com o valor atual do registro$/, 'the last value does not match the current value of the record'],

  // ---------- scoring.ts ----------
  [/^(\d+) candidatos do mesmo tipo com a mesma pontuação$/, '$1 candidates of the same type with the same score'],

  // ---------- signatures/index.ts ----------
  [/^o valor que chegou na requisição era outro: uma regra do servidor mudou o campo ao gravar$/, 'the value that arrived in the request was different: a server rule changed the field on save'],
  [/^o contexto gravado na hora mostra que o servidor mudou o campo nesta gravação$/, 'the context recorded at write time shows that the server changed the field in this save'],
  [/^o campo chegou assim na requisição \(API, (.*)\)$/, 'the field arrived like this in the request (API, $1)'],
  [/^o campo chegou assim na requisição \(formulário, (.*)\)$/, 'the field arrived like this in the request (form, $1)'],
  [/^o campo chegou assim na requisição: nenhuma regra do servidor o mudou$/, 'the field arrived like this in the request: no server rule changed it'],
  [/^gravado dentro do job "(.+)"$/, 'written inside the job "$1"'],
  [/^gravado por um processo de fundo \(sem sessão interativa\), não por uma pessoa$/, 'written by a background process (no interactive session), not by a person'],
  [/^gravado por um processo de fundo \((.+)\), não por uma pessoa$/, 'written by a background process ($1), not by a person'],
  [/^gravado em nome de (.+)$/, 'written on behalf of $1'],
  [/^seus papéis não leem as transações \(syslog_transaction\): não dá para confirmar se foi pelo formulário, pela API ou por uma regra$/, 'your roles cannot read the transactions (syslog_transaction): it is not possible to confirm whether it came from the form, the API or a rule'],
  // Nome do candidato quando não há artefato (`artifact.name`).
  [/^\(automação\)$/, '(automation)'],

  // ---------- signatures/asyncBusinessRule.ts ----------
  [/^job ASYNC "(.+)" às (.*)$/, 'ASYNC job "$1" at $2'],
  [/^BR da tabela (.*)$/, 'business rule on table $1'],
  [/^o script ou template referencia "(.+)"$/, 'the script or template references "$1"'],
  [/^o código da regra não cita "(.+)"$/, 'the rule code does not mention "$1"'],

  // ---------- signatures/backgroundScript.ts ----------
  [/^transação \/sys\.scripts\.do$/, '/sys.scripts.do transaction'],
  [/^executado às (.*)$/, 'run at $1'],
  [/^por (.+)$/, 'by $1'],
  [/^o código executado não fica registrado$/, 'the code that was run is not recorded'],

  // ---------- signatures/flowAndWorkflow.ts ----------
  [/^contexto do flow no registro, estado (.*)$/, 'flow context on the record, state $1'],
  [/^contexto do workflow no registro, estado (.*)$/, 'workflow context on the record, state $1'],
  [/^o subflow "(.+)", passo (\S+) \((.*)\) grava (\S+) = (.*)$/, (sub, n, a, f, v) => `subflow "${sub}", step ${n} (${action(a)}) writes ${f} = ${stepValue(v)}`],
  [/^o passo (\S+) \((.*)\) grava (\S+) = (.*)$/, (n, a, f, v) => `step ${n} (${action(a)}) writes ${f} = ${stepValue(v)}`],
  [/^o passo grava exatamente "(.*)"$/, 'the step writes exactly "$1"'],
  [/^o passo grava "(.*)", não "(.*)"$/, 'the step writes "$1", not "$2"'],
  [/^nenhum dos (\d+) passos do flow grava "(.+)"$/, 'none of the $1 flow steps writes "$2"'],
  [/^os passos do flow não puderam ser lidos; verificar a ação no contexto$/, 'the flow steps could not be read; check the action in the context'],
  // Pedaço do nome do candidato (`artifact.name`): "<flow> · subflow <nome> · passo 3 (Update Record)".
  [/^passo (\S+) \((.*)\)$/, (n, a) => `step ${n} (${action(a)})`],

  // ---------- signatures/importSet.ts ----------
  [/^linha da importação (.*) transformada às (.*) \((.*)\)$/, 'row of import set $1 transformed at $2 ($3)'],
  [/^o transform map calcula "(.+)" por script$/, 'the transform map computes "$1" by script'],
  [/^o transform map grava "(.+)" a partir de "(.*)"$/, 'the transform map writes "$1" from "$2"'],
  [/^a linha importada trouxe "(.*)", não "(.*)": algo no servidor mudou o valor ao gravar$/, 'the imported row brought "$1", not "$2": something on the server changed the value on save'],
  [/^a linha importada trouxe "(.*)"$/, 'the imported row brought "$1"'],
  [/^o script do transform map grava "(.+)"$/, 'the transform map script writes "$1"'],
  [/^o script (\S+) do transform map grava "(.+)"$/, 'the transform map $1 script writes "$2"'],
  [/^o script grava (".*"), não "(.*)"$/, 'the script writes $1, not "$2"'],
  [/^o transform map não grava "(.+)" \(nem por mapeamento nem por script\); outra regra reagiu à importação$/, 'the transform map does not write "$1" (neither by mapping nor by script); another rule reacted to the import'],
  [/^importação rodada por (.+)$/, 'import run by $1'],

  // ---------- signatures/otherRecord.ts ----------
  [/^(\S+) (\S+) foi salvo às (.*?) por (.*)$/, '$1 $2 was saved at $3 by $4'],
  [/^a regra abre (\S+) por GlideRecord$/, 'the rule opens $1 through GlideRecord'],
  [/^e grava "(.+)"$/, 'and writes "$1"'],
  [/^o código cita este registro pelo sys_id$/, 'the code references this record by sys_id'],
  [/^este registro aponta para o (\S+) salvo pelo campo (.+)$/, 'this record points to the saved $1 through the $2 field'],
  [/^este registro não aponta para o (\S+) salvo \((.*)\)$/, 'this record does not point to the saved $1 ($2)'],
  [/^o código grava (".*"), não este valor$/, 'the code writes $1, not this value'],
  [/^o código traz exatamente o valor gravado$/, 'the code contains exactly the value written'],
  [/^quem salvou o (\S+) é quem aparece nesta mudança \((.*)\)$/, 'whoever saved the $1 is the one shown in this change ($2)'],
  [/^a regra roda ao salvar (\S+) (\S+); as condições dela não foram avaliadas para aquele registro$/, 'the rule runs when $1 $2 is saved; its conditions were not evaluated for that record'],
  [/^não deu para ligar este registro ao (\S+) salvo: a regra não cita este sys_id nem busca por um campo dele$/, 'could not link this record to the saved $1: the rule neither references this sys_id nor queries by one of its fields'],

  // ---------- signatures/sameTransaction.ts ----------
  [/^a gravação veio no mesmo segundo da anterior, e uma regra after\/async que grava este campo pode ter gravado em seguida$/, 'the save came in the same second as the previous one, and an after/async rule that writes this field may have written right after'],
  [/^a condição da regra vale para este registro \(valores atuais\)$/, 'the rule condition holds for this record (current values)'],
  [/^a condição da regra não vale para este registro \(valores atuais\)$/, 'the rule condition does not hold for this record (current values)'],
  [/^a importação \((.*)\) mandou "(.*)" e a regra grava "(.*)" ao salvar$/, 'the import ($1) sent "$2" and the rule writes "$3" on save'],
  [/^rodou dentro da gravação feita pela importação \((.*)\)$/, 'ran inside the save made by the import ($1)'],
  [/^rodou dentro da gravação feita por "(.*)" \(update\(\) numa regra after\)$/, 'ran inside the save made by "$1" (update() in an after rule)'],
  [/^rodou dentro de uma gravação feita por automação$/, 'ran inside a save made by an automation'],
  [/^lote (\S+) às (.*)$/, 'batch $1 at $2'],
  [/^(.+) é uma conta de integração \(só API\)$/, '$1 is an integration account (API only)'],
  [/^nenhuma automação ativa explica este valor$/, 'no active automation explains this value'],
  [/^gravação por um lote da Batch API: o lote não registra quais registros alterou, então a ligação com este registro vem do horário e do usuário$/, 'written by a Batch API batch: the batch does not record which records it changed, so the link to this record comes from the time and the user'],
  [/^(.+) abriu a lista (\S*) às (.*?) \((\d+) min antes\)$/, '$1 opened the list $2 at $3 ($4 min earlier)'],
  [/^(.+) abriu a lista (\S*) às (.*)$/, '$1 opened the list $2 at $3'],
  [/^a auditoria registra (.+) como autor$/, 'the audit records $1 as the author'],
  [/^edição direto na lista: o ServiceNow não registra transação para ela; a ligação vem do autor na auditoria e da lista aberta pouco antes$/, 'edit directly in the list: ServiceNow does not record a transaction for it; the link comes from the author in the audit and the list opened shortly before'],
  [/^referencia "(.+)"$/, 'references "$1"'],
  [/^BR da hierarquia de (.*)$/, 'business rule in the $1 hierarchy'],
  [/^nenhum registro de execução no instante da mudança \(pode ter expirado\)$/, 'no execution record at the moment of the change (it may have expired)'],
  [/^regra da tabela (.*)$/, 'rule on table $1'],
  [/^a regra atribui outro valor$/, 'the rule assigns a different value'],
  [/^a regra atribui exatamente o valor gravado$/, 'the rule assigns exactly the value written'],
  [/^checkpoint (\S+) gravado no mesmo segundo do (\S+)$/, 'checkpoint $1 written in the same second as $2'],
  [/^BR assíncrona rápida: não deixou transação de job; a ligação vem do código e do horário$/, 'fast async BR: it left no job transaction; the link comes from the code and the time'],
  [/^passa "(.+)" para (.+)$/, 'passes "$1" to $2'],
  [/^o client script altera "(.+)"$/, 'the client script changes "$1"'],
  [/^client script da tabela (.*)$/, 'client script on table $1'],
  [/^onChange do campo que mudou$/, 'onChange of the field that changed'],
  [/^roda em todo salvamento pelo formulário$/, 'runs on every save from the form'],
  [/^o navegador não registra se a pessoa digitou ou se o script preencheu$/, 'the browser does not record whether the person typed it or the script filled it in'],
  [/^o script da UI policy altera "(.+)"$/, 'the UI policy script changes "$1"'],
  [/^UI policy da tabela (.*)$/, 'UI policy on table $1'],
  [/^a condição da UI policy vale para este registro$/, 'the UI policy condition holds for this record'],
  [/^a condição da UI policy não vale para este registro, e o script do "senão" roda$/, 'the UI policy condition does not hold for this record, and the "Execute if false" script runs'],
  [/^a condição da UI policy não vale para este registro$/, 'the UI policy condition does not hold for this record'],
  [/^a condição da UI policy vale, então o script do "senão" não roda$/, 'the UI policy condition holds, so the "Execute if false" script does not run'],
  [/^o navegador não registra se a pessoa digitou ou se a UI policy preencheu$/, 'the browser does not record whether the person typed it or the UI policy filled it in'],
  [/^uma linha da tabela do lookup produz exatamente este valor para este registro$/, 'a row in the lookup table produces exactly this value for this record'],
  [/^nenhuma linha da tabela do lookup produz este valor para este registro$/, 'no row in the lookup table produces this value for this record'],
  [/^o data lookup define "(.+)"$/, 'the data lookup sets "$1"'],
  [/^data lookup da tabela (.*)$/, 'data lookup on table $1'],
  [/^roda ao mudar o formulário \(no navegador\)$/, 'runs when the form changes (in the browser)'],
  [/^o navegador não registra se a pessoa digitou ou se o data lookup preencheu$/, 'the browser does not record whether the person typed it or the data lookup filled it in'],
  [/^o campo da condição da regra mudou na mesma gravação$/, 'the field in the rule condition changed in the same save'],
  [/^(.+) mudou na mesma gravação e dispara o script$/, '$1 changed in the same save and triggers the script'],
  [/^(.+) mudou na mesma gravação e a UI policy reage$/, '$1 changed in the same save and the UI policy reacts'],
  [/^(.+) mudou na mesma gravação$/, '$1 changed in the same save'],
  [/^o formulário enviou exatamente o novo valor$/, 'the form sent exactly the new value'],
  [/^o formulário enviou outro valor; o servidor alterou ao salvar$/, 'the form sent a different value; the server changed it on save'],
  [/^salvo às (.*?) por (.+)$/, 'saved at $1 by $2'],
  [/^salvo às (.*)$/, 'saved at $1'],
  [/^salvo pelo Workspace às (.*)$/, 'saved from the Workspace at $1'],
  [/^algo pode ter preenchido o campo no navegador antes de salvar$/, 'something may have filled the field in the browser before saving'],
  [/^um client script do Workspace pode ter preenchido o campo antes de salvar$/, 'a Workspace client script may have filled the field before saving'],
  [/^gravado como "system" dentro do salvamento de outra pessoa$/, 'written as "system" inside another person\'s save'],
  [/^gravado como "(.*)" dentro do salvamento de (.+)$/, 'written as "$1" inside the save by $2'],
  [/^nenhuma BR before, data lookup ou regra de atribuição ativa explica o campo; verificar outras automações$/, 'no active before BR, data lookup or assignment rule explains the field; check other automations'],
  [/^sem envio de formulário para comparar o valor enviado$/, 'no form submission to compare the value sent'],
  [/^(.+) salvou este registro pelo Workspace no mesmo instante$/, '$1 saved this record from the Workspace at the same moment'],
  [/^(.+) gravou este registro pela API no mesmo instante$/, '$1 wrote this record through the API at the same moment'],
  [/^as regras e client scripts que citam o campo não se aplicam a este registro$/, 'the rules and client scripts that mention the field do not apply to this record'],
  [/^as regras que citam o campo não se aplicam a este registro$/, 'the rules that mention the field do not apply to this record'],
  [/^nenhuma automação ativa grava este campo$/, 'no active automation writes this field'],
  [/^o Workspace não registra os valores enviados; a conclusão vem das regras que poderiam ter gravado este valor$/, 'the Workspace does not record the values sent; the conclusion comes from the rules that could have written this value'],
  [/^o corpo da requisição não fica registrado; a conclusão vem de não haver outra automação capaz de gravar este valor$/, 'the request body is not recorded; the conclusion comes from there being no other automation able to write this value'],
  [/^gravação pela API e uma automação do servidor também pode ter gravado este campo; o corpo da requisição não fica registrado$/, 'written through the API, and a server automation may also have written this field; the request body is not recorded'],
  [/^gravação pela API e (\d+) automações do servidor também podem ter gravado este campo; o corpo da requisição não fica registrado$/, 'written through the API, and $1 server automations may also have written this field; the request body is not recorded'],
  [/^gravação pela API: o corpo da requisição não fica registrado, então o valor enviado não pode ser conferido$/, 'written through the API: the request body is not recorded, so the value sent cannot be checked'],
  // Nome do candidato quando o servidor mudou o valor e nenhuma regra explica (`artifact.name`).
  [/^BR before, data lookup ou regra de atribuição$/, 'Before BR, data lookup or assignment rule'],

  // ---------- signatures/scheduledJob.ts ----------
  [/^transação JOB "(.+)" às (.*)$/, 'JOB transaction "$1" at $2'],
  [/^o script referencia "(.+)"$/, 'the script references "$1"'],
  [/^o script cita "(.+)"$/, 'the script mentions "$1"'],
  [/^horário programado \((.*)\) coincide com a mudança$/, 'scheduled time ($1) matches the change'],
  [/^executa como "(.*)"$/, 'runs as "$1"'],
  [/^horário do job não confirmado$/, 'job schedule not confirmed'],

  // ---------- signatures/scriptAction.ts ----------
  [/^evento "(.*)" processado às (.*)$/, 'event "$1" processed at $2'],
  [/^o script não cita o campo; provavelmente roda em toda atualização$/, 'the script does not mention the field; it probably runs on every update'],

  // ---------- signatures/scriptFacts.ts ----------
  [/^a condição "(.*)" não vale nesta gravação$/, 'the condition "$1" does not hold in this save'],
  [/^a condição "(.*)" vale nesta gravação$/, 'the condition "$1" holds in this save'],
  [/^as ações da regra gravam "(.*)", não "(.*)"$/, 'the rule actions write "$1", not "$2"'],
  [/^as ações da regra gravam "(.*)"$/, 'the rule actions write "$1"'],
  [/^o código cita "(.+)" mas não grava nele$/, 'the code mentions "$1" but does not write to it'],
  [/^o trecho que grava "(.+)" depende de "(.*)", que não vale nesta gravação$/, 'the part that writes "$1" depends on "$2", which does not hold in this save'],
  [/^a condição do trecho que grava o campo vale nesta gravação$/, 'the condition of the part that writes the field holds in this save'],
  [/^o código grava "(.*)" neste campo$/, 'the code writes "$1" to this field'],
  [/^o código grava (".*"), não "(.*)"$/, 'the code writes $1, not "$2"'],
  [/^reage à mudança de "(.+)", que mudou nesta mesma gravação$/, 'reacts to the change of "$1", which changed in this same save'],
  [/^order (\S+): é a última das regras before a gravar este campo$/, 'order $1: it is the last of the before rules to write this field'],
  [/^order (\S+): roda antes de "(.+)" \(order (\S+)\), que grava depois$/, 'order $1: runs before "$2" (order $3), which writes later'],
  [/^também rodou \(order (\S+)\), mas "(.+)" \(order (\S+)\) gravou depois$/, 'also ran (order $1), but "$2" (order $3) wrote later'],

  // ---------- signatures/uiAction.ts ----------
  [/^sys_action=(\S+) às (.*)$/, 'sys_action=$1 at $2'],
  [/^botão clicado às (.*)$/, 'button clicked at $1'],
  [/^clique de (.+)$/, 'click by $1'],
  [/^o script do botão não cita o campo; o valor pode ter vindo do formulário$/, 'the button script does not mention the field; the value may have come from the form'],

  // ---------- signatures/unknownBackground.ts ----------
  [/^nenhuma transação do usuário na janela$/, 'no transaction by the user in the window'],
  [/^verificar jobs, integrações MID e importações do horário$/, 'check jobs, MID integrations and imports at that time'],
  [/^\(desconhecido\)$/, '(unknown)'],

  // ---------- preview.ts (`why` dos passos e das regras que não rodam, no "E se?") ----------
  [/^a condição do script não vale com este valor$/, 'the script condition does not hold with this value'],
  [/^roda no navegador quando "(.+)" muda$/, 'runs in the browser when "$1" changes'],
  [/^a condição deixa de valer e o script do "senão" roda$/, 'the condition stops holding and the "Execute if false" script runs'],
  [/^a condição passa a valer e o script roda$/, 'the condition starts to hold and the script runs'],
  [/^"(.+)" é entrada do lookup: recalcula no formulário$/, '"$1" is an input of the lookup: it recalculates on the form'],
  [/^"(.+)" é entrada do lookup: recalcula ao gravar$/, '"$1" is an input of the lookup: it recalculates on save'],
  [/^o filtro da regra não vale com este valor$/, 'the rule filter does not hold with this value'],
  [/^a condição da regra não vale com este valor$/, 'the rule condition does not hold with this value'],
  [/^o trecho que grava depende de uma condição que não vale$/, 'the part that writes depends on a condition that does not hold'],
  [/^reage à mudança de (.+)$/, 'reacts to the change of $1'],
  [/^atribui quando a condição vale e o campo está vazio$/, 'assigns when the condition holds and the field is empty'],
  [/^o gatilho do flow passa a valer com este valor$/, 'the flow trigger starts to hold with this value'],

  // ---------- fieldMap.ts (pedaços de `when`, separados por " · ") ----------
  [/^sempre$/, 'always'],
  [/^(onChange|onCellEdit) de (.+)$/, '$1 of $2'],
  [/^ao mudar uma entrada no formulário$/, 'when an input changes on the form'],
  [/^ao gravar$/, 'on save'],
  [/^com o campo vazio$/, 'when the field is empty'],
  [/^botão$/, 'button'],
  [/^importação \(valor calculado por script\)$/, 'import (value computed by script)'],
  [/^importação \(de (.*)\)$/, 'import (from $1)'],

  // ---------- geral demais para ficar acima: só depois de todas as outras frases com "às" ----------
  // sameTransaction.ts: `<tipo da transação> <caminho> às <horário>` ("rest /api/now/table/incident/<sys_id> às 01:37:02").
  [/^(\S+) (\S+) às (.*)$/, '$1 $2 at $3'],
];

/** Valor do campo pode ter quebra de linha ("o código grava "linha 1\nlinha 2" neste campo"): o ponto casa com ela. */
const EN: [RegExp, Rep][] = SENTENCES.map(([re, en]) => [new RegExp(re.source, 's'), en]);

function translate(text: string): string | undefined {
  for (const [re, en] of EN) {
    const m = re.exec(text);
    if (m) return typeof en === 'string' ? text.replace(re, en) : en(...m.slice(1));
  }
  return undefined;
}

/**
 * Uma frase do motor na língua da interface. Texto montado com " · " ("update · com o campo vazio", o nome de um passo
 * de flow) é traduzido pedaço a pedaço; o pedaço que não é frase do motor (condição, nome) fica como veio.
 */
export function engineText(text: string, lang: Lang): string {
  if (lang !== 'en') return text;
  const whole = translate(text);
  if (whole !== undefined) return whole;
  return text.includes(' · ') ? text.split(' · ').map((part) => translate(part) ?? part).join(' · ') : text;
}

const STATE: Record<string, { pt: string; en: string }> = {
  denied: { pt: 'sem acesso', en: 'no access' },
  timeout: { pt: 'não respondeu', en: 'did not respond' },
  no_filter: { pt: 'filtro não permitido', en: 'filter not allowed' },
  unavailable: { pt: 'indisponível', en: 'unavailable' },
  // 401: a sessão acabou. Não é falta de permissão nem lentidão: volta a responder depois do login.
  expired: { pt: 'sessão expirada', en: 'session expired' },
  unknown: { pt: 'não respondeu', en: 'did not respond' },
};

/** Nome de gente das fontes mais comuns; o nome técnico continua junto, entre parênteses (é o que o administrador libera). */
const SOURCE: Record<string, { pt: string; en: string }> = {
  list_history: { pt: 'histórico do formulário', en: 'form history' },
  sys_audit: { pt: 'auditoria', en: 'audit' },
  sys_history_set: { pt: 'histórico guardado do registro', en: 'stored record history' },
  sys_history_line: { pt: 'histórico guardado do registro', en: 'stored record history' },
  syslog_transaction: { pt: 'log de transações', en: 'transaction log' },
  syslog: { pt: 'log do sistema', en: 'system log' },
  sysevent: { pt: 'eventos', en: 'events' },
  sysevent_script_action: { pt: 'script actions', en: 'script actions' },
  sys_script: { pt: 'regras de negócio', en: 'business rules' },
  sys_script_include: { pt: 'script includes', en: 'script includes' },
  sys_script_client: { pt: 'client scripts', en: 'client scripts' },
  sys_ui_policy: { pt: 'UI policies', en: 'UI policies' },
  sys_ui_policy_action: { pt: 'ações das UI policies', en: 'UI policy actions' },
  sys_data_policy2: { pt: 'data policies', en: 'data policies' },
  sys_ui_action: { pt: 'botões (UI actions)', en: 'buttons (UI actions)' },
  sysauto_script: { pt: 'jobs agendados', en: 'scheduled jobs' },
  sys_flow_context: { pt: 'execuções de flows', en: 'flow runs' },
  sys_hub_flow: { pt: 'flows', en: 'flows' },
  sys_hub_action_instance_v2: { pt: 'passos dos flows', en: 'flow steps' },
  wf_context: { pt: 'execuções de workflows', en: 'workflow runs' },
  wf_workflow: { pt: 'workflows', en: 'workflows' },
  sysrule_assignment: { pt: 'regras de atribuição', en: 'assignment rules' },
  dl_definition: { pt: 'data lookups', en: 'data lookups' },
  dl_definition_rel_set: { pt: 'data lookups', en: 'data lookups' },
  sys_import_set_row: { pt: 'linhas de importação', en: 'import rows' },
  sys_transform_map: { pt: 'transform maps', en: 'transform maps' },
  sys_transform_entry: { pt: 'transform maps', en: 'transform maps' },
  sys_dictionary: { pt: 'dicionário', en: 'dictionary' },
  sys_dictionary_override: { pt: 'dicionário da tabela', en: 'table dictionary' },
  sys_documentation: { pt: 'rótulos dos campos', en: 'field labels' },
  sys_choice: { pt: 'opções das listas', en: 'choice lists' },
  sys_db_object: { pt: 'hierarquia das tabelas', en: 'table hierarchy' },
  sys_user: { pt: 'usuários', en: 'users' },
  sys_security_acl: { pt: 'regras de acesso (ACL)', en: 'access rules (ACL)' },
  sys_update_version: { pt: 'versões salvas', en: 'saved versions' },
  sys_auto_flush: { pt: 'retenção dos rastros', en: 'trace retention' },
  sysevent_email_action: { pt: 'notificações', en: 'notifications' },
  contract_sla: { pt: 'SLAs', en: 'SLAs' },
};

/**
 * Uma fonte com nome de gente e o nome técnico entre parênteses: "log de transações (syslog_transaction)". O histórico
 * do formulário não é tabela e fica só com o nome; fonte que o painel não conhece sai como veio.
 */
export function sourceLabel(source: string, lang: Lang): string {
  const known = Object.prototype.hasOwnProperty.call(SOURCE, source) ? SOURCE[source] : undefined;
  if (!known) return source;
  const name = known[lang === 'en' ? 'en' : 'pt'];
  return source === 'list_history' ? name : `${name} (${source})`;
}

/**
 * Item da lista "Fontes sem leitura" (`<fonte>: <estado>` ou `reconstrução: <frase>`). A fonte ganha nome de gente e
 * mantém o nome técnico entre parênteses (é o que o administrador precisa para liberar a leitura); o estado vira
 * palavra. Estado que o painel ainda não conhece sai com o texto que veio.
 */
export function gapLabel(gap: string, lang: Lang): string {
  const i = gap.indexOf(': ');
  if (i < 0) return engineText(gap, lang);
  const source = gap.slice(0, i), rest = gap.slice(i + 2);
  // A reconstrução junta as suas lacunas com "; " (investigate.ts, `txChanges`): cada uma é uma frase.
  if (source === 'reconstrução') return `${lang === 'en' ? 'reconstruction' : source}: ${rest.split('; ').map((g) => engineText(g, lang)).join('; ')}`;
  const state = Object.prototype.hasOwnProperty.call(STATE, rest) ? STATE[rest] : undefined;
  return `${sourceLabel(source, lang)}: ${state ? state[lang === 'en' ? 'en' : 'pt'] : engineText(rest, lang)}`;
}

/** A frase do motor na língua escolhida nas preferências (para os componentes, que não carregam a língua consigo). */
export const et = (text: string): string => engineText(text, getPrefs().lang);
