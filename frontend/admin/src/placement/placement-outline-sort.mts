/** Pointer sorting of views and placements in the product editor outline. */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PlacementProduct } from './placement-workflow-model.mts';

export type OutlineItem = { kind: 'view'; id: string } | { kind: 'placement'; id: string; viewId: string };
type OutlineDropTarget = { item: OutlineItem; edge: 'before' | 'after' };
type PointerSortSession = {
  pointerId: number;
  item: OutlineItem;
  handle: HTMLButtonElement;
  row: HTMLElement;
  scrollContainer: HTMLElement | null;
  scrollsDocument: boolean;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  grabOffsetY: number;
  ghost: HTMLElement | null;
  target: OutlineDropTarget | null;
  frame: number | null;
};

/** The item in this product, or null once it is gone. */
export function locateOutlineItem(base: PlacementProduct, item: OutlineItem) {
  const targetViewId = item.kind === 'view' ? item.id : item.viewId;
  const targetView = base.views.find((candidate) => candidate.id === targetViewId);
  if (!targetView) return null;
  if (item.kind === 'view') return { view: targetView, placement: null };
  const targetPlacement = targetView.placements.find((candidate) => candidate.id === item.id);
  return targetPlacement ? { view: targetView, placement: targetPlacement } : null;
}

function sameOutlineItem(first: OutlineItem, second: OutlineItem) {
  return first.kind === second.kind && first.id === second.id;
}

/** A copy of the dragged row that follows the pointer, without the identities of the original. */
function createSortGhost(session: PointerSortSession) {
  const clone = session.row.cloneNode(true) as HTMLElement;
  clone.classList.remove('is-dragging', 'is-drop-before', 'is-drop-after');
  clone.removeAttribute('id');
  const identityAttributes = [
    'data-outline-select-view-id',
    'data-outline-select-placement-id',
    'data-outline-remove-view-id',
    'data-outline-remove-placement-id',
    'data-outline-sort-kind',
    'data-outline-sort-id',
    'data-outline-sort-view-id',
    'data-placement-row-more',
  ];
  identityAttributes.forEach((attribute) => {
    clone.removeAttribute(attribute);
  });
  const sourceIdentitySelector =
    '[data-outline-select-view-id], [data-outline-select-placement-id], [data-outline-remove-view-id], [data-outline-remove-placement-id], [data-outline-sort-kind], [data-outline-sort-id], [data-outline-sort-view-id], [data-placement-row-more]';
  clone.querySelectorAll(sourceIdentitySelector).forEach((element) => {
    identityAttributes.forEach((attribute) => {
      element.removeAttribute(attribute);
    });
  });
  clone.querySelectorAll('[id]').forEach((element) => {
    element.removeAttribute('id');
  });
  clone.querySelector('.placement-drag-handle')?.remove();
  clone.querySelector('s-menu')?.remove();
  const actions = clone.querySelector<HTMLElement>('.placement-outline-actions');
  if (actions) actions.style.opacity = '1';
  const wrapper = document.createElement('div');
  wrapper.className = 'placement-workflow placement-sort-ghost';
  wrapper.setAttribute('aria-hidden', 'true');
  wrapper.inert = true;
  wrapper.style.width = `${session.row.getBoundingClientRect().width}px`;
  wrapper.style.height = `${session.row.getBoundingClientRect().height}px`;
  wrapper.style.left = `${session.row.getBoundingClientRect().left}px`;
  wrapper.style.top = `${session.lastY - session.grabOffsetY}px`;
  clone.style.width = '100%';
  clone.style.margin = '0';
  wrapper.append(clone);
  document.body.append(wrapper);
  return wrapper;
}

/**
 * Owns one drag at a time: the handle's pointer capture, the floating copy, the drop target and edge scrolling.
 * The order changes only through `onReorder`, when the pointer is released over a row of the same list.
 */
export function useOutlineSort({
  disabled,
  onReorder,
}: {
  disabled: boolean;
  onReorder(source: OutlineItem, target: OutlineItem, edge: 'before' | 'after'): void;
}) {
  const [draggingItem, setDraggingItem] = useState<OutlineItem | null>(null);
  const [dropTarget, setDropTarget] = useState<OutlineDropTarget | null>(null);
  const pointerSort = useRef<PointerSortSession | null>(null);
  function canDrop(source: OutlineItem, target: OutlineItem) {
    return (
      !disabled &&
      !sameOutlineItem(source, target) &&
      source.kind === target.kind &&
      (source.kind !== 'placement' || (target.kind === 'placement' && source.viewId === target.viewId))
    );
  }
  function updatePointerDropTarget(session: PointerSortSession) {
    const element = document.elementFromPoint(session.lastX, session.lastY);
    const row = element?.closest<HTMLElement>('[data-outline-sort-kind]');
    const kind = row?.dataset.outlineSortKind;
    const id = row?.dataset.outlineSortId;
    const viewId = row?.dataset.outlineSortViewId;
    if (!row || !id || (kind !== 'view' && kind !== 'placement')) {
      session.target = null;
      setDropTarget(null);
      return;
    }
    const target: OutlineItem = kind === 'view' ? { kind, id } : { kind, id, viewId: viewId ?? '' };
    if (!canDrop(session.item, target)) {
      session.target = null;
      setDropTarget(null);
      return;
    }
    const bounds = row.getBoundingClientRect();
    const next = { item: target, edge: session.lastY > bounds.top + bounds.height / 2 ? 'after' : 'before' } as const;
    if (session.target && sameOutlineItem(session.target.item, next.item) && session.target.edge === next.edge) return;
    session.target = next;
    setDropTarget(next);
  }
  function autoScrollPointerSort() {
    const session = pointerSort.current;
    const container = session?.scrollContainer;
    if (!session?.ghost || !container) return;
    const bounds = session.scrollsDocument
      ? { top: 0, bottom: window.innerHeight, height: window.innerHeight }
      : container.getBoundingClientRect();
    const edge = Math.min(48, bounds.height / 3);
    const distanceFromTop = session.lastY - bounds.top;
    const distanceFromBottom = bounds.bottom - session.lastY;
    const proximity = distanceFromTop < edge ? distanceFromTop : Math.min(distanceFromBottom, edge);
    const direction = distanceFromTop < edge ? -1 : distanceFromBottom < edge ? 1 : 0;
    if (!direction || proximity < 0) {
      session.frame = null;
      return;
    }
    const amount = Math.max(1, Math.ceil(14 * (1 - proximity / edge)));
    const previous = container.scrollTop;
    container.scrollTop += direction * amount;
    if (container.scrollTop === previous) {
      session.frame = null;
      return;
    }
    updatePointerDropTarget(session);
    session.frame = requestAnimationFrame(autoScrollPointerSort);
  }
  function requestPointerAutoScroll(session: PointerSortSession) {
    if (session.frame === null) session.frame = requestAnimationFrame(autoScrollPointerSort);
  }
  function cancel() {
    const session = pointerSort.current;
    pointerSort.current = null;
    if (!session) return;
    if (session.frame !== null) cancelAnimationFrame(session.frame);
    session.ghost?.remove();
    if (session.handle.hasPointerCapture(session.pointerId)) {
      try {
        session.handle.releasePointerCapture(session.pointerId);
      } catch {
        // The browser may already have released capture during cancellation.
      }
    }
    setDraggingItem(null);
    setDropTarget(null);
  }
  function cancelForViews(viewIds: readonly string[]) {
    const collapsed = new Set(viewIds);
    const belongsToView = (candidate: OutlineItem) =>
      candidate.kind === 'view' ? collapsed.has(candidate.id) : collapsed.has(candidate.viewId);
    const session = pointerSort.current;
    if (session && belongsToView(session.item)) cancel();
    setDraggingItem((current) => (current && belongsToView(current) ? null : current));
    setDropTarget((current) => (current && belongsToView(current.item) ? null : current));
  }
  function finish(commit: boolean) {
    const session = pointerSort.current;
    if (!session) return;
    const source = session.item;
    const target = session.target;
    const shouldReorder = commit && !!session.ghost && !!target;
    cancel();
    if (shouldReorder && canDrop(source, target.item)) onReorder(source, target.item, target.edge);
  }
  function start(event: PointerEvent, item: OutlineItem) {
    if (disabled || event.button !== 0 || pointerSort.current) return;
    const handle = event.currentTarget;
    if (!(handle instanceof HTMLButtonElement)) return;
    const row = handle.closest<HTMLElement>('[data-outline-sort-kind]');
    if (!row) return;
    event.preventDefault();
    event.stopPropagation();
    const bounds = row.getBoundingClientRect();
    const outlineBody = handle.closest<HTMLElement>('.placement-outline-body');
    const scrollsDocument = !outlineBody || getComputedStyle(outlineBody).overflowY === 'visible';
    const session: PointerSortSession = {
      pointerId: event.pointerId,
      item,
      handle,
      row,
      scrollContainer: scrollsDocument ? (document.scrollingElement as HTMLElement | null) : outlineBody,
      scrollsDocument,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      grabOffsetY: event.clientY - bounds.top,
      ghost: null,
      target: null,
      frame: null,
    };
    pointerSort.current = session;
    handle.focus({ preventScroll: true });
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      pointerSort.current = null;
    }
  }
  function move(event: PointerEvent) {
    const session = pointerSort.current;
    if (!session || session.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    session.lastX = event.clientX;
    session.lastY = event.clientY;
    if (!session.ghost && Math.hypot(event.clientX - session.startX, event.clientY - session.startY) >= 5) {
      session.ghost = createSortGhost(session);
      setDraggingItem(session.item);
    }
    if (!session.ghost) return;
    session.ghost.style.top = `${session.lastY - session.grabOffsetY}px`;
    updatePointerDropTarget(session);
    requestPointerAutoScroll(session);
  }
  function end(event: PointerEvent) {
    const session = pointerSort.current;
    if (!session || session.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    finish(true);
  }
  function dropClass(item: OutlineItem) {
    return dropTarget && sameOutlineItem(dropTarget.item, item) ? ` is-drop-${dropTarget.edge}` : '';
  }
  function draggingClass(item: OutlineItem) {
    return draggingItem && sameOutlineItem(draggingItem, item) ? ' is-dragging' : '';
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !pointerSort.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    const onBlur = () => cancel();
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
      cancel();
    };
  }, []);

  return { start, move, end, finish, cancelForViews, dropClass, draggingClass };
}
