/** Aviso de fontes que não responderam (prazo, 5xx, página de login): o resultado ao lado pode estar incompleto. */
import { fmt, t } from '../shared/i18n';
import { getPrefs } from '../shared/prefs';
import { sourceLabel } from '../shared/engineText';

const lang = getPrefs().lang;
const P = t(lang).p;

/** `sys_script` negado: lista vazia não quer dizer "nenhuma regra", e sim que as regras não foram lidas. */
export const rulesBlind = (denied?: string[]): boolean => Array.isArray(denied) && denied.includes('sys_script');

/** Fontes que a instância recusou (403) nesta consulta: o que vem delas não entrou no resultado. */
export function Denied({ sources }: { sources?: string[] | undefined }) {
  const list = (Array.isArray(sources) ? sources : []).filter((x): x is string => typeof x === 'string' && x.length > 0);
  if (!list.length) return null;
  return <div class="notice small denied-src">{fmt(t(lang).deniedSources, { sources: list.map((x) => sourceLabel(x, lang)).join(', ') })}</div>;
}

export function Missing({ sources }: { sources?: string[] | undefined }) {
  // Fonte de um tipo que o painel ainda não conhece sai com o nome que veio.
  const list = (Array.isArray(sources) ? sources : []).filter((x): x is string => typeof x === 'string' && x.length > 0);
  if (!list.length) return null;
  return (
    <div class="notice small">
      <div class="title">{P.missingTitle}</div>
      <div>{fmt(P.missingHint, { sources: list.map((x) => sourceLabel(x, lang)).join(', ') })}</div>
    </div>
  );
}
