import type { HttpHandler } from 'msw/http';
import { ForkWorkflowRequestSchema } from '../../contracts';
import {
  cancelMockWorkflow,
  forkMockWorkflow,
  getMockWorkflowDetail,
  listMockWorkflows,
  mockDbosHealth,
  resumeMockWorkflow,
  startMockEpicWorkflow,
  startMockWorkpackWorkflow,
} from '../backend/workflows';
import type { Router } from '../http';

export function workflowHandlers(r: Router): HttpHandler[] {
  return [
    r.get('/workflows/health', ({ ps }) => mockDbosHealth(ps)),

    r.get('/workflows', ({ ps, query }) => {
      const limit = Number(query.get('limit')) || 100;
      return listMockWorkflows(ps, {
        kind: query.get('kind'),
        status: query.get('status'),
        agentId: query.get('agentId'),
        workpackId: query.get('workpackId'),
        epicId: query.get('epicId'),
        queueName: query.get('queueName'),
        limit,
      });
    }),

    r.get('/workflows/:id', ({ ps, params }) => getMockWorkflowDetail(ps, params.id ?? '')),

    r.post('/workflows/:id/cancel', { capability: 'workpack.cancel' }, ({ ps, actor, params }) =>
      cancelMockWorkflow(ps, params.id ?? '', actor),
    ),

    r.post('/workflows/:id/resume', { capability: 'workpack.pause' }, ({ ps, actor, params }) =>
      resumeMockWorkflow(ps, params.id ?? '', actor),
    ),

    r.post(
      '/workflows/:id/fork',
      { capability: 'workpack.fork', body: ForkWorkflowRequestSchema, status: 201 },
      ({ ps, actor, params, body }) =>
        forkMockWorkflow(ps, params.id ?? '', body.startStep, actor, body.queueName),
    ),

    r.post('/workpacks/:id/run', { capability: 'agent.run', status: 202 }, ({ ps, actor, params }) =>
      startMockWorkpackWorkflow(ps, params.id ?? '', actor),
    ),

    r.post('/epics/:id/run', { capability: 'epic.dispatch', status: 202 }, ({ ps, actor, params }) =>
      startMockEpicWorkflow(ps, params.id ?? '', actor),
    ),
  ];
}
