import { useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { write } from '../../../api/endpoints';
import { isQueued, useApiMutation } from '../../../api/mutations';
import { useIntegrations, useProjectId, useProviderGatewayQuery } from '../../../api/queries';
import { connectionStore, deriveConnection } from '../../../api/state';
import { useCan } from '../../../app/session';
import { useNow } from '../../../app/useNow';
import {
  Badge,
  Button,
  Card,
  Dialog,
  ErrorState,
  Icon,
  Input,
  Skeleton,
  StatusDot,
  cx,
} from '../../../components/ui';
import type {
  CreateCustomProviderRequest,
  CustomProviderConfig,
  Integration,
  ProviderGatewayView,
  UpdateCustomProviderRequest,
} from '../../../contracts';
import { relativeTime } from '../../../domain/format';
import {
  API_FORMAT_META,
  PROVIDER_ORDER,
  activateProviderForProject,
  getModelsForProvider,
  getProviderMeta,
  isBuiltInProvider,
  resolveActiveProvider,
  useProviderGateway,
  type ModelProviderId,
} from '../../../domain/providerModels';
import { keys } from '../../../domain/queryKeys';
import {
  useCreateCustomProviderMutation,
  useDeleteCustomProviderMutation,
  useUpdateCustomProviderMutation,
} from '../mutations/useCustomProviderMutations';
import { useRotateProviderKeyMutation } from '../mutations/useRotateProviderKeyMutation';
import { useToggleIntegrationMutation } from '../mutations/useToggleIntegrationMutation';
import { CustomProviderDialog } from './CustomProviderDialog';

export type { ModelProviderId };

const LOADING_SKELETON_CARD = (
  <Card className="p-6">
    <div className="flex items-center justify-between">
      <Skeleton className="h-4 w-36" />
      <Skeleton className="h-4 w-20" />
    </div>
    <Skeleton className="mt-3 h-4 w-3/4" />
    <div className="mt-5 flex gap-2">
      <Skeleton className="h-8 w-24 rounded-md" />
      <Skeleton className="h-8 w-24 rounded-md" />
      <Skeleton className="h-8 w-24 rounded-md" />
    </div>
    <div className="mt-5 flex items-center gap-3">
      <Skeleton className="h-10 flex-1 rounded-md" />
      <Skeleton className="h-10 w-24 rounded-md" />
    </div>
  </Card>
);

interface ImportProviderKeyFormValues {
  providerId: ModelProviderId;
  apiKey: string;
}

export function ModelProviderKeysCard() {
  const [showKey, setShowKey] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [customDialogOpen, setCustomDialogOpen] = useState(false);
  const [editingCustomProvider, setEditingCustomProvider] =
    useState<CustomProviderConfig | null>(null);
  const [confirmDeleteProvider, setConfirmDeleteProvider] =
    useState<CustomProviderConfig | null>(null);

  const projectId = useProjectId();
  const localGatewayState = useProviderGateway();

  const {
    data: integrations,
    isLoading: intLoading,
    error: intError,
    refetch: refetchIntegrations,
  } = useIntegrations();

  const { data: serverGateway } = useProviderGatewayQuery();
  const customProviders = useMemo(
    () => serverGateway?.customProviders ?? [],
    [serverGateway?.customProviders],
  );

  const allProviderIds = useMemo(
    (): ModelProviderId[] => [
      ...PROVIDER_ORDER,
      ...customProviders.map((c) => c.id),
    ],
    [customProviders],
  );

  const activeFleetProvider = useMemo(
    () =>
      serverGateway?.activeProvider ??
      resolveActiveProvider(
        projectId,
        integrations,
        undefined,
        localGatewayState,
        customProviders,
      ),
    [serverGateway?.activeProvider, projectId, integrations, localGatewayState, customProviders],
  );

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    clearErrors,
    resetField,
    formState: { errors },
  } = useForm<ImportProviderKeyFormValues>({
    defaultValues: {
      providerId: activeFleetProvider,
      apiKey: '',
    },
    mode: 'onSubmit',
  });

  useEffect(() => {
    setValue('providerId', activeFleetProvider);
  }, [activeFleetProvider, setValue]);

  const rawSelectedProvider = watch('providerId');
  const selectedProvider = allProviderIds.includes(rawSelectedProvider)
    ? rawSelectedProvider
    : activeFleetProvider;

  const now = useNow();
  const isOffline = deriveConnection(connectionStore.get(), now) === 'offline';
  const canManage = useCan('integration.manage');

  const rotateKeyMutation = useRotateProviderKeyMutation();
  const toggleMutation = useToggleIntegrationMutation();
  const createCustomMutation = useCreateCustomProviderMutation();
  const updateCustomMutation = useUpdateCustomProviderMutation();
  const deleteCustomMutation = useDeleteCustomProviderMutation();

  const switchProviderMutation = useApiMutation<
    { id: ModelProviderId; name: string },
    ProviderGatewayView
  >({
    call: ({ id }) => write.providerGateway.update({ activeProvider: id }),
    invalidate: (p) => [
      keys.providerGateway(p),
      keys.agents(p),
      keys.fleetStats(p),
    ],
    success: (_data, vars) => `Switched active fleet gateway to ${vars.name}.`,
    subject: ({ name }) => `${name} gateway`,
  });

  const providerIntegrationsById = useMemo((): Record<string, Integration> => {
    const byId = new Map<string, Integration>();
    for (const item of integrations ?? []) {
      byId.set(item.id, item);
    }
    const result: Record<string, Integration> = {};
    for (const id of allProviderIds) {
      const meta = getProviderMeta(id, customProviders);
      const keylessCustom = Boolean(meta.isCustom && meta.requiresApiKey === false);
      result[id] = byId.get(id) ?? {
        id,
        name: meta.name,
        category: 'Model provider',
        status: keylessCustom ? 'connected' : 'disconnected',
        enabled: keylessCustom,
        details: '',
        lastVerifiedAt: null,
        webhookUrl: null,
      };
    }
    return result;
  }, [integrations, allProviderIds, customProviders]);

  const selectedMeta = getProviderMeta(selectedProvider, customProviders);
  const selectedCustom = customProviders.find((c) => c.id === selectedProvider) ?? null;
  const selectedIntegration = providerIntegrationsById[selectedProvider] ?? {
    id: selectedProvider,
    name: selectedMeta.name,
    category: 'Model provider' as const,
    status: 'disconnected' as const,
    enabled: false,
    details: '',
    lastVerifiedAt: null,
    webhookUrl: null,
  };
  const isConnected =
    selectedIntegration.enabled && selectedIntegration.status === 'connected';
  const isActiveFleet = activeFleetProvider === selectedProvider;
  const providerModels = getModelsForProvider(
    selectedProvider,
    serverGateway?.modelsByProvider,
  );

  const handleSelectProvider = (providerId: ModelProviderId) => {
    setValue('providerId', providerId);
    clearErrors('apiKey');
    setSubmitError(null);
  };

  const handleActivateConnectedProvider = async () => {
    if (!canManage.allowed || isOffline || !isConnected || isActiveFleet) return;
    setSubmitError(null);
    try {
      await switchProviderMutation.mutateAsync({
        id: selectedProvider,
        name: selectedMeta.name,
      });
      activateProviderForProject(projectId, selectedProvider, undefined, providerModels);
    } catch {
      // handled by mutation toast
    }
  };

  const handleOpenAddCustom = () => {
    setEditingCustomProvider(null);
    setCustomDialogOpen(true);
  };

  const handleOpenEditCustom = (provider: CustomProviderConfig) => {
    setEditingCustomProvider(provider);
    setCustomDialogOpen(true);
  };

  const handleCreateCustomProvider = async (payload: CreateCustomProviderRequest) => {
    const res = await createCustomMutation.mutateAsync(payload);
    if (!isQueued(res)) {
      const createdId = res.provider.id;
      const models = res.gateway.modelsByProvider[createdId];
      activateProviderForProject(projectId, createdId, undefined, models);
      setValue('providerId', createdId);
      clearErrors('apiKey');
      setSubmitError(null);
    }
    setCustomDialogOpen(false);
  };

  const handleUpdateCustomProvider = async (
    id: string,
    payload: UpdateCustomProviderRequest,
  ) => {
    const res = await updateCustomMutation.mutateAsync({
      id,
      body: payload,
      providerName: payload.name ?? editingCustomProvider?.name ?? id,
    });
    if (!isQueued(res) && res.gateway.activeProvider === id) {
      activateProviderForProject(
        projectId,
        id,
        undefined,
        res.gateway.modelsByProvider[id],
      );
    }
    setCustomDialogOpen(false);
    setEditingCustomProvider(null);
  };

  const handleConfirmDeleteCustom = async () => {
    if (!confirmDeleteProvider) return;
    const target = confirmDeleteProvider;
    const res = await deleteCustomMutation.mutateAsync({
      id: target.id,
      providerName: target.name,
    });
    if (!isQueued(res)) {
      const nextActive = res.activeProvider;
      activateProviderForProject(
        projectId,
        nextActive,
        undefined,
        res.modelsByProvider[nextActive],
      );
      setValue('providerId', nextActive);
    }
    setConfirmDeleteProvider(null);
  };

  const onSubmit = async (values: ImportProviderKeyFormValues) => {
    if (!canManage.allowed || isOffline) return;

    const trimmed = values.apiKey.trim();
    const targetId = allProviderIds.includes(values.providerId)
      ? values.providerId
      : selectedProvider;
    const meta = getProviderMeta(targetId, customProviders);
    const targetIntegration = providerIntegrationsById[targetId];
    setSubmitError(null);

    try {
      await rotateKeyMutation.mutateAsync({
        id: targetId,
        value: trimmed,
        providerName: meta.name,
      });

      const targetModels = getModelsForProvider(targetId, serverGateway?.modelsByProvider);
      activateProviderForProject(projectId, targetId, undefined, targetModels);

      resetField('apiKey');
      setShowKey(false);

      if (targetIntegration && !targetIntegration.enabled) {
        await toggleMutation.mutateAsync({ id: targetId, enabled: true });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Could not verify ${meta.name} API key.`;
      setSubmitError(msg);
    }
  };

  if (intLoading) {
    return LOADING_SKELETON_CARD;
  }

  if (intError) {
    return (
      <Card className="p-6">
        <ErrorState
          error={intError}
          title="Could not load model provider keys"
          onRetry={() => {
            void refetchIntegrations();
          }}
        />
      </Card>
    );
  }

  const disabledReason = !canManage.allowed
    ? (canManage.reason ?? 'Requires Admin role')
    : isOffline
      ? 'Needs a connection'
      : undefined;

  const isCustomDialogSubmitting =
    createCustomMutation.isPending || updateCustomMutation.isPending;

  return (
    <>
      <Card className="p-6">
        {/* Top Header Row */}
        <div className="flex items-center justify-between gap-4">
          <div className="font-mono text-[12px] font-medium tracking-[0.14em] uppercase">
            <span className="text-on-surface-muted">// </span>
            <span className="text-fluent-success">MODEL ACCESS</span>
          </div>

          <div className="inline-flex items-center gap-2 font-mono text-[12px]">
            <StatusDot tone={isConnected ? 'success' : 'danger'} />
            <span className={isConnected ? 'text-fluent-success' : 'text-fluent-danger-text'}>
              {isConnected ? 'connected' : 'no key'}
            </span>
          </div>
        </div>

        {/* Description */}
        <p className="mt-2.5 text-[13px] leading-5 text-on-surface-variant">
          {selectedCustom ? (
            <>
              Custom {API_FORMAT_META[selectedCustom.apiFormat].shortLabel} gateway at{' '}
              <code className="font-mono text-[12px] text-on-surface">{selectedCustom.baseUrl}</code>.
              {' '}Models loaded ({providerModels.map((m) => m.shortLabel).join(', ')}) are available for all agents on the Fleet page.
            </>
          ) : (
            <>
              The crew runs on {selectedMeta.modelLabel} via your {selectedMeta.name} API key. Keys are verified live, encrypted server-side in SQLite, and immediately load {selectedMeta.name} models ({providerModels.map((m) => m.shortLabel).join(', ')}) for all agents on the Fleet page.
            </>
          )}
        </p>

        {/* Provider Selector Tabs + Add Custom Provider Action */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div
            role="radiogroup"
            aria-label="Model Provider"
            className="inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-fluent-border bg-black/25 p-1"
          >
            {allProviderIds.map((id) => {
              const meta = getProviderMeta(id, customProviders);
              const integration = providerIntegrationsById[id];
              const active = Boolean(integration?.enabled && integration.status === 'connected');
              const isSelected = selectedProvider === id;
              const isFleetActive = activeFleetProvider === id && active;

              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  onClick={() => handleSelectProvider(id)}
                  className={cx(
                    'focus-ring inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-[12px] font-medium transition-colors',
                    isSelected
                      ? 'bg-white/10 text-white shadow-xs'
                      : 'text-on-surface-variant hover:bg-white/[0.04] hover:text-white',
                  )}
                >
                  <StatusDot tone={active ? 'success' : 'danger'} />
                  <span>{meta.name}</span>
                  {meta.isCustom && !isFleetActive && (
                    <Badge tone="neutral" mono className="h-4 px-1 text-[10px]">
                      custom
                    </Badge>
                  )}
                  {isFleetActive && (
                    <Badge tone="success" mono className="h-4 px-1 text-[10px]">
                      active
                    </Badge>
                  )}
                </button>
              );
            })}
          </div>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            icon="add"
            disabled={!canManage.allowed || isOffline}
            disabledReason={disabledReason}
            onClick={handleOpenAddCustom}
          >
            Add custom provider
          </Button>
        </div>

        {/* Selected Provider Status */}
        <div className="mt-5 flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <Icon
              name={selectedCustom ? 'dns' : 'key'}
              size={20}
              className="mt-0.5 shrink-0 text-on-surface-variant"
            />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[15px] font-semibold text-white">
                  {selectedCustom ? selectedMeta.name : `${selectedMeta.name} API key`}
                </h3>
                {selectedCustom && (
                  <Badge tone="purple" mono className="h-4.5 px-1.5 text-[10px]">
                    {API_FORMAT_META[selectedCustom.apiFormat].shortLabel}
                  </Badge>
                )}
                {isActiveFleet && isConnected && (
                  <Badge tone="info" mono className="h-4.5 px-1.5 text-[10px]">
                    fleet default
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 font-mono text-[12px] text-on-surface-variant break-words">
                {isConnected
                  ? `connected — models loaded (${providerModels.map((m) => m.shortLabel).join(', ')})${selectedIntegration.lastVerifiedAt
                    ? ` · verified ${relativeTime(selectedIntegration.lastVerifiedAt, now)}`
                    : ''
                  }`
                  : `not connected — save a ${selectedMeta.name} key to enable live calls`}
              </p>
              {selectedCustom && (
                <p className="mt-1 font-mono text-[12px] text-on-surface-muted break-all">
                  Endpoint: {selectedCustom.baseUrl}
                  {selectedCustom.keyHint
                    ? ` · key ${selectedCustom.keyHint}`
                    : selectedCustom.requiresApiKey
                      ? ' · API key required'
                      : ' · no API key required'}
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {isConnected && !isActiveFleet && (
              <Button
                variant="secondary"
                size="sm"
                loading={switchProviderMutation.isPending}
                disabled={!canManage.allowed || isOffline || switchProviderMutation.isPending}
                disabledReason={disabledReason}
                onClick={() => void handleActivateConnectedProvider()}
              >
                Use for fleet
              </Button>
            )}
            {selectedCustom && (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  icon="edit"
                  disabled={!canManage.allowed || isOffline}
                  disabledReason={disabledReason}
                  onClick={() => handleOpenEditCustom(selectedCustom)}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  icon="delete"
                  disabled={!canManage.allowed || isOffline || deleteCustomMutation.isPending}
                  disabledReason={disabledReason}
                  onClick={() => setConfirmDeleteProvider(selectedCustom)}
                >
                  Remove
                </Button>
              </>
            )}
          </div>
        </div>

        {/* Simple Input + Save Key Row */}
        <form
          onSubmit={(e) => void handleSubmit(onSubmit)(e)}
          aria-label={`Save ${selectedMeta.name} API key`}
          noValidate
          className="mt-4"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Input
                type={showKey ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                aria-label={`${selectedMeta.name} API key`}
                aria-invalid={Boolean(errors.apiKey || submitError)}
                placeholder={selectedMeta.placeholder}
                disabled={!canManage.allowed || isOffline || rotateKeyMutation.isPending}
                className="h-10 bg-black/30 pr-9 font-mono text-[13px]"
                {...register('apiKey', {
                  validate: (value, formValues) => {
                    const targetId = allProviderIds.includes(formValues.providerId)
                      ? formValues.providerId
                      : selectedProvider;
                    const meta = getProviderMeta(targetId, customProviders);
                    const trimmed = value.trim();
                    if (!trimmed) {
                      return `Enter a valid ${meta.name} API key.`;
                    }
                    if (isBuiltInProvider(targetId) && trimmed.length < 8) {
                      return `Expected a key starting with ${meta.keyPrefix}`;
                    }
                    return true;
                  },
                })}
              />
              <button
                type="button"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={showKey ? 'Hide API key' : 'Show API key'}
                disabled={!canManage.allowed || isOffline}
                className="focus-ring absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-on-surface-variant hover:text-white disabled:opacity-50"
              >
                <Icon name={showKey ? 'visibility_off' : 'visibility'} size={16} />
              </button>
            </div>

            <Button
              type="submit"
              variant="primary"
              loading={rotateKeyMutation.isPending}
              disabled={!canManage.allowed || isOffline || rotateKeyMutation.isPending}
              disabledReason={disabledReason}
              className="h-10 shrink-0 px-4"
            >
              Save key
            </Button>
          </div>

          {(errors.apiKey?.message || submitError) ? (
            <p role="alert" className="mt-2 text-[12px] text-fluent-danger-text">
              {errors.apiKey?.message ?? submitError}
            </p>
          ) : null}
        </form>
      </Card>

      {/* Add / Edit Custom Provider Modal */}
      <CustomProviderDialog
        open={customDialogOpen}
        editingProvider={editingCustomProvider}
        existingModels={
          editingCustomProvider
            ? serverGateway?.modelsByProvider[editingCustomProvider.id]
            : undefined
        }
        isSubmitting={isCustomDialogSubmitting}
        onClose={() => {
          setCustomDialogOpen(false);
          setEditingCustomProvider(null);
        }}
        onCreate={handleCreateCustomProvider}
        onUpdate={handleUpdateCustomProvider}
      />

      {/* Confirm Remove Custom Provider Modal */}
      <Dialog
        open={Boolean(confirmDeleteProvider)}
        onClose={() => setConfirmDeleteProvider(null)}
        dismissible={!deleteCustomMutation.isPending}
        size="sm"
        title={`Remove ${confirmDeleteProvider?.name ?? 'custom provider'}?`}
        description="This removes its endpoint configuration and any stored API key from this project."
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setConfirmDeleteProvider(null)}
              disabled={deleteCustomMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={deleteCustomMutation.isPending}
              disabled={deleteCustomMutation.isPending}
              onClick={() => void handleConfirmDeleteCustom()}
            >
              Remove provider
            </Button>
          </>
        }
      >
        {confirmDeleteProvider && (
          <p className="text-[13px] leading-5 text-on-surface-variant">
            {activeFleetProvider === confirmDeleteProvider.id
              ? 'This provider is currently active for your agent fleet. Removing it will automatically switch the fleet back to another connected provider.'
              : `Agents will no longer be able to route requests to ${confirmDeleteProvider.baseUrl}.`}
          </p>
        )}
      </Dialog>
    </>
  );
}
