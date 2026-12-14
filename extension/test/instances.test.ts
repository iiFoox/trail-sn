import { describe, expect, it } from 'vitest';
import { afterEach, vi } from 'vitest';
import { connectableOrigin, hasHostPermission, isEnabled, isListed, looksLikeServiceNow, scriptId } from '../src/shared/instances';

describe('detecção de instância', () => {
  it('reconhece só os domínios do ServiceNow', () => {
    expect(looksLikeServiceNow('https://dev123.service-now.com/incident.do?sys_id=1')).toBe(true);
    expect(looksLikeServiceNow('https://acme.servicenowservices.com/now/nav/ui/home')).toBe(true);
    expect(looksLikeServiceNow('http://dev123.service-now.com/')).toBe(false);
  });
  it('não trata qualquer site com .do como ServiceNow', () => {
    expect(looksLikeServiceNow('https://www.exemplo.com.br/login.do')).toBe(false);
    expect(looksLikeServiceNow('https://loja.example.com/now/nav/ui/x')).toBe(false);
    expect(looksLikeServiceNow('https://evil-service-now.com.example.org/incident.do')).toBe(false);
  });
  it('aceita domínio próprio digitado nas opções, só em https', () => {
    expect(connectableOrigin('servicenow.empresa.com.br')).toBe('https://servicenow.empresa.com.br');
    expect(connectableOrigin(' https://sn.empresa.com/navpage.do ')).toBe('https://sn.empresa.com');
    expect(connectableOrigin('http://sn.empresa.com')).toBeUndefined();
    expect(connectableOrigin('https://user:pw@sn.empresa.com')).toBeUndefined();
    expect(connectableOrigin('localhost')).toBeUndefined();
    expect(connectableOrigin('')).toBeUndefined();
  });
  it('recusa endereço IP e porta diferente da padrão', () => {
    expect(connectableOrigin('https://10.0.0.5')).toBeUndefined();
    expect(connectableOrigin('192.168.1.10/navpage.do')).toBeUndefined();
    expect(connectableOrigin('https://0x7f.0.0.1')).toBeUndefined(); // o navegador normaliza para 127.0.0.1
    expect(connectableOrigin('https://[2001:db8::1]')).toBeUndefined();
    expect(connectableOrigin('https://sn.empresa.com:8443')).toBeUndefined();
    expect(connectableOrigin('sn.empresa.com:8443')).toBeUndefined();
    // A porta padrão do https não é "porta": some da origem.
    expect(connectableOrigin('https://sn.empresa.com:443/x')).toBe('https://sn.empresa.com');
  });
});

describe('id dos content scripts registrados', () => {
  it('não colide entre origens parecidas', () => {
    const origins = ['https://a-b.x.com', 'https://a.b.x.com', 'https://a_b.x.com', 'https://ab.x.com', 'https://a-b-x.com', 'https://a.b-x.com'];
    for (const kind of ['content', 'page'] as const) expect(new Set(origins.map((o) => scriptId(kind, o))).size).toBe(origins.length);
    expect(scriptId('content', 'https://a-b.x.com')).not.toBe(scriptId('page', 'https://a-b.x.com'));
  });
  it('é estável, só tem caracteres simples e não começa por _', () => {
    const id = scriptId('content', 'https://dev123.service-now.com');
    expect(id).toBe(scriptId('content', 'https://dev123.service-now.com'));
    expect(id).toMatch(/^trail2-content-[a-z0-9_]+$/);
  });
});

describe('instância conectada = na lista e com permissão de host', () => {
  const stub = (list: string[], contains: (origin: string) => boolean | Promise<boolean>) => vi.stubGlobal('chrome', {
    storage: { sync: { get: async () => ({ instances: list.map((origin) => ({ origin, enabledAt: '2026-12-14T00:00:00Z' })) }) } },
    permissions: { contains: async (p: { origins: string[] }) => contains(p.origins[0]!.replace(/\/\*$/, '')) },
  });
  afterEach(() => vi.unstubAllGlobals());
  const A = 'https://a.service-now.com', B = 'https://b.service-now.com';

  it('na lista e com permissão: conectada', async () => {
    stub([A], () => true);
    expect(await isEnabled(A)).toBe(true);
  });
  it('na lista mas com a permissão revogada: não conectada (mas continua na lista)', async () => {
    stub([A], () => false);
    expect(await isListed(A)).toBe(true);
    expect(await isEnabled(A)).toBe(false);
  });
  it('com permissão mas fora da lista: não conectada', async () => {
    stub([A], () => true);
    expect(await isEnabled(B)).toBe(false);
  });
  it('erro ao consultar a permissão conta como não ter', async () => {
    stub([A], () => Promise.reject(new Error('boom')));
    expect(await hasHostPermission(A)).toBe(false);
    expect(await isEnabled(A)).toBe(false);
  });
  it('sem chrome.permissions (content script) conta como não ter', async () => {
    vi.stubGlobal('chrome', { storage: { sync: { get: async () => ({ instances: [{ origin: A, enabledAt: '' }] }) } } });
    expect(await hasHostPermission(A)).toBe(false);
  });
});
