import assert from 'node:assert/strict'
import process from 'node:process'
import test from 'node:test'

import { BoundedEventQueue } from '../../../../../../.pulk/scripts/ai/balancer/events/queue.mts'
import { EventStateStore } from '../../../../../../.pulk/scripts/ai/balancer/events/store.mts'
import type { OrchestrationEvent } from '../../../../../../.pulk/scripts/ai/balancer/events/types.mts'
import { initializePulkStateSchema } from '../../../../../../.pulk/scripts/state/schema.mts'

function createStore(t: test.TestContext): EventStateStore {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(':memory:')
  initializePulkStateSchema(db)
  t.after(() => db.close())
  return new EventStateStore({ database: () => db })
}

const SAMPLE_EVENT: OrchestrationEvent = {
  id: 'evt-queue-1',
  ownerActive: false,
  ownerId: 'owner-1',
  repository: 'pulk',
  source: 'external',
  summary: 'Low urgency event',
  taskId: 'task-1',
  type: 'email',
  urgency: 'low',
}

test('BoundedEventQueue enqueues, claims due items, releases, and acknowledges', t => {
  const store = createStore(t)
  const queue = new BoundedEventQueue(store)

  const now = Date.now()
  assert.equal(queue.enqueue(SAMPLE_EVENT, now + 100, 10_000), true)
  assert.deepEqual(queue.claimDue(now), [])

  const claimed = queue.claimDue(now + 200)
  assert.equal(claimed.length, 1)
  assert.equal(claimed[0]?.eventId, 'evt-queue-1')

  queue.release('evt-queue-1')
  const reclaimed = queue.claimDue(now + 300)
  assert.equal(reclaimed.length, 1)

  assert.equal(queue.acknowledge('evt-queue-1', now + 400), true)
  assert.equal(queue.acknowledge('evt-queue-1'), false)
  assert.deepEqual(queue.claimDue(), [])

  const secondEvent: OrchestrationEvent = {
    ...SAMPLE_EVENT,
    id: 'evt-queue-2',
  }
  assert.equal(queue.enqueue(secondEvent, 5000, 10_000, 1000), true)
  assert.equal(queue.claimDue(5000).length, 1)
  assert.equal(queue.acknowledge('evt-queue-2'), true)
})
