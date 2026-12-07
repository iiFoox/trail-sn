# Cenários na PDI por um navegador já logado

Scripts para montar os cenários `[PT]` e rodar a bateria numa PDI **sem digitar senha**: eles se ligam a um navegador que
você mesmo abriu e logou. Nada aqui apaga registros; tudo que é criado leva o prefixo `[PT]` e as montagens são
idempotentes (rodar de novo não duplica).

## Passo a passo

1. Abra o Edge (ou o Chrome) com a porta de depuração e um perfil só de teste, e faça o login na PDI como admin:

   ```
   msedge --remote-debugging-port=9339 --user-data-dir=%TEMP%\trail-pdi
   ```

2. Monte os cenários (regras e registros das fases 1 e 2, os registros `[PT] R149` e as ações de cada um):

   ```
   node tests/regression/pdi-cdp/montar-cenarios.mjs
   ```

   Opções: `--porta 9339`, `--grande` (cria também o registro com mais de 1000 linhas de auditoria, uns 3 minutos) e
   `--espacado` (13 gravações a 70 s no registro da linha do tempo, uns 15 minutos).

3. Compile o motor para o navegador e rode a bateria:

   ```
   npx vite build -c tests/regression/browser/vite.config.ts
   node tests/regression/pdi-cdp/rodar-bateria.mjs
   ```

   Para comparar com outra versão do motor, compile o bundle dela e passe o arquivo:
   `node tests/regression/pdi-cdp/rodar-bateria.mjs --comparar caminho/regression-antiga.js`.

## O que cada arquivo faz

- `montar-cenarios.mjs`: roda `pdi-setup-fase1-rest.js` e `pdi-setup-fase2-rest.js` (Table API), cria a regra e os
  registros `[PT] R149`, e dispara as ações: salvamentos pelo formulário (com `g_form.setValue` e o "Save" do cabeçalho,
  para gerar transações de formulário de verdade) e gravações pela API. Campo que vira obrigatório com a mudança (nesta
  PDI, *Work notes* quando a prioridade muda) é preenchido.
- `rodar-bateria.mjs`: roda `../cases-r149.json` na aba logada. Os casos acham o registro pelo texto
  (`short_description`), não pelo número, então valem em qualquer PDI.
- `../cases-r149.json`: 31 casos (fases 1 e 2 da bateria original, mais dois da revisão 1.4.9).

## Resultado de referência (07/12/2026, PDI nova, admin)

30 de 31 casos, igual no motor da 1.4.8 e no da 1.4.9. O que falha nos dois é `F1-MANY` (60 gravações seguidas pela
API no mesmo campo): a regra nativa "task reopener" sai à frente da pessoa. Mediana de 3,7 s e 29 chamadas por caso.
