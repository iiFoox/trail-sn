// Liga-se a um navegador já aberto e logado na PDI (porta de depuração). A instância é lida da aba aberta e nunca impressa.
import { chromium } from 'playwright';

export async function conectar(argv = process.argv.slice(2)) {
  const opt = (nome, padrao) => { const i = argv.indexOf(`--${nome}`); return i >= 0 ? argv[i + 1] : padrao; };
  const flag = (nome) => argv.includes(`--${nome}`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${opt('porta', '9339')}`);
  const ctx = browser.contexts()[0];
  const aberta = ctx.pages().find((p) => /^https:\/\//.test(p.url()) && !/^https:\/\/(www\.)?(bing|google|microsoft|msn)\./.test(p.url()));
  if (!aberta) throw new Error('Abra a PDI numa aba do navegador de teste e faça o login antes de rodar.');
  const origin = new URL(aberta.url()).origin;
  const mask = (s) => String(s).split(origin).join('<pdi>').split(new URL(origin).host).join('<pdi>');
  // Aba de trabalho: uma lista da instância, com g_ck para a Table API.
  const api = await ctx.newPage();
  await api.goto(`${origin}/incident_list.do?sysparm_query=short_descriptionSTARTSWITH%5BPT%5D`, { waitUntil: 'domcontentloaded' });
  await api.waitForFunction(() => typeof window.g_ck === 'string', null, { timeout: 30000 });
  const call = (method, path, body) => api.evaluate(async ({ method, path, body }) => {
    const r = await fetch('/api/now/' + path, { method, headers: { 'X-UserToken': window.g_ck, Accept: 'application/json', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, result: j.result, total: r.headers.get('X-Total-Count') };
  }, { method, path, body });
  const find = async (table, query, fields = '') => (await call('GET', `table/${table}?sysparm_limit=1${fields ? `&sysparm_fields=${fields}` : ''}&sysparm_query=${encodeURIComponent(query)}`)).result?.[0];
  const fechar = async () => { await api.close().catch(() => undefined); await browser.close(); };
  return { browser, ctx, api, origin, mask, call, find, opt, flag, fechar };
}
