// Roda cases-r149.json na aba logada, com o motor compilado para o navegador. Só leitura (GET). Uso: ver README.md.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { conectar } from './_cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { api, mask, opt, fechar } = await conectar();
try {
  const cases = JSON.parse(readFileSync(resolve(here, '../cases-r149.json'), 'utf8'));
  const run = async (file) => {
    await api.evaluate(readFileSync(file, 'utf8'));
    return api.evaluate(async (list) => { const r = await window.TrailRegression.runCases(list); return (r.results ?? r).map((x) => ({ id: x.id, ok: x.ok, ms: x.ms, calls: x.calls, detail: x.detail })); }, cases);
  };
  const med = (l, k) => l.map((x) => x[k]).sort((p, q) => p - q)[Math.floor(l.length / 2)];
  const resumo = (l) => ({ passaram: l.filter((x) => x.ok).length, total: l.length, medianaMs: med(l, 'ms'), medianaChamadas: med(l, 'calls'), falhas: l.filter((x) => !x.ok).map((x) => `${x.id}: ${x.detail}`.slice(0, 240)) });
  const atual = await run(resolve(here, '../browser/dist/regression.js'));
  const out = { atual: resumo(atual) };
  const outra = opt('comparar');
  if (outra) {
    const antes = await run(resolve(outra));
    out.comparado = resumo(antes);
    const limpo = (d) => d.replace(/ \(lento.*$/, '');
    out.diferentes = antes.map((x) => { const y = atual.find((z) => z.id === x.id); return !y || x.ok !== y.ok || limpo(x.detail) !== limpo(y.detail) ? { id: x.id, comparado: `${x.ok ? 'ok' : 'FALHA'} ${x.detail}`.slice(0, 180), atual: y ? `${y.ok ? 'ok' : 'FALHA'} ${y.detail}`.slice(0, 180) : 'ausente' } : null; }).filter(Boolean);
  }
  console.log(mask(JSON.stringify(out, null, 1)));
  if (out.atual.falhas.length) process.exitCode = 1;
} catch (e) { console.log(mask('ERRO: ' + (e?.stack ?? e))); process.exitCode = 1; }
await fechar();
