/**
 * Várias investigações de uma vez, no mesmo formato do histórico do campo:
 *  - registro inteiro: cada campo que mudou no registro;
 *  - lote da lista: o mesmo campo em vários registros.
 * Mudanças agrupadas por minuto, autor e causa, com filtros pela causa no topo.
 * Clicar numa linha abre a análise completa daquela mudança.
 */
import { batchCsv, groupBatch, type BatchItem } from '@trail/core';
import { useMemo, useState } from 'preact/hooks';
import { fmt, t } from '../shared/i18n';
import { Glyph, typeGlyph } from '../shared/icons';
import { recordLink } from '../shared/instances';
import { getPrefs } from '../shared/prefs';
import type { TabState } from '../shared/messages';
import { RecordRuns } from './RecordRuns';
import { humanField, parts, stamp, tzLabel } from './format';
import { Loading } from './Loading';
import { Val } from './Val';
import { ErrorMsg } from './ErrorMsg';
import { FormStates } from './FieldLock';
import { Fold } from './Fold';
import { et } from '../shared/engineText';

const P = t(getPrefs().lang).p;
/** Horário do CSV no fuso do painel (o do usuário no ServiceNow), com data completa: antes saía em UTC cru. */
const csvTime = (utc: string): string => { const d = new Date(utc.replace(' ', 'T') + 'Z'); return isNaN(d.getTime()) ? utc : stamp(d); };
type B = NonNullable<TabState['batch']>;
type SaveGroup = { key: string; at: string; cause: BatchItem['cause']; user: string; items: BatchItem[] };

function groupSaves(rows: BatchItem[]): SaveGroup[] {
  const saves = new Map<string, SaveGroup>();
  for (const it of rows) {
    const minute = it.at?.slice(0, 16) ?? `unknown:${it.field ?? it.sysId}`;
    const cause = it.cause;
    const key = `${minute}|${it.user ?? ''}|${cause?.type ?? ''}|${cause?.sysId ?? cause?.name ?? ''}`;
    let group = saves.get(key);
    if (!group) saves.set(key, (group = { key, at: it.at ?? '', cause, user: it.user ?? '', items: [] }));
    group.items.push(it);
  }
  return [...saves.values()];
}

function saveTitle(group: SaveGroup, rec: boolean): string {
  const cause = group.cause;
  if (!cause) return P.noTrace;
  if (cause.type === 'user_action') {
    const label = rec ? (group.items.length === 1 ? P.btGroupField : P.btGroupFields) : (group.items.length === 1 ? P.btGroupRecord : P.btGroupRecords);
    return fmt(label, { who: et(cause.name ?? '') || group.user, n: group.items.length });
  }
  const kind = ((P.kind as Record<string, string>)[cause.type] ?? P.btGroupAutomation).split(' · ')[0] ?? P.btGroupAutomation;
  return fmt(P.btGroupNamed, { kind, name: et(cause.name ?? '') });
}

export function Batch({ b, origin, onOpen, onCancel, advanced = false }: { b: B; origin: string; onOpen: (sysId: string, field?: string) => void; /** Cancela a análise em andamento (o que já saiu fica). */ onCancel?: () => void; /** Modo avançado: no registro inteiro, os campos bloqueados, obrigatórios ou escondidos (recolhido). */ advanced?: boolean }) {
  const rec = b.kind === 'fields';
  const [filter, setFilter] = useState('');
  const groups = useMemo(() => groupBatch(b.items), [b.items]);
  const done = b.items.filter((i) => i.status !== 'pending').length;
  const changed = b.items.filter((i) => i.status === 'done');
  const pending = b.items.filter((i) => i.status === 'pending');
  const quiet = b.items.filter((i) => i.status === 'unchanged' || i.status === 'unaudited');
  const errors = b.items.filter((i) => i.status === 'error');
  const running = b.status === 'running';
  const key = (i: BatchItem) => (rec ? i.field ?? '' : i.sysId);
  const groupOf = (i: BatchItem) => groups.find((g) => g.items.includes(key(i)))?.key ?? '';
  const rows = changed.filter((i) => !filter || groupOf(i) === filter).sort((a, c) => ((a.at ?? '') < (c.at ?? '') ? 1 : -1));
  const saves = groupSaves(rows);
  const fieldLabel = b.items.find((i) => i.label)?.label ?? humanField(b.field);
  const title = rec ? fmt(P.btRecTitle, { rec: b.display ?? '' }) : fmt(P.btTitle, { field: fieldLabel, n: b.items.length });
  const sub = rec ? b.items.find((i) => i.title)?.title : b.table;
  const pct = b.items.length ? Math.round((done / b.items.length) * 100) : 0;

  const download = () => {
    const blob = new Blob([batchCsv(b.items, /* O cabeçalho diz em que fuso os horários estão: tinha perdido o "(UTC)" sem ganhar outro. */ (P.btCsvHeader as string[]).map((h) => h.replace('(UTC)', `(${tzLabel()})`)), { time: csvTime, separator: getPrefs().lang === 'en' ? ',' : ';' })], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `trail-${b.display ?? b.table}-${rec ? 'registro' : b.field}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };

  return (
    <div class="stack batch">
      <div class={`card bt-head ${running ? 'run' : 'ok'}`}>
        <div class="bt-title">
          <span class="bt-mark">{running ? <span class="spin" /> : Glyph.check}</span>
          <div class="grow">
            <div class="title">{rec && b.sysId ? <a href={recordLink(origin, b.table, b.sysId)} target="_blank" rel="noreferrer">{title}</a> : title}</div>
            {sub && <div class="muted small ell">{sub}</div>}
          </div>
          {!running && b.items.length > 0 && <button class="btn sm" onClick={download} title={P.btCsvHint}>{Glyph.download} CSV</button>}
        </div>
        {b.error !== undefined && <div class="li"><span class="ck w">!</span><span class="grow">{fmt(P.btNotFound, { rec: b.error })}</span></div>}
        {b.items.length > 0 && (
          <div class="bt-prog">
            <div class={`bar ${running ? 'live' : ''}`}><i style={`width:${pct}%`} /></div>
            <span class="muted small">{running ? fmt(rec ? P.btFieldsProgress : P.btProgress, { done, n: b.items.length }) : fmt(rec ? P.btRecDone : P.btDone, { changed: changed.length, n: b.items.length, s: Math.max(1, Math.round((b.ms ?? 0) / 1000)) })}</span>
          </div>
        )}
        {rec && !running && !b.items.length && b.error === undefined && <div class="muted small">{P.btRecEmpty}</div>}
      </div>

      {groups.length > 1 && (
        <div class="chips bt-chips" role="group" aria-label={P.btFilter}>
          <button aria-pressed={!filter} onClick={() => setFilter('')}>{P.btAll}<i>{changed.length}</i></button>
          {groups.map((g) => (
            <button aria-pressed={filter === g.key} onClick={() => setFilter(filter === g.key ? '' : g.key)} title={g.type === 'user_action' ? P.btPeople : g.name}>
              <span class="ci">{g.type === 'user_action' ? Glyph.user : typeGlyph[g.type as keyof typeof typeGlyph] ?? Glyph.check}</span>
              <span class="cn">{g.type === 'user_action' ? P.btPeopleShort : g.name}</span><i>{g.count}</i>
            </button>
          ))}
        </div>
      )}

      {/* Enquanto analisa: a mesma animação da investigação de um campo; os resultados entram embaixo. */}
      {running && b.error === undefined && <Loading steps={(rec ? P.btRecSteps : P.btSteps) as string[]} startedAt={b.startedAt} {...(onCancel ? { onCancel } : {})} />}
      {(rows.length > 0 || pending.length > 0) && <div class="muted small">{P.btOpenHint}</div>}
      <div class="hist bt-list">
        {saves.map((group, i) => {
          const when = parts(group.at);
          return <details class="bt-group" key={group.key}>
            <summary class="bt-group-head">
              <span class="caret" aria-hidden="true" />
              <span class="bt-group-title"><time dateTime={group.at.replace(' ', 'T') + 'Z'}>{when.date} {when.time}</time> · {saveTitle(group, rec)}
                {group.cause?.sysId && group.cause.table && group.cause.type !== 'user_action' && <a class="bt-group-link" href={recordLink(origin, group.cause.table, group.cause.sysId)} target="_blank" rel="noreferrer" title={fmt(P.openArtifact, { what: group.cause.name })} aria-label={fmt(P.openArtifact, { what: group.cause.name })} onClick={(e) => e.stopPropagation()}>↗</a>}
              </span>
              <span class="pill">{group.items.length}</span>
            </summary>
            <div class="bt-group-rows">{group.items.map((it, j) => <Row key={`${key(it)}-done`} it={it} i={i + j} rec={rec} origin={origin} onOpen={onOpen} />)}</div>
          </details>;
        })}
        {!filter && !running && pending.map((it, i) => <Pending key={`${key(it)}-wait`} it={it} i={i} rec={rec} />)}
      </div>

      {quiet.length > 0 && !running && (
        <Fold cls="bt-quiet" title={rec ? P.btQuietRec : P.btQuiet} count={quiet.length}>
          {quiet.map((it) => <div class="li"><span class="ck x">–</span><a class="grow" href="#" onClick={(e) => { e.preventDefault(); onOpen(it.sysId, it.field); }}>{rec ? it.label ?? it.field : it.display}</a><span class="muted small">{it.status === 'unaudited' ? P.btUnaudited : P.btNoChange}</span></div>)}
        </Fold>
      )}
      {errors.length > 0 && !running && (
        <Fold cls="bt-errors" warn title={P.btErrors} count={errors.length} pill="w">
          {errors.map((it) => <div class="li"><span class="ck w">!</span><div class="grow">{rec ? it.label ?? it.field : it.display}<div class="det"><ErrorMsg msg={it.error ?? ''} /></div></div></div>)}
        </Fold>
      )}
      {/* Registro inteiro: os flows que rodaram neste registro e os configurados para a tabela. */}
      {advanced && rec && b.sysId && !running && b.error === undefined && <FormStates table={b.table} sysId={b.sysId} origin={origin} title={P.adv.form} lazy />}
      {rec && b.sysId && !running && b.error === undefined && <RecordRuns table={b.table} sysId={b.sysId} origin={origin} items={b.items} />}
    </div>
  );
}

/** Uma mudança dentro da gravação: campo ou registro, antes → depois e certeza. */
function Row({ it, i, rec, origin, onOpen }: { it: BatchItem; i: number; rec: boolean; origin: string; onOpen: (sysId: string, field?: string) => void }) {
  const c = it.cause;
  const open = () => onOpen(it.sysId, it.field);
  return (
    <div class="h bt-row" role="button" tabIndex={0} style={`--i:${Math.min(i, 12)}`} onClick={open} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); } }}>
      <div class="c">
        <div class="what">{rec ? <b class="fl">{it.label ?? humanField(it.field ?? '')}</b> : <><b class="fl">{it.display}</b>{it.title && <span class="muted"> · {it.title}</span>}</>}</div>
        <div class="vals">
          <Val raw={it.oldValue ?? ''} text={it.oldDisplay} refTable={it.refTable} origin={origin} cls="o" empty={P.btEmpty} /><span class="arr">→</span>
          <Val raw={it.newValue ?? ''} text={it.newDisplay} refTable={it.refTable} origin={origin} cls="n" empty={P.empty} />
        </div>
      </div>
      <span class={`g ${c?.grade ?? 'none'}`}>{c ? P.certainty[c.grade as 'confirmed'] : P.noTrace}</span>
    </div>
  );
}

/** Ainda analisando: o nome já aparece, o resto pulsa até a resposta chegar. */
function Pending({ it, i, rec }: { it: BatchItem; i: number; rec: boolean }) {
  return (
    <div class="h bt-row wait" style={`--i:${Math.min(i, 12)}`} aria-busy="true">
      <div class="dt"><span class="sk" style="width:34px" /><small><span class="sk" style="width:26px" /></small></div>
      <div class="c">
        <div class="what"><b class="fl">{rec ? it.label ?? humanField(it.field ?? '') : it.display}</b></div>
        <div class="vals"><span class="sk" style="width:62%" /></div>
        <small class="by">{P.btAnalyzing}</small>
      </div>
      <span class="g none"><span class="dots"><i /><i /><i /></span></span>
    </div>
  );
}
