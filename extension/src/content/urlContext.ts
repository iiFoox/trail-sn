import type { PageContext } from '../shared/messages';

/**
 * O que a URL diz sobre o registro aberto (tabela, sys_id e em que interface). Fica à parte do content script para
 * poder ser testado sem página.
 *
 * No UI16 qualquer coisa termina em .do: formulários e listas, mas também páginas da plataforma, UI pages e
 * processors. O nome antes do .do só vale como tabela quando a URL tem cara de formulário ou de lista:
 *   - `<tabela>.do?sys_id=<32 hex>`: registro aberto;
 *   - `<tabela>.do?sys_id=-1` ou `?sysparm_query=…`: formulário de registro novo ou aberto por filtro (sem sys_id);
 *   - `<tabela>_list.do`: lista.
 * Fora disso (`algo.do` sem nada, ou com outros parâmetros) a URL não afirma tabela nenhuma: quem diz é o g_form da
 * página (publicado pelo page.js), que existe em todo formulário de verdade do UI16. Até a 1.4.9 o nome ia como
 * "tabela" para o painel (xmlstats, kb_view, uma UI page qualquer).
 */
const NOT_A_TABLE = new RegExp('^(' + [
  'ui_page', 'nav_to', 'navpage', 'navigator', 'home', 'welcome', 'login', 'logout', 'login_redirect', 'login_with_sso', 'login_locate_sso',
  'external_logout_complete', 'sys_report_template', 'report_home', 'report_viewer', 'studio', 'context_help', 'textsearch',
  'system_properties_ui', 'stats', 'xmlstats', 'threads', 'cancel_my_transaction', 'impersonate_dialog', 'kb_view', 'kb_find', 'kb_home',
  'catalog_home', 'catalog_find', 'xmlhttp', 'angular',
].join('|') + ')$');
/** Nome técnico de tabela: começa por letra, só minúsculas, números e _, e não termina em _ (até 80 caracteres). */
const TABLE_NAME = /^[a-z][a-z0-9_]{1,78}[a-z0-9]$/;
const SYS_ID = /^[0-9a-f]{32}$/;

export function contextFromUrl(href: string): Partial<PageContext> {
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
    if (u.searchParams.has('id') && pt && /^[a-z0-9_]+$/.test(pt) && ps && SYS_ID.test(ps) && !/\.do$/.test(u.pathname)) return { table: pt, sysId: ps, surface: 'portal' };
    // UI16: /incident.do?sys_id=...
    m = u.pathname.match(/^\/([a-z0-9_]+)\.do$/);
    if (!m) return {};
    const name = m[1]!;
    const sysId = u.searchParams.get('sys_id') ?? undefined;
    // Páginas da plataforma que terminam em .do e não são tabela (ui_page.do, nav_to.do, home.do), com ou sem sys_id.
    if (NOT_A_TABLE.test(name) || !TABLE_NAME.test(name)) return { surface: 'ui16' };
    if (sysId && SYS_ID.test(sysId)) return { table: name, sysId, surface: 'ui16' };
    // Lista (incident_list.do, sem sys_id): a tabela é incident, não "incident_list" (ia assim para a busca manual).
    if (sysId === undefined && name.endsWith('_list') && name.length > 5) return { table: name.slice(0, -5), surface: 'ui16' };
    // Formulário sem registro gravado na URL: registro novo (sys_id=-1) ou aberto por filtro.
    if (sysId === '-1' || u.searchParams.has('sysparm_query')) return { table: name, surface: 'ui16' };
    // Sem nada que diga "formulário": a URL não afirma tabela. Se for um formulário, o g_form da página informa.
    return { surface: 'ui16' };
  } catch { /* ignore */ }
  return {};
}
