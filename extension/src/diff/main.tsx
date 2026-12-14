import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import '../shared/ui.css';
import { embedAllowed } from '../shared/embedGuard';
import { bootPage, getPrefs } from '../shared/prefs';
import { t } from '../shared/i18n';
import { TrailMark } from '../shared/icons';
import { DiffView } from '../shared/DiffView';

bootPage();
const P = t(getPrefs().lang).p;
// O título no idioma escolhido (o do HTML é neutro); com o conteúdo carregado, vira "Trail · <registro>".
document.title = t(getPrefs().lang).diffPageTitle;
// Dentro da janela estilo Mac (iframe na página do ServiceNow): sem cabeçalho, ocupando tudo; Esc avisa a janela.
const embed = new URLSearchParams(location.search).has('embed');
if (embed) {
  document.documentElement.classList.add('embed');
  addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Escape') parent.postMessage({ type: 'trail-diff-esc' }, '*'); });
  parent.postMessage({ type: 'trail-diff-ready' }, '*');
}
type Payload = { title: string; sub: string; oldText: string; newText: string };

/** Janela larga com a diferença lado a lado; o painel deixa o conteúdo na sessão e passa a chave pela URL. */
function DiffPage() {
  const [d, setD] = useState<Payload>();
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const k = new URLSearchParams(location.search).get('k') ?? '';
    void chrome.storage.session.get(k).then((o) => { const p = o[k] as Partial<Payload> | undefined; if (typeof p?.oldText !== 'string' || typeof p?.newText !== 'string') { setGone(true); return; } setD(o[k] as Payload | undefined); document.title = `Trail · ${(o[k] as Payload | undefined)?.title ?? ''}`; });
  }, []);
  return (
    <>
      {!embed && <header class="topbar"><div class="brand"><span class="mark"><TrailMark /></span>Trail</div>{d && <span class="host">{d.title} · {d.sub}</span>}</header>}
      <main class="wrap wide">
        {d ? <DiffView split oldText={d.oldText} newText={d.newText} labels={{ onlyChanges: P.diffOnly, whole: P.diffWhole, same: P.diffSame, added: P.diffAdded, removed: P.diffRemoved, before: P.diffBefore, after: P.diffAfter }} /> : <div class="muted">{gone ? t(getPrefs().lang).handoffGone : '…'}</div>}
      </main>
    </>
  );
}
void embedAllowed().then((ok) => { if (ok) render(<DiffPage />, document.getElementById('app')!); });
