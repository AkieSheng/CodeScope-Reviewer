import ELK from 'elkjs/lib/elk.bundled.js';
import type { EgoGraph } from '@codescope/shared';

const elk = new ELK();

self.onmessage = async ({ data: { id, graph, split } }: MessageEvent<{ id: number; graph: EgoGraph; split: boolean }>) => {
  try {
    const layout = await elk.layout({
      id: 'ego',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': split ? 'DOWN' : 'RIGHT',
        'elk.spacing.nodeNode': '24',
        'elk.layered.spacing.nodeNodeBetweenLayers': '64',
        'elk.edgeRouting': 'ORTHOGONAL',
      },
      children: graph.nodes.map(({ id }) => ({ id, width: 188, height: 60 })),
      edges: graph.edges.map(({ id, source, target }) => ({ id, sources: [source], targets: [target] })),
    });
    self.postMessage({ id, positions: Object.fromEntries(layout.children!.map(({ id, x, y }) => [id, { x, y }])) });
  } catch {
    self.postMessage({ id, error: true });
  }
};
