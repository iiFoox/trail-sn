import { describe, expect, it } from 'vitest';
import { contextFromUrl } from '../src/content/urlContext';

const O = 'https://dev123.service-now.com';
const ID = 'b'.repeat(32);
const ID2 = 'c'.repeat(32);

describe('contexto pela URL', () => {
  it('formulário do UI16 com sys_id', () => {
    expect(contextFromUrl(`${O}/incident.do?sys_id=${ID}`)).toEqual({ table: 'incident', sysId: ID, surface: 'ui16' });
    expect(contextFromUrl(`${O}/u_pt_trail_teste.do?sys_id=${ID}&sysparm_view=x`)).toEqual({ table: 'u_pt_trail_teste', sysId: ID, surface: 'ui16' });
  });
  it('formulário dentro do shell (classic/params/target)', () => {
    expect(contextFromUrl(`${O}/now/nav/ui/classic/params/target/incident.do%3Fsys_id%3D${ID}`)).toEqual({ table: 'incident', sysId: ID, surface: 'ui16' });
  });
  it('registro novo e formulário aberto por filtro: tabela, sem sys_id', () => {
    expect(contextFromUrl(`${O}/incident.do?sys_id=-1`)).toEqual({ table: 'incident', surface: 'ui16' });
    expect(contextFromUrl(`${O}/incident.do?sysparm_query=number=INC0010001`)).toEqual({ table: 'incident', surface: 'ui16' });
  });
  it('lista: a tabela vem sem o _list', () => {
    expect(contextFromUrl(`${O}/incident_list.do?sysparm_query=active=true`)).toEqual({ table: 'incident', surface: 'ui16' });
  });
  it('páginas .do que não são tabela não viram tabela', () => {
    for (const page of ['nav_to', 'home', 'ui_page', 'xmlstats', 'stats', 'kb_view', 'login', 'system_properties_ui']) {
      expect(contextFromUrl(`${O}/${page}.do`), page).toEqual({ surface: 'ui16' });
      expect(contextFromUrl(`${O}/${page}.do?sys_id=${ID}`), page).toEqual({ surface: 'ui16' });
    }
  });
  it('.do desconhecido sem nada que diga "formulário": a URL não afirma tabela (o g_form informa, se houver)', () => {
    expect(contextFromUrl(`${O}/minha_ui_page.do`)).toEqual({ surface: 'ui16' });
    expect(contextFromUrl(`${O}/minha_ui_page.do?sysparm_x=1`)).toEqual({ surface: 'ui16' });
    expect(contextFromUrl(`${O}/_estranho.do?sys_id=${ID}`)).toEqual({ surface: 'ui16' });
  });
  it('Workspace: vale o último registro do caminho', () => {
    expect(contextFromUrl(`${O}/now/sow/record/incident/${ID}/params/selected-tab-index/1`)).toEqual({ table: 'incident', sysId: ID, surface: 'workspace' });
    expect(contextFromUrl(`${O}/now/workspace/agent/record/incident/${ID}/sub/record/problem/${ID2}`)).toEqual({ table: 'problem', sysId: ID2, surface: 'workspace' });
  });
  it('portal', () => {
    expect(contextFromUrl(`${O}/sp?id=form&table=incident&sys_id=${ID}`)).toEqual({ table: 'incident', sysId: ID, surface: 'portal' });
  });
  it('endereço que não é da plataforma', () => {
    expect(contextFromUrl(`${O}/algo/qualquer`)).toEqual({});
    expect(contextFromUrl('nada')).toEqual({});
  });
});
