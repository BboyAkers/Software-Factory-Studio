import { write } from '../../../api/endpoints';
import { useApiMutation } from '../../../api/mutations';
import type {
  CreateCustomProviderRequest,
  CustomProviderMutationResponse,
  ProviderGatewayView,
  UpdateCustomProviderRequest,
} from '../../../contracts';
import { keys } from '../../../domain/queryKeys';

const invalidateProviderQueries = (projectId: string) => [
  keys.integrations(projectId),
  keys.providerGateway(projectId),
  keys.agents(projectId),
  keys.models(projectId),
  keys.fleetStats(projectId),
  keys.auditAll(projectId),
];

export function useCreateCustomProviderMutation() {
  return useApiMutation<CreateCustomProviderRequest, CustomProviderMutationResponse>({
    call: (body) => write.providerGateway.createCustom(body),
    invalidate: invalidateProviderQueries,
    success: (data) =>
      `Added ${data.provider.name} and activated its models for your agent fleet.`,
    subject: (vars) => `${vars.name} provider`,
    errorToast: false,
  });
}

export interface UpdateCustomProviderVars {
  id: string;
  body: UpdateCustomProviderRequest;
  providerName: string;
}

export function useUpdateCustomProviderMutation() {
  return useApiMutation<UpdateCustomProviderVars, CustomProviderMutationResponse>({
    call: ({ id, body }) => write.providerGateway.updateCustom(id, body),
    invalidate: invalidateProviderQueries,
    success: (data) => `Updated custom provider ${data.provider.name}.`,
    subject: ({ providerName }) => `${providerName} provider`,
    errorToast: false,
  });
}

export interface DeleteCustomProviderVars {
  id: string;
  providerName: string;
}

export function useDeleteCustomProviderMutation() {
  return useApiMutation<DeleteCustomProviderVars, ProviderGatewayView>({
    call: ({ id }) => write.providerGateway.deleteCustom(id),
    invalidate: invalidateProviderQueries,
    success: (_data, vars) => `Removed custom provider ${vars.providerName}.`,
    subject: ({ providerName }) => `${providerName} provider`,
  });
}
