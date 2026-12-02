import { useApiMutation } from '../../../api/mutations';
import { write } from '../../../api/endpoints';
import { keys } from '../../../domain/queryKeys';

export interface RotateProviderKeyVars {
  id: string;
  value: string;
  providerName?: string;
}

export function useRotateProviderKeyMutation() {
  return useApiMutation<RotateProviderKeyVars, undefined>({
    call: ({ id, value }) => write.integration.putKey(id, value),
    invalidate: (projectId) => [
      keys.integrations(projectId),
      keys.providerGateway(projectId),
      keys.agents(projectId),
      keys.models(projectId),
      keys.fleetStats(projectId),
      keys.auditAll(projectId),
    ],
    success: (_data, vars) =>
      `Verified & saved ${vars.providerName ?? vars.id} API key. Live ${vars.providerName ?? vars.id} models are now active for your agent fleet.`,
    subject: ({ providerName, id }) => `${providerName ?? id} API key`,
    errorToast: false,
  });
}
