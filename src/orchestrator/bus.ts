/**
 * In-memory event bus. Testers emit named events and wait for them; the bus knows which tester
 * promised which event, so a waiter is released with an error as soon as every tester that could
 * emit the event has finished without emitting it (no silent deadlock).
 */

export type BusEvent = { name: string; from: string; data: unknown; at: string }

export type WaitResult =
  | { ok: true; events: BusEvent[] }
  | { ok: false; reason: 'timeout' | 'never'; missing: string[] }

type Waiter = { names: string[]; resolve: (r: WaitResult) => void; timer: NodeJS.Timeout }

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

  emit(name: string, from: string, data: unknown): BusEvent {
    const event = { name, from, data, at: new Date().toISOString() }
    this.events.push(event)
    this.settle()
    return event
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

  /** Resolves when all `names` have been emitted at least once (latest occurrence returned). */
  wait(names: string[], timeoutMs: number): Promise<WaitResult> {
    return new Promise((resolve) => {
      const waiter: Waiter = {
        names,
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter)
          resolve({ ok: false, reason: 'timeout', missing: this.missing(names) })
        }, timeoutMs),
      }
      this.waiters.push(waiter)
      this.settle()
    })
  }

  private missing(names: string[]): string[] {
    return names.filter((n) => !this.events.some((e) => e.name === n))
  }

  /** An event is impossible when it has not happened and none of its emitters can still emit it. */
  private impossible(name: string): boolean {
    const by = this.emitters.get(name) ?? []
    return by.every((id) => this.finished.has(id) || this.closed.has(`${id}:${name}`))
  }

  private settle(): void {
    this.waiters = this.waiters.filter((w) => {
      const missing = this.missing(w.names)
      let result: WaitResult | undefined
      if (missing.length === 0) {
        const events = w.names.map((n) => this.events.findLast((e) => e.name === n) as BusEvent)
        result = { ok: true, events }
      } else if (missing.some((n) => this.impossible(n))) {
        result = { ok: false, reason: 'never', missing }
      }
      if (!result) return true
      clearTimeout(w.timer)
      w.resolve(result)
      return false
    })
  }
}
