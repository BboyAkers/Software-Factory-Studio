import { DBOS, type WorkflowQueue } from '@dbos-inc/dbos-sdk';
import type { Priority, WorkflowQueueStatus } from '../../src/contracts';
import { CAPACITY } from '../../src/domain/queue';

export interface QueueDefinition {
  name: string;
  agentId: string | null;
  globalConcurrency: number;
  workerConcurrency: number;
  rateLimit: { limitPerPeriod: number; periodSec: number } | null;
}

/**
 * Per-specialist DBOS workflow queues (TECHNICAL_SPEC §6.3) plus the
 * project-wide workpack admission queue capped at `CAPACITY = 8`.
 */
export const DBOS_QUEUE_DEFINITIONS: readonly QueueDefinition[] = [
  {
    name: 'q.workpacks',
    agentId: null,
    globalConcurrency: CAPACITY,
    workerConcurrency: CAPACITY,
    rateLimit: null,
  },
  {
    name: 'q.architect',
    agentId: 'architect-prime',
    globalConcurrency: 4,
    workerConcurrency: 4,
    rateLimit: { limitPerPeriod: 20, periodSec: 60 },
  },
  {
    name: 'q.codecraft',
    agentId: 'codecraft',
    globalConcurrency: CAPACITY,
    workerConcurrency: CAPACITY,
    rateLimit: { limitPerPeriod: 30, periodSec: 60 },
  },
  {
    name: 'q.gatekeeper',
    agentId: 'gatekeeper',
    globalConcurrency: 6,
    workerConcurrency: 6,
    rateLimit: null,
  },
  {
    name: 'q.secops',
    agentId: 'secops-vanguard',
    globalConcurrency: 4,
    workerConcurrency: 4,
    rateLimit: null,
  },
  {
    name: 'q.docuforge',
    agentId: 'docuforge',
    globalConcurrency: 4,
    workerConcurrency: 4,
    rateLimit: null,
  },
  {
    name: 'q.sentrywatch',
    agentId: 'sentrywatch',
    globalConcurrency: 2,
    workerConcurrency: 2,
    rateLimit: { limitPerPeriod: 10, periodSec: 60 },
  },
];

const AGENT_QUEUE_MAP: Record<string, string> = {
  'architect-prime': 'q.architect',
  codecraft: 'q.codecraft',
  gatekeeper: 'q.gatekeeper',
  'secops-vanguard': 'q.secops',
  docuforge: 'q.docuforge',
  sentrywatch: 'q.sentrywatch',
};

export function queueForAgent(agentId: string): string {
  return AGENT_QUEUE_MAP[agentId] ?? 'q.workpacks';
}

/**
 * Maps Studio workpack priority (and SLA escalation) to DBOS queue priority.
 * Lower DBOS priority integers are dequeued first (TECHNICAL_SPEC §5.1 rule 9).
 */
export function dbosPriorityFor(priority: Priority, escalatedAt?: string | null): number {
  if (priority === 'P0 Blocker' || Boolean(escalatedAt)) return 1;
  if (priority === 'P1 High') return 10;
  return 100;
}

const registeredQueues = new Map<string, WorkflowQueue>();

/**
 * Registers all Factory queues in the DBOS PostgreSQL system database.
 * Must be called after `await DBOS.launch()`.
 */
export async function registerDbosQueues(): Promise<Map<string, WorkflowQueue>> {
  registeredQueues.clear();
  for (const def of DBOS_QUEUE_DEFINITIONS) {
    const queue = await DBOS.registerQueue(def.name, {
      globalConcurrency: def.globalConcurrency,
      workerConcurrency: def.workerConcurrency,
      ...(def.rateLimit ? { rateLimit: def.rateLimit } : {}),
      onConflict: 'always_update',
    });
    registeredQueues.set(def.name, queue);
  }
  return registeredQueues;
}

export function getRegisteredDbosQueues(): Map<string, WorkflowQueue> {
  return registeredQueues;
}

// ---------------------------------------------------------------------------
// Fallback in-process queue semaphore (active when PostgreSQL is unavailable)
// ---------------------------------------------------------------------------

interface QueueLane {
  active: number;
  waiters: Array<{ priority: number; resolve: () => void }>;
}

const fallbackLanes = new Map<string, QueueLane>();

function laneOf(queueName: string): QueueLane {
  let lane = fallbackLanes.get(queueName);
  if (!lane) {
    lane = { active: 0, waiters: [] };
    fallbackLanes.set(queueName, lane);
  }
  return lane;
}

export async function withFallbackQueueSlot<T>(
  queueName: string,
  priority: number,
  fn: () => Promise<T>,
): Promise<T> {
  const def = DBOS_QUEUE_DEFINITIONS.find((q) => q.name === queueName);
  const limit = def?.workerConcurrency ?? CAPACITY;
  const lane = laneOf(queueName);

  if (lane.active >= limit) {
    await new Promise<void>((resolve) => {
      lane.waiters.push({ priority, resolve });
      lane.waiters.sort((a, b) => a.priority - b.priority);
    });
  }

  lane.active += 1;
  try {
    return await fn();
  } finally {
    lane.active = Math.max(0, lane.active - 1);
    const next = lane.waiters.shift();
    if (next) next.resolve();
  }
}

export function fallbackQueueCounts(queueName: string): { activeCount: number; enqueuedCount: number } {
  const lane = fallbackLanes.get(queueName);
  return {
    activeCount: lane?.active ?? 0,
    enqueuedCount: lane?.waiters.length ?? 0,
  };
}

export function buildQueueStatusList(
  countsByQueue: Map<string, { activeCount: number; enqueuedCount: number }>,
): WorkflowQueueStatus[] {
  return DBOS_QUEUE_DEFINITIONS.map((def) => {
    const counts = countsByQueue.get(def.name) ?? { activeCount: 0, enqueuedCount: 0 };
    return {
      name: def.name,
      agentId: def.agentId,
      globalConcurrency: def.globalConcurrency,
      workerConcurrency: def.workerConcurrency,
      rateLimit: def.rateLimit,
      activeCount: counts.activeCount,
      enqueuedCount: counts.enqueuedCount,
    };
  });
}
