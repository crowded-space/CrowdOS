import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface resizeHandleProps {
  orientation: 'horizontal' | 'vertical';
  ariaLabel: string;
  valueNow: number;
  valueMin: number;
  valueMax: number;
  onDragStart?: () => void;
  onDragDelta: (deltaPx: number, clientPos: number) => void;
  onDragEnd?: () => void;
  onStep?: (deltaPx: number) => void;
  onReset?: () => void;
  className?: string;
}

interface dragState {
  pointerId: number;
  startPos: number;
  target: HTMLElement | null;
  prevUserSelect: string;
  prevCursor: string;
}

const STEP_PX = 16;
const LARGE_STEP_PX = 48;

/**
 * Reusable accessible resize handle (`role="slider"`) with pointer capture,
 * rAF-coalesced drag updates, body cursor/selection lock, and keyboard support.
 */
export function ResizeHandle({
  orientation,
  ariaLabel,
  valueNow,
  valueMin,
  valueMax,
  onDragStart,
  onDragDelta,
  onDragEnd,
  onStep,
  onReset,
  className = '',
}: resizeHandleProps): React.JSX.Element {
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<dragState | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<{ deltaPx: number; clientPos: number } | null>(null);

  const onDragDeltaRef = useRef(onDragDelta);
  onDragDeltaRef.current = onDragDelta;
  const onDragEndRef = useRef(onDragEnd);
  onDragEndRef.current = onDragEnd;

  const cleanupDrag = useCallback((flushPending: boolean) => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    const drag = dragRef.current;
    if (!drag) return;

    if (flushPending && pendingMoveRef.current) {
      const pending = pendingMoveRef.current;
      pendingMoveRef.current = null;
      onDragDeltaRef.current(pending.deltaPx, pending.clientPos);
    } else {
      pendingMoveRef.current = null;
    }

    try {
      if (drag.target?.hasPointerCapture?.(drag.pointerId)) {
        drag.target.releasePointerCapture(drag.pointerId);
      }
    } catch {
      // Ignore release errors when element is already detached.
    }

    if (typeof document !== 'undefined') {
      document.body.style.userSelect = drag.prevUserSelect;
      document.body.style.cursor = drag.prevCursor;
    }

    dragRef.current = null;
    setIsDragging(false);
    onDragEndRef.current?.();
  }, []);

  useEffect(() => {
    return () => {
      cleanupDrag(false);
    };
  }, [cleanupDrag]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();

      const target = e.currentTarget;
      try {
        target.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore capture errors on synthetic events.
      }

      const prevUserSelect = typeof document !== 'undefined' ? document.body.style.userSelect : '';
      const prevCursor = typeof document !== 'undefined' ? document.body.style.cursor : '';
      if (typeof document !== 'undefined') {
        document.body.style.userSelect = 'none';
        document.body.style.cursor = orientation === 'vertical' ? 'row-resize' : 'col-resize';
      }

      dragRef.current = {
        pointerId: e.pointerId,
        startPos: orientation === 'vertical' ? e.clientY : e.clientX,
        target,
        prevUserSelect,
        prevCursor,
      };
      setIsDragging(true);
      onDragStart?.();
    },
    [orientation, onDragStart],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || e.pointerId !== drag.pointerId) return;

      const clientPos = orientation === 'vertical' ? e.clientY : e.clientX;
      const deltaPx = clientPos - drag.startPos;
      pendingMoveRef.current = { deltaPx, clientPos };

      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          const pending = pendingMoveRef.current;
          if (pending && dragRef.current) {
            pendingMoveRef.current = null;
            onDragDeltaRef.current(pending.deltaPx, pending.clientPos);
          }
        });
      }
    },
    [orientation],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current || e.pointerId !== dragRef.current.pointerId) return;
      cleanupDrag(true);
    },
    [cleanupDrag],
  );

  const handlePointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current || e.pointerId !== dragRef.current.pointerId) return;
      cleanupDrag(false);
    },
    [cleanupDrag],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? LARGE_STEP_PX : STEP_PX;

      if (orientation === 'vertical') {
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          onStep?.(step);
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          onStep?.(-step);
          return;
        }
      } else {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          onStep?.(step);
          return;
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          onStep?.(-step);
          return;
        }
      }

      if (e.key === 'Home') {
        e.preventDefault();
        onStep?.(valueMin - valueNow);
        return;
      }

      if (e.key === 'End') {
        e.preventDefault();
        onStep?.(valueMax - valueNow);
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        onReset?.();
      }
    },
    [orientation, onStep, onReset, valueMin, valueMax, valueNow],
  );

  const isVertical = orientation === 'vertical';
  const positionClass = /\b(absolute|fixed|sticky|static)\b/.test(className) ? '' : 'relative';
  const displayClass = /\b(hidden|block|inline-flex|grid)\b/.test(className) ? '' : 'flex';
  const sizeClass = isVertical
    ? (/\bh-/.test(className) ? 'w-full' : 'h-2 w-full')
    : (/\bw-/.test(className) ? 'h-full' : 'w-2 h-full');
  const baseClass = [
    'group',
    positionClass,
    displayClass,
    sizeClass,
    'shrink-0 touch-none select-none items-center justify-center focus:outline-none',
    isVertical ? 'cursor-row-resize' : 'cursor-col-resize',
  ].filter(Boolean).join(' ');

  const indicatorSizeClass = isVertical ? 'h-[2px] w-full' : 'w-[2px] h-full';
  const indicatorStateClass = isDragging
    ? 'bg-indigo-500/60 opacity-100'
    : 'bg-indigo-500/60 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100';

  return (
    <div
      role="slider"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label={ariaLabel}
      aria-valuemin={Math.round(valueMin)}
      aria-valuemax={Math.round(valueMax)}
      aria-valuenow={Math.round(valueNow)}
      data-dragging={isDragging ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => onReset?.()}
      className={`${baseClass} ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none transition-opacity duration-150 ${indicatorSizeClass} ${indicatorStateClass}`}
      />
    </div>
  );
}

export default ResizeHandle;
