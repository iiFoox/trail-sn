import { TRAIL_GLYPH } from '../shared/mark';
/**
 * Content script (mundo isolado, all_frames). Orquestra a interface:
 *  - detecta o contexto (URL primeiro, depois o page/, DOM só para posicionar o ícone);
 *  - injeta o ícone "por que mudou?" ao lado dos rótulos dos campos no UI16;
 *  - encaminha pedidos ao service worker. Nunca consulta a instância diretamente.
 *
 * Convivência com o SN Utils: prefixo trail- em tudo, shadowRoot próprio, ícone depois dos badges.
 */
import { fmt, t } from '../shared/i18n';
import { comboFromEvent, loadPrefs, normalize, PREFS_KEY, resolvedTheme, type Prefs } from '../shared/prefs';
import type { PageContext } from '../shared/messages';
import { disposeDiffWindow, openDiffWindow, type DiffWindowRequest } from './diffWindow';
import { canShowAssistantMessage, disposeFloat, initAssistant, openFloat, setAssistantEnabled, setFloatLabels, setFloatMotion, setFloatTheme, showAssistantMessage, showFloat, toggleFloat, toggleFloatByKey } from './floatPanel';
// Se a cópia anterior ainda responde, ela solta observers e listeners antes desta assumir.
document.dispatchEvent(new Event('trail:dispose-content'));
for (const el of deepWalk(document)) {
  if (el.matches('.trail-host, #trail-float, #trail-assistant, #trail-diff-window, #trail-notice, #trail-update-notice')) el.remove();
}
(window as unknown as { __trailContent?: boolean }).__trailContent = true; // o worker não injeta de novo onde já está

let disposed = false;
function contextAlive(): boolean {
  try {
    if (typeof chrome.runtime.getURL === 'function') return !!chrome.runtime.id && !!chrome.runtime.getURL('');
    return !('id' in chrome.runtime) || !!chrome.runtime.id; // stub dos testes de UI
  } catch { return false; }
}
function dispose(): void {
  if (disposed) return;
  disposed = true;
  mo.disconnect();
  window.clearTimeout(moTimer);
  clearInterval(livenessTimer);
  clearTimeout(wsTimer);
  document.removeEventListener('click', scheduleWorkspaceScan, true);
  document.removeEventListener('wheel', scheduleWorkspaceScan, true);
  document.removeEventListener('keydown', onShortcut, true);
  clearInterval(urlTimer);
  removeEventListener('popstate', checkUrl);
  removeEventListener('message', onFrameKey);
  document.removeEventListener('trail:context', onPageContext);
  document.removeEventListener('trail:dispose-content', dispose);
  document.removeEventListener('trail:bubble-visible', welcome);
  try { chrome.storage?.onChanged?.removeListener(onPrefsChanged); } catch { /* contexto inválido */ }
  try { chrome.runtime?.onMessage?.removeListener(onRuntimeMessage); } catch { /* contexto inválido */ }
  disposeFloat();
  // A janela "lado a lado" também é desta cópia: sem isto ela ficava na página, morta, depois de recarregar a extensão.
  disposeDiffWindow();
  for (const h of hosts) h.remove();
  document.querySelectorAll('.trail-host, #trail-diff-window, #trail-notice, #trail-update-notice').forEach((el) => el.remove());
  (window as unknown as { __trailContent?: boolean }).__trailContent = false;
}
function checkContext(): boolean {
  if (disposed) return false;
  if (contextAlive()) return true;
  dispose();
  return false;
}
const livenessTimer = window.setInterval(checkContext, 2000);
document.addEventListener('trail:dispose-content', dispose);

// Idioma do navegador até a preferência chegar do storage. Os ícones só são criados depois dela (prefsReady), para
// não piscarem na tela de quem os desligou nem nascerem no idioma errado.
let strings = t(normalize(undefined).lang);
setFloatLabels({ hide: strings.floatTabHide, close: strings.balloonClose });
let panelMode: Prefs['panelMode'] | undefined;
let theme: 'dark' | 'light' = 'dark';
/** Atalho das configurações para abrir e fechar o painel, e a aba deste quadro (vem do worker). */
let panelKey = '';
let knownTabId: number | undefined;
let showIcons = true;
/** Preferências lidas: antes disso nenhum ícone é criado (o contexto é publicado na hora, sem esperar). */
let prefsReady = false;
const hosts = new Set<HTMLElement>();
/**
 * Atalho dos ícones. O navegador é quem manda: se a pessoa trocou em "atalhos de extensões", a página não segura mais
 * o Alt+Shift+T (antes os dois valiam, e o aviso citava o antigo). Sem atalho no navegador (outra extensão já usava), a
 * página atende o Alt+Shift+T, como sempre.
 */
const DEFAULT_ICONS_KEY = 'Alt+Shift+T';
let keyHint = DEFAULT_ICONS_KEY;
let pageIconsKey = true;
void chrome.runtime.sendMessage({ type: 'icons-key' }).then((r: { key?: string } | undefined) => {
  const k = typeof r?.key === 'string' ? r.key : '';
  if (!k) return;
  keyHint = k;
  // No Mac o navegador escreve o padrão com símbolos.
  pageIconsKey = k === DEFAULT_ICONS_KEY || k === '⌥⇧T';
}).catch(() => undefined);
void loadPrefs().then((p) => { if (!checkContext()) return; strings = t(p.lang); setFloatLabels({ hide: strings.floatTabHide, close: strings.balloonClose }); panelMode = p.panelMode; theme = resolvedTheme(p.theme); setFloatTheme(theme); panelKey = p.panelKey; setFloatMotion(p.motion); applyIcons(p.showIcons); prefsReady = true; decorateForm(); decorateList(); decoratePortal(); void restoreFloat(p); }).catch(() => undefined);

// ---------- painel flutuante (só no quadro de cima) ----------
/** Recarregou a página com o painel aberto: ele volta no mesmo estado (aberto ou minimizado). */
async function restoreFloat(p: Prefs): Promise<void> {
  if (window !== window.top) return;
  try {
    const r = await chrome.runtime.sendMessage({ type: 'float-get' }) as { tabId?: number; open?: boolean; min?: boolean } | undefined;
    if (!checkContext()) return;
    if (typeof r?.tabId !== 'number') return;
    knownTabId = r.tabId;
    if (r.open) openFloat(r.tabId, { theme, minimized: !!r.min && p.showBubble });
    await initAssistant(r.tabId, origin, p.showBubble, strings.bubbleTip);
    if (!checkContext()) return;
    if (p.showBubble && (!r.open || r.min)) welcome();
  } catch { /* worker indisponível */ }
}

// ---------- mostrar / esconder os ícones (atalho, popup ou opções) ----------
function applyIcons(on: boolean): void {
  showIcons = on;
  for (const h of hosts) { if (!h.isConnected) hosts.delete(h); else h.style.display = on ? 'inline-block' : 'none'; }
}
function onPrefsChanged(ch: { [key: string]: chrome.storage.StorageChange }, area: string): void {
  if (!checkContext()) return;
  if (area !== 'sync' || !ch[PREFS_KEY]) return;
  const before = normalize(ch[PREFS_KEY].oldValue as Partial<Prefs> | undefined);
  const after = normalize(ch[PREFS_KEY].newValue as Partial<Prefs> | undefined);
  panelMode = after.panelMode;
  // Trocou o idioma: os ícones que já estão na página são refeitos, senão a dica deles ficava no idioma antigo.
  if (before.lang !== after.lang) { strings = t(after.lang); setFloatLabels({ hide: strings.floatTabHide, close: strings.balloonClose }); rebuildIcons(); }
  theme = resolvedTheme(after.theme);
  setFloatTheme(theme);
  panelKey = after.panelKey;
  setFloatMotion(after.motion);
  if (window === window.top) {
    setAssistantEnabled(after.showBubble);
    if (!before.showBubble && after.showBubble) welcome();
  }
  if (before.showIcons === after.showIcons) return;
  applyIcons(after.showIcons);
  if (window === window.top) showAssistantMessage(fmt(after.showIcons ? strings.iconsShown : strings.iconsHidden, { key: keyHint }));
}
chrome.storage?.onChanged?.addListener(onPrefsChanged);

// Atalho dentro da própria página: funciona mesmo quando o navegador não registrou o comando da extensão
// (no Edge, Alt+Shift+T pode ficar sem atribuir se outra extensão ou o próprio navegador já usa).
function onShortcut(e: KeyboardEvent): void {
  if (!checkContext()) return;
  // Tecla segurada repete o keydown: sem isto o painel abria e fechava sem parar. E só vale tecla apertada pela
  // pessoa: um script da página não aciona o atalho com um evento fabricado.
  if (e.repeat || !e.isTrusted) return;
  // Atalho do painel (configurável). Num iframe do formulário, o quadro de cima é quem tem o painel.
  if (panelKey && comboFromEvent(e) === panelKey) {
    e.preventDefault();
    if (window !== window.top) { try { window.top?.postMessage({ trailKey: 'toggle-panel' }, location.origin); } catch { /* outra origem */ } }
    else if (knownTabId !== undefined) toggleFloatByKey(knownTabId, theme);
    return;
  }
  if (!pageIconsKey || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.code !== 'KeyT') return;
  e.preventDefault();
  chrome.runtime.sendMessage({ type: 'toggle-icons' }).catch(() => undefined);
}
document.addEventListener('keydown', onShortcut, true);
// O atalho apertado dentro do iframe do formulário chega aqui, no quadro de cima.
function onFrameKey(e: MessageEvent): void {
  if (!checkContext() || window !== window.top || e.origin !== location.origin) return;
  if ((e.data as { trailKey?: string } | null)?.trailKey === 'toggle-panel' && knownTabId !== undefined) toggleFloatByKey(knownTabId, theme);
}
addEventListener('message', onFrameKey);

/**
 * Boas-vindas uma única vez: na primeira vez que a bolinha aparece num registro, e nunca mais. Até a 1.4.8 era uma vez
 * por registro, e o aviso voltava a cada registro novo que a pessoa abria (pedido do dono em 07/12/2026: no máximo uma
 * vez). Quem já foi saudado em qualquer registro não vê de novo. O storage guarda só um resumo (SHA-256) da instância;
 * as chaves antigas, por registro, são reduzidas às WELCOME_MAX mais recentes.
 */
const WELCOME_MAX = 20;
const welcomePending = new Set<string>();
async function welcomeKey(id: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
  return 'welcomed:' + [...bytes.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function pruneWelcomed(): Promise<void> {
  const all = await chrome.storage.local.get(null);
  const entries = Object.entries(all).filter(([k]) => k.startsWith('welcomed:'));
  // Chaves antigas (até a 1.0.0) traziam a URL e o sys_id em texto: saem todas.
  const legacy = entries.filter(([k]) => k.includes('://')).map(([k]) => k);
  const kept = entries.filter(([k]) => !k.includes('://')).sort((a, b) => Number(b[1]) - Number(a[1]));
  const remove = [...legacy, ...kept.slice(WELCOME_MAX).map(([k]) => k)];
  if (remove.length) await chrome.storage.local.remove(remove);
}
function welcome(): void {
  if (window !== window.top || !ctx.table || !ctx.sysId || !chrome.storage?.local || !globalThis.crypto?.subtle) return;
  const id = origin;
  if (welcomePending.has(id)) return;
  welcomePending.add(id);
  const claim = async () => {
    if (!checkContext() || !canShowAssistantMessage()) return false;
    const k = await welcomeKey(id);
    const all = await chrome.storage.local.get(null);
    const seen = Object.keys(all).filter((x) => x.startsWith('welcomed:'));
    if (seen.length > WELCOME_MAX || seen.some((x) => x.includes('://'))) await pruneWelcomed().catch(() => undefined);
    if (!all[k]) await chrome.storage.local.set({ [k]: Date.now() });
    // Qualquer saudação anterior (desta instância, de outra, ou das antigas por registro) conta: não repete.
    return seen.length === 0 && canShowAssistantMessage();
  };
  // A trava evita que duas abas abertas mostrem a saudação juntas.
  const reserved = navigator.locks ? navigator.locks.request('trail-welcome', claim) : claim();
  void reserved.then((ok) => {
    if (ok && checkContext()) showAssistantMessage(strings.bubbleWelcome, strings.welcomeTitle);
  }).catch(() => undefined).finally(() => welcomePending.delete(id));
}
const origin = location.origin;
document.addEventListener('trail:bubble-visible', welcome);

/**
 * De que quadro este contexto sai. O worker usa para um iframe com OUTRO registro (um formulário em modal, por
 * exemplo) não trocar o registro que a aba acompanha: só a página de cima e o quadro do formulário do UI16 trocam.
 */
function frameKind(): NonNullable<PageContext['frame']> {
  if (window === window.top) return 'top';
  if (window.name === 'gsft_main') return 'main';
  // Pai de outra origem: frameElement vem nulo ou o acesso é negado, e aí é um quadro qualquer.
  try { if (window.frameElement?.id === 'gsft_main') return 'main'; } catch { /* outra origem */ }
  return 'sub';
}
// `frame` fica dentro do ctx: entra na comparação do pushContext e vai em toda mensagem de contexto.
let ctx: PageContext = { origin, surface: 'unknown', frame: frameKind(), ...contextFromUrl(location.href) };
let lastSent = '';

const NOT_A_TABLE = /^(ui_page|nav_to|navpage|navigator|home|welcome|login|logout|login_redirect|external_logout_complete|sys_report_template|report_home|studio|context_help|textsearch|system_properties_ui)$/;
function contextFromUrl(href: string): Partial<PageContext> {
  try {
    const u = new URL(href);
    // Workspace: /now/sow/record/incident/<sys_id>  |  /now/nav/ui/classic/params/target/incident.do%3Fsys_id%3D...
    // Workspaces com mais de um segmento (/now/workspace/agent/record/…, /now/cwf/agent/record/…) também contam; com
    // sub-aba aberta (…/record/incident/<id>/sub/record/problem/<id2>) vale o último par, que é o registro na tela.
    const recs = /^\/now\//.test(u.pathname) ? [...u.pathname.matchAll(/\/record\/([a-z0-9_]+)\/([0-9a-f]{32})/g)] : [];
    const last = recs[recs.length - 1];
    if (last) return { table: last[1], sysId: last[2], surface: 'workspace' };
    let m = u.pathname.match(/\/now\/nav\/ui\/classic\/params\/target\/(.+)$/);
    if (m) return { ...contextFromUrl(`${u.origin}/${decodeURIComponent(m[1] ?? '')}`), surface: 'ui16' };
    // Service Portal / Employee Center: /sp?id=form&table=incident&sys_id=... (também /esc, /csm e outros portais)
    const pt = u.searchParams.get('table'), ps = u.searchParams.get('sys_id');
    if (u.searchParams.has('id') && pt && /^[a-z0-9_]+$/.test(pt) && ps && /^[0-9a-f]{32}$/.test(ps) && !/\.do$/.test(u.pathname)) return { table: pt, sysId: ps, surface: 'portal' };
    // UI16: /incident.do?sys_id=...
    m = u.pathname.match(/^\/([a-z0-9_]+)\.do$/);
    const sysId = u.searchParams.get('sys_id') ?? undefined;
    // Páginas da plataforma que terminam em .do e não são tabela (ui_page.do, nav_to.do, home.do), com ou sem sys_id:
    // sem isto o nome delas ia como "tabela" para a busca manual do painel.
    if (m && NOT_A_TABLE.test(m[1]!)) return { surface: 'ui16' };
    if (m && sysId && /^[0-9a-f]{32}$/.test(sysId)) return { table: m[1], sysId, surface: 'ui16' };
    // Lista (incident_list.do, sem sys_id): a tabela é incident, não "incident_list" (ia assim para a busca manual).
    if (m && !u.searchParams.has('sys_id') && m[1]!.endsWith('_list') && m[1]!.length > 5) return { table: m[1]!.slice(0, -5), surface: 'ui16' };
    if (m) return { table: m[1], surface: 'ui16' };
  } catch { /* ignore */ }
  return {};
}

function pushContext(): void {
  const json = JSON.stringify(ctx);
  if (json === lastSent) return;
  lastSent = json;
  chrome.runtime.sendMessage({ type: 'context', ctx }).catch(() => { /* service worker dormindo; tenta depois */ });
}

// ---------- page/ (mundo da página) ----------
// Declarado antes do listener: page.js pode responder ao request-context de forma síncrona.
let decorated = new WeakSet<Element>();
/** Workspace: o ícone que cada componente de campo recebeu. Se o Workspace redesenha o rótulo e o ícone some, a próxima varredura põe outro. */
const wsIcon = new WeakMap<Element, HTMLElement>();

function onPageContext(e: Event): void {
  if (!checkContext()) return;
  const raw = (e as CustomEvent<{ token?: string; userName?: string; language?: string; timeZone?: string; table?: string; sysId?: string; display?: string; newRecord?: boolean }>).detail ?? {};
  // O evento vem do mundo da página, onde qualquer script pode dispará-lo: a tabela entra em expressão regular e em
  // seletor mais abaixo, então só passa nome técnico; o resto só passa se for texto curto.
  const text = (v: unknown, max = 200): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);
  const table = text(raw.table, 80);
  const d = {
    token: text(raw.token, 400), userName: text(raw.userName), language: text(raw.language, 40), timeZone: text(raw.timeZone, 80),
    table: table && /^[a-z0-9_]+$/.test(table) ? table : undefined, sysId: text(raw.sysId, 64), display: text(raw.display),
  };
  // Registro novo, ainda não gravado: não existe histórico para investigar. Fica sem sys_id (nem o da URL, que nesse
  // caso é o id reservado para o registro) e, sem sys_id, o formulário não ganha ícones.
  const isNew = raw.newRecord === true;
  ctx = {
    ...ctx,
    token: d.token ?? ctx.token,
    userName: d.userName ?? ctx.userName,
    language: d.language ?? ctx.language,
    timeZone: d.timeZone ?? ctx.timeZone,
    // O g_form da página é a fonte mais certa do registro aberto; a URL do shell pode estar atrasada.
    table: d.table ?? ctx.table,
    sysId: isNew ? undefined : d.sysId ?? ctx.sysId,
    // O número só vale para o registro em que foi lido: trocou de registro sem número novo, some.
    display: isNew ? undefined : d.display ?? (d.sysId && d.sysId !== ctx.sysId ? undefined : ctx.display),
    surface: ctx.surface === 'unknown' && d.table ? 'ui16' : ctx.surface,
  };
  pushContext();
  // O g_form pode ter carregado depois dos ícones (postos pelo sys_id da URL): num registro novo, eles saem.
  if (isNew && hosts.size) rebuildIcons(); else decorateForm();
  welcome();
}
document.addEventListener('trail:context', onPageContext);
document.dispatchEvent(new CustomEvent('trail:request-context'));
pushContext();

// ---------- ícone nos campos (UI16) ----------

function decorateForm(): void {
  if (!checkContext() || !prefsReady) return;
  if (!ctx.table || !ctx.sysId) return;
  // Campos comuns: for="incident.state". Referências (Caller, Service, Assignment group...): for="sys_display.incident.caller_id".
  // Somente leitura: "sys_readonly." na frente. Caixas de seleção: "ni.". Listas (watch list): "select_0incident.watch_list".
  // Sem tratar esses prefixos, as referências e as listas ficavam sem ícone (visto no PDI).
  // Dot-walking (for="incident.u_solicitacao.number"): campo de outro registro; o worker segue a referência até ele.
  const re = new RegExp(`^(?:sys_readonly\\.)?(?:sys_display\\.|ni\\.|select_0)?${ctx.table}\\.([a-z0-9_]+(?:\\.[a-z0-9_]+){0,4})$`);
  const labels = document.querySelectorAll<HTMLLabelElement>(`label[for*="${ctx.table}."]`);
  // Um ícone por campo (a caixa de seleção do Knowledge, por exemplo, tem dois rótulos).
  const done = new Set([...labels].filter((l) => decorated.has(l)).map((l) => l.getAttribute('for')?.match(re)?.[1] ?? ''));
  for (const label of labels) {
    if (decorated.has(label)) continue;
    const field = (label.getAttribute('for') ?? '').match(re)?.[1];
    if (!field || done.has(field)) continue;
    done.add(field);
    decorated.add(label);
    label.appendChild(makeIcon(field, undefined, undefined, labelText(label)));
  }
}

/** Texto do rótulo como aparece no formulário (sem o asterisco de obrigatório nem espaços extras). */
function labelText(el: Element | null | undefined): string {
  const t = (el?.querySelector('.label-text') ?? el)?.textContent ?? '';
  return t.replace(/\s+/g, ' ').replace(/^\*\s*/, '').trim().slice(0, 80);
}

/**
 * Número do registro (INC0010001), para o painel mostrar enquanto analisa. Vale o que o formulário DESTE quadro
 * informou (g_form). O título da aba é só um palpite ("ISO27001 …" também casa com a expressão) e fala do registro
 * da página de cima: por isso só serve de reserva no quadro de cima, nunca num iframe com outro registro.
 */
function recordDisplay(): string | undefined {
  if (ctx.display) return ctx.display;
  if (window !== window.top) return undefined;
  return document.title.match(/\b([A-Z]{2,8}\d{4,})\b/)?.[1];
}

/** Tira todos os ícones e põe de novo: é como eles trocam de idioma, e como saem do formulário de um registro novo. */
function rebuildIcons(): void {
  for (const h of hosts) h.remove();
  hosts.clear();
  decorated = new WeakSet<Element>();
  decorateForm();
  decorateList();
  decoratePortal();
  decorateWorkspace();
}

function makeIcon(field: string, title?: string, onClick?: () => void, label?: string): HTMLElement {
  const host = document.createElement('span');
  host.className = 'trail-host';
  host.style.cssText = `display:${showIcons ? 'inline-block' : 'none'};margin-left:5px;vertical-align:middle;line-height:0;`;
  // O ícone é um atalho para o ponteiro. Fica fora da leitura de tela (senão o rótulo do campo era lido como
  // "Short description Por que mudou? (Short description)") e fora do Tab (num formulário de 60 campos eram 60 paradas
  // a mais). Pelo teclado e pelo leitor de tela o caminho é o painel: o atalho dele e o formulário "Investigar".
  host.setAttribute('aria-hidden', 'true');
  hosts.add(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      button{all:unset;cursor:pointer;width:16px;height:16px;border-radius:50%;display:inline-grid;place-items:center;
             color:#5b6773;background:transparent;border:1px solid #8f9aa6;transition:all .12s ease}
      button:hover,button:focus-visible{opacity:1;color:#62d84e;background:#032d42;border-color:#032d42;box-shadow:0 0 0 3px rgba(98,216,78,.22)}
      svg{width:12px;height:12px;display:block}
      /* Página impressa sai sem os ícones. Precisa do !important: o display do host vem no atributo style. */
      @media print{:host{display:none!important}}
    </style>
    <button type="button" tabindex="-1">
      ${TRAIL_GLYPH('currentColor', 2.8)}
    </button>`;
  // Rótulo do formulário no lugar do nome técnico (que fica só no aria-label, para leitores de tela e suporte).
  const btn = root.querySelector('button')!;
  btn.title = title ?? `${strings.whyChanged} · ${label || field}`;
  btn.setAttribute('aria-label', `${title ?? strings.whyChanged} (${label || field})`);
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (onClick) onClick(); else investigate(field, label);
  });
  return host;
}

function investigate(field: string, label?: string): void {
  // A página responde na hora (síncrono) com o g_ck atual: se a sessão foi renovada com o formulário aberto, o
  // pedido já vai com o token novo.
  document.dispatchEvent(new CustomEvent('trail:request-context'));
  if (!ctx.table || !ctx.sysId) return;
  const display = recordDisplay();
  chrome.runtime.sendMessage({
    type: 'investigate',
    ...(label ? { label } : {}),
    ...(display ? { display } : {}),
    origin,
    token: ctx.token,
    language: ctx.language,
    // O modo vai junto para o worker abrir o painel lateral sem esperar nada: o Edge perde o gesto do clique em qualquer await.
    ...(panelMode ? { mode: panelMode } : {}),
    target: { table: ctx.table, sysId: ctx.sysId, field },
  }).catch(() => { /* noop */ });
}

/** Pergunta ao mundo MAIN (g_form) o estado do campo. Síncrono: o evento é despachado e respondido na hora. */
function observedField(field: string): { field: string; table?: string; sysId?: string; onForm?: boolean; readOnly?: boolean; mandatory?: boolean; visible?: boolean } | undefined {
  if (!/^[a-z0-9_]+$/.test(field)) return undefined;
  return askPage('field-state', { field });
}
function askPage<T>(what: 'field-state' | 'form-states', detail: Record<string, unknown>): T | undefined {
  const id = Math.random().toString(36).slice(2);
  let got: T | undefined;
  const on = (e: Event) => {
    try { const d = JSON.parse(String((e as CustomEvent).detail ?? '')) as T & { id?: string }; if (d.id === id) { delete d.id; got = d; } } catch { /* outro formato */ }
  };
  document.addEventListener(`trail:${what}`, on);
  document.dispatchEvent(new CustomEvent(`trail:request-${what}`, { detail: JSON.stringify({ id, ...detail }) }));
  document.removeEventListener(`trail:${what}`, on);
  return got;
}

// ---------- ícone nos campos do Service Portal / Employee Center (widget de formulário) ----------
function decoratePortal(): void {
  if (!checkContext() || !prefsReady) return;
  if (!ctx.table || !ctx.sysId || ctx.surface !== 'portal') return;
  for (const span of document.querySelectorAll<HTMLElement>('span[id^="sp_field_label_"]')) {
    if (decorated.has(span)) continue;
    const field = span.id.slice('sp_field_label_'.length);
    if (!/^[a-z0-9_]+$/.test(field)) continue;
    decorated.add(span);
    span.after(makeIcon(field, undefined, undefined, labelText(span)));
  }
}

// ---------- ícone nas colunas da lista (UI16): investigação em lote ----------
function listTable(): string | undefined {
  const g = document.querySelector('table.list_table[glide_table], [glide_table]')?.getAttribute('glide_table');
  if (g) return g;
  return location.pathname.match(/^\/([a-z0-9_]+)_list\.do$/)?.[1];
}

function decorateList(): void {
  if (!checkContext() || !prefsReady) return;
  const table = listTable();
  if (!table || !/_list\.do$/.test(location.pathname)) return;
  for (const th of document.querySelectorAll<HTMLElement>('th.list_header_cell[name]')) {
    if (decorated.has(th)) continue;
    const field = th.getAttribute('name') ?? '';
    if (!/^[a-z0-9_]+$/.test(field)) continue;
    decorated.add(th);
    const icon = makeIcon(field, strings.p.btIcon as string, () => batch(table, field));
    (th.querySelector('.column_head, a') ?? th).after(icon);
  }
}

function batch(table: string, field: string): void {
  const checked = [...document.querySelectorAll<HTMLInputElement>(`input[id^="check_${table}_"]:checked`)].map((c) => c.id.slice(`check_${table}_`.length)).filter((x) => /^[0-9a-f]{32}$/.test(x));
  const ids = checked.length ? checked : [...document.querySelectorAll<HTMLElement>('tr.list_row[sys_id]')].map((r) => r.getAttribute('sys_id') ?? '').filter((x) => /^[0-9a-f]{32}$/.test(x));
  if (!ids.length) return;
  document.dispatchEvent(new CustomEvent('trail:request-context')); // token atual, como no investigate
  chrome.runtime.sendMessage({ type: 'batch', origin, table, field, sysIds: [...new Set(ids)], token: ctx.token, language: ctx.language, ...(panelMode ? { mode: panelMode } : {}) }).catch(() => { /* noop */ });
}

// ---------- ícone nos campos (Workspace / Next Experience) ----------
// Observado na SOW (Zurich): dentro de now-record-form-section-column-layout, cada campo é um
// componente sn-record-input-connected | now-record-typeahead(-multiple) | now-record-date-picker | ...
// com atributo name=<campo técnico>; o rótulo é um div.now-form-field-label no shadow root do componente.
const WS_FIELD = /^(sn|now)-record-/;

function* deepWalk(root: ParentNode, depth = 0): Generator<Element> {
  if (depth > 60) return;
  for (const el of root.querySelectorAll('*')) {
    yield el;
    if (el.shadowRoot) yield* deepWalk(el.shadowRoot, depth + 1);
  }
}

function decorateWorkspace(): void {
  if (!checkContext() || !prefsReady) return;
  if (!ctx.table || !ctx.sysId || ctx.surface !== 'workspace') return;
  for (const el of deepWalk(document)) {
    if (!WS_FIELD.test(el.tagName.toLowerCase())) continue;
    // Quem decide é o ícone continuar na página, não "este componente já foi visto": o Workspace redesenha o rótulo
    // (e leva o ícone junto) sem trocar o componente, e marcado só como visto ele nunca ganhava o ícone de volta.
    const old = wsIcon.get(el);
    if (old?.isConnected) continue;
    if (old) hosts.delete(old);
    const field = el.getAttribute('name') ?? '';
    if (!/^[a-z0-9_]+$/.test(field) || !el.shadowRoot) continue;
    const label = findWorkspaceLabel(el.shadowRoot, field);
    if (!label) continue;
    // Dois componentes do mesmo campo (o de fora e o de dentro) chegam ao mesmo rótulo: um ícone só.
    let host = label.querySelector<HTMLElement>('.trail-host');
    if (!host) { host = makeIcon(field, undefined, undefined, labelText(label)); label.appendChild(host); }
    wsIcon.set(el, host);
  }
}

/**
 * Rótulo do campo no Workspace. Na SOW de outubro/2026 ficava no shadow root do próprio componente; na PDI de
 * 06/12/2026 fica um nível abaixo, dentro de now-input / now-textarea (e de um now-popover), e sem descer os ícones
 * não entravam em campo nenhum. Não entra em componente de outro campo.
 */
function findWorkspaceLabel(root: ParentNode, field: string, depth = 0): Element | null {
  const direct = root.querySelector('.now-form-field-label, label');
  if (direct) return direct;
  if (depth >= 6) return null;
  for (const el of root.querySelectorAll('*')) {
    if (!el.shadowRoot) continue;
    const other = el.getAttribute('name');
    if (WS_FIELD.test(el.tagName.toLowerCase()) && other && other !== field) continue;
    const found = findWorkspaceLabel(el.shadowRoot, field, depth + 1);
    if (found) return found;
  }
  return null;
}

let wsTimer: number | undefined;
function scheduleWorkspaceScan(): void {
  if (!checkContext()) return;
  if (ctx.surface !== 'workspace') return;
  window.clearTimeout(wsTimer);
  wsTimer = window.setTimeout(decorateWorkspace, 800);
}
// Mudanças dentro de shadow roots não chegam ao MutationObserver do documento:
// varre após cliques (troca de aba "Details"), após navegação e algumas vezes no início.
document.addEventListener('click', scheduleWorkspaceScan, true);
// O Workspace monta os campos conforme a rolagem: sem isto, os de baixo só ganhavam ícone depois de um clique.
// `wheel` atravessa shadow DOM (o `scroll` de dentro dele não chega ao documento).
document.addEventListener('wheel', scheduleWorkspaceScan, { capture: true, passive: true });
for (const ms of [1500, 4000, 8000, 15000]) window.setTimeout(decorateWorkspace, ms);

// Reage a navegação dentro da página (Workspace é SPA) e a formulários que carregam depois.
// Agrupado: formulários vivos (activity stream, relógios, Workspace) mudam o DOM o tempo todo, e varrer rótulos a cada
// mudança pesava no navegador do usuário. Roda no máximo a cada 250 ms.
let moTimer: number | undefined;
const mo = new MutationObserver(() => {
  if (moTimer !== undefined) return;
  moTimer = window.setTimeout(() => {
    moTimer = undefined;
    if (!checkContext()) return;
    checkUrl();
    decorateForm();
    decorateList();
    decoratePortal();
  }, 250);
});
mo.observe(document.documentElement, { childList: true, subtree: true });

// Troca de registro sem recarregar a página (shell do Next Experience, Workspace, portal): a URL muda sem que
// o DOM de cima mude. Confere a URL a cada 0,7 s e no histórico do navegador; ao mudar, o registro é trocado
// (não misturado com o anterior) e a página publica de novo o g_form.
let lastHref = location.href;
function checkUrl(): void {
  if (!checkContext() || location.href === lastHref) return;
  lastHref = location.href;
  const fromUrl = contextFromUrl(location.href);
  // O número lido do formulário era do registro anterior: trocou o sys_id, ele sai (agora é ele que vai no investigate).
  ctx = { ...ctx, table: fromUrl.table, sysId: fromUrl.sysId, display: fromUrl.sysId === ctx.sysId ? ctx.display : undefined, surface: fromUrl.surface ?? ctx.surface };
  pushContext();
  document.dispatchEvent(new CustomEvent('trail:request-context'));
  scheduleWorkspaceScan();
  welcome();
}
const urlTimer = window.setInterval(checkUrl, 700);
addEventListener('popstate', checkUrl);
// A primeira decoração (formulário, lista, portal) roda quando as preferências chegam, lá em cima no loadPrefs.

// Janela "lado a lado" pedida pelo painel: desenhada só no quadro de cima, por cima da página inteira.
function onRuntimeMessage(m: { type?: string; tabId?: number; origin?: string } & Partial<DiffWindowRequest>, _s: chrome.runtime.MessageSender, reply: (response?: unknown) => void): void {
  if (!checkContext()) return;
  if (m?.type === 'trail-dispose' && m.origin === origin) { reply({ ok: true }); dispose(); return; }
  if (m?.type === 'trail-ping' && window === window.top) { reply({ ok: true }); return; }
  // Estado do campo no formulário, pedido pelo painel ("Por que está bloqueado?"). Só o quadro com o formulário responde.
  if (m?.type === 'trail-field-state') {
    const req = m as { field?: string; table?: string; sysId?: string };
    const st = observedField(req.field ?? '');
    if (st && (!req.table || st.table === req.table) && (!req.sysId || !st.sysId || st.sysId === req.sysId)) reply(st);
    return;
  }
  if (m?.type === 'trail-form-states') {
    const req = m as { table?: string; sysId?: string };
    const st = askPage<{ table?: string; sysId?: string; fields?: unknown[] }>('form-states', {});
    if (st && (!req.table || st.table === req.table) && (!req.sysId || !st.sysId || st.sysId === req.sysId)) reply(st);
    return;
  }
  if ((m?.type === 'float-open' || m?.type === 'float-toggle') && window === window.top && typeof m.tabId === 'number') {
    if (m.type === 'float-open') showFloat(m.tabId, theme); else toggleFloat(m.tabId, theme);
    reply({ ok: true });
    return;
  }
  if (m?.type !== 'diff-window' || window !== window.top || !m.key) return;
  openDiffWindow(m as DiffWindowRequest);
  reply({ ok: true });
}
chrome.runtime?.onMessage?.addListener(onRuntimeMessage);
// Ganchos de teste (e2e): só existem quando content.js roda numa página da própria extensão (o harness do e2e o
// carrega com <script> em chrome-extension://). Numa instância (https) o content script nunca os cria; e, mesmo
// que criasse, o mundo isolado não é visível pela página. Assim o e2e testa o mesmo dist que vai para a loja.
if (location.protocol === 'chrome-extension:') {
  (window as unknown as { __trailOpenDiff?: typeof openDiffWindow }).__trailOpenDiff = openDiffWindow;
  (window as unknown as { __trailFloat?: unknown }).__trailFloat = { openFloat, showFloat, toggleFloat };
}
