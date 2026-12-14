/**
 * Service worker (MV3). Recebe pedidos, roda o motor com o cliente REST,
 * guarda estado em chrome.storage.session e abre o painel. Não toca no DOM.
 * Nenhum estado em memória que importe: o worker pode ser encerrado a qualquer momento.
 */
import { FetchRestClient, forgetInstanceCaches, detectAccess, fetchRetention, fetchTokenFromHtml, investigate, batchItemFrom, fieldMap, previewChange, recordTimeline, scanTableConflicts, type AccessReport, type BatchItem, type MetaCache, type TableMeta, recordFlows, tableAutomations, fieldState, fieldStates, fieldRules, simulateValue, saveTiming, visibility, findUsers, compareInstances, recordVersions, versionPayloads, resolveDotWalk, DOT_PATH } from '@trail/core';
import { addInstance, hasHostPermission, INSTANCES_KEY, isEnabled, listInstances, looksLikeServiceNow, removeInstance, SCRIPT_ID_PREFIX, scriptId } from '../shared/instances';
import { loadPrefs, PREFS_KEY, savePrefs, type PanelMode } from '../shared/prefs';
import { normalizeInstanceLanguage, storageKey, type Message, type PageContext, type ProbeResult, type TabState } from '../shared/messages';

const session = chrome.storage.session;

/** Metadados guardados na sessão (regras, scripts e colunas das tabelas): só economia, podem sair a qualquer momento. */
async function dropMetaCaches(): Promise<void> {
  const all = await session.get(null).catch(() => ({} as Record<string, unknown>));
  const cached = Object.keys(all).filter((k) => k.startsWith('meta:') || k.startsWith('meta|'));
  if (cached.length) await session.remove(cached).catch(() => undefined);
}
/**
 * Grava na sessão o que não pode derrubar uma análise se não couber (token, relatório de acesso, retenção, idioma,
 * cache). Com a sessão cheia (cota de 10 MB), os metadados guardados saem e a gravação é tentada de novo; se ainda
 * assim não couber, o dado só deixa de ficar guardado. Antes a gravação estourava e virava erro da análise.
 */
async function sessionPut(items: Record<string, unknown>): Promise<boolean> {
  try { await session.set(items); return true; } catch {
    await dropMetaCaches();
    return session.set(items).then(() => true, () => false);
  }
}

declare const __TRAIL_BUILD_ID__: string;

// Só a instalação sem compactação observa arquivos locais. A versão da loja não usa esse caminho.
async function isDevelopmentInstall(): Promise<boolean> {
  if (chrome.runtime.getManifest().update_url) return false;
  try { return (await chrome.management.getSelf()).installType === 'development'; }
  catch { return false; }
}

let checkingBuild = false;
let reloadingBuild = false;
async function checkBuild(): Promise<void> {
  if (checkingBuild || reloadingBuild) return;
  checkingBuild = true;
  try {
    // getSelf não exige permissão e a chamada à API mantém o worker ativo entre as verificações.
    if (!(await isDevelopmentInstall())) return;
    const response = await fetch(chrome.runtime.getURL('build.txt'), { cache: 'no-store' });
    if (!response.ok) return; // a cópia para a pasta fixa pode estar em andamento
    const diskBuild = (await response.text()).trim();
    if (diskBuild && diskBuild !== __TRAIL_BUILD_ID__) {
      reloadingBuild = true;
      chrome.runtime.reload();
    }
  } catch { /* arquivo temporariamente indisponível; tenta de novo */ }
  finally { checkingBuild = false; }
}

// Alarms exigiria uma permissão nova e tem período mínimo de 30 s. O intervalo de 3 s
// vale enquanto o worker está vivo; getSelf renova sua atividade. Se ele reiniciar,
// o ID embutido no background.js ainda detecta um build copiado durante o sono.
void isDevelopmentInstall().then((development) => {
  if (!development) return;
  void checkBuild();
  setInterval(() => { void checkBuild(); }, 3000);
});

// ---------- abrir o painel: lateral ou janela separada ----------
const WINDOW_KEY = 'panelWindow';
const WINDOW_WIDTH = 440;
async function panelWindowBounds(): Promise<{ left?: number; top?: number; width: number; height: number }> {
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => chrome.windows.getCurrent().catch(() => undefined));
  if (win?.left === undefined || win.top === undefined || win.width === undefined || win.height === undefined) return { width: WINDOW_WIDTH, height: 860 };
  return {
    left: win.left + Math.max(0, win.width - WINDOW_WIDTH),
    top: win.top,
    width: WINDOW_WIDTH,
    height: Math.max(360, Math.min(1200, win.height)),
  };
}
async function openWindow(): Promise<void> {
  const bounds = await panelWindowBounds();
  const o = await session.get(WINDOW_KEY);
  const id = o[WINDOW_KEY] as number | undefined;
  if (typeof id === 'number') {
    try {
      await chrome.windows.update(id, { state: 'normal' });
      // Posição recusada (janela normal maior que o monitor ou fora dele): só traz para a frente.
      await chrome.windows.update(id, { ...bounds, focused: true }).catch(() => chrome.windows.update(id, { focused: true }));
      return;
    } catch { /* foi fechada */ }
  }
  const url = chrome.runtime.getURL('src/sidepanel/index.html?window=1');
  // O navegador recusa posições com menos de metade da janela visível (ex.: depois de desligar um segundo monitor).
  // Nesse caso abre sem posição, onde o navegador escolher, em vez de não abrir nada.
  const w = await chrome.windows.create({ url, type: 'popup', ...bounds, focused: true })
    .catch(() => chrome.windows.create({ url, type: 'popup', width: bounds.width, height: bounds.height, focused: true }))
    .catch(() => chrome.windows.create({ url, type: 'popup', focused: true }));
  if (w?.id !== undefined) await sessionPut({ [WINDOW_KEY]: w.id });
}
/**
 * Painel na página (flutuante): pede ao quadro de cima da aba para mostrar. Sem o Trail na aba (instância não conectada,
 * página que não é do ServiceNow), cai para a janela separada, que não depende de gesto do usuário.
 */
async function openFloat(tabId: number, toggle = false): Promise<void> {
  if (!(await connectedOriginForTab(tabId))) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const url = tab?.url;
    const origin = url?.startsWith('https://') ? new URL(url).origin : undefined;
    if (tab && url && origin && (looksLikeServiceNow(url) || (await listInstances()).some((i) => i.origin === origin))) {
      await openConnectionPrompt(tab, origin);
    } else await openWindow();
    return;
  }
  const send = (type: 'float-toggle' | 'float-open') => chrome.tabs.sendMessage(tabId, { type, tabId }, { frameId: 0 }).then((r) => !!r, () => false);
  let ok = await send(toggle ? 'float-toggle' : 'float-open');
  // O content reinjetado pode restaurar o painel salvo antes desta segunda mensagem.
  // Repetir um toggle o fecharia; após a reinjeção, a intenção do clique é abrir.
  if (!ok && await reinjectConnectedTab(tabId)) ok = await send('float-open');
  if (!ok) await openWindow();
}
/** Reinjeta só em aba cuja origem está conectada e tem permissão de host. */
async function connectedOriginForTab(tabId: number): Promise<string | null> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  let origin: string;
  try { origin = new URL(tab?.url ?? '').origin; } catch { return null; }
  if (!(await listInstances()).some((i) => i.origin === origin)) return null;
  return await chrome.permissions.contains({ origins: [`${origin}/*`] }).catch(() => false) ? origin : null;
}
const reinjections = new Map<number, Promise<boolean>>();
function reinjectConnectedTab(tabId: number): Promise<boolean> {
  const pending = reinjections.get(tabId);
  if (pending) return pending;
  const task = doReinjectConnectedTab(tabId).finally(() => reinjections.delete(tabId));
  reinjections.set(tabId, task);
  return task;
}
async function doReinjectConnectedTab(tabId: number): Promise<boolean> {
  const origin = await connectedOriginForTab(tabId);
  if (!origin) return false;
  // Descobre os quadros da própria instância. Um iframe de outra origem não deve
  // impedir a reinjeção do quadro principal nem receber os scripts do Trail.
  // O page.js é injetado sempre, mesmo que uma cópia já responda na aba: depois de atualizar a extensão, a cópia que
  // responde é a da versão anterior. A nova manda a antiga se desligar (trail:dispose-page), então não duplica.
  const probe = () => ({ origin: location.origin });
  const top = { target: { tabId, frameIds: [0] }, world: 'MAIN' as const, func: probe };
  const topFrame = await chrome.scripting.executeScript(top).catch(() => []);
  if (!topFrame.length) return false;
  const frames = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: probe }).catch(() => null);
  if (!frames) {
    // A sondagem em todos os quadros falhou (um quadro navegou ou é de outra origem): injeta direto em todos.
    // O content se identifica e descarta cópias antigas, então injetar de novo onde já está não duplica nada.
    const all = { tabId, allFrames: true };
    await chrome.scripting.executeScript({ target: all, files: ['page.js'], world: 'MAIN' }).catch(() => undefined);
    return chrome.scripting.executeScript({ target: all, files: ['content.js'] }).then((r) => r.some((x) => x.frameId === 0), () => false);
  }
  let topInjected = false;
  for (const frame of frames) {
    if (frame.result?.origin !== origin) continue;
    const target = { tabId, frameIds: [frame.frameId] };
    try {
      await chrome.scripting.executeScript({ target, files: ['page.js'], world: 'MAIN' });
      await chrome.scripting.executeScript({ target, files: ['content.js'] });
      if (frame.frameId === 0) topInjected = true;
    } catch { /* um quadro pode ter navegado durante a injeção */ }
  }
  return topInjected;
}
async function openPanel(tabId: number | undefined, mode?: PanelMode): Promise<void> {
  // Com o modo conhecido, sidePanel.open é chamado antes de qualquer await: o Edge descarta o gesto do usuário
  // assim que a primeira promessa resolve, e o painel lateral deixa de abrir.
  if (mode === 'side') {
    if (tabId !== undefined) await chrome.sidePanel.open({ tabId }).catch(() => { /* já aberto ou sem gesto */ });
    return;
  }
  // Sem o modo no pedido (menu "Trail" da página), a preferência lida antes evita o await que faria o gesto se perder.
  if (mode === undefined && knownPanelMode === 'side') {
    if (tabId !== undefined) await chrome.sidePanel.open({ tabId }).catch(() => openFloat(tabId).catch(() => undefined));
    return;
  }
  const m = mode ?? (await loadPrefs()).panelMode;
  knownPanelMode = m;
  if (m === 'window') return openWindow();
  if (m === 'float') { if (tabId !== undefined) await openFloat(tabId); else await openWindow(); return; }
  // Abrir o painel lateral precisa de gesto do usuário; clique no ícone, no popup ou no menu contam. Se o gesto já se
  // perdeu (worker recém-acordado, preferência ainda não lida), o painel abre na página em vez de não abrir nada.
  if (tabId !== undefined) await chrome.sidePanel.open({ tabId }).catch(() => openFloat(tabId).catch(() => undefined));
}
/** Cópia em memória de onde o painel abre. Não é estado: se o worker reiniciar, é lida de novo das preferências. */
let knownPanelMode: PanelMode | undefined;
void loadPrefs().then((p) => { knownPanelMode = p.panelMode; }).catch(() => undefined);
chrome.windows.onRemoved.addListener((id) => void session.get(WINDOW_KEY).then((o) => { if (o[WINDOW_KEY] === id) void session.remove(WINDOW_KEY); }));

// ---------- estado por aba ----------
async function getTab(tabId: number): Promise<TabState> {
  const o = await session.get(storageKey.tab(tabId));
  return (o[storageKey.tab(tabId)] as TabState | undefined) ?? { tabId, status: 'idle' };
}
async function setTab(state: TabState): Promise<void> {
  const key = storageKey.tab(state.tabId);
  try { await session.set({ [key]: state }); } catch {
    // Sessão do navegador cheia (cota de 10 MB): os metadados guardados são só economia e saem para o estado da aba
    // caber. Sem isto, a gravação falhava, a análise nunca saía de "rodando" e todas as seguintes falhavam também.
    await dropMetaCaches();
    try { await session.set({ [key]: state }); } catch {
      // Ainda não coube: fica só o essencial, com o erro dito, em vez de um painel preso.
      await session.set({ [key]: { tabId: state.tabId, ...(state.ctx ? { ctx: state.ctx } : {}), status: 'error', error: 'Result too large to store in the browser session' } satisfies TabState }).catch(() => undefined);
    }
  }
}
/**
 * Lê, altera e grava o estado da aba sem que outra gravação entre no meio. O contexto de cada quadro, o progresso do
 * lote e o fim da investigação escrevem na mesma chave: sem fila, quem lia "rodando" e gravava depois do "pronto"
 * devolvia o painel para "rodando" (e o resultado sumia). Devolver undefined é não gravar nada.
 */
const tabQueues = new Map<number, Promise<unknown>>();
function patchTab(tabId: number, change: (cur: TabState) => TabState | undefined): Promise<void> {
  const run = (tabQueues.get(tabId) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const next = change(await getTab(tabId));
    if (next) await setTab(next);
  });
  tabQueues.set(tabId, run);
  void run.finally(() => { if (tabQueues.get(tabId) === run) tabQueues.delete(tabId); }).catch(() => undefined);
  return run;
}

/**
 * Análise que estava rodando quando o worker foi encerrado não volta: o trabalho vivia na memória. Ao iniciar, o que
 * ficou "rodando" desde antes deste início vira erro com "Tentar de novo"; sem isso o painel girava para sempre.
 */
const INTERRUPTED = 'Analysis interrupted: the extension worker restarted';
const WORKER_STARTED = Date.now();
async function sweepInterrupted(): Promise<void> {
  const all = await session.get(null);
  const before = (iso?: string) => !!iso && Date.parse(iso) < WORKER_STARTED;
  // Metadados vencidos (regras e scripts guardados por 10 min) só eram ignorados na leitura e ficavam ocupando a sessão.
  // As colunas das tabelas (chaves `meta|`, gravadas pelo cliente REST com a validade em `until`) também: antes só as
  // chaves `meta:` eram varridas.
  const now = Date.now();
  const stale = Object.entries(all).filter(([k, v]) => (k.startsWith('meta:') && now - ((v as { at?: number } | undefined)?.at ?? 0) > META_TTL_MS)
    || (k.startsWith('meta|') && now >= ((v as { until?: number } | undefined)?.until ?? 0))).map(([k]) => k);
  if (stale.length) await session.remove(stale).catch(() => undefined);
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith('tab:')) continue;
    const st = value as TabState;
    if (st.status === 'running' && before(st.startedAt)) {
      await sessionPut({ [key]: { ...st, status: 'error', error: INTERRUPTED } satisfies TabState });
    } else if (st.batch?.status === 'running' && before(st.batch.startedAt)) {
      const items = st.batch.items.map((it) => (it.status === 'pending' ? { ...it, status: 'error' as const, error: INTERRUPTED } : it));
      await sessionPut({ [key]: { ...st, batch: { ...st.batch, items, status: 'done' } } satisfies TabState });
    }
  }
}
void sweepInterrupted().catch(() => undefined);

async function languageFor(origin: string, tabId?: number, explicit?: string): Promise<string> {
  if (explicit) return normalizeInstanceLanguage(explicit);
  if (tabId !== undefined) {
    const ctx = (await getTab(tabId)).ctx;
    if (ctx?.origin === origin && ctx.language) return normalizeInstanceLanguage(ctx.language);
  }
  const stored = (await session.get(storageKey.language(origin)))[storageKey.language(origin)];
  return normalizeInstanceLanguage(stored);
}

// ---------- token ----------
async function rememberToken(origin: string, token: string | undefined, userName?: string): Promise<void> {
  // Token ou usuário diferente do último visto nesta instância = outra sessão (login com outra conta, personificação).
  // O que foi lido com a sessão anterior não vale para esta: na PDI (06/12/2026), depois de personificar um usuário
  // itil, o painel seguia dizendo "acesso completo" e listando as regras de negócio lidas como admin.
  const seenKey = `session-of:${origin}`;
  const seen = (await session.get(seenKey))[seenKey] as { token?: string; user?: string } | undefined;
  const changed = !!seen && ((!!token && !!seen.token && token !== seen.token) || (!!userName && !!seen.user && userName !== seen.user));
  if (changed) await forgetSessionData(origin);
  // Sessão cheia não pode virar erro da análise: sem o token guardado, o próximo pedido busca no HTML da instância.
  if (token || userName) await sessionPut({ [seenKey]: { token: token ?? seen?.token, user: userName ?? seen?.user } });
  if (token) await sessionPut({ [storageKey.token(origin)]: token });
}
/** Apaga o que depende de quem está logado: relatório de acesso, sondagem, retenção e metadados lidos da instância. */
async function forgetSessionData(origin: string): Promise<void> {
  const all = await session.get(null);
  const own = new Set([storageKey.access(origin), storageKey.probe(origin), `retention:${origin}`]);
  const keys = Object.keys(all).filter((k) => own.has(k) || k.startsWith(`meta:${origin}:`) || k.startsWith(`meta|${origin}|`));
  if (keys.length) await session.remove(keys);
  forgetInstanceCaches(origin);
}
/**
 * Token buscado no HTML da instância, por origem. Vale até a instância recusar (401): antes, cada ação do painel
 * baixava a página inteira da interface, fora do limite de chamadas. Pedidos juntos esperam a mesma busca.
 */
const htmlTokens = new Map<string, { at: number; p: Promise<string | null> }>();
const HTML_TOKEN_TTL_MS = 10 * 60 * 1000;
async function tokenProvider(origin: string, refresh = false): Promise<string | null> {
  // Caminho rápido: token repassado pelo page/ (renovado a cada página aberta). Fallback: HTML da instância.
  const key = storageKey.token(origin);
  if (refresh) await session.remove(key); // a instância recusou: o próximo vem do HTML
  else {
    const fromPage = (await session.get(key))[key] as string | undefined;
    if (fromPage) return fromPage;
  }
  const hit = htmlTokens.get(origin);
  // Renovação reaproveita só uma busca que acabou de começar (várias consultas recebendo 401 juntas). Sem token (sessão
  // expirada, SSO), a falta vale 30 s: senão cada consulta baixaria a página de novo, seguindo até o login do provedor.
  if (hit) {
    const t = await hit.p;
    if (Date.now() - hit.at < (refresh ? 5000 : t ? HTML_TOKEN_TTL_MS : 30_000)) return t;
  }
  const p = fetchTokenFromHtml(origin).catch(() => null);
  htmlTokens.set(origin, { at: Date.now(), p });
  return p;
}
function makeClient(origin: string, signal?: AbortSignal): FetchRestClient {
  const tzKey = storageKey.timeZone(origin);
  return new FetchRestClient({ baseUrl: origin, ...(signal ? { signal } : {}), getToken: (refresh) => tokenProvider(origin, refresh),
    getTimeZone: () => session.get(tzKey).then((o) => o[tzKey] as string | undefined, () => undefined),
    // ui/meta das tabelas (o que o usuário pode filtrar), guardado enquanto o navegador estiver aberto.
    store: { get: (k) => session.get(k).then((o) => o[k]), set: (k, v) => session.set({ [k]: v }) } });
}

/**
 * Cliente de uma rodada (registro inteiro, lote): a mesma consulta pedida por várias investigações (auditoria do
 * registro, transações e eventos das mesmas janelas, hierarquia) vai à instância uma vez só. Prazo estourado ou
 * resposta desconhecida não ficam guardados. A consulta só sai da fila quando todos os que a esperam desistiram: antes,
 * o prazo de quem pediu primeiro valia para os outros.
 */
function roundClient(origin: string, signal?: AbortSignal): FetchRestClient {
  const c = makeClient(origin, signal);
  const memo = new Map<string, { p: ReturnType<FetchRestClient['query']>; ctrl: AbortController; waiting: number }>();
  const query = c.query.bind(c);
  c.query = (req) => {
    const key = `${req.table}|${req.query}|${req.fields.join(',')}|${req.limit}`;
    let entry = memo.get(key);
    if (!entry || entry.ctrl.signal.aborted) {
      const ctrl = new AbortController();
      const e = { p: query({ ...req, signal: ctrl.signal }), ctrl, waiting: 0 };
      memo.set(key, e);
      void e.p.then((r) => { if (r.access === 'timeout' || r.access === 'unknown' || r.access === 'expired') memo.delete(key); }, () => memo.delete(key));
      entry = e;
    }
    const e = entry;
    if (!req.signal) e.waiting = Infinity; // quem não pode desistir segura a consulta
    else if (!req.signal.aborted) {
      e.waiting++;
      req.signal.addEventListener('abort', () => { if (--e.waiting <= 0) e.ctrl.abort(); }, { once: true });
    }
    if (e.waiting <= 0) e.ctrl.abort();
    return e.p;
  };
  return c;
}

/**
 * Investigação em andamento de cada aba: um clique novo (campo, registro inteiro ou lote) cancela a anterior, que sai da
 * fila sem ir à instância e não grava mais nada no painel.
 */
const runs = new Map<number, AbortController>();
function startRun(tabId: number): AbortSignal {
  runs.get(tabId)?.abort();
  const ctrl = new AbortController();
  runs.set(tabId, ctrl);
  return ctrl.signal;
}
function endRun(tabId: number, signal: AbortSignal): void {
  if (runs.get(tabId)?.signal === signal) runs.delete(tabId);
}

// ---------- cache de metadados (10 min, por instância+tabela) ----------
const META_TTL_MS = 10 * 60 * 1000;
function metaCache(origin: string): MetaCache {
  return {
    async get(table) {
      const key = storageKey.meta(origin, table);
      const o = await session.get(key);
      const v = o[key] as { at: number; meta: TableMeta } | undefined;
      return v && Date.now() - v.at < META_TTL_MS ? v.meta : undefined;
    },
    async set(table, meta) {
      // Só economia: se não couber na sessão, a tabela é lida de novo na próxima análise.
      await session.set({ [storageKey.meta(origin, table)]: { at: Date.now(), meta } }).catch(() => undefined);
    },
  };
}
async function clearCache(origin: string): Promise<void> {
  const all = await session.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith(`meta:${origin}:`) || k.startsWith(`meta|${origin}|`) || k === storageKey.access(origin) || k === `retention:${origin}`);
  if (keys.length) await session.remove(keys);
  // "Limpar cache" depois de ganhar um papel: as recusas guardadas em memória também saem.
  forgetInstanceCaches(origin);
}
/**
 * Ao desconectar (ou perder a permissão), nada da instância fica guardado: token, idioma, fuso, sondagem, retenção,
 * metadados e os resultados das abas dela. Antes só saíam os metadados e o relatório de acesso.
 */
async function forgetOrigin(origin: string): Promise<void> {
  const all = await session.get(null);
  const own = new Set([storageKey.access(origin), storageKey.token(origin), storageKey.language(origin), storageKey.timeZone(origin), storageKey.probe(origin), `retention:${origin}`, `connect:${origin}`, `session-of:${origin}`]);
  const keys = Object.keys(all).filter((k) => own.has(k) || k.startsWith(`meta:${origin}:`) || k.startsWith(`meta|${origin}|`)
    || (k.startsWith('tab:') && (all[k] as TabState | undefined)?.ctx?.origin === origin));
  if (keys.length) await session.remove(keys);
  // Lugar da bolinha e do painel flutuante nesta instância (guardados pela página).
  await chrome.storage.local.remove([`trail.bubble:${origin}`, `trail.float:${origin}`]).catch(() => undefined);
  forgetInstanceCaches(origin);
}

// ---------- ativação por instância ----------
// Registrar e desregistrar em fila: dois pedidos juntos (atualização + ativação) leriam a mesma lista e o segundo
// falharia com "id duplicado", ou deixaria um script antigo para trás.
let scriptsChain: Promise<unknown> = Promise.resolve();
function inScriptsQueue<T>(work: () => Promise<T>): Promise<T> {
  const run = scriptsChain.then(work, work);
  scriptsChain = run.catch(() => undefined);
  return run;
}
/** Scripts registrados para esta instância, seja qual for o id: quem decide é o endereço em que rodam. */
function scriptsOf(existing: chrome.scripting.RegisteredContentScript[], origin: string): chrome.scripting.RegisteredContentScript[] {
  return existing.filter((s) => s.matches?.length === 1 && s.matches[0] === `${origin}/*`);
}
function registerScripts(origin: string): Promise<void> {
  return inScriptsQueue(async () => {
    const existing = await chrome.scripting.getRegisteredContentScripts();
    const ids = { content: scriptId('content', origin), page: scriptId('page', origin) };
    // Registro com o id antigo (até a 1.4.9, que colidia entre origens parecidas) sai antes de o novo entrar: os dois
    // juntos rodariam o script duas vezes em cada página.
    const old = scriptsOf(existing, origin).map((s) => s.id).filter((i) => i !== ids.content && i !== ids.page);
    if (old.length) await chrome.scripting.unregisterContentScripts({ ids: old });
    const have = new Set(existing.map((s) => s.id));
    const matches = [`${origin}/*`];
    const scripts: chrome.scripting.RegisteredContentScript[] = [];
    if (!have.has(ids.content)) scripts.push({ id: ids.content, js: ['content.js'], matches, allFrames: true, runAt: 'document_idle' });
    if (!have.has(ids.page)) scripts.push({ id: ids.page, js: ['page.js'], matches, allFrames: true, runAt: 'document_idle', world: 'MAIN' });
    if (scripts.length) await chrome.scripting.registerContentScripts(scripts);
  });
}
function unregisterScripts(origin: string): Promise<void> {
  return inScriptsQueue(async () => {
    const existing = await chrome.scripting.getRegisteredContentScripts();
    const own = new Set([scriptId('content', origin), scriptId('page', origin)]);
    const ids = existing.filter((s) => own.has(s.id) || scriptsOf([s], origin).length).map((s) => s.id);
    if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
  });
}
async function syncRegistrations(): Promise<void> {
  const list = await listInstances();
  for (const i of list) {
    if (await hasHostPermission(i.origin)) await registerScripts(i.origin).catch(() => { /* já registrado */ });
    else await unregisterScripts(i.origin).catch(() => undefined);
  }
  // Sobras com o id antigo de instâncias que já saíram da lista (ou cujo id colidia com o de outra): saem também.
  const known = new Set(list.map((i) => `${i.origin}/*`));
  await inScriptsQueue(async () => {
    const existing = await chrome.scripting.getRegisteredContentScripts();
    const stray = existing.filter((s) => !s.id.startsWith(SCRIPT_ID_PREFIX) && !(s.matches ?? []).some((m) => known.has(m))).map((s) => s.id);
    if (stray.length) await chrome.scripting.unregisterContentScripts({ ids: stray });
  }).catch(() => undefined);
}
/** A atualização já reativa o Trail nas abas abertas e autorizadas. */
async function notifyOpenTabs(): Promise<void> {
  for (const i of await listInstances()) {
    if (!(await hasHostPermission(i.origin))) continue;
    const tabs = await chrome.tabs.query({ url: `${i.origin}/*` }).catch(() => [] as chrome.tabs.Tab[]);
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      const alive = await chrome.tabs.sendMessage(tab.id, { type: 'trail-ping' }, { frameId: 0 }).then((r) => !!r, () => false);
      if (alive) continue;
      await reinjectConnectedTab(tab.id);
    }
  }
}
// storage.session sobrevive ao sono do worker e é limpa no reload da extensão.
// Assim o reload em desenvolvimento reativa as abas mesmo quando onInstalled não dispara.
void session.get('trail:tabs-ready').then(async (o) => {
  if (o['trail:tabs-ready']) return;
  await notifyOpenTabs();
  await sessionPut({ 'trail:tabs-ready': true });
}).catch(() => undefined);
/** Liga a instância: guarda, registra os scripts e já injeta nas abas abertas, sem precisar recarregar. */
const activations = new Map<string, Promise<void>>();
function activateOrigin(origin: string): Promise<void> {
  const active = activations.get(origin);
  if (active) return active;
  const task = doActivateOrigin(origin).finally(() => activations.delete(origin));
  activations.set(origin, task);
  return task;
}
async function doActivateOrigin(origin: string): Promise<void> {
  await addInstance(origin);
  await registerScripts(origin);
  const tabs = await chrome.tabs.query({ url: `${origin}/*` }).catch(() => [] as chrome.tabs.Tab[]);
  for (const t of tabs) {
    if (t.id === undefined) continue;
    const already = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => !!(window as unknown as { __trailContent?: boolean }).__trailContent }).catch(() => []);
    if (already[0]?.result) continue;
    await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['page.js'], world: 'MAIN' }).catch(() => undefined);
    await chrome.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content.js'] }).catch(() => undefined);
  }
}
// O pedido de permissão fecha o popup antes de ele avisar o worker; por isso a ativação acontece aqui,
// assim que o navegador concede a permissão, e o usuário não precisa clicar em "conectar" de novo.
chrome.permissions.onAdded.addListener((p) => {
  for (const o of p.origins ?? []) {
    const m = o.match(/^(https:\/\/[^/*]+)\/\*$/);
    if (m?.[1]) void activateOrigin(m[1]).then(async () => {
      void syncPageMenu(); // instância já na lista que ganhou a permissão de volta: o menu "Trail" da página volta
      const key = `connect:${m[1]}`;
      const pending = (await session.get(key))[key] as { tabId: number; at: number } | undefined;
      await session.remove(key);
      if (pending && Date.now() - pending.at < 120_000) {
        await chrome.tabs.update(pending.tabId, { active: true }).catch(() => undefined);
        await openFloat(pending.tabId);
      }
    }).catch(() => undefined);
  }
});
chrome.permissions.onRemoved.addListener((p) => {
  for (const o of p.origins ?? []) {
    const m = o.match(/^(https:\/\/[^/*]+)\/\*$/);
    if (!m?.[1]) continue;
    const origin = m[1];
    void (async () => {
      if (await hasHostPermission(origin)) return;
      // A instância continua na lista (que é sincronizada: tirá-la daqui a desligaria nos outros navegadores da pessoa,
      // onde a permissão segue valendo). Quem pergunta se está conectada (isEnabled) passa a ouvir "não": a resposta
      // considera a permissão deste navegador. As opções mostram "sem permissão" com o botão de reconectar.
      await unregisterScripts(origin).catch(() => undefined);
      await forgetOrigin(origin).catch(() => undefined);
      await disposeOriginTabs(origin);
      void syncPageMenu(); // o menu "Trail" da página só existe nas instâncias com permissão
    })().catch(() => undefined);
  }
});
/**
 * Manda o Trail se desligar nas abas abertas de uma instância (permissão retirada, instância desconectada aqui ou em
 * outro dispositivo). Sem a permissão, tabs.query não expõe mais a URL: vai a todas as abas, e só o content da
 * origem em questão se desliga.
 */
async function disposeOriginTabs(origin: string): Promise<void> {
  const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
  await Promise.all(tabs.filter((tab) => tab.id !== undefined).map(async (tab) => {
    const message = { type: 'trail-dispose', origin };
    const topRemoved = await chrome.tabs.sendMessage(tab.id!, message, { frameId: 0 }).then((r) => !!r, () => false);
    if (topRemoved) await floatStore.remove(`float:${tab.id}`).catch(() => undefined);
    await chrome.tabs.sendMessage(tab.id!, message).catch(() => undefined); // demais quadros da instância
  }));
}

// Atalho (Alt+Shift+T): liga e desliga os ícones nos campos em todas as abas; o content script escuta a mudança.
// O mesmo atalho chega pelo comando da extensão e pela página; se os dois dispararem juntos, conta uma vez só.
let lastToggle = 0;
function toggleIcons(): void {
  if (Date.now() - lastToggle < 500) return;
  lastToggle = Date.now();
  void loadPrefs().then((p) => savePrefs({ showIcons: !p.showIcons })).catch(() => undefined);
}
chrome.commands?.onCommand.addListener((cmd) => { if (cmd === 'toggle-icons') toggleIcons(); });

// ---------- clique no ícone da barra ----------
// Botão esquerdo: abre direto o painel (lateral, ou a janela separada se for a preferência).
// Botão direito: o menu do navegador com as opções do Trail (antes ficavam num popup).
async function applyActionBehavior(): Promise<void> {
  const mode = (await loadPrefs()).panelMode;
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: mode === 'side' }).catch(() => undefined);
}
async function openConnectionPrompt(tab: chrome.tabs.Tab, origin: string): Promise<void> {
  if (tab.id === undefined) return;
  await sessionPut({ [`connect:${origin}`]: { tabId: tab.id, at: Date.now() } });
  try {
    await chrome.action.setPopup({ tabId: tab.id, popup: 'src/popup/index.html' });
    await chrome.action.openPopup({ windowId: tab.windowId });
  } catch {
    // Em navegadores sem openPopup, a mesma tela de conexão abre em uma aba.
    await chrome.tabs.create({ url: chrome.runtime.getURL(`src/popup/index.html?tabId=${tab.id}`) });
  } finally {
    await chrome.action.setPopup({ tabId: tab.id, popup: '' }).catch(() => undefined);
  }
}
async function flagNotConnected(tabId: number): Promise<void> {
  const en = (await loadPrefs().catch(() => undefined))?.lang === 'en';
  await chrome.action.setBadgeBackgroundColor({ tabId, color: '#b45309' }).catch(() => undefined);
  await chrome.action.setBadgeText({ tabId, text: '!' }).catch(() => undefined);
  await chrome.action.setTitle({ tabId, title: en
    ? 'Trail is not connected to this instance: without the permission it cannot read it. Click again to connect.'
    : 'Trail não está conectada nesta instância: sem a permissão não dá para ler. Clique de novo para conectar.' }).catch(() => undefined);
}
// Só dispara quando o painel lateral não abre sozinho (modos "na página" e "janela").
chrome.action.onClicked.addListener((tab) => {
  const url = tab.url;
  const origin = url?.startsWith('https://') ? new URL(url).origin : undefined;
  if (origin && tab.id !== undefined && looksLikeServiceNow(url)) {
    // permissions.request precisa ser iniciado neste gesto, antes de qualquer await.
    const request = chrome.permissions.request({ origins: [`${origin}/*`] });
    const enabledBefore = isEnabled(origin);
    void request.then(async (granted) => {
      // Permissão negada: antes nada acontecia e a pessoa ficava sem saber. O ícone da extensão ganha um aviso nesta aba
      // (sem a permissão não dá para mostrar nada dentro da página); um novo clique pede de novo.
      if (!granted) { await flagNotConnected(tab.id!); return; }
      await chrome.action.setBadgeText({ tabId: tab.id!, text: '' }).catch(() => undefined);
      const enabled = await enabledBefore;
      await activateOrigin(origin);
      if (!enabled) await openFloat(tab.id!);
      else {
        const prefs = await loadPrefs();
        if (prefs.panelMode === 'float') await openFloat(tab.id!, true);
        else await openWindow();
      }
    }, () => openConnectionPrompt(tab, origin)).catch(() => undefined);
    return;
  }
  void (async () => {
    if (origin && tab.id !== undefined && (await listInstances()).some((i) => i.origin === origin)) {
      if (!(await hasHostPermission(origin))) {
        await openConnectionPrompt(tab, origin);
        return;
      }
    }
    const p = await loadPrefs();
    if (p.panelMode === 'float' && tab.id !== undefined) await openFloat(tab.id, true);
    else await openWindow();
  })().catch(() => undefined); // aba fechada no meio, janela que não pôde ser criada: o clique só não faz nada
});
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'sync' && ch[PREFS_KEY]) {
    void applyActionBehavior();
    void loadPrefs().then((p) => { knownPanelMode = p.panelMode; }).catch(() => undefined);
    // Trocou o idioma do Trail: os títulos do menu do ícone acompanham.
    void refreshMenuTitles();
  }
  if (area === 'sync' && ch[INSTANCES_KEY]) {
    void syncPageMenu();
    // Instância desligada em outro dispositivo (a lista é sincronizada): os content scripts registrados aqui saem também.
    const now = new Set(((ch[INSTANCES_KEY].newValue ?? []) as { origin: string }[]).map((i) => i.origin));
    for (const old of (ch[INSTANCES_KEY].oldValue ?? []) as { origin: string }[]) {
      // As abas abertas dela também são avisadas (como quando a permissão é retirada): antes os ícones e o painel
      // ficavam na página, sem script registrado e sem dados, até a pessoa recarregar.
      if (!now.has(old.origin)) void unregisterScripts(old.origin).catch(() => undefined).then(() => forgetOrigin(old.origin)).catch(() => undefined).then(() => disposeOriginTabs(old.origin)).catch(() => undefined);
    }
  }
});

const MENU_ITEMS = ['float', 'side', 'window', 'icons', 'options'] as const;
type MenuItem = typeof MENU_ITEMS[number];
function createMenus(): void {
  // Criados na hora (o navegador pode encerrar o worker logo depois do onInstalled) com o idioma do navegador; os
  // títulos certos, no idioma escolhido no Trail e com o atalho real, entram em seguida (refreshMenuTitles).
  const fallback = menuTitles(chrome.i18n?.getUILanguage?.().startsWith('pt') ? 'pt' : 'en', '');
  chrome.contextMenus.removeAll(() => {
    void syncPageMenu();
    for (const k of MENU_ITEMS) chrome.contextMenus.create({ id: `trail-${k}`, title: fallback[k], contexts: ['action'] }, () => { void chrome.runtime.lastError; });
    void refreshMenuTitles();
  });
}
/** Atalho dos ícones como o navegador o tem hoje; sem atalho atribuído, o que a página atende (Alt+Shift+T). */
async function iconsShortcut(): Promise<string> {
  const all = await chrome.commands?.getAll?.().catch(() => undefined);
  const key = all?.find((c) => c.name === 'toggle-icons')?.shortcut;
  if (key) return key;
  const mac = await chrome.runtime.getPlatformInfo().then((p) => p.os === 'mac', () => false);
  return mac ? '⌥⇧T' : 'Alt+Shift+T';
}
/**
 * Títulos do menu do ícone no idioma escolhido no Trail (antes seguiam o idioma do navegador) e com o atalho que o
 * navegador tem de verdade (antes "Alt+Shift+T" fixo). Refeito ao criar o menu, quando as preferências mudam, quando
 * o worker acorda e quando uma página da instância pergunta o atalho: o navegador não avisa quando a pessoa troca o
 * atalho em "atalhos de extensões", então o título se acerta na próxima dessas ocasiões.
 */
let menuTitlesChain: Promise<void> = Promise.resolve();
function refreshMenuTitles(): Promise<void> {
  const work = async () => {
    const [prefs, key] = await Promise.all([loadPrefs(), iconsShortcut()]);
    const titles = menuTitles(prefs.lang, key);
    await Promise.all(MENU_ITEMS.map((k) => new Promise<void>((done) => chrome.contextMenus.update(`trail-${k}`, { title: titles[k] }, () => { void chrome.runtime.lastError; done(); }))));
  };
  menuTitlesChain = menuTitlesChain.then(work, work).catch(() => undefined);
  return menuTitlesChain;
}
void refreshMenuTitles();
/**
 * Menu "Trail" do clique direito na página: só nas instâncias conectadas (documentUrlPatterns), nunca em
 * qualquer site. Sem instância conectada, o item não existe. Refeito ao conectar/desconectar (storage.sync),
 * no onInstalled e no onStartup (via createMenus).
 */
let pageMenuChain: Promise<void> = Promise.resolve();
function syncPageMenu(): Promise<void> {
  pageMenuChain = pageMenuChain.then(rebuildPageMenu, rebuildPageMenu);
  return pageMenuChain;
}
async function rebuildPageMenu(): Promise<void> {
  // Só as instâncias com permissão neste navegador: nas outras o Trail não está na página, e o item não faria nada.
  const patterns: string[] = [];
  for (const i of await listInstances().catch(() => [])) if (await hasHostPermission(i.origin)) patterns.push(`${i.origin}/*`);
  await new Promise<void>((done) => chrome.contextMenus.remove('trail-open', () => { void chrome.runtime.lastError; done(); }));
  if (!patterns.length) return;
  await new Promise<void>((done) => chrome.contextMenus.create({ id: 'trail-open', title: 'Trail', contexts: ['page'], documentUrlPatterns: patterns }, () => { void chrome.runtime.lastError; done(); }));
}
function menuTitles(lang: 'pt' | 'en', key: string): Record<MenuItem, string> {
  const hint = key ? ` (${key})` : '';
  return lang === 'pt'
    ? { float: 'Abrir na página', side: 'Abrir no painel lateral', window: 'Abrir em janela separada', icons: `Mostrar ou esconder os ícones nos campos${hint}`, options: 'Opções do Trail' }
    : { float: 'Open on the page', side: 'Open in the side panel', window: 'Open in a separate window', icons: `Show or hide the field icons${hint}`, options: 'Trail options' };
}
chrome.runtime.onInstalled.addListener((details) => {
  void syncRegistrations(); createMenus(); void applyActionBehavior();
  if (details.reason === 'update') {
    void notifyOpenTabs(); void dropLegacyWelcomed();
    // Metadados guardados pela versão anterior podem não ter o que esta passou a ler (regras de `global`): saem na atualização.
    void session.get(null).then((all) => { const old = Object.keys(all).filter((k) => k.startsWith('meta:')); return old.length ? session.remove(old) : undefined; }).catch(() => undefined);
  }
});
/** Até a 1.0.0 as boas-vindas guardavam origem, tabela e sys_id em texto, sem limite; a atualização apaga essas chaves. */
async function dropLegacyWelcomed(): Promise<void> {
  const all = await chrome.storage.local.get(null).catch(() => ({} as Record<string, unknown>));
  const keys = Object.keys(all).filter((k) => k.startsWith('welcomed:') && k.includes('://'));
  if (keys.length) await chrome.storage.local.remove(keys).catch(() => undefined);
}
chrome.runtime.onStartup.addListener(() => { void clearFloatStates(); void syncRegistrations(); createMenus(); void applyActionBehavior(); });

/**
 * Estado do painel flutuante por aba (aberto/minimizado). Fica no storage.local, não no session: o session é apagado
 * quando a extensão recarrega (auto-reload em desenvolvimento, atualização), e o painel aberto voltava como bolinha.
 * Os ids de aba só valem enquanto o navegador está aberto, então tudo é limpo quando ele reinicia.
 */
const floatStore = chrome.storage.local;
async function clearFloatStates(): Promise<void> {
  const all = await floatStore.get(null).catch(() => ({} as Record<string, unknown>));
  const keys = Object.keys(all).filter((k) => k.startsWith('float:'));
  if (keys.length) await floatStore.remove(keys).catch(() => undefined);
}
chrome.contextMenus.onClicked.addListener((info, tab) => {
  switch (info.menuItemId) {
    // Nenhum destes pode virar promessa rejeitada sem dono (aba fechada no meio, janela que não pôde ser criada).
    case 'trail-side': if (tab?.id !== undefined) void chrome.sidePanel.open({ tabId: tab.id }).catch(() => undefined); return;
    case 'trail-float': if (tab?.id !== undefined) void openFloat(tab.id).catch(() => undefined); return;
    case 'trail-window': void openWindow().catch(() => undefined); return;
    case 'trail-icons': toggleIcons(); return;
    case 'trail-options': void chrome.runtime.openOptionsPage().catch(() => undefined); return;
    default: void openPanel(tab?.id).catch(() => undefined);
  }
});

// ---------- probe de autenticação ----------
/**
 * Responde à pendência da arquitetura: a partir do service worker, o GET à Table API
 * funciona com cookie puro? Precisa de X-UserToken? O token vindo do HTML serve
 * mesmo com Origin chrome-extension://? Três GETs, nada é gravado.
 */
async function probeAuth(origin: string): Promise<ProbeResult> {
  const url = `${origin}/api/now/table/sys_properties?sysparm_limit=1&sysparm_fields=sys_id&sysparm_no_count=true`;
  const steps: ProbeResult['steps'] = [];
  const get = async (step: ProbeResult['steps'][number]['step'], headers: Record<string, string>) => {
    try {
      // Como as consultas: com prazo e sem seguir redirecionamento (o X-UserToken não vai para outro endereço).
      const r = await fetch(url, { headers: { Accept: 'application/json', ...headers }, credentials: 'include', redirect: 'manual', signal: AbortSignal.timeout(8000) });
      const body = (await r.text()).slice(0, 120);
      steps.push({ step, status: r.status, ok: r.status === 200, detail: body });
      return r.status;
    } catch (e) {
      steps.push({ step, status: String(e), ok: false });
      return 0;
    }
  };
  const s1 = await get('cookie', {});
  const o = await session.get(storageKey.token(origin));
  const pageToken = o[storageKey.token(origin)] as string | undefined;
  let tokenSource: ProbeResult['tokenSource'] = 'none';
  let s2 = 0;
  if (pageToken) {
    tokenSource = 'page';
    s2 = await get('pageToken', { 'X-UserToken': pageToken });
  }
  const htmlToken = await fetchTokenFromHtml(origin).catch(() => null);
  let s3 = 0;
  if (htmlToken) {
    if (tokenSource === 'none') tokenSource = 'html';
    s3 = await get('htmlToken', { 'X-UserToken': htmlToken });
  } else {
    steps.push({ step: 'htmlTokenMissing', status: '—', ok: false });
  }
  const conclusion: ProbeResult['conclusion'] =
    s1 === 200 ? 'cookieOnly' :
    s3 === 200 ? 'tokenHtml' :
    s2 === 200 ? 'tokenPage' :
    s1 === 401 || s2 === 401 || s3 === 401 ? 'unauthorized' :
    'inconclusive';
  const result: ProbeResult = { origin, checkedAt: new Date().toISOString(), tokenSource, steps, conclusion };
  await sessionPut({ [storageKey.probe(origin)]: result });
  return result;
}

// ---------- acesso ----------
const SLOW_ACCESS_TTL_MS = 3 * 60 * 1000;
const MAX_BATCH = 50;
async function checkAccess(origin: string, force = false): Promise<AccessReport> {
  const key = storageKey.access(origin);
  if (!force) {
    const o = await session.get(key);
    const cached = o[key] as AccessReport | undefined;
    // Com fonte lenta, o relatório vale 3 min: refazer a sondagem a cada análise pesava justo na instância lenta.
    // "Sem acesso" também vale só 3 min: sondagem feita com a sessão expirada (tela de login) dava "sem acesso" e,
    // sem prazo, o popup continuava dizendo isso depois do login, até o navegador fechar.
    const lasting = !cached?.slow?.length && cached?.level !== 'none';
    if (cached && (lasting || Date.now() - Date.parse(cached.checkedAt) < SLOW_ACCESS_TTL_MS)) return cached;
  }
  const report = await detectAccess(makeClient(origin));
  // Sessão expirada (401) não é recusa nem lentidão da instância: não fica guardada, para o relatório ser refeito
  // assim que a pessoa entrar de novo. Sessão do navegador cheia também não vira erro: o relatório só não é guardado.
  if (report.sessionExpired) await session.remove(key).catch(() => undefined);
  else await sessionPut({ [key]: report });
  return report;
}

type Retention = Awaited<ReturnType<typeof fetchRetention>>;
/** Retenção sem nenhuma regra lida vale pouco tempo: pode ser a tabela negada, a sessão expirada ou a instância lenta. */
const EMPTY_RETENTION_TTL_MS = 3 * 60 * 1000;
async function retentionFor(origin: string, client: FetchRestClient): Promise<Retention> {
  const key = `retention:${origin}`;
  const o = await session.get(key).catch(() => ({} as Record<string, unknown>));
  const hit = o[key] as { at?: number; r?: Retention } | undefined;
  // Antes o resultado ia direto para a sessão e valia até o navegador fechar: um {} de falha (consulta que estourou,
  // 401, tabela negada) passava no teste de "já tenho" e os avisos de rastros expirados nunca mais apareciam.
  if (hit?.r && typeof hit.at === 'number' && (Object.keys(hit.r).length > 0 || Date.now() - hit.at < EMPTY_RETENTION_TTL_MS)) return hit.r;
  let failed = false;
  const r = await fetchRetention(client).catch(() => { failed = true; return {} as Retention; });
  // Falha não é guardada; vazio (sem regra de limpeza, ou leitura negada) é guardado por 3 min, para não repetir a
  // consulta a cada campo do registro inteiro.
  if (!failed) await sessionPut({ [key]: { at: Date.now(), r } });
  return r;
}

// ---------- investigação ----------
/** Investiga o mesmo campo em vários registros (selecionados na lista), três de cada vez, com o cache da tabela. */
async function runBatch(tabId: number, origin: string, table: string, field: string, sysIds: string[], language: string, token?: string): Promise<void> {
  const signal = startRun(tabId);
  try { await batchRun(tabId, signal, origin, table, field, sysIds, language, token); } finally { endRun(tabId, signal); }
}
async function batchRun(tabId: number, signal: AbortSignal, origin: string, table: string, field: string, sysIds: string[], language: string, token?: string): Promise<void> {
  await rememberToken(origin, token);
  const started = Date.now();
  const items: BatchItem[] = sysIds.map((sysId) => ({ sysId, display: sysId, status: 'pending' }));
  // Cancelado por um clique novo: o painel já mostra a investigação seguinte.
  const save = (status: 'running' | 'done') => patchTab(tabId, (cur) => (signal.aborted ? undefined : { ...cur, tabId, status: 'idle', result: undefined, error: undefined, batch: { table, field, items: [...items], status, startedAt: new Date(started).toISOString(), ...(status === 'done' ? { ms: Date.now() - started } : {}) } }));
  await save('running');
  const client = roundClient(origin, signal);
  const retention = await retentionFor(origin, client);
  let next = 0;
  let last = 0;
  const worker = async () => {
    while (next < items.length && !signal.aborted) {
      const i = next++;
      try {
        const r = await investigate(client, { table, sysId: items[i]!.sysId, field }, { retention, language }, metaCache(origin));
        items[i] = batchItemFrom(r);
      } catch (e) { items[i] = { ...items[i]!, status: 'error', error: (e as Error).message }; }
      // Atualiza o painel no máximo a cada 700 ms (cada gravação no storage redesenha o painel).
      if (Date.now() - last > 700) { last = Date.now(); await save('running'); }
    }
  };
  // Duas por vez: a instância atende no máximo 2 consultas do Trail ao mesmo tempo.
  await Promise.all([worker(), worker()]);
  await save('done');
}

/** Registro inteiro: investiga cada campo que mudou no registro (os mais recentes primeiro, até 25 campos). */
async function runRecord(tabId: number, origin: string, table: string, record: string, language: string, token?: string): Promise<void> {
  const signal = startRun(tabId);
  try { await recordRun(tabId, signal, origin, table, record, language, token); } finally { endRun(tabId, signal); }
}
async function recordRun(tabId: number, signal: AbortSignal, origin: string, table: string, record: string, language: string, token?: string): Promise<void> {
  await rememberToken(origin, token);
  const started = Date.now();
  const client = roundClient(origin, signal);
  const base = { table, field: '*', kind: 'fields' as const, startedAt: new Date(started).toISOString() };
  const fail = (error: string) => patchTab(tabId, (cur) => (signal.aborted ? undefined : { ...cur, tabId, status: 'idle', result: undefined, batch: { ...base, items: [], status: 'done', error } }));
  // Cancelado por um clique novo enquanto o token era guardado: o painel já mostra a investigação seguinte.
  await patchTab(tabId, (cur) => (signal.aborted ? undefined : { ...cur, tabId, status: 'idle', result: undefined, error: undefined, batch: { ...base, items: [], status: 'running' } }));
  try {
    const isId = /^[0-9a-f]{32}$/.test(record);
    const rec = (await client.query({ table, query: isId ? `sys_id=${record}` : `number=${record}`, fields: ['sys_id', 'number', 'name', 'short_description'], limit: 1 })).rows[0];
    if (!rec?.sys_id) return fail(record);
    const display = rec.number || rec.name || rec.sys_id;
    const audit = (await client.query({ table: 'sys_audit', query: `documentkey=${rec.sys_id}^ORDERBYDESCsys_created_on`, fields: ['fieldname'], limit: 400 })).rows;
    const journal = new Set(['comments', 'work_notes', 'comments_and_work_notes', 'approval_history']);
    const fields = [...new Set(audit.map((a) => a.fieldname ?? '').filter((f) => f && !f.startsWith('sys_') && !journal.has(f)))].slice(0, 25);
    // Rótulos dos campos já na lista de espera: a pessoa vê "Service", não business_service, desde o começo.
    const dict = fields.length ? (await client.query({ table: 'sys_dictionary', query: `nameIN${table},task,cmdb_ci^elementIN${fields.join(',')}`, fields: ['name', 'element', 'column_label'], limit: 200 }).catch(() => ({ rows: [] as Record<string, string>[] }))).rows : [];
    const rank = (n?: string) => (n === table ? 0 : n === 'task' ? 1 : 2);
    const lbl: Record<string, string> = {};
    for (const d of [...dict].sort((a, b) => rank(a.name) - rank(b.name))) if (d.element && d.column_label && !(d.element in lbl)) lbl[d.element] = d.column_label;
    const items: BatchItem[] = fields.map((f) => ({ sysId: rec.sys_id!, display, field: f, ...(lbl[f] ? { label: lbl[f] } : {}), status: 'pending' }));
    const save = (status: 'running' | 'done') => patchTab(tabId, (cur) => (signal.aborted ? undefined : { ...cur, tabId, status: 'idle', result: undefined, batch: { ...base, sysId: rec.sys_id, display, items: [...items], status, ...(status === 'done' ? { ms: Date.now() - started } : {}) } }));
    await save('running');
    const retention = await retentionFor(origin, client);
    let next = 0, last = 0;
    const worker = async () => {
      while (next < items.length && !signal.aborted) {
        const i = next++;
        try { const prev = items[i]!; const done = batchItemFrom(await investigate(client, { table, sysId: rec.sys_id!, field: prev.field! }, { retention, language }, metaCache(origin))); items[i] = { ...done, field: prev.field!, label: done.label ?? prev.label ?? prev.field! }; }
        catch (e) { items[i] = { ...items[i]!, status: 'error', error: (e as Error).message }; }
        if (Date.now() - last > 700) { last = Date.now(); await save('running'); }
      }
    };
    // Duas por vez: a instância atende no máximo 2 consultas do Trail ao mesmo tempo.
    await Promise.all([worker(), worker()]);
    await save('done');
  } catch (e) { await fail((e as Error).message); }
}

async function runInvestigation(tabId: number, origin: string, target: { table: string; sysId?: string; number?: string; field: string }, language: string, token?: string, shown: { label?: string; display?: string } = {}): Promise<void> {
  const signal = startRun(tabId);
  await rememberToken(origin, token);
  const display = shown.display || target.number;
  const pending = { target, ...(shown.label ? { label: shown.label } : {}), ...(display ? { display } : {}) };
  await patchTab(tabId, (prev) => {
    // Investigação aberta de dentro de uma lista pronta ("Tudo que mudou" ou o lote) guarda a lista: o painel oferece
    // voltar a ela. Antes a lista era descartada e voltar custava analisar tudo de novo (até 25 campos).
    const b = prev.batch;
    const fromBatch = !!b && b.status === 'done' && b.table === target.table && !!target.sysId
      && (b.kind === 'fields' ? b.sysId === target.sysId && b.items.some((i) => i.field === target.field) : b.field === target.field && b.items.some((i) => i.sysId === target.sysId));
    return { ...prev, tabId, status: 'running', startedAt: new Date().toISOString(), result: undefined, error: undefined, batch: fromBatch ? b : undefined, pending };
  });
  try {
    const client = makeClient(origin, signal);
    const retention = await retentionFor(origin, client);
    // Campo de outro registro mostrado no formulário (u_solicitacao.number): investiga o registro apontado.
    const walk = target.field.includes('.') && target.sysId ? await resolveDotWalk(client, { table: target.table, sysId: target.sysId, path: target.field }) : undefined;
    const real = walk ? { table: walk.table, sysId: walk.sysId, field: walk.field } : target;
    const [found, access] = await Promise.all([
      investigate(client, real, { retention, language }, metaCache(origin)),
      checkAccess(origin),
    ]);
    const result = walk && target.sysId ? { ...found, dotWalk: { from: { table: target.table, sysId: target.sysId }, path: target.field, via: walk.via } } : found;
    // Cancelada por um clique novo: o painel já mostra a investigação seguinte.
    await patchTab(tabId, (cur) => (signal.aborted ? undefined : { ...cur, status: 'done', result, access }));
  } catch (e) {
    await patchTab(tabId, (cur) => (signal.aborted ? undefined : { ...cur, status: 'error', error: (e as Error).message }));
  } finally { endRun(tabId, signal); }
}

// ---------- mensagens ----------
/**
 * Aba a que o pedido se refere. Do content script, a própria aba. De uma página da extensão (painel na janela
 * separada, no iframe flutuante ou no painel lateral), a aba que o painel diz acompanhar: na janela separada,
 * sender.tab é a aba da própria janela do Trail, e o resultado ia para tab:<id errado>.
 */
function fromExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id && !!sender.url?.startsWith(chrome.runtime.getURL(''));
}
async function requestTab(msg: { tabId?: number }, sender: chrome.runtime.MessageSender): Promise<number | undefined> {
  if (fromExtensionPage(sender) && typeof msg.tabId === 'number') return msg.tabId;
  return sender.tab?.id ?? (await activeTabId());
}

/**
 * Confere o que vira parte de uma consulta antes de chegar aos motores: tabela e campo só com minúsculas, números e _;
 * sys_id com 32 hexadecimais; número sem ^ nem vírgula (um "INC001^NQ" digitado ou publicado por um script da página
 * tiraria o filtro da consulta); instância como origem https. O content script só fala da própria instância.
 */
const NAME_RE = /^[a-z0-9_]{1,80}$/;
/** Pedidos que só as páginas da extensão (painel, popup, opções) fazem. */
const PANEL_ONLY = new Set<Message['type']>(['activate', 'deactivate', 'clear-cache', 'probe-auth', 'compare-instances', 'back-to-batch', 'cancel-run']);
const SYSID_RE = /^[0-9a-f]{32}$/;
const NUMBER_RE = /^[A-Za-z0-9_.-]{1,40}$/;
type Refusal = 'origin' | 'sender' | 'table' | 'field' | 'sysId' | 'number' | 'user' | 'record';
/** A recusa no idioma do Trail. Antes saía sempre em português e sem concordância ("tabela inválido"). */
function refusalText(why: Refusal, lang: 'pt' | 'en'): string {
  const pt: Record<Refusal, string> = { origin: 'endereço da instância inválido', sender: 'esta página não pode fazer este pedido', table: 'tabela inválida', field: 'campo inválido', sysId: 'sys_id inválido', number: 'número inválido', user: 'usuário inválido', record: 'registro inválido' };
  const en: Record<Refusal, string> = { origin: 'invalid instance address', sender: 'this page cannot make this request', table: 'invalid table', field: 'invalid field', sysId: 'invalid sys_id', number: 'invalid number', user: 'invalid user', record: 'invalid record' };
  return lang === 'pt' ? `Pedido recusado: ${pt[why]}.` : `Request refused: ${en[why]}.`;
}
/** Origem de quem mandou o pedido, quando é um content script (uma aba, fora das páginas da extensão). */
function contentSenderOrigin(sender: chrome.runtime.MessageSender): string | null | undefined {
  if (!sender.tab || fromExtensionPage(sender)) return undefined;
  try { return sender.origin ?? new URL(sender.url ?? '').origin; } catch { return null; }
}
function badInput(msg: Message, sender: chrome.runtime.MessageSender): Refusal | undefined {
  const m = msg as unknown as Record<string, unknown>;
  const origins = [m.origin, (m.ctx as { origin?: unknown } | undefined)?.origin, m.other].filter((o) => o !== undefined);
  for (const o of origins) {
    try {
      const u = new URL(String(o));
      // Só https. Até a 1.4.9 http://localhost e 127.0.0.1 também passavam; nada usa isso (as suítes e2e usam uma
      // instância https simulada, e a permissão de host opcional só cobre https), então a exceção saiu.
      if (u.protocol !== 'https:' || u.origin !== o || /[*\s]/.test(u.hostname)) return 'origin';
    } catch { return 'origin'; }
  }
  // Pedido de content script (uma aba, fora das páginas da extensão): só fala da instância em que está, e não liga,
  // desliga nem compara instâncias. Antes só o 'context' conferia a origem; um script na instância A podia pedir
  // dados da B.
  const own = contentSenderOrigin(sender);
  if (own === null) return 'origin';
  if (own !== undefined) {
    if (origins.some((o) => o !== own)) return 'origin';
    if (PANEL_ONLY.has(msg.type)) return 'sender';
  }
  // O contexto da página não é recusado (formulário novo tem sys_id -1): o que não passar é descartado no 'context'.
  const objs = [m, m.target as Record<string, unknown> | undefined].filter((x): x is Record<string, unknown> => !!x && typeof x === 'object');
  for (const o of objs) {
    if (o.table !== undefined && o.table !== '' && !NAME_RE.test(String(o.table))) return 'table';
    if (o.field !== undefined && o.field !== '' && o.field !== '*' && !NAME_RE.test(String(o.field)) && !(msg.type === 'investigate' && DOT_PATH.test(String(o.field)))) return 'field';
    if (o.sysId !== undefined && o.sysId !== '' && !SYSID_RE.test(String(o.sysId))) return 'sysId';
    if (o.number !== undefined && o.number !== '' && !NUMBER_RE.test(String(o.number))) return 'number';
    // Usuário digitado no painel ("quem enxerga") entra numa consulta: sem ^, quebra de linha nem javascript:.
    if (o.user !== undefined && o.user !== '' && (String(o.user).length > 100 || /[\^\r\n]|javascript:/i.test(String(o.user)))) return 'user';
  }
  if (m.record !== undefined && !SYSID_RE.test(String(m.record)) && !NUMBER_RE.test(String(m.record))) return 'record';
  if (Array.isArray(m.sysIds) && !m.sysIds.every((s) => SYSID_RE.test(String(s)))) return 'sysId';
  if (Array.isArray(m.fields) && !m.fields.every((f) => NAME_RE.test(String((f as { field?: unknown })?.field ?? f)))) return 'field';
  return undefined;
}

chrome.runtime.onMessage.addListener((msg: Message, sender, sendResponse) => {
  (async () => {
    const tabId = sender.tab?.id;
    let bad = badInput(msg, sender);
    // Content script só é atendido na instância conectada (na lista e com a permissão de host neste navegador). Um
    // script que sobrou numa aba depois de desconectar, ou injetado por outro caminho, não faz o worker ler nada.
    const from = contentSenderOrigin(sender);
    if (!bad && typeof from === 'string' && !(await isEnabled(from).catch(() => false))) bad = 'sender';
    if (bad) throw new Error(refusalText(bad, (await loadPrefs()).lang));
    switch (msg.type) {
      case 'context': {
        if (tabId === undefined) return;
        await rememberToken(msg.ctx.origin, msg.ctx.token, msg.ctx.userName);
        await patchTab(tabId, (prev) => {
        const language = msg.ctx.language ?? (prev.ctx?.origin === msg.ctx.origin ? prev.ctx.language : undefined);
        // O número do registro só vem do quadro com o formulário; o quadro de cima (só URL) não apaga o que já se sabe.
        const display = msg.ctx.display ?? (prev.ctx?.sysId && prev.ctx.sysId === msg.ctx.sysId ? prev.ctx.display : undefined);
        const safeCtx: PageContext = { ...msg.ctx, token: undefined, language, ...(display ? { display } : {}) }; // o token não fica no estado da aba
        if (safeCtx.table && !NAME_RE.test(safeCtx.table)) safeCtx.table = undefined;
        if (safeCtx.sysId && !SYSID_RE.test(safeCtx.sysId)) safeCtx.sysId = undefined;
        // O painel acompanha o registro aberto: ao trocar de registro (e com nada rodando), o resultado do anterior
        // sai de cena. O registro inteiro não é refeito sozinho: são ~25 investigações, e quem vai clicando de registro
        // em registro na lista ocuparia a instância por minutos sem ter pedido. A pessoa pede de novo no painel.
        const moved = !!safeCtx.sysId && !!prev.ctx?.sysId && (safeCtx.sysId !== prev.ctx.sysId || safeCtx.table !== prev.ctx.table);
        const busy = prev.status === 'running' || prev.batch?.status === 'running';
        // Quadro secundário (iframe de um modal com outro registro, widget): não troca o registro que a aba acompanha
        // nem apaga o resultado aberto. Antes, abrir um modal de outro registro zerava a investigação, e ao fechar o
        // contexto ficava preso no registro do modal. Sem registro conhecido ainda, o quadro secundário vale.
        if (msg.ctx.frame === 'sub' && prev.ctx?.sysId && (moved || !safeCtx.sysId)) return undefined;
        if (moved && !busy && (prev.result || prev.error || prev.batch)) {
          return { tabId, ctx: safeCtx, status: 'idle', ...(prev.access ? { access: prev.access } : {}) };
        }
        return { ...prev, tabId, ctx: safeCtx };
        });
        if (msg.ctx.language) await sessionPut({ [storageKey.language(msg.ctx.origin)]: normalizeInstanceLanguage(msg.ctx.language) });
        if (msg.ctx.timeZone) await sessionPut({ [storageKey.timeZone(msg.ctx.origin)]: msg.ctx.timeZone });
        return;
      }
      case 'toggle-icons':
        toggleIcons();
        return true;
      case 'icons-key': {
        const all = await chrome.commands?.getAll?.().catch(() => undefined);
        // A pessoa pode ter trocado o atalho nas configurações do navegador (que não avisa): o menu do ícone se acerta aqui.
        void refreshMenuTitles();
        return { key: all?.find((c) => c.name === 'toggle-icons')?.shortcut ?? '' };
      }
      case 'timeline':
        return recordTimeline(makeClient(msg.origin), msg.target, { language: await languageFor(msg.origin, await requestTab(msg, sender), msg.language) });
      case 'scan-conflicts':
        return scanTableConflicts(makeClient(msg.origin), msg.table);
      case 'automations':
        return tableAutomations(makeClient(msg.origin), { table: msg.table, sysId: msg.sysId }, { lang: (await loadPrefs()).lang })
          .catch((e: Error) => ({ error: e.message }));
      case 'flows':
        return recordFlows(makeClient(msg.origin), { table: msg.table, sysId: msg.sysId }, { lang: (await loadPrefs()).lang })
          .catch((e: Error) => ({ error: e.message }));
      case 'versions':
        return recordVersions(makeClient(msg.origin), { table: msg.table, sysId: msg.sysId }).catch((e: Error) => ({ error: e.message }));
      case 'version-payloads':
        return versionPayloads(makeClient(msg.origin), msg.sysIds).catch((e: Error) => ({ error: e.message }));
      case 'field-map':
        return fieldMap(makeClient(msg.origin), { table: msg.table, field: msg.field }, { lang: (await loadPrefs()).lang });
      case 'field-state':
        return fieldState(makeClient(msg.origin), { ...msg.target, ...(msg.observed ? { observed: msg.observed } : {}), language: await languageFor(msg.origin, await requestTab(msg, sender), msg.language) })
          .catch((e: Error) => ({ error: e.message }));
      case 'field-states':
        return fieldStates(makeClient(msg.origin), { table: msg.table, sysId: msg.sysId, fields: msg.fields, language: await languageFor(msg.origin, await requestTab(msg, sender), msg.language) })
          .catch((e: Error) => ({ error: e.message }));
      case 'preview':
        return previewChange(makeClient(msg.origin), { ...msg.target, language: await languageFor(msg.origin, await requestTab(msg, sender), msg.language) });
      case 'investigate': {
        const id = await requestTab(msg, sender);
        if (id === undefined) return;
        // Se abrir o painel falhar (janela que não pôde ser criada), a análise roda assim mesmo e fica guardada na aba.
        await openPanel(id, msg.mode).catch(() => undefined);
        await runInvestigation(id, msg.origin, msg.target, await languageFor(msg.origin, id, msg.language), msg.token, { ...(msg.label ? { label: msg.label } : {}), ...(msg.display ? { display: msg.display } : {}) });
        return;
      }
      case 'record': {
        const id = await requestTab(msg, sender);
        if (id === undefined) return;
        // Se abrir o painel falhar (janela que não pôde ser criada), a análise roda assim mesmo e fica guardada na aba.
        await openPanel(id, msg.mode).catch(() => undefined);
        await runRecord(id, msg.origin, msg.table, msg.record, await languageFor(msg.origin, id, msg.language), msg.token);
        return;
      }
      case 'batch': {
        const id = await requestTab(msg, sender);
        if (id === undefined) return;
        // Se abrir o painel falhar (janela que não pôde ser criada), a análise roda assim mesmo e fica guardada na aba.
        await openPanel(id, msg.mode).catch(() => undefined);
        // No máximo 50 registros por lote: cada um são ~20 consultas, e a sessão do usuário atende em fila.
        await runBatch(id, msg.origin, msg.table, msg.field, msg.sysIds.slice(0, MAX_BATCH), await languageFor(msg.origin, id, msg.language), msg.token);
        return;
      }
      case 'float-get': {
        if (tabId === undefined) return;
        const k = `float:${tabId}`;
        return { tabId, ...((await floatStore.get(k))[k] as { open?: boolean; min?: boolean } | undefined ?? {}) };
      }
      case 'zoom-get':
        return tabId === undefined ? undefined : { zoom: await chrome.tabs.getZoom(tabId).catch(() => 1) };
      case 'float-set': {
        if (tabId === undefined) return;
        await floatStore.set({ [`float:${tabId}`]: { open: msg.open, min: msg.min } });
        return true;
      }
      case 'open-panel': {
        // Do popup aberto como aba, sender.tab é a aba do próprio popup: vale a aba que ele informa.
        await openPanel(await requestTab(msg, sender), msg.mode);
        return;
      }
      case 'probe-auth':
        return probeAuth(msg.origin);
      case 'check-access':
        return checkAccess(msg.origin, msg.force ?? true);
      case 'activate':
        await activateOrigin(msg.origin);
        return true;
      case 'deactivate':
        await removeInstance(msg.origin);
        await unregisterScripts(msg.origin);
        await forgetOrigin(msg.origin);
        return true;
      case 'clear-cache':
        await clearCache(msg.origin);
        return true;
      case 'field-rules':
        return fieldRules(makeClient(msg.origin), msg.target, { language: await languageFor(msg.origin, await requestTab(msg, sender), msg.language), lang: (await loadPrefs()).lang })
          .catch((e: Error) => ({ error: e.message }));
      case 'simulate-value': {
        const id = await requestTab(msg, sender);
        const ctx = id !== undefined ? (await getTab(id)).ctx : undefined;
        const user = ctx?.origin === msg.origin && ctx.userName ? { user: { name: ctx.userName } } : {};
        return simulateValue(makeClient(msg.origin), { ...msg.target, language: await languageFor(msg.origin, id, msg.language), ...user })
          .catch((e: Error) => ({ error: e.message }));
      }
      case 'save-timing':
        return saveTiming(makeClient(msg.origin), msg.target).catch((e: Error) => ({ error: e.message }));
      case 'find-users':
        // Sugestões do "Quem enxerga": pessoas ativas pelo nome, sobrenome ou user_name (até 8; só leitura).
        return findUsers(makeClient(msg.origin), msg.text).catch((e: Error) => ({ error: e.message }));
      case 'visibility':
        return visibility(makeClient(msg.origin), { table: msg.target.table, sysId: msg.target.sysId, ...(msg.target.user ? { user: msg.target.user } : {}) },
          { ...(msg.target.field ? { fields: [msg.target.field] } : {}), language: await languageFor(msg.origin, await requestTab(msg, sender), msg.language) })
          .catch((e: Error) => ({ error: e.message }));
      case 'compare-instances': {
        // A outra instância precisa estar conectada (permissão de host concedida); a sessão dela é a do navegador.
        if (!(await isEnabled(msg.other).catch(() => false))) return { error: 'not connected: ' + msg.other };
        const label = (o: string) => o.replace(/^https?:\/\//, '').split('.')[0] ?? o;
        return compareInstances({ client: makeClient(msg.origin), label: label(msg.origin) }, { client: makeClient(msg.other), label: label(msg.other) }, msg.target,
          { language: await languageFor(msg.origin, await requestTab(msg, sender), msg.language) })
          .catch((e: Error) => ({ error: e.message }));
      }
      case 'cancel-run': {
        const id = await requestTab(msg, sender);
        if (id === undefined) return;
        runs.get(id)?.abort();
        // O que já foi analisado do lote fica; o que estava pendente sai. Investigação de um campo volta ao estado anterior.
        await patchTab(id, (st) => {
          if (st.batch?.status !== 'running') return { ...st, status: 'idle', error: undefined, pending: undefined };
          // Lote cancelado sem nenhum item pronto sai de cena: uma lista vazia pareceria "nada mudou".
          const ready = st.batch.items.filter((i) => i.status !== 'pending');
          return { ...st, status: 'idle', error: undefined, pending: undefined, batch: ready.length ? { ...st.batch, status: 'done' as const, items: ready } : undefined };
        });
        return true;
      }
      case 'back-to-batch': {
        const id = await requestTab(msg, sender);
        if (id === undefined) return;
        await patchTab(id, (st) => (st.batch && st.status !== 'running' ? { ...st, status: 'idle', result: undefined, error: undefined, pending: undefined } : undefined));
        return true;
      }
      case 'open-diff-popup':
        await chrome.windows.create({ url: chrome.runtime.getURL(`src/diff/index.html?k=${encodeURIComponent(msg.key)}`), type: 'popup', width: 1200, height: 860 });
        return true;
    }
  })().then(sendResponse, (e: Error) => sendResponse({ error: e.message }));
  return true;
});

async function activeTabId(): Promise<number | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab?.id;
}

chrome.tabs.onRemoved.addListener((tabId) => { runs.get(tabId)?.abort(); runs.delete(tabId); void session.remove(storageKey.tab(tabId)); void floatStore.remove(`float:${tabId}`); });
