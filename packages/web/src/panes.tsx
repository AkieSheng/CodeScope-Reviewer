import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { useLocale } from './i18n';

const defaults = { left: 240, right: 340, split: 50 };
const handle = 5;
const centerMin = 320;
const leftMin = 160;
const rightMin = 260;
const overlayBelow = leftMin + rightMin + centerMin + 2 * handle;
type Pane = keyof typeof defaults;
type Bounds = { min: number; max: number };
type RailWidths = { left: number; right: number };
const clamp = (value: number, { min, max }: Bounds) => Math.min(max, Math.max(min, value));

function readSize(pane: Pane) {
  try {
    const stored = localStorage.getItem(`codescope.pane.${pane}`);
    if (stored?.trim() && Number.isFinite(Number(stored))) return Number(stored);
  } catch {}
  return defaults[pane];
}

function saveSize(pane: Pane, value: number) {
  try { localStorage.setItem(`codescope.pane.${pane}`, String(value)); } catch {}
}

function PaneDivider({ pane, value, bounds, onResize }: {
  pane: Pane; value: number; bounds: Bounds; onResize: (value: number, commit: boolean) => void;
}) {
  const { t } = useLocale();
  const label = t(pane === 'left' ? 'resizeLeft' : pane === 'right' ? 'resizeRight' : 'resizeSplit');
  const drag = useRef<{ id: number; x: number; start: number; scale: number; value: number }>(null);
  const [dragging, setDragging] = useState(false);

  return <div
    className={`pane-divider divider-${pane}${dragging ? ' dragging' : ''}`}
    role="separator" aria-orientation="vertical" aria-label={label}
    aria-valuemin={bounds.min} aria-valuemax={bounds.max} aria-valuenow={value} tabIndex={0}
    onPointerDown={(event) => {
      if (event.button !== 0 || drag.current) return;
      event.preventDefault();
      const parent = event.currentTarget.parentElement!;
      const scale = pane === 'split' ? 100 / Math.max(1, parent.clientWidth - handle) : pane === 'right' ? -1 : 1;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, x: event.clientX, start: value, scale, value };
      setDragging(true);
    }}
    onPointerMove={(event) => {
      const active = drag.current;
      if (!active || active.id !== event.pointerId) return;
      const size = active.start + (event.clientX - active.x) * active.scale;
      const next = clamp(pane === 'split' ? Math.round(size * 10) / 10 : Math.round(size), bounds);
      if (next === active.value) return;
      active.value = next;
      onResize(next, false);
    }}
    onLostPointerCapture={(event) => {
      const active = drag.current;
      if (!active || active.id !== event.pointerId) return;
      drag.current = null;
      setDragging(false);
      if (active.value !== active.start) onResize(clamp(active.value, bounds), true);
    }}
    onDoubleClick={() => onResize(clamp(defaults[pane], bounds), true)}
    onKeyDown={(event) => {
      const step = pane === 'split' ? 2 : pane === 'right' ? -16 : 16;
      const next = { ArrowLeft: value - step, ArrowRight: value + step, Home: bounds.min,
        End: bounds.max, Enter: defaults[pane] }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      onResize(clamp(next, bounds), true);
    }}
  />;
}

function workspaceBounds(width: number, showLeft: boolean, showRight: boolean) {
  const overlay = width < overlayBelow;
  const leftLimit = Math.floor(Math.min(560, width * 0.45));
  const rightLimit = Math.floor(Math.min(680, width * 0.5));
  const minLeft = Math.min(leftMin, leftLimit);
  const minRight = Math.min(rightMin, rightLimit);
  const budget = width - centerMin - handle * (Number(showLeft) + Number(showRight));
  return { overlay, minLeft, minRight, leftLimit, rightLimit, budget };
}

function fitWorkspace(width: number, preferred: RailWidths, showLeft: boolean, showRight: boolean): RailWidths {
  const { overlay, minLeft, minRight, leftLimit, rightLimit, budget } = workspaceBounds(width, showLeft, showRight);
  const left = clamp(preferred.left, { min: minLeft, max: overlay ? leftLimit : Math.min(leftLimit, budget - (showRight ? minRight : 0)) });
  const right = clamp(preferred.right, { min: minRight, max: overlay ? rightLimit : Math.min(rightLimit, budget - (showLeft ? left : 0)) });
  return { left, right };
}

export function Workspace({ sidebar, inspector, children }: { sidebar?: ReactNode; inspector?: ReactNode; children: ReactNode }) {
  const showLeft = !!sidebar;
  const showRight = !!inspector;
  const [width, setWidth] = useState(() => window.innerWidth);
  const preferred = useRef<RailWidths>(null);
  preferred.current ??= { left: readSize('left'), right: readSize('right') };
  const [sizes, setSizes] = useState(() => fitWorkspace(width, preferred.current!, showLeft, showRight));
  useLayoutEffect(() => {
    function fit() {
      setWidth(window.innerWidth);
      setSizes(fitWorkspace(window.innerWidth, preferred.current!, showLeft, showRight));
    }
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [showLeft, showRight]);

  const { overlay, minLeft, minRight, leftLimit, rightLimit, budget } = workspaceBounds(width, showLeft, showRight);
  function resize(pane: keyof RailWidths, value: number, commit: boolean) {
    setSizes((previous) => previous[pane] === value ? previous : { ...previous, [pane]: value });
    if (commit) {
      preferred.current![pane] = value;
      saveSize(pane, value);
    }
  }

  return <div className={`workspace${showLeft ? '' : ' hide-left'}${showRight ? '' : ' hide-right'}${overlay ? ' overlay-rails' : ''}`}
    style={{ '--left-width': `${sizes.left}px`, '--right-width': `${sizes.right}px` } as CSSProperties}>
    {sidebar}
    {showLeft && <PaneDivider pane="left" value={sizes.left} bounds={{
      min: minLeft, max: overlay ? leftLimit : Math.min(leftLimit, budget - (showRight ? sizes.right : 0)),
    }} onResize={(value, commit) => resize('left', value, commit)} />}
    {children}
    {showRight && <PaneDivider pane="right" value={sizes.right} bounds={{
      min: minRight, max: overlay ? rightLimit : Math.min(rightLimit, budget - (showLeft ? sizes.left : 0)),
    }} onResize={(value, commit) => resize('right', value, commit)} />}
    {inspector}
  </div>;
}

const splitBounds = { min: 25, max: 75 };

export function EditorPanes({ code, graph, split }: { code?: ReactNode; graph?: ReactNode; split: boolean }) {
  const [size, setSize] = useState(() => clamp(readSize('split'), splitBounds));
  return <div className={`editor-body${split ? ' editor-split' : ''}`}
    style={split ? { gridTemplateColumns: `minmax(0, ${size}fr) ${handle}px minmax(0, ${100 - size}fr)` } : undefined}>
    {code}
    {split && <PaneDivider pane="split" value={size} bounds={splitBounds} onResize={(value, commit) => {
      setSize(value);
      if (commit) saveSize('split', value);
    }} />}
    {graph}
  </div>;
}
