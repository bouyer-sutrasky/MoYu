import { useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react';

import styles from './ResizableConversation.module.css';

const widthKey = 'moyu.conversation.contentWidth';
const minimum = 640;
const gutterBudget = 176;

function readPreference() {
  try {
    const width = Number(window.localStorage.getItem(widthKey));
    return Number.isFinite(width) && width > 0 ? width : null;
  } catch {
    return null;
  }
}

function displayedWidth(column: number, preferred: number | null) {
  if (preferred === null) return Math.max(680, Math.min(column * 0.64, 920));
  return Math.min(Math.max(minimum, preferred), Math.max(minimum, column - gutterBudget));
}

type Gesture = {
  handle: HTMLDivElement;
  pointer: number;
  origin: number;
  startWidth: number;
  direction: number;
  nextWidth: number;
  frame: number | null;
};

export function ResizableConversation({
  hidden,
  enabled,
  children,
}: {
  hidden: boolean;
  enabled: boolean;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const preferred = useRef<number | null>(null);
  const gesture = useRef<Gesture | null>(null);

  useLayoutEffect(() => {
    const column = body.current;
    if (!enabled || hidden || !column) return;
    preferred.current = readPreference();
    const observer = new ResizeObserver(publish);
    function publish() {
      if (!column) return;
      const width = displayedWidth(
        column.clientWidth,
        gesture.current?.nextWidth ?? preferred.current,
      );
      column.style.setProperty('--conversation-width', width + 'px');
    }
    publish();
    observer.observe(column);
    return () => {
      observer.disconnect();
      const active = gesture.current;
      if (active?.frame != null) cancelAnimationFrame(active.frame);
      gesture.current = null;
      column.style.removeProperty('--conversation-width');
    };
  }, [enabled, hidden]);

  function begin(event: PointerEvent<HTMLDivElement>, direction: number) {
    const column = body.current;
    if (!column || gesture.current || event.button !== 0) return;
    const handle = event.currentTarget;
    const width = displayedWidth(column.clientWidth, preferred.current);
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.dataset.dragging = '';
    gesture.current = {
      handle,
      pointer: event.pointerId,
      origin: event.clientX,
      startWidth: width,
      direction,
      nextWidth: width,
      frame: null,
    };
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const handle = event.currentTarget;
    handle.style.setProperty(
      '--handle-y',
      event.clientY - handle.getBoundingClientRect().top + 'px',
    );
    const active = gesture.current;
    if (!active || event.pointerId !== active.pointer || handle !== active.handle) return;
    active.nextWidth = active.startWidth + (event.clientX - active.origin) * active.direction * 2;
    active.frame ??= requestAnimationFrame(() => {
      active.frame = null;
      const column = body.current;
      if (column) {
        column.style.setProperty(
          '--conversation-width',
          displayedWidth(column.clientWidth, active.nextWidth) + 'px',
        );
      }
    });
  }

  function end(event: PointerEvent<HTMLDivElement>, commit: boolean) {
    const active = gesture.current;
    const column = body.current;
    if (
      !column ||
      !active ||
      event.pointerId !== active.pointer ||
      event.currentTarget !== active.handle
    )
      return;
    gesture.current = null;
    delete active.handle.dataset.dragging;
    if (active.frame !== null) cancelAnimationFrame(active.frame);
    if (commit && event.clientX !== active.origin) {
      const width = active.startWidth + (event.clientX - active.origin) * active.direction * 2;
      preferred.current = displayedWidth(column.clientWidth, width);
      try {
        window.localStorage.setItem(widthKey, String(preferred.current));
      } catch {
        // Keep the live preference for the mounted conversation.
      }
    }
    column.style.setProperty(
      '--conversation-width',
      displayedWidth(column.clientWidth, preferred.current) + 'px',
    );
  }

  return (
    <div className={styles.body} hidden={hidden} ref={body}>
      {children}
      {enabled &&
        !hidden &&
        (['left', 'right'] as const).map((side) => (
          <div
            key={side}
            aria-hidden="true"
            data-width-handle={side}
            className={styles.handle}
            onPointerDown={(event) => begin(event, side === 'left' ? -1 : 1)}
            onPointerMove={move}
            onPointerUp={(event) => end(event, true)}
            onPointerCancel={(event) => end(event, false)}
            onLostPointerCapture={(event) => end(event, false)}
          />
        ))}
    </div>
  );
}
