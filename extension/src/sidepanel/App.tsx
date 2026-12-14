import type { AccessReport } from '@trail/core';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { demoBatch, demoRecord, demoState, describeLink } from '../shared/demo';
import { fmt, t } from '../shared/i18n';
import { applyTheme, comboFromEvent, getPrefs, normalize, onThemeApplied, PREFS_KEY, resolvedTheme, savePrefs, type Prefs } from '../shared/prefs';
import { EmptyIllustration, Glyph, TrailMark } from '../shared/icons';
import { Loading } from './Loading';
import { Settings } from './Settings';
import { Result } from './Result';
import { Batch } from './Batch';
import { setTrackedTab } from '../shared/tabRef';
import { send, storageKey, type TabState } from '../shared/messages';
import { hasHostPermission, isEnabled, isListed, looksLikeServiceNow } from '../shared/instances';
import { ErrorMsg } from './ErrorMsg';
import { setDisplayTimeZone } from '../shared/tz';
import { sourceLabel } from '../shared/engineText';

const lang = getPrefs().lang;
const s = t(lang);
const params = new URLSearchParams(location.search);
const isDemo = params.has('demo');
/** Aberto como janela separada (chrome.windows), não como painel lateral. */
const isWindow = params.has('window');
/** Painel flutuante: num iframe dentro da página do ServiceNow, preso à aba que o abriu. */
const isFloat = params.has('float');
/** Painel flutuante destacado numa janela que fica por cima de tudo (Picture-in-Picture de documento). */
const isPip = params.has('pip');
const floatTab = Number(params.get('tab'));
/** Onde este painel está: pedidos feitos daqui não abrem outro painel em outro lugar. */
const here = isFloat ? 'float' as const : isWindow ? 'window' as const : 'side' as const;
const toPage = (type: string, extra: Record<string, unknown> = {}) => { try { parent.postMessage({ type, ...extra }, '*'); } catch { /* fora do iframe */ } };

/** A aba que o painel acompanha. Na janela separada, a aba ativa da última janela normal focada. */
async function currentTab(): Promise<chrome.tabs.Tab | undefined> {
  if (isFloat) return chrome.tabs.get(floatTab).catch(() => undefined);
  if (isWindow) {
    try {
      const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'], populate: true });
      return w.tabs?.find((x) => x.active);
    } catch { return undefined; }
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

function ThemeToggle() {
  const [theme, setTheme] = useState(resolvedTheme(getPrefs().theme));
  // Tema trocado nas Configurações (ou em outra página da extensão): o ícone daqui acompanha.
  useEffect(() => onThemeApplied((t2) => setTheme(resolvedTheme(t2))), []);
  const flip = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next); applyTheme(next);
    if (!isDemo) void savePrefs({ theme: next });
  };
  return <button class="icon-btn" title={s.toggleTheme} aria-label={s.toggleTheme} onClick={flip}>{theme === 'dark' ? Glyph.sun : Glyph.moon}</button>;
}

export function App() {
  const [tabId, setTabId] = useState<number>();
  const [state, setState] = useState<TabState | undefined>(isDemo && !params.has('empty') ? (params.has('batch') ? (params.get('batch') === 'rec' ? demoRecord(params.has('wait')) : demoBatch()) : demoState(params.get('field') ?? 'state')) : undefined);
  const [fallbackOrigin, setFallbackOrigin] = useState<string>();
  const [settings, setSettings] = useState(false);
  // Modo avançado (Configurações ou página de opções): a aba "Avançado" aparece na hora, sem recarregar.
  const [advanced, setAdvanced] = useState(isDemo ? params.has('advanced') : getPrefs().advanced);
  useEffect(() => {
    if (isDemo || !chrome.storage?.onChanged) return;
    const on = (ch: Record<string, chrome.storage.StorageChange>, area: string) => { if (area === 'sync' && ch[PREFS_KEY]) setAdvanced(normalize(ch[PREFS_KEY].newValue as Partial<Prefs> | undefined).advanced); };
    chrome.storage.onChanged.addListener(on);
    return () => chrome.storage.onChanged.removeListener(on);
  }, []);
  const [toast, setToast] = useState<string>();
  const toastTimer = useRef<number>();
  // Todo aviso é um toast: some sozinho, some ao clicar e some quando a análise troca.
  const showToast = (msg?: string) => {
    window.clearTimeout(toastTimer.current);
    setToast(msg);
    if (msg) toastTimer.current = window.setTimeout(() => setToast(undefined), 3200);
  };

  // Esc com o foco num campo de texto é do campo: limpa a busca (ou só tira o foco) e não fecha o painel flutuante nem
  // a folha que estiver por baixo. Fica na fase de captura para valer antes dos outros ouvintes de Esc.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== 'Escape' || !el || !(/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return;
      const inp = el as HTMLInputElement;
      if (el.tagName === 'INPUT' && ['checkbox', 'radio', 'button', 'submit'].includes(inp.type)) return;
      e.preventDefault(); e.stopPropagation();
      // Campo de busca com texto: o primeiro Esc limpa (e avisa o componente); vazio, ou outro campo, só sai do campo.
      if (el.tagName === 'INPUT' && inp.type === 'search' && inp.value) { inp.value = ''; inp.dispatchEvent(new Event('input', { bubbles: true })); }
      else el.blur();
    };
    addEventListener('keydown', on, true);
    return () => removeEventListener('keydown', on, true);
  }, []);

  // Leitor de tela: anuncia só o começo ("Investigando…") e o fim da análise; os passos que giram na animação não são lidos.
  const busy = state?.status === 'running' || state?.batch?.status === 'running';
  const wasBusy = useRef(false);
  const [live, setLive] = useState('');
  useEffect(() => {
    if (busy) setLive(s.running);
    else if (wasBusy.current) setLive(state?.status === 'error' ? s.errorTitle : s.doneAnnounce);
    wasBusy.current = busy;
  }, [busy, state?.status]);

  // Investigar outro campo do mesmo registro (a partir da linha do tempo) ou registro inteiro no demo.
  const demoTimer = useRef<number>();
  const runDemoField = (f: string) => {
    window.clearTimeout(demoTimer.current);
    showToast(); scrollTo(0, 0);
    setState({ ...demoState(f), status: 'running' });
    demoTimer.current = window.setTimeout(() => setState(demoState(f)), 650);
  };
  const runDemoRecord = () => {
    window.clearTimeout(demoTimer.current);
    showToast(); scrollTo(0, 0);
    setState(demoRecord(true));
    demoTimer.current = window.setTimeout(() => setState(demoRecord(false)), 750);
  };
  const investigateField = (f: string) => {
    if (isDemo) { runDemoField(f); return; }
    const tgt = state?.result?.target;
    if (!origin || !tgt) return;
    void send({ type: 'investigate', origin, mode: here, tabId: tracked.current, target: { table: tgt.table, sysId: tgt.sysId, field: f } });
  };

  // Demonstração: a página que hospeda o painel troca o campo; links não saem do site.
  useEffect(() => {
    if (!isDemo) return;
    const onMsg = (e: MessageEvent) => {
      const d = e.data as { type?: string; field?: string; batch?: string } | null;
      if (d?.type === 'trail-demo') {
        if (d.batch === 'rec' || d.field === '*') runDemoRecord();
        else if (d.field) runDemoField(d.field);
      }
    };
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a');
      if (!a) return;
      e.preventDefault();
      showToast(fmt(s.demoLink, { what: describeLink(a.getAttribute('href') ?? '') }));
    };
    addEventListener('message', onMsg);
    document.addEventListener('click', onClick, true);
    return () => { removeEventListener('message', onMsg); document.removeEventListener('click', onClick, true); };
  }, []);

  // Acompanha a aba: troca de análise só quando a outra aba já tem uma (ou começa uma agora).
  // Abrir um link do painel, a janela lado a lado ou uma aba qualquer não apaga o que está na tela.
  const tracked = useRef<number>();
  const shown = useRef<TabState>();
  shown.current = state;
  const active = useRef<number>();
  useEffect(() => {
    if (isDemo) return;
    let myWindow: number | undefined;
    const follow = (id: number, st: TabState | undefined, url?: string) => {
      tracked.current = id; setTabId(id); setTrackedTab(id); setState(st);
      // Só instância (endereço da ServiceNow ou conectada nas opções) vira origem do painel: numa aba qualquer, o topo
      // mostrava o site e "Investigar" ficava habilitado, terminando em "sem conexão".
      try {
        const o = url ? new URL(url).origin : undefined;
        if (o && looksLikeServiceNow(url)) setFallbackOrigin(o);
        else if (o) void isEnabled(o).then((on) => setFallbackOrigin(on ? o : undefined)).catch(() => undefined);
        else setFallbackOrigin(undefined);
      } catch { /* chrome:// */ }
    };
    void (async () => {
      if (!isWindow) myWindow = (await chrome.windows.getCurrent().catch(() => undefined))?.id;
      const tab = await currentTab();
      if (!tab?.id) return;
      active.current = tab.id;
      const key = storageKey.tab(tab.id);
      follow(tab.id, (await chrome.storage.session.get(key))[key] as TabState | undefined, tab.url);
      void refreshConnected(tab.url);
    })();
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'session') return;
      for (const [k, ch] of Object.entries(changes)) {
        const m = k.match(/^tab:(\d+)$/);
        if (!m) continue;
        const id = Number(m[1]);
        const st = ch.newValue as TabState | undefined;
        if (id === tracked.current) setState(st);
        else if (id === active.current && (st?.status === 'running' || st?.batch?.status === 'running')) { tracked.current = id; setTabId(id); setTrackedTab(id); setState(st); }
      }
    };
    chrome.storage.onChanged.addListener(onChange);
    if (isFloat) {
      toPage('trail-float-ready');
      // Esc fecha o painel flutuante, a não ser que algo dentro dele (diferença em tela cheia, lista aberta) já tenha usado a tecla.
      const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setTimeout(() => { if (!e.defaultPrevented) toPage('trail-float-close'); }); };
      addEventListener('keydown', esc);
      // O atalho do painel apertado com o foco aqui dentro não chegava à página (só ela escutava): avisa a página.
      const key = (e: KeyboardEvent) => { const k = getPrefs().panelKey; if (k && !e.repeat && comboFromEvent(e) === k) { e.preventDefault(); toPage('trail-float-key'); } };
      addEventListener('keydown', key);
      return () => { chrome.storage.onChanged.removeListener(onChange); removeEventListener('keydown', esc); removeEventListener('keydown', key); };
    }
    const consider = async (tab: chrome.tabs.Tab | undefined) => {
      if (!tab?.id) return;
      active.current = tab.id;
      void refreshConnected(tab.url);
      const key = storageKey.tab(tab.id);
      const st = (await chrome.storage.session.get(key))[key] as TabState | undefined;
      if (st?.result || st?.batch || st?.status === 'running') follow(tab.id, st, tab.url);
      else if (!tracked.current || !shown.current?.result) follow(tab.id, st, tab.url);
    };
    const onActivated = (info: chrome.tabs.TabActiveInfo) => {
      if (!isWindow && myWindow !== undefined && info.windowId !== myWindow) return; // outra janela (ex.: lado a lado)
      void chrome.tabs.get(info.tabId).then(consider).catch(() => undefined);
    };
    chrome.tabs.onActivated.addListener(onActivated);
    // Na janela separada, trocar de janela do navegador também pode trocar a aba acompanhada.
    const onFocus = (id: number) => { if (isWindow && id !== chrome.windows.WINDOW_ID_NONE) void currentTab().then(consider); };
    chrome.windows?.onFocusChanged.addListener(onFocus);
    const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => { if (id === active.current && info.status === 'complete') void refreshConnected(tab.url); };
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => {
      chrome.storage.onChanged.removeListener(onChange); chrome.tabs.onActivated.removeListener(onActivated);
      chrome.windows?.onFocusChanged.removeListener(onFocus); chrome.tabs.onUpdated.removeListener(onUpdated);
    };
  }, []);

  // Instância da aba ativa ainda não conectada: o painel oferece conectar, em vez de ficar vazio.
  const [needsConnect, setNeedsConnect] = useState<string>();
  // Na lista de instâncias (sincronizada), mas sem a permissão de host neste navegador: o painel oferece reconectar.
  const [reconnect, setReconnect] = useState(false);
  const lastUrl = useRef<string>();
  async function refreshConnected(url?: string) {
    lastUrl.current = url;
    try {
      const u = url ? new URL(url) : undefined;
      if (!u || u.protocol !== 'https:') { setNeedsConnect(undefined); setReconnect(false); return; }
      const o = u.origin;
      // Domínio próprio não tem cara de ServiceNow: vale por estar na lista, mesmo sem a permissão.
      const listed = await isListed(o).catch(() => false);
      if (lastUrl.current !== url) return; // a aba mudou enquanto conferia
      if (!looksLikeServiceNow(url) && !listed) { setNeedsConnect(undefined); setReconnect(false); return; }
      const on = listed && (await hasHostPermission(o));
      if (lastUrl.current !== url) return;
      setNeedsConnect(on ? undefined : o); setReconnect(!on && listed);
    } catch { setNeedsConnect(undefined); setReconnect(false); }
  }
  // Permissão concedida ou retirada (nas configurações do navegador, no popup, nas opções): o painel confere de novo.
  useEffect(() => {
    if (isDemo || !chrome.permissions?.onAdded) return;
    const on = () => { void refreshConnected(lastUrl.current); };
    // Os tipos instalados não declaram removeListener nestes dois eventos (existe no navegador).
    const added = chrome.permissions.onAdded as unknown as chrome.events.Event<() => void>;
    const removed = chrome.permissions.onRemoved as unknown as chrome.events.Event<() => void>;
    added.addListener(on); removed.addListener(on);
    return () => { added.removeListener(on); removed.removeListener(on); };
  }, []);
  // Permissão negada pelo navegador: o aviso fica na tela até a pessoa fechar ou tentar de novo (antes sumia em 3 s).
  const [permDenied, setPermDenied] = useState(false);
  useEffect(() => setPermDenied(false), [needsConnect]);
  const connect = async () => {
    if (!needsConnect) return;
    setPermDenied(false);
    const ok = await chrome.permissions.request({ origins: [`${needsConnect}/*`] }).catch(() => false);
    if (!ok) { setPermDenied(true); return; }
    await send({ type: 'activate', origin: needsConnect });
    setNeedsConnect(undefined);
    showToast(s.connected);
  };

  const origin = state?.ctx?.origin ?? fallbackOrigin;
  // Horas no fuso do usuário no ServiceNow (o do formulário), não no do navegador.
  setDisplayTimeZone(state?.ctx?.timeZone);
  const level = state?.access?.level;

  return (
    <>
      <header class={`topbar ${isFloat && !isPip ? 'drag' : ''}`} title={isFloat && !isPip ? s.floatDragHint : undefined}
        onPointerDown={isFloat && !isPip ? (e) => {
          if (e.button !== 0 || (e.target as HTMLElement).closest('button,a')) return;
          e.preventDefault();
          const el = e.currentTarget as HTMLElement;
          el.setPointerCapture(e.pointerId);
          toPage('trail-float-drag', { sx: e.screenX, sy: e.screenY });
          const move = (ev: PointerEvent) => toPage('trail-float-move', { sx: ev.screenX, sy: ev.screenY, cx: ev.clientX });
          const end = (ev: PointerEvent) => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', end); el.removeEventListener('pointercancel', end); toPage('trail-float-drop', { cx: ev.clientX }); };
          el.addEventListener('pointermove', move); el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
        } : undefined}
        onDblClick={isFloat && !isPip ? (e) => { if (!(e.target as HTMLElement).closest('button,a')) toPage('trail-float-dock'); } : undefined}>
        {/* No painel do navegador, ele já mostra "Trail" em cima; no flutuante, este é o único cabeçalho e leva a marca. */}
        {isFloat && <span class="fmark" aria-hidden="true"><TrailMark /></span>}
        {isFloat && <b class="fname">Trail</b>}
        {origin && <span class="host" title={origin}>{origin.replace(/^https?:\/\//, '')}</span>}
        {level && <span class={`dot ${level === 'full' ? '' : level}`} role="img" title={s.accessLevel[level] ?? level} aria-label={s.accessLevel[level] ?? level} />}
        <div class="actions">
          {isDemo && <span class="demo-badge">{s.demoBadge}</span>}
          {/* Ordem pedida: configurações, painel lateral, tema, fechar. */}
          <button class={`icon-btn ${settings ? 'on' : ''}`} title={s.settings} aria-label={s.settings} aria-expanded={settings} onClick={() => setSettings(!settings)}>{Glyph.gear}</button>
          {isFloat && !isDemo && (
            <button class="icon-btn" title={s.floatToSide} aria-label={s.floatToSide} onClick={() => {
              // sidePanel.open precisa do gesto: chamado direto no clique, antes de qualquer await.
              void chrome.sidePanel.open({ tabId: floatTab })
                .then(() => toPage('trail-float-close'))
                .catch(() => send({ type: 'open-panel', mode: 'side' }).then(() => toPage('trail-float-close')));
            }}>{Glyph.toSide}</button>
          )}
          <ThemeToggle />
          {isFloat && <button class="icon-btn" title={isPip ? s.floatUnpin : s.floatHide} aria-label={isPip ? s.floatUnpin : s.floatHide} onClick={() => toPage(isPip ? 'trail-float-pin' : 'trail-float-min')}>{Glyph.close}</button>}
          {!isWindow && !isFloat && (
            <button class="icon-btn" title={s.toFloat} aria-label={s.toFloat} onClick={() => {
              if (isDemo) { showToast(s.panelModeHint); return; }
              // Do painel lateral do Edge volta para o painel flutuante na página (sem o Trail na aba, o worker abre a janela).
              void send({ type: 'open-panel', mode: 'float' }).then(() => window.close());
            }}>{Glyph.detach}</button>
          )}
        </div>
      </header>
      {settings && <Settings demo={isDemo} canPin={isFloat && !isPip && !isDemo} onPin={() => { setSettings(false); toPage('trail-float-pin'); }} onClose={() => setSettings(false)} advanced={advanced} onChange={(p) => { if (p.advanced !== undefined) setAdvanced(p.advanced); }} />}
      <main class="wrap">
        {needsConnect && !state?.result && (
          <div class="card connect">
            <div class="title">{reconnect ? s.reconnectTitle : s.connectTitle}</div>
            <p class="muted small">{reconnect ? s.instNoPermission : s.connectHint}</p>
            {permDenied && (
              <div class="notice bad small keep" role="alert">
                <span class="grow">{s.permissionDenied}</span>
                <button class="drawer-x inline" aria-label={s.p.close} title={s.p.close} onClick={() => setPermDenied(false)}>✕</button>
              </div>
            )}
            <button class="btn primary big full" onClick={connect}>{Glyph.plug} {permDenied ? s.p.ux.retry : reconnect ? s.instReconnect : s.activate}</button>
          </div>
        )}
        {state?.access && !state.result && <AccessNotice report={state.access} />}
        {state?.status === 'running' && <Loading steps={s.p.loadSteps as string[]} startedAt={state.startedAt} {...(isDemo ? {} : { onCancel: () => void send({ type: 'cancel-run', tabId }) })} />}
        {state?.status === 'error' && <div class="notice bad"><div class="title">{s.errorTitle}</div><ErrorMsg msg={state.error ?? ''} />
          {/* O texto do erro manda "tentar de novo": o pedido que falhou fica em `pending` e é refeito aqui. */}
          {!isDemo && origin && state.pending && <div class="row" style="margin-top:8px"><button class="btn sm" onClick={() => void send({ type: 'investigate', origin, mode: here, tabId, target: state.pending!.target, ...(state.pending!.label ? { label: state.pending!.label } : {}), ...(state.pending!.display ? { display: state.pending!.display } : {}) })}>{Glyph.refresh} {s.p.ux.retry}</button></div>}
        </div>}
        {/* Resultado (ou erro) aberto de dentro de uma lista: um clique volta para ela, sem analisar de novo. */}
        {!isDemo && state?.batch && state.batch.status === 'done' && (state.result || state.status === 'error') && state.status !== 'running' && <button class="link" style="margin:0 0 8px" onClick={() => void send({ type: 'back-to-batch', tabId })}>← {s.backToBatch}</button>}
        {state?.batch && !state.result && origin && state.status !== 'running' && state.status !== 'error' && <Batch b={state.batch} origin={origin} advanced={advanced} {...(isDemo ? {} : { onCancel: () => void send({ type: 'cancel-run', tabId }) })} onOpen={(id, f) => { if (isDemo) { investigateField(f ?? state.batch!.field); return; } void send({ type: 'investigate', origin, mode: here, tabId, target: { table: state.batch!.table, sysId: id, field: f ?? state.batch!.field } }); }} />}
        {state?.result && origin && state.status !== 'running' && <Result r={state.result} origin={origin} access={state.access} advanced={advanced} {...(state.ctx?.userName ? { me: state.ctx.userName } : {})} toast={(m) => showToast(m)} onField={investigateField} />}
        {!needsConnect && !state?.result && !state?.batch && state?.status !== 'running' && (
          <div class="empty">
            <EmptyIllustration />
            <div class="title">{s.emptyTitle}</div>
            {state?.ctx?.sysId
              ? <div>{fmt(s.p.ux.emptyOnRecord, { rec: state.ctx.display ?? state.ctx.table ?? '' })}</div>
              : <div>{s.noContext}</div>}
            {/* Quem acabou de instalar e ainda não tem instância aberta: o painel mostra um exemplo e o caminho para
                conectar uma instância com endereço próprio. Antes o modo de demonstração só existia por URL. */}
            {!isDemo && !origin && (
              <div class="row" style="justify-content:center;gap:8px;margin-top:12px">
                <button class="btn sm" onClick={() => void chrome.tabs.create({ url: chrome.runtime.getURL('src/sidepanel/index.html?demo=1&window=1') })}>{Glyph.search} {s.emptyDemo}</button>
                <button class="btn sm ghost" onClick={() => chrome.runtime.openOptionsPage()}>{Glyph.gear} {s.emptyOptions}</button>
              </div>
            )}
          </div>
        )}
      </main>
      <ManualDrawer origin={origin} table={state?.ctx?.table ?? state?.result?.target.table ?? state?.batch?.table} sysId={state?.ctx?.sysId ?? state?.result?.target.sysId ?? state?.batch?.sysId} display={state?.ctx?.display ?? (state?.ctx?.sysId && state.ctx.sysId !== state?.result?.target.sysId ? undefined : state?.result?.target.display) ?? state?.batch?.display}
        // No erro não há resultado: o campo é o do pedido que falhou (antes a gaveta voltava para "state").
        field={state?.result?.target.field ?? (state?.status === 'error' ? state.pending?.target.field : undefined)} tabId={tabId} open={!state?.result && !state?.batch}
        onDemo={(f, whole) => (whole ? runDemoRecord() : runDemoField(f))} />
      <div class="sr-only" role="status" aria-live="polite">{live}</div>
      {toast && <div class="toast" role="status" onClick={() => showToast()}>{toast}</div>}
    </>
  );
}

/** Enquanto investiga: o rastro se desenha e uma lupa percorre o caminho, com o passo atual da perícia. */
/**
 * O que os papéis de quem está logado deixam o Trail ver, em palavras e não em nomes de tabela.
 * O Trail usa a sessão da pessoa: o que ela lê entra como prova; o resto fica de fora e é dito aqui.
 */
const CAPS: { key: string; sources: string[] }[] = [
  { key: 'who', sources: ['sys_audit'] },
  { key: 'rules', sources: ['sys_script', 'sys_script_include'] },
  { key: 'flows', sources: ['sys_flow_context', 'wf_context'] },
  { key: 'jobs', sources: ['sysauto_script'] },
  { key: 'events', sources: ['sysevent', 'sysevent_script_action'] },
  { key: 'actions', sources: ['sys_ui_action'] },
  { key: 'tx', sources: ['syslog_transaction'] },
];
function AccessNotice({ report }: { report: AccessReport }) {
  // Sessão expirada (401): pede novo login, em vez de listar as fontes como lentas ou negadas.
  if (report.sessionExpired) {
    return (
      <div class="notice bad">
        <div class="title">{s.sessionExpiredTitle}</div>
        <div class="small">{s.errSession}</div>
      </div>
    );
  }
  if (report.level === 'full') return null;
  // Só demorou a responder (não é 401/403): aviso leve, sem lista.
  if (!report.denied.length && report.slow?.length) {
    return (
      <div class="notice">
        <div class="title">{s.accessSlowTitle}</div>
        <div class="small">{fmt(s.accessSlow, { sources: report.slow.map((x) => sourceLabel(x, lang)).join(', ') })}</div>
      </div>
    );
  }
  const denied = new Set<string>(report.denied);
  const caps = CAPS.map((c) => ({ ...c, ok: !c.sources.some((x) => denied.has(x)) }));
  const capText = s.cap as Record<string, string>;
  return (
    <div class="notice caps">
      <div class="title">{s.capTitle}</div>
      <ul class="caplist">
        {caps.map((c) => (
          <li class={c.ok ? 'ok' : c.key === 'who' ? 'part' : 'no'}>
            <span class="mk" aria-hidden="true">{c.ok ? '✓' : c.key === 'who' ? '◐' : '–'}</span>
            <span>{capText[c.key]}{!c.ok && <small>{c.key === 'who' ? s.capWhoHistory : s.capNo}</small>}</span>
          </li>
        ))}
      </ul>
      <div class="small muted">{s.capHint}</div>
      <details class="captech"><summary>{s.capTech}</summary><code>{report.denied.join(', ')}</code></details>
    </div>
  );
}

function ManualDrawer({ origin, table, sysId, display, field, tabId, open, onDemo }: { origin?: string; table?: string; sysId?: string; display?: string; field?: string; tabId?: number; open: boolean; onDemo: (field: string, whole: boolean) => void }) {
  const [tbl, setTbl] = useState(table ?? 'incident');
  // O registro aberto na página já vem preenchido pelo número lido do formulário (INC0010001); sem número, o sys_id.
  const [rec, setRec] = useState(display ?? sysId ?? '');
  const [fld, setFld] = useState(field ?? 'state');
  const [whole, setWhole] = useState(false);
  useEffect(() => { if (table) setTbl(table); if (display || sysId) setRec(display ?? sysId ?? ''); if (field) setFld(field); }, [table, sysId, display, field]);
  // Aberto/fechado sob controle: a pessoa fecha pelo X (ou pelo título) e reabre pelo título.
  const [isOpen, setOpen] = useState(open);
  useEffect(() => setOpen(open), [open]);
  const [bad, setBad] = useState(false);
  const go = async () => {
    if (isDemo) { setOpen(false); onDemo(fld, whole); return; }
    if (!origin || tabId === undefined) return;
    // Nome técnico: "Incident" e "Short description" viram incident e short_description. O que ainda assim não for um
    // nome válido fica na gaveta, com a explicação; antes o pedido era recusado e a gaveta fechava sem dizer nada.
    const name = (v: string) => v.trim().toLowerCase().replace(/\s+/g, '_');
    const t2 = name(tbl), f2 = name(fld);
    // sys_id colado em maiúsculas também vale.
    const r0 = rec.trim().replace(/\s+/g, ''), r2 = /^[0-9a-fA-F]{32}$/.test(r0) ? r0.toLowerCase() : r0;
    const okName = (v: string) => /^[a-z0-9_]{1,80}$/.test(v);
    const okField = f2.split('.').every(okName) && f2.split('.').length <= 5;
    if (!okName(t2) || (!whole && !okField) || !(/^[0-9a-f]{32}$/.test(r2) || /^[A-Za-z0-9_.-]{1,40}$/.test(r2))) { setBad(true); return; }
    setBad(false); setTbl(t2); setFld(f2); setRec(r2);
    setOpen(false);
    const res = whole
      ? await send<{ error?: string } | undefined>({ type: 'record', origin, mode: here, tabId, table: t2, record: r2 })
      : await send<{ error?: string } | undefined>({ type: 'investigate', origin, mode: here, tabId, target: /^[0-9a-f]{32}$/.test(r2) ? { table: t2, sysId: r2, field: f2 } : { table: t2, number: r2, field: f2 } });
    if (res && typeof res === 'object' && res.error) { setBad(true); setOpen(true); }
  };
  // A gaveta é fixa no rodapé: o conteúdo reserva a altura real dela (aberta ou fechada), senão o fim de uma lista
  // longa ficava escondido atrás da gaveta aberta.
  const box = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const root = document.documentElement;
    const set = () => root.style.setProperty('--drawer-h', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty('--drawer-h'); };
  }, []);
  const canGo = isDemo || (!!origin && !!tbl && !!rec && (whole || !!fld));
  const onEnter = (e: KeyboardEvent) => { if (e.key === 'Enter' && canGo) { e.preventDefault(); void go(); } };
  return (
    <details class="drawer" ref={box} open={isOpen} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{Glyph.search} {s.manualTitle}
        {isOpen && <button class="drawer-x" aria-label={s.p.close} title={s.p.close} onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(false); }}>✕</button>}
      </summary>
      <div class="body">
        <div class="seg2 manual-mode" role="group">
          <button aria-pressed={!whole} onClick={() => setWhole(false)}>{s.p.manualField}</button>
          <button aria-pressed={whole} onClick={() => setWhole(true)}>{s.p.manualRecord}</button>
        </div>
        <div class={whole ? '' : 'grid2'}>
          <div class="field"><label for="mn-table">{s.table}</label><input id="mn-table" value={tbl} onKeyDown={onEnter} onInput={(e) => setTbl((e.target as HTMLInputElement).value)} /></div>
          {!whole && <div class="field"><label for="mn-field">{s.field}</label><input id="mn-field" value={fld} onKeyDown={onEnter} onInput={(e) => setFld((e.target as HTMLInputElement).value)} /></div>}
        </div>
        {whole && <div class="muted small">{s.p.manualRecordHint}</div>}
        <div class="field"><label for="mn-record">{s.record}</label><input id="mn-record" aria-describedby="mn-hint" value={rec} placeholder="INC0010001" onKeyDown={onEnter} onInput={(e) => setRec((e.target as HTMLInputElement).value)} /></div>
        {/* Dica fixa: o formato esperado aparece antes de a pessoa errar. */}
        <div class="muted small" id="mn-hint">{whole ? s.manualHintRecord : s.manualHint}</div>
        {bad && <div class="notice bad small" role="alert">{s.manualBad}</div>}
        <div class="row">
          <button class="btn primary" onClick={go} disabled={!canGo}>{Glyph.search} {s.investigate}</button>
          {!origin && <span class="muted small">{s.notServiceNow}</span>}
        </div>
      </div>
    </details>
  );
}
