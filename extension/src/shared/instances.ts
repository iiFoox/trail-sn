/** Instâncias ativadas pelo usuário (chrome.storage.sync, por origem). */

export const INSTANCES_KEY = 'instances';
const KEY = INSTANCES_KEY;

export interface InstanceSettings {
  origin: string;
  enabledAt: string;
}

export async function listInstances(): Promise<InstanceSettings[]> {
  const o = await chrome.storage.sync.get(KEY);
  return (o[KEY] as InstanceSettings[] | undefined) ?? [];
}

/** Está na lista de instâncias (sincronizada entre os navegadores da pessoa). Não diz se este navegador tem a permissão. */
export async function isListed(origin: string): Promise<boolean> {
  return (await listInstances()).some((i) => i.origin === origin);
}

/**
 * Este navegador tem a permissão de host da instância? Sem a API (content script) ou com erro, conta como não ter.
 * Só páginas da extensão e o service worker enxergam chrome.permissions.
 */
export async function hasHostPermission(origin: string): Promise<boolean> {
  try { return await chrome.permissions.contains({ origins: [`${origin}/*`] }); } catch { return false; }
}

/**
 * Conectada de verdade: na lista E com a permissão de host neste navegador. Só a lista não basta: ela é sincronizada,
 * e a permissão pode ter sido retirada nas configurações do navegador (ou nunca concedida neste dispositivo). Antes o
 * painel dava a instância como conectada e a busca falhava.
 */
export async function isEnabled(origin: string): Promise<boolean> {
  return (await isListed(origin)) && (await hasHostPermission(origin));
}

/**
 * Id dos content scripts registrados para uma instância. A origem é codificada sem perda: letras minúsculas e números
 * ficam como estão e todo o resto vira _ mais o código em 4 hexadecimais. Até a 1.4.9 tudo que não era letra ou número
 * virava "_", e `a-b.x` e `a.b.x` davam o mesmo id (a segunda instância ficava sem script, ou perdia o da primeira).
 * O prefixo novo separa estes ids dos antigos, que saem na atualização.
 */
export const SCRIPT_ID_PREFIX = 'trail2-';
export function scriptId(kind: 'content' | 'page', origin: string): string {
  const enc = [...origin].map((c) => (/[a-z0-9]/.test(c) ? c : `_${c.charCodeAt(0).toString(16).padStart(4, '0')}`)).join('');
  return `${SCRIPT_ID_PREFIX}${kind}-${enc}`;
}

export async function addInstance(origin: string): Promise<void> {
  const list = (await listInstances()).filter((i) => i.origin !== origin);
  list.push({ origin, enabledAt: new Date().toISOString() });
  await chrome.storage.sync.set({ [KEY]: list });
}

export async function removeInstance(origin: string): Promise<void> {
  const list = (await listInstances()).filter((i) => i.origin !== origin);
  await chrome.storage.sync.set({ [KEY]: list });
}

/**
 * Endereço com cara de ServiceNow: só os domínios do próprio ServiceNow. Instância com domínio próprio não é
 * adivinhada pelo caminho (qualquer site tem .do): ela é conectada de propósito nas opções (connectableOrigin) e,
 * a partir daí, reconhecida por estar na lista de instâncias.
 */
export function looksLikeServiceNow(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (/\.service-now\.com$/.test(u.hostname) || /\.servicenowservices\.com$/.test(u.hostname));
  } catch {
    return false;
  }
}

/**
 * Origem https que o usuário digitou nas opções para conectar uma instância com domínio próprio.
 * Recusa endereço IP (v4 ou v6): a permissão valeria para o que estiver naquele número hoje ou amanhã, e uma instância
 * de verdade tem nome. Recusa porta diferente da padrão: a permissão de host do navegador não leva a porta em conta
 * (valeria para todas as portas daquele nome) e a origem guardada, com porta, deixaria de casar com a que o navegador
 * informa ao conceder ou retirar a permissão.
 */
export function connectableOrigin(input: string): string | undefined {
  const raw = input.trim();
  if (!raw) return undefined;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (u.protocol !== 'https:' || !u.hostname.includes('.') || u.username || u.password) return undefined;
    if (u.port || u.hostname.startsWith('[') || /^\d+(\.\d+){3}$/.test(u.hostname) || u.hostname.endsWith('.')) return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

export function originOf(url: string): string {
  return new URL(url).origin;
}

/** Links para abrir o artefato na instância. */
export function recordLink(origin: string, table: string, sysId: string): string {
  return `${origin}/${table}.do?sys_id=${sysId}`;
}
