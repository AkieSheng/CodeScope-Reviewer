import { useLocale } from '../i18n';
import { useEffect, useMemo, useState } from 'react';
import { Handle, MarkerType, Position, ReactFlow } from '@xyflow/react';
import type { Node, NodeProps, XYPosition } from '@xyflow/react';
import type { EgoGraph, EgoGraphKind, EgoGraphNode } from '@codescope/shared';
import '@xyflow/react/dist/style.css';
import { api, requestErrorText } from '../api';

const kinds = ['calls', 'types', 'files'] as const satisfies readonly EgoGraphKind[];
type Direction = 'upstream' | 'downstream';
type GraphNode = Node<{
  item: EgoGraphNode;
  split: boolean;
  open: (node: EgoGraphNode) => void;
  expand: (node: EgoGraphNode, direction: Direction) => void;
}, 'ego'>;

function EgoNode({ data: { item, split, open, expand } }: NodeProps<GraphNode>) {
  const { t } = useLocale();
  const location = `${item.filePath}:${item.line}`;
  return <div className={`ego-node ${item.role}${item.changed ? ' changed' : ''}${item.impacted ? ' impacted' : ''}`}>
    <Handle type="target" position={split ? Position.Top : Position.Left} isConnectable={false} />
    <button type="button" className="ego-node-link nodrag nopan" title={location} onClick={() => open(item)}>
      <strong className="truncate">{item.label}</strong>
      <span className="muted mono truncate">{location}</span>
    </button>
    {item.moreUp && <button type="button" className="ego-more upstream nodrag nopan" aria-label={t('expandUp', item.moreUp, item.label)}
      onClick={() => expand(item, 'upstream')}>+{item.moreUp}</button>}
    {item.moreDown && <button type="button" className="ego-more downstream nodrag nopan" aria-label={t('expandDown', item.moreDown, item.label)}
      onClick={() => expand(item, 'downstream')}>+{item.moreDown}</button>}
    <Handle type="source" position={split ? Position.Bottom : Position.Right} isConnectable={false} />
  </div>;
}

const nodeTypes = { ego: EgoNode };
let worker: Worker | undefined;
let sequence = 0;
type LayoutResult = { positions?: Record<string, XYPosition>; error?: boolean };

export default function GraphView({ kind, query, revision, split, onKind, onOpen, onExpand }: {
  kind: EgoGraphKind; query: string; revision: string; split: boolean;
  onKind: (kind: EgoGraphKind) => void; onOpen: (node: EgoGraphNode) => void;
  onExpand: (node: EgoGraphNode, direction: Direction, nextSkip?: number) => void;
}) {
  const { locale, t } = useLocale();
  const [result, setResult] = useState<{ key: string; graph?: EgoGraph; error?: Error }>();
  const [layout, setLayout] = useState<LayoutResult & { graph: EgoGraph; split: boolean }>();
  const key = `${revision}:${query}`;
  const graph = result?.key === key ? result.graph : undefined;
  const fetchError = result?.key === key ? result.error : undefined;
  useEffect(() => {
    if (!query) return;
    const abort = new AbortController();
    void api<EgoGraph>(`graph/ego?${query}`, { signal: abort.signal }).then((value) => {
      if (!abort.signal.aborted) setResult({ key, graph: value });
    }).catch((error: Error) => { if (!abort.signal.aborted) setResult({ key, error }); });
    return () => abort.abort();
  }, [key, query]);
  useEffect(() => {
    if (!graph) return;
    const instance = worker ??= new Worker(new URL('../workers/elk.worker.ts', import.meta.url), { type: 'module' });
    const id = ++sequence;
    const receive = ({ data }: MessageEvent<LayoutResult & { id: number }>) => {
      if (data.id === id) setLayout({ ...data, graph, split });
    };
    const fail = () => setLayout({ graph, split, error: true });
    instance.addEventListener('message', receive);
    instance.addEventListener('error', fail);
    instance.postMessage({ id, graph, split });
    return () => {
      instance.removeEventListener('message', receive);
      instance.removeEventListener('error', fail);
    };
  }, [graph, split]);

  const currentLayout = layout?.graph === graph && layout?.split === split ? layout : undefined;
  const positions = currentLayout?.positions;
  const nodes = useMemo<GraphNode[]>(() => graph && positions ? graph.nodes.map((item) => ({
    id: item.id, type: 'ego', position: positions[item.id]!, selectable: false,
    data: { item, split, open: onOpen, expand: (node, direction) =>
      onExpand(node, direction, direction === 'upstream' ? graph.nextSkipUp : graph.nextSkipDown) },
  })) : [], [graph, positions, split, onOpen, onExpand]);
  const focus = graph?.nodes.find(({ id }) => id === graph.focusId);
  return <section className={`graph-view${split ? ' vertical' : ''}`} aria-label={t('dependencyGraph')}>
    <div className="graph-toolbar">
      <div className="segmented" aria-label={t('graphKind')}>
        {kinds.map((id) => <button key={id} aria-pressed={kind === id}
          onClick={() => onKind(id)}>{t(id)}</button>)}
      </div>
      {focus && <span className="graph-focus truncate mono" title={focus.filePath}>{focus.label}</span>}
      {graph?.nodes.some(({ changed, impacted }) => changed || impacted) && <div className="graph-legend muted">
        <span className="changed">{t('changed')}</span><span className="impacted">{t('impacted')}</span>
      </div>}
      {graph?.truncated && <span className="muted" title={t('graphLimit')}>{t('nodes', 24)}</span>}
    </div>
    <div className="graph-canvas">
      {positions && graph ? <ReactFlow<GraphNode> key={String(split)} nodes={nodes} nodeTypes={nodeTypes}
        edges={graph.edges.map((edge) => ({ ...edge, type: 'smoothstep',
          ariaLabel: t('graphEdge', edge.source, edge.target), markerEnd: { type: MarkerType.ArrowClosed, width: 13, height: 13 } }))}
        ariaLabelConfig={{
          'node.a11yDescription.default': t('graphNodeHelp'),
          'node.a11yDescription.keyboardDisabled': t('graphNodeHelp'),
          'edge.a11yDescription.default': t('graphEdgeHelp'),
        }}
        fitView fitViewOptions={{ padding: 34, maxZoom: 1.15 }} minZoom={0.1} maxZoom={2}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} /> :
        <p className="pane-empty" role="status">{fetchError ? requestErrorText(fetchError, locale)
          : t(currentLayout?.error ? 'graphUnavailable' : query ? 'loadGraph' : 'selectFile')}</p>}
    </div>
  </section>;
}
