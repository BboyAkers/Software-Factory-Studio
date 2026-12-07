import { useApiMutation } from '../../../api/mutations';
import { write } from '../../../api/endpoints';
import { keys } from '../../../domain/queryKeys';
import type { AgentCycleResult } from '../../../contracts';

export interface RunAgentVars {
  agentId: string;
  model?: string;
  prompt?: string;
}

export function useRunAgentMutation() {
  return useApiMutation<RunAgentVars, AgentCycleResult>({
    call: ({ agentId, model, prompt }) =>
      write.agent.run(agentId, model || prompt ? { ...(model ? { model } : {}), ...(prompt ? { prompt } : {}) } : undefined),
    invalidate: (projectId) => [
      keys.agents(projectId),
      keys.intake(projectId),
      keys.epics(projectId),
      keys.fleetStats(projectId),
      keys.workflows(projectId),
    ],
    success: (result) =>
      result.live && result.model
        ? `Live response from ${result.model} (${result.latencyMs ?? 0} ms · ${result.tokensUsed ?? 0} tokens).`
        : `Cycle completed: evaluated ${result.processed} items, filed ${result.filed} new issues.`,
    subject: ({ agentId }) => `Agent ${agentId}`,
  });
}
