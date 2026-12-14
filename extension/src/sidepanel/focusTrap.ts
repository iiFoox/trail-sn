/**
 * Prende o Tab dentro de um diálogo do painel (Configurações, diferença em tela cheia): no último elemento o Tab volta
 * ao primeiro, e Shift+Tab no primeiro vai ao último. Sem isso o foco saía para o que está atrás do diálogo.
 */
import { useEffect } from 'preact/hooks';
import type { RefObject } from 'preact';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** Os elementos que recebem foco dentro de `box`, na ordem da página (os escondidos ficam de fora). */
export function focusables(box: ParentNode): HTMLElement[] {
  return [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hidden && el.getClientRects().length > 0);
}

/** Para onde o Tab deve ir a partir de `current`; null quando o navegador já faz o certo (meio da lista). */
export function nextInTrap(list: HTMLElement[], current: Element | null, back: boolean): HTMLElement | null {
  if (!list.length) return null;
  const first = list[0]!, last = list[list.length - 1]!;
  const i = current ? list.indexOf(current as HTMLElement) : -1;
  if (i < 0) return back ? last : first; // foco fora do diálogo: entra por uma das pontas
  if (!back && current === last) return first;
  if (back && current === first) return last;
  return null;
}

export function useFocusTrap(ref: RefObject<HTMLElement>): void {
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const box = ref.current;
      if (e.key !== 'Tab' || !box || e.altKey || e.ctrlKey || e.metaKey) return;
      const active = document.activeElement;
      const to = nextInTrap(focusables(box), active && box.contains(active) ? active : null, e.shiftKey);
      if (to) { e.preventDefault(); to.focus(); }
    };
    addEventListener('keydown', on, true);
    return () => removeEventListener('keydown', on, true);
  }, []);
}
