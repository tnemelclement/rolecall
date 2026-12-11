/**
 * In-memory event bus. Testers emit named events and wait for them; the bus knows which tester
 * promised which event, so a waiter is released with an error as soon as every tester that could
 * emit the event has finished without emitting it (no silent deadlock).
 *
 * An event can carry a `key` (an order number): a waiter that gives a key only gets the event
 * with that key, so two customers each get the shipping notice of their own order.
 */

export type BusEvent = { name: string; from: string; key?: string; data: unknown; at: string }

/** An awaited event; `key` set means "only the occurrence with this key". */
export type WantedEvent = { name: string; key?: string }

export type WaitResult =
  | { ok: true; events: BusEvent[] }
  | { ok: false; reason: 'timeout' | 'never'; missing: string[] }

type Waiter = { wanted: WantedEvent[]; resolve: (r: WaitResult) => void; timer: NodeJS.Timeout }

export class Bus {
  readonly events: BusEvent[] = []
  private readonly finished = new Set<string>()
  /** "tester:event" pairs whose phase ended: that tester will not emit the event any more. */
  private readonly closed = new Set<string>()
  private waiters: Waiter[] = []

  private readonly emitters: Map<string, string[]>

  /** @param emitters event name → ids of the testers whose phases declare it in `emits` */
  constructor(emitters: Map<string, string[]>) {
    this.emitters = emitters
  }

  emit(name: string, from: string, data: unknown, key?: string): BusEvent {
    const event: BusEvent = {
      name,
      from,
      ...(key ? { key } : {}),
      data,
      at: new Date().toISOString(),
    }
    this.events.push(event)
    this.settle()
    return event
  }

  /** A resume: the events of the original run, as they were (same keys, same times). */
  restore(events: BusEvent[]): void {
    this.events.push(...events)
    this.settle()
  }

  /** Marks a tester as finished: events it never emitted can no longer arrive from it. */
  finish(testerId: string): void {
    this.finished.add(testerId)
    this.settle()
  }

  /** Called when a tester's phase ends: the events it promised there can no longer come from it. */
  close(testerId: string, names: string[]): void {
    for (const name of names) this.closed.add(`${testerId}:${name}`)
    this.settle()
  }

  /** Resolves when every wanted event has been emitted at least once (latest occurrence returned). */
  wait(wanted: WantedEvent[], timeoutMs: number): Promise<WaitResult> {
    return new Promise((resolve) => {
      const waiter: Waiter = {
        wanted,
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter)
          resolve({ ok: false, reason: 'timeout', missing: this.missing(wanted).map(label) })
        }, timeoutMs),
      }
      this.waiters.push(waiter)
      this.settle()
    })
  }

  private find(w: WantedEvent): BusEvent | undefined {
    return this.events.findLast((e) => e.name === w.name && (!w.key || e.key === w.key))
  }

  private missing(wanted: WantedEvent[]): WantedEvent[] {
    return wanted.filter((w) => !this.find(w))
  }

  /** An event is impossible when it has not happened and none of its emitters can still emit it. */
  private impossible(name: string): boolean {
    const by = this.emitters.get(name) ?? []
    return by.every((id) => this.finished.has(id) || this.closed.has(`${id}:${name}`))
  }

  private settle(): void {
    this.waiters = this.waiters.filter((w) => {
      const missing = this.missing(w.wanted)
      let result: WaitResult | undefined
      if (missing.length === 0)
        result = { ok: true, events: w.wanted.map((x) => this.find(x) as BusEvent) }
      else if (missing.some((m) => this.impossible(m.name)))
        result = { ok: false, reason: 'never', missing: missing.map(label) }
      if (!result) return true
      clearTimeout(w.timer)
      w.resolve(result)
      return false
    })
  }
}

const label = (w: WantedEvent) => (w.key ? `${w.name} (key ${w.key})` : w.name)
