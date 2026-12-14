import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import '../shared/ui.css';
import { bootPage, comboLabel, getPrefs, applyMotion, applyTheme, PREFS_KEY, savePrefs, type Prefs } from '../shared/prefs';
import { t } from '../shared/i18n';
import { Glyph, TrailMark } from '../shared/icons';
import { connectableOrigin, hasHostPermission, listInstances, type InstanceSettings } from '../shared/instances';
import { send, type ProbeResult } from '../shared/messages';
import type { AccessReport } from '@trail/core';
import { dateLocale } from '../sidepanel/format';

bootPage();
const s = t(getPrefs().lang);
const isDemo = new URLSearchParams(location.search).has('demo');

function Seg<K extends keyof Prefs>({ k, value, options, onPick }: { k: K; value: Prefs[K]; options: [Prefs[K], string][]; onPick: (k: K, v: Prefs[K]) => void }) {
  return <div class="seg2" role="group">{options.map(([v, label]) => <button aria-pressed={value === v} onClick={() => onPick(k, v)}>{label}</button>)}</div>;
}

function Options() {
  const [list, setList] = useState<InstanceSettings[]>([]);
  const [prefs, setPrefs] = useState<Prefs>(getPrefs());
  // Preferência trocada no painel ou no popup com esta página aberta: os botões daqui acompanham.
  useEffect(() => {
    const on = (e: StorageEvent) => { if (e.key === PREFS_KEY) setPrefs(getPrefs()); };
    addEventListener('storage', on);
    return () => removeEventListener('storage', on);
  }, []);
  // O atalho dos ícones é o que o navegador tem hoje (a pessoa pode ter trocado); sem atalho atribuído, vale o da página.
  const [iconsKey, setIconsKey] = useState(comboLabel('Alt+Shift+T')); // no Mac, Alt é Option
  useEffect(() => { if (!isDemo) void chrome.commands?.getAll().then((c) => { const k = c.find((x) => x.name === 'toggle-icons')?.shortcut; if (k) setIconsKey(k); }).catch(() => undefined); }, []);
  const [cleared, setCleared] = useState<string>();
  /** Instância com o pedido de desconectar esperando confirmação (o primeiro clique só pergunta, na própria linha). */
  const [confirming, setConfirming] = useState<string>();
  const disconnect = async (origin: string) => {
    setConfirming(undefined);
    await send({ type: 'deactivate', origin }).catch(() => undefined);
    await chrome.permissions.remove({ origins: [`${origin}/*`] }).catch(() => undefined);
    refresh();
  };
  const pick = <K extends keyof Prefs>(k: K, v: Prefs[K]) => {
    const next = { ...prefs, [k]: v };
    setPrefs(next);
    if (k === 'theme') applyTheme(v as Prefs['theme']);
    if (k === 'motion') applyMotion(v as boolean);
    if (isDemo) return;
    void savePrefs({ [k]: v }).then(() => { if (k === 'lang') location.reload(); });
  };
  // Permissão do navegador por instância: a lista vem das preferências sincronizadas, e a permissão pode ter sido
  // retirada em edge://extensions (ou a instância veio de outro dispositivo). Sem conferir, aparecia "Conectada".
  const [granted, setGranted] = useState<Record<string, boolean>>({});
  const refresh = () => void listInstances().then(async (l) => {
    setList(l);
    if (isDemo) return;
    const g: Record<string, boolean> = {};
    for (const i of l) g[i.origin] = await hasHostPermission(i.origin);
    setGranted(g);
  }).catch(() => setList([]));
  useEffect(() => {
    refresh();
    if (isDemo || !chrome.permissions?.onAdded) return;
    // A página de opções vive até ser fechada: os ouvintes ficam com ela.
    chrome.permissions.onAdded.addListener(refresh); chrome.permissions.onRemoved.addListener(refresh);
  }, []);

  return (
    <>
      <header class="topbar"><div class="brand"><span class="mark"><TrailMark /></span>Trail · {s.optionsTitle}</div></header>
      <main class="wrap" style="max-width:720px;margin:0 auto">
        <h2>{s.prefsTitle}</h2>
        <div class="card flat">
          <div class="pref-row"><b>{s.theme}</b><Seg k="theme" value={prefs.theme} onPick={pick} options={[['dark', s.themeDark], ['light', s.themeLight], ['system', s.themeSystem]]} /></div>
          <div class="pref-row"><b>{s.language}</b><Seg k="lang" value={prefs.lang} onPick={pick} options={[['pt', 'Português'], ['en', 'English']]} /></div>
          <div class="pref-row"><b>{s.panelMode}</b><div><Seg k="panelMode" value={prefs.panelMode} onPick={pick} options={[['float', s.panelFloat], ['side', s.panelSide], ['window', s.panelWindow]]} /><div class="muted small" style="margin-top:6px">{s.panelModeHint}</div></div></div>
          <div class="pref-row"><b>{s.showIcons}</b><div><Seg k="showIcons" value={prefs.showIcons} onPick={pick} options={[[true, s.iconsOn], [false, s.iconsOff]]} /><div class="muted small" style="margin-top:6px">{s.shortcut}: <kbd>{iconsKey}</kbd> · {s.shortcutHint}</div><div class="muted small" style="margin-top:4px">{s.keysHint}</div></div></div>
          <div class="pref-row"><b>{s.showBubble}</b><Seg k="showBubble" value={prefs.showBubble} onPick={pick} options={[[true, s.iconsOn], [false, s.iconsOff]]} /></div>
          {/* Animações e o atalho do painel só existiam na folha de Configurações do painel, e "Todas as opções" trazia para cá. */}
          <div class="pref-row"><b>{s.stMotion}</b><div><Seg k="motion" value={prefs.motion} onPick={pick} options={[[true, s.motionOn], [false, s.motionOff]]} /><div class="muted small" style="margin-top:6px">{s.stMotionHint}</div></div></div>
          <div class="pref-row"><b>{s.panelKeyRow}</b><div><kbd>{prefs.panelKey ? comboLabel(prefs.panelKey) : s.stKeyNone}</kbd><div class="muted small" style="margin-top:6px">{s.panelKeyWhere}</div></div></div>
          <div class="pref-row"><b>{s.advancedMode}</b><div><Seg k="advanced" value={prefs.advanced} onPick={pick} options={[[false, s.advancedOff], [true, s.advancedOn]]} /><div class="muted small" style="margin-top:6px">{s.advancedModeHint}</div></div></div>
        </div>
        <h2>{s.instancesTitle}</h2>
        <div class="card flat">
          {list.length === 0 && <p class="muted" style="margin:0">{s.noInstances}</p>}
          <ul class="list">
            {list.map((i) => (
              <li class="wrap">
                <span class="ev-icon">{Glyph.plug}</span>
                <div class="grow"><code>{i.origin}</code>
                  {granted[i.origin] === false
                    ? <div class="small" style="color:var(--warn)">{s.instNoPermission}</div>
                    : <div class="muted small">{s.enabledOn} {new Date(i.enabledAt).toLocaleString(dateLocale(prefs.lang))}</div>}
                </div>
                {/* O pedido de permissão sai direto do clique (gesto do usuário), antes de qualquer await. */}
                {granted[i.origin] === false && <button class="btn sm primary" onClick={() => void chrome.permissions.request({ origins: [`${i.origin}/*`] }).then(async (ok) => { if (ok) await send({ type: 'activate', origin: i.origin }); refresh(); }, () => refresh())}>{Glyph.plug} {s.instReconnect}</button>}
                <button class="btn sm" onClick={() => void send({ type: 'clear-cache', origin: i.origin }).then(() => { setCleared(i.origin); setTimeout(() => setCleared((c) => (c === i.origin ? undefined : c)), 2500); }, () => undefined)}>{Glyph.refresh} <span role="status">{cleared === i.origin ? s.cacheCleared : s.clearCache}</span></button>
                <button class="btn sm" aria-expanded={confirming === i.origin} onClick={() => setConfirming(confirming === i.origin ? undefined : i.origin)}>{s.deactivate}</button>
                {confirming === i.origin && (
                  <div class="notice bad small confirm" role="alertdialog" aria-label={s.disconnectAsk}>
                    <b>{s.disconnectAsk}</b>
                    <div class="what">{s.disconnectWhat}</div>
                    <div class="row">
                      <button class="btn sm" onClick={() => void disconnect(i.origin)}>{s.disconnectYes}</button>
                      <button class="btn sm primary" ref={(el) => el?.focus()} onClick={() => setConfirming(undefined)}>{s.disconnectNo}</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
        <CustomDomain onDone={refresh} />
        {list.length > 0 && <Diagnostics origins={list.map((i) => i.origin)} />}
        <h2>{s.privacyTitle}</h2>
        <div class="card flat"><p class="muted" style="margin:0">{s.privacy}</p></div>
      </main>
    </>
  );
}

/**
 * Instância com domínio próprio (não *.service-now.com): o Trail não adivinha pelo endereço, o usuário conecta aqui.
 * permissions.request sai direto do clique, antes de qualquer await, para valer como gesto do usuário.
 */
function CustomDomain({ onDone }: { onDone: () => void }) {
  const [url, setUrl] = useState('');
  const [msg, setMsg] = useState<string>();
  const connect = () => {
    const origin = connectableOrigin(url);
    if (!origin) { setMsg(s.customInvalid); return; }
    setMsg(undefined);
    void chrome.permissions.request({ origins: [`${origin}/*`] }).then(async (ok) => {
      if (!ok) { setMsg(s.permissionDenied); return; }
      await send({ type: 'activate', origin });
      setUrl('');
      onDone();
    }, () => setMsg(s.permissionDenied));
  };
  return (
    <details class="card flat custom-domain">
      <summary><b>{s.customTitle}</b> <span class="muted small">{s.customHint}</span></summary>
      <form class="row" style="margin-top:8px" onSubmit={(e) => { e.preventDefault(); if (!isDemo) connect(); }}>
        <input class="grow" type="url" inputMode="url" placeholder="https://servicenow.empresa.com.br" value={url} onInput={(e) => setUrl((e.target as HTMLInputElement).value)} aria-label={s.customTitle} />
        <button class="btn sm" type="submit">{Glyph.plug} {s.customConnect}</button>
      </form>
      {msg && <div class="notice bad small" style="margin-top:8px">{msg}</div>}
    </details>
  );
}

/** Diagnóstico técnico, recolhido: probe de autenticação e leitura de cada tabela, com explicação. */
function Diagnostics({ origins }: { origins: string[] }) {
  const [origin, setOrigin] = useState(origins[0]!);
  const [probe, setProbe] = useState<ProbeResult>();
  const [access, setAccess] = useState<AccessReport>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // Só resposta válida entra: um { error } do worker quebrava a página ao desenhar (steps e states não existem nele).
  // O que não deu certo fica dito: antes o botão voltava ao normal e nada aparecia.
  const run = async <T,>(f: () => Promise<T>, set: (v: T) => void) => { setBusy(true); setFailed(false); try { const v = await f(); if (v && typeof v === 'object' && !('error' in v)) set(v); else setFailed(true); } catch { setFailed(true); } finally { setBusy(false); } };
  return (
    <details class="card flat diag">
      <summary><h2 style="margin:0">{s.diagTitle}</h2><span class="muted small">{s.diagHint}</span></summary>
      {origins.length > 1 && <select value={origin} onChange={(e) => setOrigin((e.target as HTMLSelectElement).value)}>{origins.map((o) => <option value={o}>{o}</option>)}</select>}
      <div class="diag-row">
        <div><b>{s.probe}</b><p class="muted small">{s.probeExplain}</p></div>
        <button class="btn sm" disabled={busy} onClick={() => run(() => send<ProbeResult>({ type: 'probe-auth', origin }), setProbe)}>{Glyph.shield} {s.run}</button>
      </div>
      {probe?.steps && <table class="simple">{probe.steps.map((st) => <tr><td style="width:18px">{st.ok ? '✅' : '❌'}</td><td>{s.probeStep[st.step] ?? st.step}</td><td><code>{st.step === 'htmlTokenMissing' ? s.probeMissing : String(st.status)}</code></td></tr>)}</table>}
      {probe && <p class="muted small">{s.probeConclusion[probe.conclusion] ?? probe.conclusion}</p>}
      <div class="diag-row">
        <div><b>{s.checkAccess}</b><p class="muted small">{s.accessExplain}</p></div>
        <button class="btn sm" disabled={busy} onClick={() => run(() => send<AccessReport>({ type: 'check-access', origin, force: true }), setAccess)}>{Glyph.refresh} {s.run}</button>
      </div>
      {failed && <div class="notice bad small" role="alert">{s.diagFail}</div>}
      {access?.states && <div><b>{s.accessLevel[access.level]}</b><div class="access-grid" style="margin-top:8px">{Object.entries(access.states).map(([k, v]) => <><code>{k}</code><span class={`state ${v}`}>{s.state[v] ?? v}</span></>)}</div></div>}
    </details>
  );
}

render(<Options />, document.getElementById('app')!);
