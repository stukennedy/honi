import type { ContextProvider, ContextRequest } from './types.js';

export interface ContextOutcome {
  name: string;
  placement: 'turn' | 'system';
  outcome: 'ok' | 'empty' | 'timeout' | 'error';
  durationMs: number;
  text?: string;
  error?: unknown;
}

export interface GatheredContext {
  system: string;
  turn: string;
  outcomes: ContextOutcome[];
}

const TIMED_OUT = Symbol('timeout');

export function formatContextBlock(name: string, text: string): string {
  return `[${name}]\n${text.trim()}\n[End of ${name}]`;
}

async function runProvider(
  provider: ContextProvider,
  request: Omit<ContextRequest, 'signal'>,
): Promise<ContextOutcome> {
  const placement = provider.placement ?? 'turn';
  const started = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline =
    provider.timeoutMs === undefined
      ? undefined
      : new Promise<typeof TIMED_OUT>((resolve) => {
          timer = setTimeout(() => {
            controller.abort(new DOMException('Context provider timed out', 'TimeoutError'));
            resolve(TIMED_OUT);
          }, provider.timeoutMs);
        });
  const done = (outcome: ContextOutcome['outcome'], extra: Partial<ContextOutcome> = {}): ContextOutcome => ({
    name: provider.name,
    placement,
    outcome,
    durationMs: Date.now() - started,
    ...extra,
  });
  try {
    const work = Promise.resolve().then(() => provider.provide({ ...request, signal: controller.signal }));
    const result = await (deadline ? Promise.race([work, deadline]) : work);
    if (result === TIMED_OUT) {
      work.catch(() => undefined);
      return done('timeout');
    }
    const text = typeof result === 'string' ? result.trim() : '';
    return text ? done('ok', { text }) : done('empty');
  } catch (error) {
    return done('error', { error });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Run every provider at once and join their blocks by placement, in the
 * order the providers were configured, whatever order they finished in.
 */
export async function gatherContext(
  providers: readonly ContextProvider[],
  request: Omit<ContextRequest, 'signal'>,
): Promise<GatheredContext> {
  const outcomes = await Promise.all(providers.map((p) => runProvider(p, request)));
  const join = (placement: 'turn' | 'system') =>
    outcomes
      .filter((o) => o.placement === placement && o.outcome === 'ok')
      .map((o) => formatContextBlock(o.name, o.text!))
      .join('\n\n');
  return { system: join('system'), turn: join('turn'), outcomes };
}
