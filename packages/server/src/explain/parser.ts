import type { ExplainStreamEvent } from '@codescope/shared';
import { z } from 'zod';

const lineRange = z.tuple([z.int(), z.int()]);
export const explainFindingSchema = z.strictObject({
  kind: z.enum(['convention', 'risk']), text: z.string().trim().min(1), lines: lineRange.optional(),
});
export const explainSummarySchema = z.strictObject({
  purpose: z.string(), inputs: z.array(z.string()), effects: z.array(z.string()), externals: z.array(z.string()),
  findings: z.array(explainFindingSchema).optional(),
});
export const explainStepSchema = z.strictObject({
  lines: lineRange, label: z.string(), logic: z.string(), diffRowIds: z.array(z.string()).optional(),
});

const summaryObject = explainSummarySchema.extend({ type: z.literal('summary').optional() });
const stepObject = explainStepSchema.extend({ type: z.literal('step').optional() });
const summaryEvent = z.strictObject({ type: z.literal('summary'), summary: explainSummarySchema });
const stepEvent = z.strictObject({ type: z.literal('step'), step: explainStepSchema });
const findingObject = explainFindingSchema.extend({ type: z.literal('finding') });
const findingEvent = z.strictObject({ type: z.literal('finding'), finding: explainFindingSchema });
type StructuredEvent = Extract<ExplainStreamEvent, { type: 'summary' | 'step' | 'finding' }>;

const structuredObject = z.union([
  summaryEvent, stepEvent, findingEvent,
  summaryObject.transform(({ type, ...summary }): StructuredEvent => ({ type: 'summary', summary })),
  stepObject.transform(({ type, ...step }): StructuredEvent => ({ type: 'step', step })),
  findingObject.transform(({ type, ...finding }): StructuredEvent => ({ type: 'finding', finding })),
]);

export class IncrementalJsonScanner {
  private object = '';
  private depth = 0;
  private inString = false;
  private escaped = false;
  private bytes = 0;
  private previous = '';

  *push(chunk: string): IterableIterator<StructuredEvent> {
    for (const char of chunk) {
      const bytes = Buffer.byteLength(char);
      if (this.bytes + bytes > 65_536 || (this.inString && /[\r\n]/.test(char)) ||
        (char === '{' && !this.inString && this.depth > 0 && !/[:[,]/.test(this.previous))) {
        this.object = '';
        this.depth = this.bytes = 0;
        this.inString = this.escaped = false;
      }
      if (this.depth === 0 && char !== '{') continue;
      this.object += char;
      this.bytes += bytes;
      if (!/\s/.test(char)) this.previous = char;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (char === '\\') this.escaped = true;
        else if (char === '"') this.inString = false;
      } else if (char === '"') this.inString = true;
      else if (char === '{') this.depth++;
      else if (char === '}' && --this.depth === 0) {
        let value: unknown;
        try {
          value = JSON.parse(this.object);
        } catch {
          // Model output may include prose or malformed objects between valid objects.
        }
        this.object = '';
        this.bytes = 0;
        const parsed = structuredObject.safeParse(value);
        if (parsed.success) yield parsed.data;
      }
    }
  }
}

export function hasRelativeStepLines(step: { lines?: [number, number] }, selStart: number, selEnd: number): boolean {
  return step.lines?.every((line) => line >= 1 && line < selStart && line <= selEnd - selStart + 1) ?? true;
}

export function normalizeStepLines<T extends { lines?: [number, number] }>(
  steps: readonly T[], selStart: number, selEnd: number, clampStart: number, clampEnd: number,
): T[] {
  const offset = selStart > 1 && steps.every((step) => hasRelativeStepLines(step, selStart, selEnd)) ? selStart - 1 : 0;
  const clamp = (line: number) => Math.min(clampEnd, Math.max(clampStart, line + offset));
  return steps.map((step) => {
    if (!step.lines) return step;
    const [a, b] = step.lines.map(clamp) as [number, number];
    return { ...step, lines: [Math.min(a, b), Math.max(a, b)] };
  });
}
