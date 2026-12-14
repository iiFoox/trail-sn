import type { AccessReport } from '@trail/core';
import { useEffect, useState } from 'preact/hooks';
import { DEMO_ORIGIN } from '../shared/demoOrigin';
import { fmt, t } from '../shared/i18n';
import { applyTheme, comboLabel, getPrefs, loadPrefs, onThemeApplied, resolvedTheme, savePrefs } from '../shared/prefs';
import { Glyph, TrailMark } from '../shared/icons';
import { hasHostPermission, isListed, looksLikeServiceNow } from '../shared/instances';
import { send } from '../shared/messages';

const s = t(getPrefs().lang);
const isDemo = new URLSearchParams(location.search).has('demo');
/** Atalho dos ícones quando o navegador não tem um atribuído: o que a página atende (no Mac, Alt é Option). */
const DEFAULT_ICONS_KEY = comboLabel('Alt+Shift+T');

export function App() {
  const [origin, setOrigin] = useState<string>(isDemo ? DEMO_ORIGIN : '');
  const [tabId, setTabId] = useState<number>();
  const [isSn, setIsSn] = useState(isDemo);
  const [enabled, setEnabled] = useState(isDemo);
  const [access, setAccess] = useState<AccessReport | undefined>(isDemo ? ({ level: 'full', denied: [], states: {}, checkedAt: '' } as unknown as AccessReport) : undefined);
  const [icons, setIcons] = useState(getPrefs().showIcons);
  const [shortcut, setShortcut] = useState(DEFAULT_ICONS_KEY);
  const [err, setErr] = useState<string>();
  const [theme, setTheme] = useState(resolvedTheme(getPrefs().theme));
  useEffect(() => onThemeApplied((t2) => setTheme(resolvedTheme(t2))), []);
  const flipTheme = () => { const next = theme === 'dark' ? 'light' : 'dark'; setTheme(next); applyTheme(next); if (!isDemo) void savePrefs({ theme: next }); };

  useEffect(() => {
    if (isDemo) return;
    void loadPrefs().then((p) => setIcons(p.showIcons));
    void chrome.commands?.getAll().then((c) => { const k = c.find((x) => x.name === 'toggle-icons')?.shortcut; setShortcut(k || DEFAULT_ICONS_KEY); }).catch(() => undefined);
    void (async () => {
      const requestedTabId = Number(new URLSearchParams(location.search).get('tabId'));
      const [tab] = Number.isInteger(requestedTabId) && requestedTabId > 0
        ? [await chrome.tabs.get(requestedTabId).catch(() => undefined)]
        : await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab?.id !== undefined) setTabId(tab.id);
      if (!tab?.url) return;
      try {
        const o = new URL(tab.url).origin;
        setOrigin(o);
        const listed = await isListed(o);
        const sn = looksLikeServiceNow(tab.url) || listed;
        setIsSn(sn);
        const granted = await hasHostPermission(o);
        let on = listed && granted;
        // Permissão já concedida mas instância ainda desligada (o popup fechou durante o pedido): liga agora. Só em
        // endereço do ServiceNow ou que a pessoa já tenha conectado: quem deu ao Trail acesso a "todos os sites" nas
        // configurações do navegador tem a permissão em qualquer página, e abrir o popup num site qualquer o ligava ali.
        if (!on && granted && sn) {
          await send({ type: 'activate', origin: o });
          on = true;
        }
        setEnabled(on);
        if (on) takeAccess(await send<AccessReport>({ type: 'check-access', origin: o, force: false }).catch(() => undefined));
      } catch { /* chrome:// */ }
    })();
  }, []);

  // Chamado direto no clique, sem mensagem ao worker: no Edge o gesto do usuário não sobrevive ao vai e vem.
  // Resposta que não é um relatório (erro do worker) não pode virar "seus papéis não deixam ler": fica dito que não deu.
  const [accessFailed, setAccessFailed] = useState(false);
  const takeAccess = (r: AccessReport | undefined) => { const ok = !!r && typeof (r as { level?: unknown }).level === 'string'; setAccessFailed(!ok); setAccess(ok ? r : undefined); };
  const openSide = () => {
    if (isDemo) return;
    // "Abrir painel" segue onde a pessoa escolheu abrir (na página ou janela); só o lateral precisa do gesto daqui.
    const mode = getPrefs().panelMode;
    if (mode !== 'side') { void send({ type: 'open-panel', mode, ...(tabId !== undefined ? { tabId } : {}) }).then(() => window.close(), () => undefined); return; }
    if (tabId !== undefined) {
      chrome.sidePanel.open({ tabId }).then(() => window.close(), () => void send({ type: 'open-panel', mode: 'side' }));
    } else void send({ type: 'open-panel', mode: 'side' });
  };

  const connect = async () => {
    setErr(undefined);
    // O worker liga a instância sozinho quando a permissão é concedida, mesmo que este popup feche no meio.
    const ok = await chrome.permissions.request({ origins: [`${origin}/*`] });
    if (!ok) { setErr(s.permissionDenied); return; }
    await send({ type: 'activate', origin });
    setEnabled(true);
    if (tabId !== undefined) await chrome.tabs.sendMessage(tabId, { type: 'float-open', tabId }, { frameId: 0 }).catch(() => undefined);
    takeAccess(await send<AccessReport>({ type: 'check-access', origin, force: false }).catch(() => undefined));
  };
  // Desconectar apaga o que o Trail guardou da instância: o primeiro clique só pergunta, dentro do próprio popup.
  const [confirming, setConfirming] = useState(false);
  const disconnect = async () => {
    setConfirming(false);
    await send({ type: 'deactivate', origin });
    await chrome.permissions.remove({ origins: [`${origin}/*`] }).catch(() => undefined);
    setEnabled(false);
    setAccess(undefined);
  };
  const toggleIcons = () => { const next = !icons; setIcons(next); if (!isDemo) void savePrefs({ showIcons: next }); };

  const host = origin ? origin.replace(/^https?:\/\//, '') : '—';
  const denied = (access?.denied ?? []).map((d) => s.p.srcName[d] ?? d).join(', ');
  return (
    <>
      <header class="topbar">
        <div class="brand"><span class="mark"><TrailMark /></span>Trail</div>
        <div class="actions"><button class="icon-btn" title={s.toggleTheme} aria-label={s.toggleTheme} onClick={flipTheme}>{theme === 'dark' ? Glyph.sun : Glyph.moon}</button></div>
      </header>
      <main class="wrap pop">
        <div class="card">
          <div class="inst"><span class="k">{s.instance}</span><span class="mono" title={origin}>{host}</span></div>

          {!isSn && !enabled && <p class="muted small">{s.notServiceNow}</p>}

          {isSn && !enabled && (
            <>
              <p class="lead">{s.connectHint}</p>
              <button class="btn primary big full" onClick={connect} disabled={!origin.startsWith('https://')}>{Glyph.plug} {s.activate}</button>
              {err && <div class="notice bad small">{err}</div>}
            </>
          )}

          {enabled && (
            <>
              <div class={`status ${access?.level ?? 'wait'}`}>
                <span class="sdot" />
                <div>
                  <b>{s.connected}</b>
                  <div class="small">{!access ? (accessFailed ? s.accessUnknown : s.checking) : access.level === 'full' ? s.accessFullHint : access.level === 'partial' ? (access.denied.length ? fmt(s.accessPartialHint, { what: denied }) : s.accessSlowTitle) : s.accessNoneHint}</div>
                </div>
              </div>
              <button class="sw" role="switch" aria-checked={icons} onClick={toggleIcons}>
                <span class="grow">{s.showIcons}<small>{s.shortcut} <kbd>{shortcut}</kbd></small></span>
                <span class="knob" />
              </button>
            </>
          )}
        </div>

        <div class="row" style="margin-top:10px">
          <button class="btn primary grow" onClick={openSide}>{Glyph.search} {s.openPanel}</button>
          <button class="btn" title={s.detach} aria-label={s.detach} onClick={() => send({ type: 'open-panel', mode: 'window' })}>{Glyph.detach}</button>
          <button class="btn" title={s.options} aria-label={s.options} onClick={() => chrome.runtime.openOptionsPage()}>{Glyph.gear}</button>
        </div>
        {enabled && !confirming && <button class="link quiet" onClick={() => setConfirming(true)}>{s.disconnect}</button>}
        {enabled && confirming && (
          <div class="notice bad small confirm" role="alertdialog" aria-labelledby="dc-ask" aria-describedby="dc-what">
            <b id="dc-ask">{s.disconnectAsk}</b>
            <div id="dc-what" class="what">{s.disconnectWhat}</div>
            <div class="row">
              <button class="btn sm" onClick={() => void disconnect()}>{s.disconnectYes}</button>
              <button class="btn sm primary" ref={(el) => el?.focus()} onClick={() => setConfirming(false)}>{s.disconnectNo}</button>
            </div>
          </div>
        )}
      </main>
    </>
  );
}
