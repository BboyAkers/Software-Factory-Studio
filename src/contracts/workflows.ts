import { z } from 'zod';
import { IsoSchema } from './common';

export const WorkflowEngineModeSchema = z.enum(['dbos-postgres', 'sqlite-fallback']);
export type WorkflowEngineMode = z.infer<typeof WorkflowEngineModeSchema>;

export const WorkflowStatusStringSchema = z.enum([
  'PENDING',
  'SUCCESS',
  'ERROR',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
  'CANCELLED',
  'ENQUEUED',
  'DELAYED',
  'SUSPENDED',
]);
export type WorkflowStatusString = z.infer<typeof WorkflowStatusStringSchema>;

export const WorkflowKindSchema = z.enum(['workpack', 'epic', 'agent-run', 'intake']);
export type WorkflowKind = z.infer<typeof WorkflowKindSchema>;

export const WorkflowStepRecordSchema = z.object({
  functionID: z.number().int(),
  name: z.string(),
  status: z.enum(['completed', 'failed', 'running']),
  output: z.unknown().optional(),
  error: z.string().nullable().optional(),
  childWorkflowID: z.string().nullable().optional(),
  startedAt: IsoSchema.nullable().optional(),
  completedAt: IsoSchema.nullable().optional(),
});
export type WorkflowStepRecord = z.infer<typeof WorkflowStepRecordSchema>;

export const WorkflowQueueRateLimitSchema = z.object({
  limitPerPeriod: z.number().int().positive(),
  periodSec: z.number().positive(),
});

export const WorkflowQueueStatusSchema = z.object({
  name: z.string(),
  agentId: z.string().nullable(),
  globalConcurrency: z.number().int().nullable(),
  workerConcurrency: z.number().int().nullable(),
  rateLimit: WorkflowQueueRateLimitSchema.nullable(),
  activeCount: z.number().int().nonnegative(),
  enqueuedCount: z.number().int().nonnegative(),
});
export type WorkflowQueueStatus = z.infer<typeof WorkflowQueueStatusSchema>;

export const WorkflowSummarySchema = z.object({
  workflowID: z.string(),
  projectId: z.string(),
  kind: WorkflowKindSchema,
  workflowName: z.string(),
  status: WorkflowStatusStringSchema,
  queueName: z.string().nullable(),
  agentId: z.string().nullable(),
  workpackId: z.string().nullable(),
  epicId: z.string().nullable(),
  priority: z.number().int(),
  recoveryAttempts: z.number().int().nonnegative(),
  parentWorkflowID: z.string().nullable(),
  forkedFrom: z.string().nullable(),
  phase: z.string().nullable(),
  stepsCount: z.number().int().nonnegative(),
  createdAt: IsoSchema,
  updatedAt: IsoSchema.nullable(),
  completedAt: IsoSchema.nullable(),
  error: z.string().nullable(),
  output: z.unknown().optional(),
});
export type WorkflowSummary = z.infer<typeof WorkflowSummarySchema>;

export const WorkflowDetailSchema = WorkflowSummarySchema.extend({
  steps: z.array(WorkflowStepRecordSchema),
  events: z.record(z.string(), z.unknown()).default({}),
  input: z.array(z.unknown()).optional(),
});
export type WorkflowDetail = z.infer<typeof WorkflowDetailSchema>;

export const DbosHealthSchema = z.object({
  mode: WorkflowEngineModeSchema,
  dbosInitialized: z.boolean(),
  appName: z.string(),
  appVersion: z.string(),
  systemDatabaseConfigured: z.boolean(),
  postgresConnected: z.boolean(),
  fallbackReason: z.string().nullable(),
  queues: z.array(WorkflowQueueStatusSchema),
  counts: z.object({
    pending: z.number().int().nonnegative(),
    enqueued: z.number().int().nonnegative(),
    success: z.number().int().nonnegative(),
    error: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
  }),
});
export type DbosHealth = z.infer<typeof DbosHealthSchema>;

export const ForkWorkflowRequestSchema = z.object({
  startStep: z.number().int().min(1).default(1),
  queueName: z.string().min(1).optional(),
});
export type ForkWorkflowRequest = z.infer<typeof ForkWorkflowRequestSchema>;
