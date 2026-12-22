import { isRecord } from './json-record.js'

const SHARED_KEY = Symbol.for('pushary.extension.handled-events')

interface HandledEvent {
  readonly input: string
  readonly result: Promise<unknown>
}

type Handled = WeakMap<object, HandledEvent>

const sharedHandled = (): Handled => {
  const shared: Record<symbol, unknown> = globalThis as unknown as Record<symbol, unknown>
  const existing = shared[SHARED_KEY]
  if (existing instanceof WeakMap) return existing as Handled
  const created: Handled = new WeakMap()
  shared[SHARED_KEY] = created
  return created
}

const inputOf = (event: object): string => JSON.stringify(isRecord(event) ? event.input ?? null : null)

export const oncePerEvent = <Result>(event: object, handle: () => Promise<Result>): Promise<Result> => {
  const handled = sharedHandled()
  const input = inputOf(event)
  const earlier = handled.get(event)
  if (earlier !== undefined && earlier.input === input) return earlier.result as Promise<Result>
  const result = handle()
  handled.set(event, { input, result })
  return result
}
