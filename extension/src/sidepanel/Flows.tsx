/** Aba "Flows": os flows que rodaram neste registro e os que estão configurados para rodar nesta tabela. */
import type { RecordFlows } from '@trail/core';
import { useEffect, useState } from 'preact/hooks';
import { fmt, t } from '../shared/i18n';
import { Glyph } from '../shared/icons';
import { send } from '../shared/messages';
import { getPrefs } from '../shared/prefs';
import { ErrorMsg } from './ErrorMsg';
import { Fold, FoldStatic } from './Fold';
import { Missing } from './Missing';
import { tzOpt } from '../shared/tz';
import { locale } from './format';

const lang = getPrefs().lang;
const P = t(lang).p;
const isDemo = new URLSearchParams(location.search).has('demo');

const when = (s: string) => {
  if (!s) return '';
  const d = new Date(s.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString(locale, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', ...tzOpt() });
};

/** `field`: o campo investigado (destaca os flows que gravam nele); no registro inteiro, vazio. */
export function FlowsTab({ target, origin, field = '' }: { target: { table: string; sysId: string }; origin: string; field?: string }) {
  const [res, setRes] = useState<RecordFlows>();
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const out = isDemo ? demoFlows(target.table) : await send<RecordFlows & { error?: string }>({ type: 'flows', origin, table: target.table, sysId: target.sysId });
        if (isDemo) await new Promise((x) => setTimeout(x, 450));
        if ((out as { error?: string }).error) throw new Error((out as { error?: string }).error);
        if (alive) setRes(out);
      } catch (e) { if (alive) setErr((e as Error).message); }
    })();
    return () => { alive = false; };
  }, [target.sysId]);

  if (err) return <div class="box"><div class="li"><span class="ck w">!</span><span class="grow"><ErrorMsg msg={err} /></span></div></div>;
  if (!res) return <div class="box"><div class="li"><span class="spin" /><span class="grow muted small">{P.flLoading}</span></div></div>;
  return <FlowsView res={res} origin={origin} field={field} />;
}

/** Desenho das duas listas (rodaram / configurados); usado na aba e dentro de "O que roda neste registro". */
/** `filtered`: a lista já veio de uma busca; parte vazia some em vez de dizer "nenhum flow" e o que achou já vem aberto. */
export function FlowsView({ res, origin, field = '', filtered = false }: { res: RecordFlows; origin: string; field?: string; filtered?: boolean }) {
  const states = P.flState as Record<string, string>;
  const triggers = P.flTrigger as Record<string, string>;
  return (
    <div class="flows">
      <Missing sources={res.missing} />
      {/* Lista vazia (ou sem acesso): o próprio cabeçalho diz, sem nada para abrir. */}
      {!filtered && !res.runs.length && <FoldStatic cls="fl-ran" warn={res.access.runs === 'denied'} title={P.flRan} hint={res.access.runs === 'denied' ? P.flRunsDenied : P.flNoRuns} />}
      {res.runs.length > 0 && <Fold cls="fl-ran" title={P.flRan} count={res.runs.length} hint={runsHint(res, states)} open={filtered || undefined}>
        {res.runs.map((x, i) => (
          <div class={`li fl-run ${x.parentSysId ? 'sub' : ''}`} style={`--i:${Math.min(i, 10)}`}>
            <span class={`fl-st ${x.state.replace(/\s+/g, '-')}`}>{states[x.state] ?? x.state}</span>
            <span class="grow"><b>{x.name}</b>{x.subflow && <small class="fl-tag">{P.flSubflow}</small>}<small class="muted"> · {when(x.at)}</small></span>
            {!isDemo && <a class="see" href={`${origin}/$flow-designer.do#/operations/context/${x.sysId}`} target="_blank" rel="noreferrer" title={P.flOpenRun} aria-label={P.flOpenRun}>{Glyph.open}</a>}
          </div>
        ))}
      </Fold>}
      {!filtered && !res.definitions.length && <FoldStatic cls="fl-defs" warn={res.access.definitions === 'denied'} title={fmt(P.flDefs, { table: res.table })} hint={res.access.definitions === 'denied' ? P.flDefsDenied : P.flNoDefs} />}
      {res.definitions.length > 0 && <Fold cls="fl-defs" title={fmt(P.flDefs, { table: res.table })} count={res.definitions.length} hint={defsHint(res, field)} open={filtered || undefined}>
        {res.definitions.map((d, i) => (
          <div class={`li fl-def ${d.writes.includes(field) ? 'hit' : ''}`} style={`--i:${Math.min(i, 10)}`}>
            <span class="grow">
              <b>{d.name}</b>{d.ranHere && <small class="fl-tag ran">{P.flRanHere}</small>}
              <small class="muted fl-when">{triggers[d.trigger] ?? d.trigger}{d.table !== res.table ? ` · ${d.table}` : ''} · {d.condition || P.flAlways}</small>
              {d.writes.length > 0 && <small class="fl-writes">{P.flWrites} {d.writes.map((w) => <code class={w === field ? 'on' : ''}>{w}</code>)}</small>}
              {d.scope && <small class="muted">{fmt(P.flScope, { scope: d.scope })}</small>}
            </span>
            {!isDemo && d.sysId && <a class="see" href={`${origin}/$flow-designer.do#/flow-designer/${d.sysId}`} target="_blank" rel="noreferrer" title={P.flOpenDef} aria-label={P.flOpenDef}>{Glyph.open}</a>}
          </div>
        ))}
      </Fold>}
    </div>
  );
}

/** Resumo de "Rodaram": quantos de cada estado ("2 concluídos · 1 erro" vira "concluído 2 · erro 1"). */
function runsHint(res: RecordFlows, states: Record<string, string>): string {
  const n = new Map<string, number>();
  for (const x of res.runs) n.set(x.state, (n.get(x.state) ?? 0) + 1);
  return [...n].map(([k, v]) => `${states[k] ?? k} ${v}`).join(' · ');
}
/** Resumo de "Configurados": os que gravam o campo investigado, senão os primeiros nomes. */
function defsHint(res: RecordFlows, field: string): string {
  const hit = field ? res.definitions.filter((d) => d.writes.includes(field)) : [];
  const list = (hit.length ? hit : res.definitions).map((d) => d.name);
  return (hit.length ? `${P.flWrites} ${field}: ` : '') + list.slice(0, 2).join(', ') + (list.length > 2 ? '…' : '');
}

export function demoFlows(table: string): RecordFlows {
  return {
    table,
    tables: [table, 'task'],
    runs: [
      { sysId: 'c1', name: 'Notificar prioridade crítica', state: 'complete', at: '2026-10-17 22:37:03', subflow: false },
      { sysId: 'c2', name: 'Aprovação de mudança', state: 'error', at: '2026-10-17 22:37:04', subflow: true, parentSysId: 'c1' },
    ],
    definitions: [
      { sysId: 'f1', name: 'Notificar prioridade crítica', trigger: 'record_update', table, condition: 'Priority é 1 - Critical', writes: ['notify'], scope: 'Global', ranHere: true },
      { sysId: 'f2', name: 'Fechar tarefas filhas', trigger: 'record_create_or_update', table: 'task', condition: 'State é Resolved', writes: ['state', 'close_notes'], scope: 'Global', ranHere: false },
    ],
    access: { runs: 'ok', definitions: 'ok' },
    timing: { totalMs: 450, calls: 6 },
  };
}
