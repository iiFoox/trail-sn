/**
 * Configurações dentro do próprio painel (engrenagem do cabeçalho): o que a pessoa mais muda sem sair dele.
 * Grava nas mesmas preferências da página de opções; o content script e as outras páginas acompanham pelo storage.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../shared/i18n';
import { Glyph } from '../shared/icons';
import { applyMotion, applyTheme, captureCombo, comboLabel, DEFAULT_PANEL_KEY, getPrefs, onThemeApplied, savePrefs, type Prefs } from '../shared/prefs';

import { useFocusTrap } from './focusTrap';

const s = t(getPrefs().lang);

function Switch({ on, label, hint, onChange }: { on: boolean; label: string; hint?: string; onChange: (v: boolean) => void }) {
  return (
    <label class="st-row">
      <span class="grow"><b>{label}</b>{hint && <small>{hint}</small>}</span>
      <button type="button" role="switch" aria-checked={on} aria-label={label} class={`st-sw ${on ? 'on' : ''}`} onClick={() => onChange(!on)}><i /></button>
    </label>
  );
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div class="st-row col">
      <b>{label}</b>
      <div class="st-seg" role="radiogroup" aria-label={label}>
        {options.map(([v, text]) => <button type="button" role="radio" aria-checked={value === v} class={value === v ? 'on' : ''} onClick={() => onChange(v)}>{text}</button>)}
      </div>
    </div>
  );
}

export function Settings({ demo, canPin, onPin, onClose, onChange, advanced }: { demo: boolean; canPin: boolean; onPin: () => void; onClose: () => void; /** O painel acompanha na hora o que muda aqui (ex.: Modo avançado). */ onChange?: (patch: Partial<Prefs>) => void; /** Estado do Modo avançado no painel (no demo não vem do armazenamento). */ advanced?: boolean }) {
  const [p, setP] = useState<Prefs>(() => ({ ...getPrefs(), ...(advanced !== undefined ? { advanced } : {}) }));
  const [recording, setRecording] = useState(false);
  // Combinação recusada na gravação do atalho: o motivo fica à vista até a próxima tentativa.
  const [keyErr, setKeyErr] = useState<string>();
  const sheet = useRef<HTMLDivElement>(null);
  useFocusTrap(sheet);
  // Tema trocado pelo botão do cabeçalho com esta folha aberta: a escolha marcada aqui acompanha.
  useEffect(() => onThemeApplied((theme) => setP((cur) => (cur.theme === theme ? cur : { ...cur, theme }))), []);
  const set =(patch: Partial<Prefs>) => {
    const next = { ...p, ...patch };
    setP(next);
    if ('theme' in patch) applyTheme(next.theme);
    if ('motion' in patch) applyMotion(next.motion);
    onChange?.(patch);
    if (!demo) void savePrefs(patch).then(() => { if ('lang' in patch) location.reload(); });
  };

  // Gravando o atalho: a próxima combinação que servir vira o atalho; Esc cancela. Combinação do navegador (Ctrl+C,
  // Ctrl+V…), AltGr ou fraca demais é recusada com o motivo, e a gravação continua.
  useEffect(() => {
    if (!recording) return;
    const k = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { setRecording(false); setKeyErr(undefined); return; }
      const got = captureCombo(e);
      if (!got) return;
      if ('refused' in got) { setKeyErr(got.refused === 'reserved' ? s.stKeyReserved : got.refused === 'altgr' ? s.stKeyAltGr : s.stKeyWeak); return; }
      setKeyErr(undefined); set({ panelKey: got.combo }); setRecording(false);
    };
    addEventListener('keydown', k, true);
    return () => removeEventListener('keydown', k, true);
  }, [recording, p]);

  // O foco entra na folha ao abrir e volta para onde estava (a engrenagem) ao fechar.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    document.querySelector<HTMLElement>('.st-sheet .st-head .icon-btn')?.focus();
    return () => { before?.focus?.(); };
  }, []);

  // Esc fecha a folha (e não o painel).
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !recording) { e.preventDefault(); onClose(); } };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [recording]);

  return (
    <div class="st-sheet" ref={sheet} role="dialog" aria-modal="true" aria-label={s.stTitle}>
      <div class="st-head">
        <b>{Glyph.gear} {s.stTitle}</b>
        <button class="icon-btn" title={s.stClose} aria-label={s.stClose} onClick={onClose}>{Glyph.close}</button>
      </div>
      <div class="st-body">
        <Choice label={s.stTheme} value={p.theme} options={[['dark', s.stDark], ['light', s.stLight], ['system', s.stSystem]]} onChange={(theme) => set({ theme })} />
        <Choice label={s.stLang} value={p.lang} options={[['pt', 'Português'], ['en', 'English']]} onChange={(lang) => set({ lang })} />
        <Switch on={p.motion} label={s.stMotion} hint={s.stMotionHint} onChange={(motion) => set({ motion })} />
        <div class="st-row">
          <span class="grow"><b>{s.stKey}</b><small>{s.stKeyHint}</small></span>
          <button type="button" class={`st-key ${recording ? 'rec' : ''}`} aria-describedby={keyErr ? 'st-key-err' : undefined} onClick={() => { setKeyErr(undefined); setRecording(!recording); }}>
            {recording ? s.stKeyPress : p.panelKey ? <kbd>{comboLabel(p.panelKey)}</kbd> : s.stKeyNone}
          </button>
        </div>
        {keyErr && <div class="notice bad small st-key-err" id="st-key-err" role="alert">{keyErr}</div>}
        <div class="st-links">
          {p.panelKey !== DEFAULT_PANEL_KEY && <button type="button" class="btn link sm" onClick={() => set({ panelKey: DEFAULT_PANEL_KEY })}>{s.stKeyReset}</button>}
          {p.panelKey && <button type="button" class="btn link sm" onClick={() => set({ panelKey: '' })}>{s.stKeyOff}</button>}
        </div>
        <Switch on={p.showIcons} label={s.stIcons} hint={s.stIconsHint} onChange={(showIcons) => set({ showIcons })} />
        <Switch on={p.showBubble} label={s.stBubble} hint={s.stBubbleHint} onChange={(showBubble) => set({ showBubble })} />
        <Choice label={s.stMode} value={p.panelMode} options={[['float', s.stModeFloat], ['side', s.stModeSide], ['window', s.stModeWindow]]} onChange={(panelMode) => set({ panelMode })} />
        <Switch on={p.advanced} label={s.stAdvanced} hint={s.stAdvancedHint} onChange={(advanced) => set({ advanced })} />
        {canPin && <button type="button" class="btn sm full" onClick={onPin}>{s.floatPin}</button>}
        <button type="button" class="btn link sm" onClick={() => { if (!demo) void chrome.runtime.openOptionsPage(); }}>{s.stAll}</button>
        {/* As teclas do painel: antes esta dica só existia na página de opções. */}
        <p class="muted small st-keys">{s.keysHint}</p>
      </div>
    </div>
  );
}
