/** Animação de carregamento do Trail: a trilha que se desenha com a lupa. Usada no campo, no registro inteiro e no lote. */
import { useEffect, useState } from 'preact/hooks';
import { fmt, t } from '../shared/i18n';
import { getPrefs } from '../shared/prefs';

const s = t(getPrefs().lang);

/**
 * Os passos giram só para dar vida (não medem o andamento); o que diz a verdade é o tempo decorrido, e quem cansou de
 * esperar pode cancelar. Nada daqui é anunciado pelo leitor de tela: os passos trocam a cada 650 ms e ele falava um por
 * um. Quem anuncia o começo ("Investigando…") e o fim é a região de status do App.
 */
export function Loading({ steps, startedAt, onCancel }: { steps: string[]; startedAt?: string; onCancel?: () => void }) {
  const [i, setI] = useState(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setI((x) => (x + 1) % steps.length), 650); return () => clearInterval(id); }, [steps]);
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const started = startedAt ? Date.parse(startedAt) : NaN;
  const secs = Number.isFinite(started) ? Math.max(0, Math.round((now - started) / 1000)) : undefined;
  return (
    <div class="card loader">
      <div>
        <svg class="trailsvg" viewBox="0 0 320 90" aria-hidden="true">
          <path class="ghost" d="M10 70 C 60 70, 70 20, 120 24 S 190 78, 232 60 S 290 12, 310 18" />
          <path class="draw" d="M10 70 C 60 70, 70 20, 120 24 S 190 78, 232 60 S 290 12, 310 18" />
          {[[10, 70], [120, 24], [232, 60], [310, 18]].map(([x, y], k) => <circle class="stop" cx={x} cy={y} r="5" style={`--k:${k}`} />)}
          <g class="lens"><circle r="9" /><path d="M6.5 6.5 L13 13" /></g>
        </svg>
        <div class="lsteps" aria-hidden="true"><b key={i}>{steps[i]}</b></div>
      </div>
      {(secs !== undefined && secs >= 3 || onCancel) && (
        <div class="row muted small" style="justify-content:center;gap:10px;margin-top:6px">
          {secs !== undefined && secs >= 3 && <span>{fmt(s.loadElapsed, { s: secs })}</span>}
          {onCancel && <button type="button" class="link" onClick={onCancel}>{s.loadCancel}</button>}
        </div>
      )}
    </div>
  );
}
