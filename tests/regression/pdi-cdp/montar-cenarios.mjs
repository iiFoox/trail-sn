// Monta os cenários [PT] numa PDI por um navegador já logado. Idempotente; não apaga nada. Uso: ver README.md.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conectar } from './_cdp.mjs';

const reg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { ctx, api, origin, mask, call, find, flag, fechar } = await conectar();
const out = {};
try {
  // ---------- fases 1 e 2: regras e registros (scripts do projeto, pela Table API) ----------
  await api.evaluate(readFileSync(resolve(reg, 'pdi-setup-fase1-rest.js'), 'utf8') + '\n;window.trailSetupF1 = trailSetupF1;');
  await api.evaluate(readFileSync(resolve(reg, 'pdi-setup-fase2-rest.js'), 'utf8') + '\n;window.trailSetupF2 = trailSetupF2;');
  out.fase1 = Object.keys(await api.evaluate(() => window.trailSetupF1())).length + ' registros';
  out.fase2 = Object.keys(await api.evaluate(() => window.trailSetupF2())).length + ' registros';

  // ---------- revisão 1.4.9: regra before e registros próprios ----------
  const brName = '[PT] R149 before impacto 2';
  if (!(await find('sys_script', `name=${brName}`, 'sys_id'))) {
    await call('POST', 'table/sys_script', { name: brName, collection: 'incident', active: 'true', when: 'before', order: '100', action_update: 'true', action_insert: 'false', advanced: 'true',
      filter_condition: 'short_descriptionSTARTSWITH[PT] R149-BR^EQ',
      script: '(function executeRule(current, previous) {\n  if (current.impact == 3) current.impact = 2; // regra de teste da revisão 1.4.9\n})(current, previous);' });
  }
  const inc = async (sd, extra = {}) => (await find('incident', `short_description=${sd}`, 'sys_id,number,sys_mod_count')) ?? (await call('POST', 'table/incident', { short_description: sd, ...extra })).result;
  const patch = (id, body) => call('PATCH', `table/incident/${id}?sysparm_fields=sys_mod_count`, body);
  const rBr = await inc('[PT] R149-BR', { impact: '1', urgency: '3' });
  if (Number(rBr.sys_mod_count) === 0) await patch(rBr.sys_id, { impact: '3' });
  out['R149-BR'] = rBr.number;
  const rBig = await inc('[PT] R149-MUITAS', { category: 'inquiry', impact: '3', urgency: '3' });
  if (flag('grande')) {
    // Mais de 1000 linhas de auditoria: category muda cedo (2 vezes) e no fim (2 vezes).
    const total = 300;
    for (let i = Number(rBig.sys_mod_count); i < total; i++) {
      const body = { description: `[PT] R149 gravação ${i + 1}`, urgency: String((i % 3) + 1), impact: String(((i + 1) % 3) + 1) };
      if (i === 3) body.category = 'network'; if (i === 6) body.category = 'hardware';
      if (i === total - 4) body.category = 'software'; if (i === total - 2) body.category = 'database';
      await patch(rBig.sys_id, body);
    }
  } else if (Number(rBig.sys_mod_count) === 0) { await patch(rBig.sys_id, { category: 'network' }); await patch(rBig.sys_id, { category: 'software' }); }
  out['R149-MUITAS'] = `${rBig.number}: ${(await call('GET', `table/sys_audit?sysparm_limit=1&sysparm_fields=sys_id&sysparm_query=tablename=incident^documentkey=${rBig.sys_id}`)).total} linhas de auditoria`;
  const rTime = await inc('[PT] R149-TEMPO', { category: 'inquiry' });
  if (flag('espacado')) for (let i = Number(rTime.sys_mod_count); i < 13; i++) { await patch(rTime.sys_id, { description: `[PT] R149 tempo ${i + 1}`, urgency: String((i % 3) + 1) }); if (i < 12) await new Promise((r) => setTimeout(r, 70000)); }
  out['R149-TEMPO'] = rTime.number;

  // ---------- ações: formulário (transação de formulário de verdade) e API ----------
  const rec = (table, sd) => find(table, `short_description=${sd}`, 'sys_id,number,sys_mod_count');
  const form = async (key, table, values, waitMs = 2500) => {
    const r = await rec(table, `[PT] ${key}`);
    if (!r) { out[key] = 'registro não encontrado'; return; }
    if (Number(r.sys_mod_count) > 0) { out[key] = `${r.number}: já gravado, pulado`; return; }
    const page = await ctx.newPage();
    try {
      await page.goto(`${origin}/${table}.do?sys_id=${r.sys_id}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => typeof window.g_form?.setValue === 'function' && typeof window.gsftSubmit === 'function', null, { timeout: 30000 });
      await page.waitForTimeout(1500);
      // g_form.setValue dispara os client scripts (onChange), como a pessoa mudando o campo.
      await page.evaluate((v) => { for (const [f, val] of Object.entries(v)) window.g_form.setValue(f, val); }, values);
      await page.waitForTimeout(waitMs);
      // Campo que virou obrigatório com a mudança (Work notes quando a prioridade muda): preenche para o salvamento valer.
      const filled = await page.evaluate(() => { const m = window.g_form.getMissingFields?.() ?? []; for (const f of m) window.g_form.setValue(f, '[PT] cenário de teste'); return m; });
      if (filled.length) await page.waitForTimeout(600);
      const nav = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => undefined);
      await page.evaluate(() => window.gsftSubmit(null, window.g_form.getFormElement(), 'sysverb_update_and_stay'));
      await nav;
      await page.waitForTimeout(1500);
      const after = await rec(table, `[PT] ${key}`);
      out[key] = `${r.number}: ${Number(after?.sys_mod_count) > 0 ? 'salvo pelo formulário' : 'NÃO GRAVOU (confira campos obrigatórios)'}${filled.length ? ` (preenchido: ${filled.join(', ')})` : ''}`;
    } catch (e) { out[key] = 'erro: ' + String(e).slice(0, 140); }
    await page.close().catch(() => undefined);
  };
  await form('F1-ASSIGN', 'incident', { category: 'network' });
  await form('F1-SEQ', 'incident', { impact: '3' });
  await form('F1-LOOKUP', 'incident', { impact: '1', urgency: '1' }, 3000);
  await form('F1-CLIENT', 'incident', { category: 'hardware' });
  await form('F1-OTHER', 'problem', { impact: '3' });
  await form('F2-USER', 'incident', { contact_type: 'email', description: 'mudou pela pessoa', urgency: '2' });
  for (const k of ['F2-CLIENT', 'F2-BEFORE', 'F2-AFTER', 'F2-ASYNC', 'F2-MIXED']) await form(k, 'incident', { contact_type: 'phone' });
  const many = await rec('incident', '[PT] F1-MANY'), rest = await rec('incident', '[PT] F1-REST'), f2rest = await rec('incident', '[PT] F2-REST');
  if (many && Number(many.sys_mod_count) === 0) { for (let i = 0; i < 60; i++) await patch(many.sys_id, { state: i % 2 ? '1' : '2' }); out['F1-MANY'] = `${many.number}: 60 gravações pela API`; } else out['F1-MANY'] = 'já gravado, pulado';
  if (rest && Number(rest.sys_mod_count) === 0) { await patch(rest.sys_id, { urgency: '1' }); out['F1-REST'] = `${rest.number}: gravado pela API`; } else out['F1-REST'] = 'já gravado, pulado';
  if (f2rest && Number(f2rest.sys_mod_count) === 0) { await patch(f2rest.sys_id, { contact_type: 'email', description: 'mudou pela API', urgency: '2' }); out['F2-REST'] = `${f2rest.number}: gravado pela API`; } else out['F2-REST'] = 'já gravado, pulado';
  console.log(mask(JSON.stringify(out, null, 1)));
  console.log('Regras assíncronas levam alguns segundos: espere um pouco antes de rodar a bateria.');
} catch (e) { console.log(mask('ERRO: ' + (e?.stack ?? e))); process.exitCode = 1; }
await fechar();
