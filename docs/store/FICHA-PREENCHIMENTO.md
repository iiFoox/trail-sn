# Ficha de preenchimento das lojas (Trail 1.4.10)

Tudo pronto para copiar e colar, campo por campo. Os textos estão em texto puro, porque as lojas não aceitam markdown.
Arquivos: pacote de loja `packages/trail-chrome-1.4.10.zip` (serve para Chrome e Edge); pacote da pasta carregada manualmente `packages/trail-extensao-1.4.10.zip`; imagens nesta pasta (`docs/store/`).

| Campo | Arquivo | Tamanho | Chrome | Edge |
|---|---|---|---|---|
| Pacote da loja | `packages/trail-chrome-1.4.10.zip` | 319.923 bytes | obrigatório | obrigatório |
| Pasta empacotada para instalação manual | `packages/trail-extensao-1.4.10.zip` | 320.138 bytes | não enviar | não enviar |
| Logo da loja | `logo-300.png` | 300×300 | — (usa o ícone do pacote) | obrigatório |
| Capturas de tela | `shot-1-resposta.png` … `shot-5-flows.png` | 1280×800 | 1 a 5 | 1 a 6 |
| Bloco promocional pequeno | `tile-440x280.png` | 440×280 | obrigatório | opcional |

O nome localizado (`Trail — Perícia de registros ServiceNow` / `Trail — ServiceNow Record Forensics`) e a descrição curta vêm do próprio pacote no Chrome. No Edge, use os campos abaixo.

## Notas da versão 1.4.10
PT: Mais precisão e acabamento. Datas de outro ano agora mostram o ano. O tempo de salvamento deixa de listar jobs que não são do registro, e a simulação inclui flows com gatilho "muda" e "muda de". Quando falta acesso às regras, o painel diz isso em vez de "nenhum", e sessão expirada pede novo login em todas as fontes. No painel: um único bloco de avisos, Esc num campo de texto não fecha mais o painel, setas só agem na barra de abas e na lista do histórico, confirmação antes de desconectar uma instância, aviso para reconectar quando a permissão é retirada, e fuso horário indicado no PDF e no CSV. O atalho do painel recusa combinações do navegador e do AltGr. Nenhuma permissão nova.

EN: More precision and polish. Dates from another year now show the year. Save timing no longer lists jobs that do not belong to the record, and the simulation includes flows triggered by "changes" and "changes from". When rule access is missing, the panel says so instead of "none", and an expired session asks you to sign in again for every source. In the panel: a single block of notices, Esc in a text field no longer closes the panel, arrow keys act only on the tab bar and the history list, a confirmation before disconnecting an instance, a prompt to reconnect when the permission is removed, and the time zone shown in the PDF and the CSV. The panel shortcut refuses browser and AltGr combinations. No new permissions.

## Notas da versão 1.4.9 (anterior)
PT: Mais precisão e um painel mais claro no que diz. Registros com mais de mil linhas de auditoria agora mostram a mudança mais recente de verdade, e a linha do tempo busca as transações das gravações mais novas. Gravações seguidas no mesmo segundo, comuns em integrações, aparecem todas, com quem gravou. Sessão expirada pede novo login em vez de dizer que o registro não existe, e trocar de usuário não reaproveita o acesso do anterior. No painel: botões para tentar de novo e para cancelar uma análise, aviso de boas-vindas uma única vez, tema claro sem clarão escuro ao abrir, arrasto que acompanha o ponteiro com a página em zoom e melhor uso pelo teclado. Não pede permissão nova.

EN: More precise, and a panel that is clearer about what it says. Records with more than a thousand audit lines now show the truly latest change, and the timeline looks up the transactions of the most recent saves. Back-to-back saves in the same second, common with integrations, are all listed, with who saved. An expired session asks you to sign in again instead of saying the record does not exist, and switching users no longer reuses the previous user's access. In the panel: buttons to retry and to cancel an analysis, the welcome note shown only once, light theme with no dark flash on open, dragging that follows the pointer when the page is zoomed, and better keyboard use. No new permission is requested.

## Notas da versão 1.4.8 (anterior)
PT: Sem acesso à auditoria, o Trail agora reconstrói as mudanças de um campo a partir dos envios de formulário que a própria instância guarda: mostra quem salvou, o valor antes e depois, e as mudanças que nenhum formulário enviou (como as feitas por fluxos), com o intervalo em que aconteceram e os fluxos que rodaram nele. Só entra o que bate com o valor atual do registro; o que não dá para confirmar fica marcado. A visão do registro inteiro também passa a funcionar sem auditoria e avisa quando ela não está disponível. Nomes de valores de referência aparecem no lugar de códigos, fluxos do histórico têm link, e o painel ficou mais enxuto.

EN: Without audit access, Trail now rebuilds a field's changes from the form submissions the instance itself keeps: it shows who saved, the value before and after, and the changes no form sent (such as those made by flows), with the interval in which they happened and the flows that ran in it. Only what matches the record's current value is shown; anything that cannot be confirmed is marked. The whole-record view also works without audit and says when the audit is unavailable. Reference values show their names instead of codes, flows in the history have links, and the panel is leaner.

## Notas da versão 1.4.7
PT: Campos de outro registro mostrados no formulário (dot-walking, como solicitacao.number) agora têm o ícone: o Trail segue a referência e investiga o registro apontado. Sem acesso à auditoria, o Trail lê o histórico guardado do registro (History) para campos que não aparecem no histórico do formulário, e nunca provoca a criação desse histórico na instância. Mais precisão: um script do formulário que altera o valor ao salvar e regras que regravam o campo logo depois de uma gravação pela API não deixam mais a pessoa como autora certa.

EN: Fields from another record shown on the form (dot-walking, like request.number) now have the icon: Trail follows the reference and investigates that record. Without audit access, Trail reads the record’s stored history (History) for fields that are not in the form history, and never causes that history to be created on the instance. More precise: a form script that changes the value on save, and rules that rewrite the field right after an API write, no longer leave the person as the certain author.

## Descrição curta (Edge pede; até 132 caracteres)
PT: Descubra o que mudou qualquer campo do ServiceNow e por quê. Funciona sem admin, sem instalar nada nem criar papel. Só leitura.
EN: Find out what changed any ServiceNow field and why. Works without admin, nothing to install, no new role needed. Read-only.

## Descrição longa (PT)
```
Um campo de um incidente, mudança ou tarefa apareceu com outro valor e ninguém sabe se foi uma pessoa, uma integração, uma regra de negócio, um script, um job agendado ou um flow. O Trail responde: o que mudou este campo, quando e por quê.

FUNCIONA SEM SER ADMIN
O Trail usa o que o seu próprio login já vê na instância. Não instala nada no ServiceNow e não cria papel nenhum. Quando a auditoria completa é restrita para o seu perfil, ele usa o histórico que você já enxerga no formulário e o histórico guardado do registro, e diz, em palavras simples, o que os seus papéis deixam ver.

PRINCIPAIS RECURSOS
• Ícone ao lado de cada campo: um clique mostra quem mudou, quando, de qual valor para qual, com os rótulos do formulário e o grau de certeza (alta, média ou baixa), mais um resumo pronto para colar no chamado.
• Provas verificáveis: os fatos que sustentam a conclusão, por que as outras hipóteses foram descartadas e alertas de regras em conflito.
• Rastro segundo a segundo: salvamento do formulário, regras de negócio, eventos, flows e jobs na janela da alteração.
• Aba Flows: os flows que rodaram no registro (com subflows logo abaixo do flow pai) e os flows configurados para a tabela, com o gatilho em palavras e os campos que gravam.
• O que roda neste registro: regras de negócio em ordem de execução, script includes, client scripts, UI policies, botões e jobs, com busca e o filtro "Só o que rodou aqui".
• Tudo que mudou: alterações agrupadas por momento de salvamento, investigação do registro inteiro ou de colunas pela lista, com exportação em CSV, texto ou PDF.
• Versões de scripts e regras: quem salvou, quando, de qual update set e o que mudou em cada uma. Comparar dois momentos do registro.
• Bolinha-assistente que pode ser arrastada para qualquer lugar e painel flutuante redimensionável, com modo Sempre visível, tema claro ou escuro, atalho configurável (Alt+Shift+P) e painel lateral do navegador.
• Campos de outro registro (dot-walking): o ícone segue a referência e investiga o registro apontado.
• Acompanha a navegação: ao trocar de registro, o painel se atualiza sozinho.

PRIVACIDADE E SEGURANÇA
• Somente leitura: só faz consultas GET. Não cria, não altera e não apaga nada na instância.
• Respeita as ACLs: usa a sua sessão e nunca vê além do que o ServiceNow permite ao seu usuário.
• Sem telemetria e sem servidores de terceiros: as consultas vão direto do navegador para a sua instância.
• Permissão por instância: você autoriza só as instâncias que quiser conectar.

Política de privacidade: https://trail-sn.vercel.app/privacidade/
```

## Long description (EN)
```
A field on an incident, change or task suddenly shows a different value and nobody knows whether it was a person, an integration, a business rule, a script, a scheduled job or a flow. Trail answers: what changed this field, when and why.

WORKS WITHOUT ADMIN
Trail uses what your own login already sees on the instance. Nothing is installed on ServiceNow and no role is created. When full audit access is restricted for your user, it uses the form history you already see and the record’s stored history, and tells you, in plain words, what your roles let it see.

KEY FEATURES
• Icon next to every field: one click shows who changed it, when, from which value to which, with the form's own labels and a certainty level (high, medium or low), plus a summary ready to paste into the ticket.
• Verifiable proof: the facts behind the conclusion, why other causes were ruled out and warnings about conflicting rules.
• Second-by-second trace: form save, business rules, events, flows and jobs around the change.
• Flows tab: flows that ran on the record (subflows shown under their parent flow) and flows configured for the table, with the trigger in plain words and the fields they write.
• What runs on this record: business rules in execution order, script includes, client scripts, UI policies, buttons and jobs, with search and a "Only what ran here" filter.
• Everything that changed: changes grouped by save, whole-record or column investigation from lists, export to CSV, text or PDF.
• Versions of scripts and rules: who saved, when, from which update set and what changed in each one. Compare two moments of the record.
• Draggable assistant bubble and resizable floating panel, with Always on top mode, light or dark theme, configurable shortcut (Alt+Shift+P) and the browser side panel.
• Fields from another record (dot-walking): the icon follows the reference and investigates that record.
• Follows navigation: when you open another record, the panel updates by itself.

PRIVACY AND SECURITY
• Read-only: GET requests only. It never creates, changes or deletes anything on the instance.
• ACL-bound: uses your session and never sees beyond what ServiceNow allows your user.
• No telemetry, no third-party servers: queries go straight from the browser to your instance.
• Per-instance permission: you authorize only the instances you choose to connect.

Privacy policy: https://trail-sn.vercel.app/privacidade/
```

## Chrome: aba "Listagem da loja"
- Categoria: Ferramentas para desenvolvedores (Developer Tools)
- Idioma: Português (Brasil)
- Site oficial / página inicial: https://trail-sn.vercel.app/b3/
- URL de suporte: https://github.com/iiFoox/trail-sn/issues
- Vídeo do YouTube: deixar em branco

## Chrome: aba "Práticas de privacidade"
Finalidade única:
```
Investigar alterações em registros do ServiceNow: mostrar o que mudou um campo, quando e por quê, lendo a auditoria, o histórico e as automações da instância com a sessão do próprio usuário. Somente leitura.
```
Justificativas das permissões:
- storage:
```
Guarda as preferências do usuário (tema, idioma, atalho, modo do painel, posição da bolinha), a lista de instâncias que ele conectou e o estado da investigação de cada aba.
```
- sidePanel:
```
Mostra o painel do Trail no painel lateral do navegador quando o usuário escolhe esse modo.
```
- activeTab:
```
Lê o contexto do registro do ServiceNow aberto na aba atual (tabela e sys_id) quando o usuário clica no ícone da extensão.
```
- scripting:
```
Insere os ícones ao lado dos campos, a bolinha-assistente e o painel flutuante nas abas das instâncias que o usuário conectou.
```
- contextMenus:
```
Adiciona a entrada "Trail" ao menu de clique direito da página e atalhos no menu do ícone da extensão (abrir painel flutuante, lateral ou janela, mostrar/ocultar ícones, opções).
```
- Permissão de host:
```
Pedida só quando o usuário clica em "Conectar esta instância", e apenas para a instância ServiceNow dele (ex.: https://empresa.service-now.com). Serve para consultar, com a sessão do próprio usuário e só por GET, o registro, a auditoria e as automações. Nada é pedido na instalação.
```
Código remoto: **Não, não estou usando código remoto.**

Uso de dados (marcar):
- [x] Informações de identificação pessoal (nomes de usuários que aparecem nos registros do ServiceNow)
- [x] Informações de autenticação (o token da sessão do ServiceNow, usado só para consultar a própria instância)
- [x] Conteúdo do site (os registros e o histórico lidos da instância)
- [ ] todas as outras

Certificações (marcar as três):
- [x] Não vendo nem transfiro dados a terceiros fora dos casos de uso aprovados
- [x] Não uso nem transfiro dados para finalidades não relacionadas à função principal
- [x] Não uso nem transfiro dados para determinar crédito ou conceder empréstimos

URL da política de privacidade: https://trail-sn.vercel.app/privacidade/

## Chrome: aba "Distribuição"
- Pagamento: Gratuito
- Visibilidade: Público
- Regiões: Todas

## Chrome: instruções de teste para o revisor (se pedir)
```
Trail needs a ServiceNow instance to run live. To review without one:
1) Interactive demo of the full UI (same code, demo data): https://trail-sn.vercel.app/b3/
2) After installing, open chrome-extension://<extension-id>/src/sidepanel/index.html?demo=1 to see the panel with demo data.
A free ServiceNow developer instance can be requested at https://developer.servicenow.com. Open any incident, click the extension icon, choose "Connect this instance", then click the Trail icon next to any field.
The extension is read-only: it only sends GET requests to the instance the user connects.
```

## Edge: Partner Center
- Availability: Public, todos os mercados
- Properties:
  - Category: Developer tools
  - Privacy policy URL: https://trail-sn.vercel.app/privacidade/
  - Website: https://trail-sn.vercel.app/b3/
  - Support: https://github.com/iiFoox/trail-sn/issues
  - Mature content: Não
  - "Does your extension access, collect, or transmit personal information?": Sim
- Store listings: adicionar Portuguese (Brazil) e English. Em cada um: descrição longa (acima), descrição curta (acima), logo `logo-300.png`, as 5 capturas e, opcionalmente, o tile `tile-440x280.png`. Search terms: ServiceNow, audit, forensics, business rule, flow designer
- Notes for certification: o mesmo texto das instruções de teste acima.
