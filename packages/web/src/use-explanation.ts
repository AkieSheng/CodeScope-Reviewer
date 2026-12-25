import { useEffect, useRef, useState } from 'react';
import type { ExplainConventionNote, ExplainRequest, ExplainStep, ExplainStreamEvent, ExplainSummary, SliceResponse } from '@codescope/shared';
import { streamExplain } from './api';

export interface Explanation {
  id: number;
  input: ExplainRequest;
  pending: boolean;
  slice?: SliceResponse;
  summary?: ExplainSummary;
  steps: ExplainStep[];
  findings: ExplainConventionNote[];
  raw?: string;
  error?: Extract<ExplainStreamEvent, { type: 'error' }>;
  requestFailure?: unknown;
  model?: string;
  cached?: boolean;
}

export function useExplanation() {
  const [items, setItems] = useState<Explanation[]>([]);
  const [active, setActive] = useState<number>();
  const [pinned, setPinned] = useState(false);
  const request = useRef<{ id: number; controller: AbortController }>(null);
  const nextId = useRef(0);

  useEffect(() => () => request.current?.controller.abort(), []);

  function update(id: number, change: (item: Explanation) => Explanation) {
    setItems((previous) => previous.map((item) => item.id === id ? change(item) : item));
  }

  function start(input: ExplainRequest, replace = false) {
    const previous = request.current;
    if (previous) {
      previous.controller.abort();
      update(previous.id, (item) => ({ ...item, pending: false }));
    }
    const id = replace && active !== undefined ? active : ++nextId.current;
    const controller = new AbortController();
    request.current = { id, controller };
    setActive(id);
    setItems((history) => [{ id, input, pending: true, steps: [], findings: [],
      slice: replace ? history.find((item) => item.id === id)?.slice : undefined },
    ...history.filter((item) => item.id !== id)].slice(0, 10));
    void streamExplain(input, controller, (event) => {
      if (controller.signal.aborted) return;
      update(id, (item) => {
        switch (event.type) {
          case 'skeleton': return { ...item, slice: { skeleton: event.skeleton, context: event.context } };
          case 'summary': return { ...item, summary: event.summary, findings: [...item.findings, ...(event.summary.findings ?? [])] };
          case 'step': return { ...item, steps: [...item.steps, event.step] };
          case 'finding': return { ...item, findings: [...item.findings, event.finding] };
          case 'raw': return { ...item, raw: event.text };
          case 'error': return { ...item, error: event, pending: false };
          case 'done': return { ...item, pending: false, model: event.model, cached: event.cached };
        }
      });
    }).catch((error: Error) => {
      if (!controller.signal.aborted) update(id, (item) => ({
        ...item, pending: false, requestFailure: error,
      }));
    }).finally(() => {
      if (request.current?.controller === controller) {
        request.current = null;
        update(id, (item) => ({ ...item, pending: false }));
      }
    });
  }

  return { items, current: items.find(({ id }) => id === active), select: setActive, start, pinned, setPinned };
}
