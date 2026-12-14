import { describe, expect, it } from 'vitest';
import { engineText, gapLabel } from '../src/shared/engineText';

/** Revisão 1.4.9: frases do motor (em português) apareciam assim na interface em inglês, e os estados em código. */
describe('textos do motor na língua da interface', () => {
  it('em português a frase fica como veio', () => {
    const g = 'reconstruída a partir das gravações de formulário guardadas: pode faltar alguma gravação';
    expect(engineText(g, 'pt')).toBe(g);
  });

  it('em inglês, as lacunas do motor saem em inglês, com os valores no lugar', () => {
    expect(engineText('sys_script, sys_ui_action não respondeu: uma automação dessa fonte pode ter feito a mudança', 'en'))
      .toBe('sys_script, sys_ui_action did not respond: an automation from this source may have made the change');
    expect(engineText('o log de transações desta janela veio cortado (200 linhas): a transação que fez a mudança pode ter ficado de fora', 'en'))
      .toBe('the transaction log for this window was cut off (200 rows): the transaction that made the change may have been left out');
    expect(engineText('também rodou (order 100), mas "Regra B" (order 200) gravou depois', 'en')).toBe('also ran (order 100), but "Regra B" (order 200) wrote later');
    expect(engineText('está desativado hoje; foi alterado em 2026-10-18 01:40:00, depois da mudança (confira se estava ativo na hora)', 'en'))
      .toBe('is inactive today; it was changed on 2026-10-18 01:40:00, after the change (check whether it was active at the time)');
  });

  it('frase desconhecida aparece como veio, nas duas línguas', () => {
    expect(engineText('frase nova do motor', 'en')).toBe('frase nova do motor');
  });

  it('fontes sem leitura: o estado vira palavra; a fonte ganha nome de gente e mantém o nome técnico entre parênteses', () => {
    expect(gapLabel('sys_flow_context: denied', 'pt')).toBe('execuções de flows (sys_flow_context): sem acesso');
    expect(gapLabel('sys_flow_context: denied', 'en')).toBe('flow runs (sys_flow_context): no access');
    expect(gapLabel('syslog_transaction: timeout', 'pt')).toBe('log de transações (syslog_transaction): não respondeu');
    expect(gapLabel('sys_script: no_filter', 'en')).toBe('business rules (sys_script): filter not allowed');
    expect(gapLabel('list_history: unavailable', 'pt')).toBe('histórico do formulário: indisponível');
    expect(gapLabel('reconstrução: valor longo cortado: aparece só o começo', 'en')).toBe('reconstruction: long value cut off: only the beginning is shown');
  });

  it('reconstrução com várias lacunas juntas ("; "): cada uma sai traduzida', () => {
    // investigate.ts (txChanges): `gap.join('; ')` das lacunas do txLog.ts mais as duas de investigate.ts:225-226.
    const g = 'reconstrução: dois submits com sys_modCount 7; valor longo cortado: aparece só o começo; janela com muitas gravações: parte pode ter ficado de fora';
    expect(gapLabel(g, 'en')).toBe('reconstruction: two submits with sys_modCount 7; long value cut off: only the beginning is shown; window with many saves: some may have been left out');
    expect(gapLabel(g, 'pt')).toBe(g);
  });
});

/**
 * Todas as frases do motor que a interface mostra, escritas como o motor as monta (o molde copiado da fonte, com
 * valores de exemplo), e o inglês esperado. O teste não importa o motor: a primeira coluna diz o arquivo e a linha de
 * `packages/core/src` de onde a frase vem (linhas conferidas em 06/12/2026), para conferir quando o motor mudar. Se
 * uma frase mudar lá e não aqui, ela volta a aparecer em português na interface em inglês, sem erro em lugar nenhum.
 *
 * Os valores de exemplo são neutros (nomes em inglês, sys_id, caminhos) de propósito: o segundo teste procura sobras
 * de português na saída.
 */
const ID = '9d385017c611228701d22104cc95c371';
const AT = '2026-10-18 01:37:02';
const CASES: [where: string, pt: string, en: string][] = [
  // ---------- investigate.ts ----------
  ['investigate.ts:639 (e signatures/otherRecord.ts:65)', `está desativado hoje; foi alterado em ${AT}, depois da mudança (confira se estava ativo na hora)`, `is inactive today; it was changed on ${AT}, after the change (check whether it was active at the time)`],
  ['investigate.ts:659', 'sysevent, sys_flow_context não respondeu: uma automação dessa fonte pode ter feito a mudança', 'sysevent, sys_flow_context did not respond: an automation from this source may have made the change'],
  ['investigate.ts:666', 'o log de transações desta janela veio cortado (200 linhas): a transação que fez a mudança pode ter ficado de fora', 'the transaction log for this window was cut off (200 rows): the transaction that made the change may have been left out'],
  ['investigate.ts:677', 'mudança deduzida: nenhum formulário enviou este valor; o horário é o do fluxo do intervalo, ou o fim do intervalo', 'inferred change: no form sent this value; the time is that of the flow in the interval, or the end of the interval'],
  ['investigate.ts:686', 'reconstruída a partir das gravações de formulário guardadas: pode faltar alguma gravação', 'rebuilt from the stored form saves: a save may be missing'],
  ['investigate.ts:695', 'a auditoria (sys_audit) não respondeu e foi usado o histórico do formulário, que não mostra tudo o que as regras gravaram', 'the audit (sys_audit) did not respond and the form history was used, which does not show everything the rules wrote'],
  ['investigate.ts:226', 'janela com muitas gravações: parte pode ter ficado de fora', 'window with many saves: some may have been left out'],
  ['investigate.ts:937 (trace[].label)', 'Update Selected (lista)', 'Update Selected (list)'],

  // ---------- txLog.ts ----------
  ['txLog.ts:138', 'dois submits com sys_modCount 7', 'two submits with sys_modCount 7'],
  ['txLog.ts:139', 'submit sem valor original', 'submit without the original value'],
  ['txLog.ts:141', 'o valor original não é o que o submit anterior deixou', 'the original value is not what the previous submit left'],
  ['txLog.ts:157 (e investigate.ts:225)', 'valor longo cortado: aparece só o começo', 'long value cut off: only the beginning is shown'],
  ['txLog.ts:159', 'o último valor não bate com o valor atual do registro', 'the last value does not match the current value of the record'],

  // ---------- scoring.ts ----------
  ['scoring.ts:65', '3 candidatos do mesmo tipo com a mesma pontuação', '3 candidates of the same type with the same score'],

  // ---------- signatures/index.ts ----------
  ['signatures/index.ts:48', 'o valor que chegou na requisição era outro: uma regra do servidor mudou o campo ao gravar', 'the value that arrived in the request was different: a server rule changed the field on save'],
  ['signatures/index.ts:49', 'o contexto gravado na hora mostra que o servidor mudou o campo nesta gravação', 'the context recorded at write time shows that the server changed the field in this save'],
  ['signatures/index.ts:51 (API)', 'o campo chegou assim na requisição (API, beth.anglin)', 'the field arrived like this in the request (API, beth.anglin)'],
  ['signatures/index.ts:51 (formulário)', 'o campo chegou assim na requisição (formulário, beth.anglin)', 'the field arrived like this in the request (form, beth.anglin)'],
  ['signatures/index.ts:52', 'o campo chegou assim na requisição: nenhuma regra do servidor o mudou', 'the field arrived like this in the request: no server rule changed it'],
  ['signatures/index.ts:54', 'gravado dentro do job "Close stale incidents"', 'written inside the job "Close stale incidents"'],
  ['signatures/index.ts:55 (sem transação)', 'gravado por um processo de fundo (sem sessão interativa), não por uma pessoa', 'written by a background process (no interactive session), not by a person'],
  ['signatures/index.ts:55', 'gravado por um processo de fundo (Close stale incidents), não por uma pessoa', 'written by a background process (Close stale incidents), not by a person'],
  ['signatures/index.ts:105', 'gravado em nome de system', 'written on behalf of system'],
  ['signatures/index.ts:106', 'seus papéis não leem as transações (syslog_transaction): não dá para confirmar se foi pelo formulário, pela API ou por uma regra', 'your roles cannot read the transactions (syslog_transaction): it is not possible to confirm whether it came from the form, the API or a rule'],
  ['signatures/index.ts:104 (artifact.name)', '(automação)', '(automation)'],

  // ---------- signatures/asyncBusinessRule.ts ----------
  ['signatures/asyncBusinessRule.ts:20', `job ASYNC "Notify partner" às ${AT}`, `ASYNC job "Notify partner" at ${AT}`],
  ['signatures/asyncBusinessRule.ts:21 (e sameTransaction.ts:340)', 'BR da tabela incident', 'business rule on table incident'],
  ['signatures/asyncBusinessRule.ts:26', 'o script ou template referencia "state"', 'the script or template references "state"'],
  ['signatures/asyncBusinessRule.ts:29', 'o código da regra não cita "state"', 'the rule code does not mention "state"'],

  // ---------- signatures/backgroundScript.ts ----------
  ['signatures/backgroundScript.ts:10', 'transação /sys.scripts.do', '/sys.scripts.do transaction'],
  ['signatures/backgroundScript.ts:11', `executado às ${AT}`, `run at ${AT}`],
  ['signatures/backgroundScript.ts:12 (e sameTransaction.ts:129, 377, 438)', 'por admin', 'by admin'],
  ['signatures/backgroundScript.ts:13', 'o código executado não fica registrado', 'the code that was run is not recorded'],

  // ---------- signatures/flowAndWorkflow.ts ----------
  ['signatures/flowAndWorkflow.ts:11', 'contexto do flow no registro, estado COMPLETE', 'flow context on the record, state COMPLETE'],
  ['signatures/flowAndWorkflow.ts:32', 'contexto do workflow no registro, estado finished', 'workflow context on the record, state finished'],
  ['signatures/flowAndWorkflow.ts:19 (subflow)', 'o subflow "Close child tasks", passo 2.1 (Update Record) grava state = 6', 'subflow "Close child tasks", step 2.1 (Update Record) writes state = 6'],
  ['signatures/flowAndWorkflow.ts:19', 'o passo 3 (Update Record) grava state = 6', 'step 3 (Update Record) writes state = 6'],
  ['signatures/flowAndWorkflow.ts:19 (valor vazio; ação sem nome: investigate.ts:531)', 'o passo 3 (Ação) grava close_notes = vazio', 'step 3 (Action) writes close_notes = empty'],
  ['signatures/flowAndWorkflow.ts:20 (mesmo valor)', 'o passo grava exatamente "6"', 'the step writes exactly "6"'],
  ['signatures/flowAndWorkflow.ts:20 (outro valor)', 'o passo grava "6", não "7"', 'the step writes "6", not "7"'],
  ['signatures/flowAndWorkflow.ts:23', 'nenhum dos 4 passos do flow grava "state"', 'none of the 4 flow steps writes "state"'],
  ['signatures/flowAndWorkflow.ts:24', 'os passos do flow não puderam ser lidos; verificar a ação no contexto', 'the flow steps could not be read; check the action in the context'],
  ['signatures/flowAndWorkflow.ts:21 (artifact.name)', 'Auto close · passo 3 (Update Record)', 'Auto close · step 3 (Update Record)'],
  ['signatures/flowAndWorkflow.ts:21 (artifact.name, subflow)', 'Auto close · subflow Close child tasks · passo 2.1 (Ação)', 'Auto close · subflow Close child tasks · step 2.1 (Action)'],

  // ---------- signatures/importSet.ts ----------
  ['signatures/importSet.ts:23', `linha da importação ISET0010042 transformada às ${AT} (processed)`, `row of import set ISET0010042 transformed at ${AT} (processed)`],
  ['signatures/importSet.ts:29', 'o transform map calcula "state" por script', 'the transform map computes "state" by script'],
  ['signatures/importSet.ts:31', 'o transform map grava "state" a partir de "u_status"', 'the transform map writes "state" from "u_status"'],
  ['signatures/importSet.ts:36', 'a linha importada trouxe "6"', 'the imported row brought "6"'],
  ['signatures/importSet.ts:37', 'a linha importada trouxe "2", não "6": algo no servidor mudou o valor ao gravar', 'the imported row brought "2", not "6": something on the server changed the value on save'],
  ['signatures/importSet.ts:40 (script do mapa)', 'o script do transform map grava "state"', 'the transform map script writes "state"'],
  ['signatures/importSet.ts:40 (onBefore, onAfter...)', 'o script onBefore do transform map grava "state"', 'the transform map onBefore script writes "state"'],
  ['signatures/importSet.ts:43', 'o script grava "1", "2", não "6"', 'the script writes "1", "2", not "6"'],
  ['signatures/importSet.ts:45', 'o transform map não grava "state" (nem por mapeamento nem por script); outra regra reagiu à importação', 'the transform map does not write "state" (neither by mapping nor by script); another rule reacted to the import'],
  ['signatures/importSet.ts:47', 'importação rodada por admin', 'import run by admin'],

  // ---------- signatures/otherRecord.ts ----------
  ['signatures/otherRecord.ts:50', `problem ${ID} foi salvo às ${AT} por admin`, `problem ${ID} was saved at ${AT} by admin`],
  ['signatures/otherRecord.ts:51', 'a regra abre incident por GlideRecord', 'the rule opens incident through GlideRecord'],
  ['signatures/otherRecord.ts:52', 'e grava "state"', 'and writes "state"'],
  ['signatures/otherRecord.ts:54', 'o código cita este registro pelo sys_id', 'the code references this record by sys_id'],
  ['signatures/otherRecord.ts:55', 'este registro aponta para o problem salvo pelo campo problem_id', 'this record points to the saved problem through the problem_id field'],
  ['signatures/otherRecord.ts:56', 'este registro não aponta para o problem salvo (problem_id, parent)', 'this record does not point to the saved problem (problem_id, parent)'],
  ['signatures/otherRecord.ts:59', 'o código grava "7", "8", não este valor', 'the code writes "7", "8", not this value'],
  ['signatures/otherRecord.ts:60', 'o código traz exatamente o valor gravado', 'the code contains exactly the value written'],
  ['signatures/otherRecord.ts:61', 'quem salvou o problem é quem aparece nesta mudança (admin)', 'whoever saved the problem is the one shown in this change (admin)'],
  ['signatures/otherRecord.ts:63', `a regra roda ao salvar problem ${ID}; as condições dela não foram avaliadas para aquele registro`, `the rule runs when problem ${ID} is saved; its conditions were not evaluated for that record`],
  ['signatures/otherRecord.ts:64', 'não deu para ligar este registro ao problem salvo: a regra não cita este sys_id nem busca por um campo dele', 'could not link this record to the saved problem: the rule neither references this sys_id nor queries by one of its fields'],

  // ---------- signatures/sameTransaction.ts ----------
  ['signatures/sameTransaction.ts:40', 'a gravação veio no mesmo segundo da anterior, e uma regra after/async que grava este campo pode ter gravado em seguida', 'the save came in the same second as the previous one, and an after/async rule that writes this field may have written right after'],
  ['signatures/sameTransaction.ts:63', 'a condição da regra vale para este registro (valores atuais)', 'the rule condition holds for this record (current values)'],
  ['signatures/sameTransaction.ts:64', 'a condição da regra não vale para este registro (valores atuais)', 'the rule condition does not hold for this record (current values)'],
  ['signatures/sameTransaction.ts:118', 'a importação (Incident import) mandou "2" e a regra grava "6" ao salvar', 'the import (Incident import) sent "2" and the rule writes "6" on save'],
  ['signatures/sameTransaction.ts:119 (importação)', 'rodou dentro da gravação feita pela importação (Incident import)', 'ran inside the save made by the import (Incident import)'],
  ['signatures/sameTransaction.ts:119 (regra after)', 'rodou dentro da gravação feita por "Sync parent" (update() numa regra after)', 'ran inside the save made by "Sync parent" (update() in an after rule)'],
  ['signatures/sameTransaction.ts:119 (automação)', 'rodou dentro de uma gravação feita por automação', 'ran inside a save made by an automation'],
  ['signatures/sameTransaction.ts:129', `lote /api/now/v1/batch às ${AT}`, `batch /api/now/v1/batch at ${AT}`],
  ['signatures/sameTransaction.ts:130, 443', 'Partner Sync é uma conta de integração (só API)', 'Partner Sync is an integration account (API only)'],
  ['signatures/sameTransaction.ts:131, 148', 'nenhuma automação ativa explica este valor', 'no active automation explains this value'],
  ['signatures/sameTransaction.ts:132, 456', 'gravação por um lote da Batch API: o lote não registra quais registros alterou, então a ligação com este registro vem do horário e do usuário', 'written by a Batch API batch: the batch does not record which records it changed, so the link to this record comes from the time and the user'],
  ['signatures/sameTransaction.ts:145 (minutos antes)', `beth.anglin abriu a lista /incident_list.do às ${AT} (4 min antes)`, `beth.anglin opened the list /incident_list.do at ${AT} (4 min earlier)`],
  ['signatures/sameTransaction.ts:145', `beth.anglin abriu a lista /incident_list.do às ${AT}`, `beth.anglin opened the list /incident_list.do at ${AT}`],
  ['signatures/sameTransaction.ts:146', 'a auditoria registra beth.anglin como autor', 'the audit records beth.anglin as the author'],
  ['signatures/sameTransaction.ts:149', 'edição direto na lista: o ServiceNow não registra transação para ela; a ligação vem do autor na auditoria e da lista aberta pouco antes', 'edit directly in the list: ServiceNow does not record a transaction for it; the link comes from the author in the audit and the list opened shortly before'],
  ['signatures/sameTransaction.ts:158, 204, 339', 'referencia "state"', 'references "state"'],
  ['signatures/sameTransaction.ts:159, 205', 'BR da hierarquia de incident', 'business rule in the incident hierarchy'],
  ['signatures/sameTransaction.ts:160', 'nenhum registro de execução no instante da mudança (pode ter expirado)', 'no execution record at the moment of the change (it may have expired)'],
  ['signatures/sameTransaction.ts:168, 392, 412', 'regra da tabela incident', 'rule on table incident'],
  ['signatures/sameTransaction.ts:169, 414', 'a regra atribui outro valor', 'the rule assigns a different value'],
  ['signatures/sameTransaction.ts:171, 393, 415', 'a regra atribui exatamente o valor gravado', 'the rule assigns exactly the value written'],
  ['signatures/sameTransaction.ts:173', 'o campo da condição da regra mudou na mesma gravação', 'the field in the rule condition changed in the same save'],
  ['signatures/sameTransaction.ts:203', 'checkpoint 5 gravado no mesmo segundo do 4', 'checkpoint 5 written in the same second as 4'],
  ['signatures/sameTransaction.ts:208', 'BR assíncrona rápida: não deixou transação de job; a ligação vem do código e do horário', 'fast async BR: it left no job transaction; the link comes from the code and the time'],
  ['signatures/sameTransaction.ts:222', 'passa "state" para IncidentUtils', 'passes "state" to IncidentUtils'],
  ['signatures/sameTransaction.ts:268 (campo)', 'o client script altera "state"', 'the client script changes "state"'],
  ['signatures/sameTransaction.ts:268 (tabela)', 'client script da tabela incident', 'client script on table incident'],
  ['signatures/sameTransaction.ts:269 (gatilho)', 'category mudou na mesma gravação e dispara o script', 'category changed in the same save and triggers the script'],
  ['signatures/sameTransaction.ts:269 (onChange)', 'onChange do campo que mudou', 'onChange of the field that changed'],
  ['signatures/sameTransaction.ts:271', 'roda em todo salvamento pelo formulário', 'runs on every save from the form'],
  ['signatures/sameTransaction.ts:272', 'o navegador não registra se a pessoa digitou ou se o script preencheu', 'the browser does not record whether the person typed it or the script filled it in'],
  ['signatures/sameTransaction.ts:280 (campo)', 'o script da UI policy altera "state"', 'the UI policy script changes "state"'],
  ['signatures/sameTransaction.ts:280 (tabela)', 'UI policy da tabela incident', 'UI policy on table incident'],
  ['signatures/sameTransaction.ts:282 (vale)', 'a condição da UI policy vale para este registro', 'the UI policy condition holds for this record'],
  ['signatures/sameTransaction.ts:282 (senão roda)', 'a condição da UI policy não vale para este registro, e o script do "senão" roda', 'the UI policy condition does not hold for this record, and the "Execute if false" script runs'],
  ['signatures/sameTransaction.ts:283 (não vale)', 'a condição da UI policy não vale para este registro', 'the UI policy condition does not hold for this record'],
  ['signatures/sameTransaction.ts:283 (senão não roda)', 'a condição da UI policy vale, então o script do "senão" não roda', 'the UI policy condition holds, so the "Execute if false" script does not run'],
  ['signatures/sameTransaction.ts:285', 'category, subcategory mudou na mesma gravação e a UI policy reage', 'category, subcategory changed in the same save and the UI policy reacts'],
  ['signatures/sameTransaction.ts:287', 'o navegador não registra se a pessoa digitou ou se a UI policy preencheu', 'the browser does not record whether the person typed it or the UI policy filled it in'],
  ['signatures/sameTransaction.ts:354', 'uma linha da tabela do lookup produz exatamente este valor para este registro', 'a row in the lookup table produces exactly this value for this record'],
  ['signatures/sameTransaction.ts:355', 'nenhuma linha da tabela do lookup produz este valor para este registro', 'no row in the lookup table produces this value for this record'],
  ['signatures/sameTransaction.ts:356', 'o data lookup define "priority"', 'the data lookup sets "priority"'],
  ['signatures/sameTransaction.ts:357', 'data lookup da tabela incident', 'data lookup on table incident'],
  ['signatures/sameTransaction.ts:358', 'impact, urgency mudou na mesma gravação', 'impact, urgency changed in the same save'],
  ['signatures/sameTransaction.ts:367', 'roda ao mudar o formulário (no navegador)', 'runs when the form changes (in the browser)'],
  ['signatures/sameTransaction.ts:368', 'o navegador não registra se a pessoa digitou ou se o data lookup preencheu', 'the browser does not record whether the person typed it or the data lookup filled it in'],
  ['signatures/sameTransaction.ts:375', 'o formulário enviou exatamente o novo valor', 'the form sent exactly the new value'],
  ['signatures/sameTransaction.ts:376', `salvo às ${AT}`, `saved at ${AT}`],
  ['signatures/sameTransaction.ts:378', 'algo pode ter preenchido o campo no navegador antes de salvar', 'something may have filled the field in the browser before saving'],
  ['signatures/sameTransaction.ts:383', 'o formulário enviou outro valor; o servidor alterou ao salvar', 'the form sent a different value; the server changed it on save'],
  ['signatures/sameTransaction.ts:384', `salvo às ${AT} por beth.anglin`, `saved at ${AT} by beth.anglin`],
  ['signatures/sameTransaction.ts:394', 'gravado como "system" dentro do salvamento de beth.anglin', 'written as "system" inside the save by beth.anglin'],
  ['signatures/sameTransaction.ts:398 (artifact.name)', 'BR before, data lookup ou regra de atribuição', 'Before BR, data lookup or assignment rule'],
  ['signatures/sameTransaction.ts:399', 'nenhuma BR before, data lookup ou regra de atribuição ativa explica o campo; verificar outras automações', 'no active before BR, data lookup or assignment rule explains the field; check other automations'],
  ['signatures/sameTransaction.ts:402', 'sem envio de formulário para comparar o valor enviado', 'no form submission to compare the value sent'],
  ['signatures/sameTransaction.ts:417', 'gravado como "system" dentro do salvamento de outra pessoa', 'written as "system" inside another person\'s save'],
  ['signatures/sameTransaction.ts:437 (Workspace)', `salvo pelo Workspace às ${AT}`, `saved from the Workspace at ${AT}`],
  ['signatures/sameTransaction.ts:437 (tipo e caminho da transação)', `rest /api/now/table/incident/${ID} às ${AT}`, `rest /api/now/table/incident/${ID} at ${AT}`],
  ['signatures/sameTransaction.ts:446', 'beth.anglin salvou este registro pelo Workspace no mesmo instante', 'beth.anglin saved this record from the Workspace at the same moment'],
  ['signatures/sameTransaction.ts:447 (regras e client scripts)', 'as regras e client scripts que citam o campo não se aplicam a este registro', 'the rules and client scripts that mention the field do not apply to this record'],
  ['signatures/sameTransaction.ts:447, 452, 455 (nenhuma)', 'nenhuma automação ativa grava este campo', 'no active automation writes this field'],
  ['signatures/sameTransaction.ts:448', 'um client script do Workspace pode ter preenchido o campo antes de salvar', 'a Workspace client script may have filled the field before saving'],
  ['signatures/sameTransaction.ts:449', 'o Workspace não registra os valores enviados; a conclusão vem das regras que poderiam ter gravado este valor', 'the Workspace does not record the values sent; the conclusion comes from the rules that could have written this value'],
  ['signatures/sameTransaction.ts:451', 'partner.sync gravou este registro pela API no mesmo instante', 'partner.sync wrote this record through the API at the same moment'],
  ['signatures/sameTransaction.ts:452, 455 (regras)', 'as regras que citam o campo não se aplicam a este registro', 'the rules that mention the field do not apply to this record'],
  ['signatures/sameTransaction.ts:453', 'o corpo da requisição não fica registrado; a conclusão vem de não haver outra automação capaz de gravar este valor', 'the request body is not recorded; the conclusion comes from there being no other automation able to write this value'],
  ['signatures/sameTransaction.ts:459 (uma)', 'gravação pela API e uma automação do servidor também pode ter gravado este campo; o corpo da requisição não fica registrado', 'written through the API, and a server automation may also have written this field; the request body is not recorded'],
  ['signatures/sameTransaction.ts:459 (várias)', 'gravação pela API e 3 automações do servidor também podem ter gravado este campo; o corpo da requisição não fica registrado', 'written through the API, and 3 server automations may also have written this field; the request body is not recorded'],
  ['signatures/sameTransaction.ts:460', 'gravação pela API: o corpo da requisição não fica registrado, então o valor enviado não pode ser conferido', 'written through the API: the request body is not recorded, so the value sent cannot be checked'],

  // ---------- signatures/scheduledJob.ts ----------
  ['signatures/scheduledJob.ts:16', `transação JOB "Close stale incidents" às ${AT}`, `JOB transaction "Close stale incidents" at ${AT}`],
  ['signatures/scheduledJob.ts:17, 36 (e scriptAction.ts:15, uiAction.ts:25)', 'o script referencia "state"', 'the script references "state"'],
  ['signatures/scheduledJob.ts:18, 37', 'o script cita "incident"', 'the script mentions "incident"'],
  ['signatures/scheduledJob.ts:40', 'horário programado (1970-01-01 01:37:00) coincide com a mudança', 'scheduled time (1970-01-01 01:37:00) matches the change'],
  ['signatures/scheduledJob.ts:44', 'executa como "system"', 'runs as "system"'],
  ['signatures/scheduledJob.ts:46', 'horário do job não confirmado', 'job schedule not confirmed'],

  // ---------- signatures/scriptAction.ts ----------
  ['signatures/scriptAction.ts:15, 16', `evento "incident.resolved" processado às ${AT}`, `event "incident.resolved" processed at ${AT}`],
  ['signatures/scriptAction.ts:17', 'o script não cita o campo; provavelmente roda em toda atualização', 'the script does not mention the field; it probably runs on every update'],

  // ---------- signatures/scriptFacts.ts ----------
  ['signatures/scriptFacts.ts:72', 'a condição "current.priority == 1" não vale nesta gravação', 'the condition "current.priority == 1" does not hold in this save'],
  ['signatures/scriptFacts.ts:73', 'a condição "current.priority == 1" vale nesta gravação', 'the condition "current.priority == 1" holds in this save'],
  ['signatures/scriptFacts.ts:80 (mesmo valor)', 'as ações da regra gravam "6"', 'the rule actions write "6"'],
  ['signatures/scriptFacts.ts:80 (outro valor)', 'as ações da regra gravam "2", não "6"', 'the rule actions write "2", not "6"'],
  ['signatures/scriptFacts.ts:87', 'o código cita "state" mas não grava nele', 'the code mentions "state" but does not write to it'],
  ['signatures/scriptFacts.ts:90', 'o trecho que grava "state" depende de "current.active == false", que não vale nesta gravação', 'the part that writes "state" depends on "current.active == false", which does not hold in this save'],
  ['signatures/scriptFacts.ts:93', 'a condição do trecho que grava o campo vale nesta gravação', 'the condition of the part that writes the field holds in this save'],
  ['signatures/scriptFacts.ts:95', 'o código grava "6" neste campo', 'the code writes "6" to this field'],
  ['signatures/scriptFacts.ts:96, 100', 'o código grava "1", "2", não "6"', 'the code writes "1", "2", not "6"'],
  ['signatures/scriptFacts.ts:115', 'reage à mudança de "category", que mudou nesta mesma gravação', 'reacts to the change of "category", which changed in this same save'],
  ['signatures/scriptFacts.ts:137', 'order 400: é a última das regras before a gravar este campo', 'order 400: it is the last of the before rules to write this field'],
  ['signatures/scriptFacts.ts:138', 'order 100: roda antes de "Set VIP priority" (order 400), que grava depois', 'order 100: runs before "Set VIP priority" (order 400), which writes later'],
  ['signatures/scriptFacts.ts:144', 'também rodou (order 100), mas "Set VIP priority" (order 400) gravou depois', 'also ran (order 100), but "Set VIP priority" (order 400) wrote later'],

  // ---------- signatures/uiAction.ts ----------
  ['signatures/uiAction.ts:25', `sys_action=${ID} às ${AT}`, `sys_action=${ID} at ${AT}`],
  ['signatures/uiAction.ts:26', `botão clicado às ${AT}`, `button clicked at ${AT}`],
  ['signatures/uiAction.ts:27', 'clique de beth.anglin', 'click by beth.anglin'],
  ['signatures/uiAction.ts:29', 'o script do botão não cita o campo; o valor pode ter vindo do formulário', 'the button script does not mention the field; the value may have come from the form'],

  // ---------- signatures/unknownBackground.ts ----------
  ['signatures/unknownBackground.ts:10', 'nenhuma transação do usuário na janela', 'no transaction by the user in the window'],
  ['signatures/unknownBackground.ts:11', 'verificar jobs, integrações MID e importações do horário', 'check jobs, MID integrations and imports at that time'],
  ['signatures/unknownBackground.ts:9 (artifact.name)', '(desconhecido)', '(unknown)'],

  // ---------- preview.ts (`why`; a tela que mostra ainda não chama engineText) ----------
  ['preview.ts:161', 'a condição do script não vale com este valor', 'the script condition does not hold with this value'],
  ['preview.ts:162', 'roda no navegador quando "category" muda', 'runs in the browser when "category" changes'],
  ['preview.ts:179 (senão)', 'a condição deixa de valer e o script do "senão" roda', 'the condition stops holding and the "Execute if false" script runs'],
  ['preview.ts:179', 'a condição passa a valer e o script roda', 'the condition starts to hold and the script runs'],
  ['preview.ts:187', '"impact" é entrada do lookup: recalcula no formulário', '"impact" is an input of the lookup: it recalculates on the form'],
  ['preview.ts:200 (filtro)', 'o filtro da regra não vale com este valor', 'the rule filter does not hold with this value'],
  ['preview.ts:200, 220 (condição)', 'a condição da regra não vale com este valor', 'the rule condition does not hold with this value'],
  ['preview.ts:203', 'o trecho que grava depende de uma condição que não vale', 'the part that writes depends on a condition that does not hold'],
  ['preview.ts:211', 'reage à mudança de state, incident_state', 'reacts to the change of state, incident_state'],
  ['preview.ts:222', 'atribui quando a condição vale e o campo está vazio', 'assigns when the condition holds and the field is empty'],
  ['preview.ts:229', '"impact" é entrada do lookup: recalcula ao gravar', '"impact" is an input of the lookup: it recalculates on save'],
  ['preview.ts:254', 'o gatilho do flow passa a valer com este valor', 'the flow trigger starts to hold with this value'],

  // ---------- fieldMap.ts (`when`; a tela que mostra ainda não chama engineText) ----------
  ['fieldMap.ts:103 (e fieldDeps.ts:301)', 'onChange de category', 'onChange of category'],
  ['fieldMap.ts:109, 120', 'sempre', 'always'],
  ['fieldMap.ts:113', 'ao mudar uma entrada no formulário', 'when an input changes on the form'],
  ['fieldMap.ts:114', 'ao gravar', 'on save'],
  ['fieldMap.ts:132 (sem condição)', 'sempre · com o campo vazio', 'always · when the field is empty'],
  ['fieldMap.ts:132 (com condição)', 'category = network · com o campo vazio', 'category = network · when the field is empty'],
  ['fieldMap.ts:136', 'botão', 'button'],
  ['fieldMap.ts:136 (com condição)', 'botão · current.active == true', 'button · current.active == true'],
  ['fieldMap.ts:144 (script)', 'importação (valor calculado por script)', 'import (value computed by script)'],
  ['fieldMap.ts:144 (campo de origem)', 'importação (de u_status)', 'import (from u_status)'],
];

describe('todas as frases do motor que a interface mostra', () => {
  it('cada frase sai no inglês esperado, e em português fica como veio', () => {
    for (const [where, pt, en] of CASES) {
      expect(engineText(pt, 'en'), where).toBe(en);
      expect(engineText(pt, 'pt'), where).toBe(pt);
    }
  });

  it('nenhuma frase passa sem tradução, nem pela metade, e os horários ficam intactos', () => {
    // Palavras que só existem em português: se alguma sobra na saída, um padrão geral pegou a frase antes do específico.
    const leftover = /(?<!\p{L})(não|às|de|da|ao|na|em|ou|gravação|gravações|gravou|grava|gravam|gravado|regra|regras|campo|registro|salvo|salvamento|mudou|mudança|nenhum|nenhuma|também|está|formulário|navegador|valor|roda|rodou|sempre|botão|importação|pelo|pela|uma|um|que|com|sem|por|para|este|esta|neste|nesta|passo|ação|vazio)(?!\p{L})/iu;
    const seen = new Set<string>();
    for (const [where, pt] of CASES) {
      expect(seen.has(pt), `frase repetida: ${where}`).toBe(false);
      seen.add(pt);
      const out = engineText(pt, 'en');
      expect(out, where).not.toBe(pt);
      expect(leftover.exec(out)?.[0], `${where}: ${out}`).toBeUndefined();
      for (const time of pt.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g) ?? []) expect(out, where).toContain(time);
    }
  });

  it('valor com quebra de linha ou com aspas não atrapalha', () => {
    // signatures/scriptFacts.ts:95: o valor novo de um campo de texto pode ter várias linhas.
    expect(engineText('o código grava "line 1\nline 2" neste campo', 'en')).toBe('the code writes "line 1\nline 2" to this field');
    // signatures/scriptFacts.ts:138: nome de regra com aspas.
    expect(engineText('order 100: roda antes de "Set "VIP" priority" (order 400), que grava depois', 'en')).toBe('order 100: runs before "Set "VIP" priority" (order 400), which writes later');
  });

  it('texto montado com " · ": só os pedaços do motor mudam; nomes e condições ficam como vieram', () => {
    // fieldMap.ts:120: operações · filtro (humanQuery) · condição em script. O filtro vem do motor já em texto.
    expect(engineText('insert/update · priority = 1', 'en')).toBe('insert/update · priority = 1');
    // Nome de flow sem passo (signatures/flowAndWorkflow.ts:15): nada a traduzir.
    expect(engineText('Auto close', 'en')).toBe('Auto close');
    expect(engineText('sempre · com o campo vazio', 'pt')).toBe('sempre · com o campo vazio');
  });
});
