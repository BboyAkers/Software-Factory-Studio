import { useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { useApiMutation } from '../../../api/mutations';
import { write } from '../../../api/endpoints';
import { useIntegrations, useProjectId, useProviderGatewayQuery } from '../../../api/queries';
import { connectionStore, deriveConnection } from '../../../api/state';
import { useCan } from '../../../app/session';
import { useNow } from '../../../app/useNow';
import {
  Badge,
  Button,
  Card,
  ErrorState,
  Icon,
  Input,
  Skeleton,
  StatusDot,
  cx,
} from '../../../components/ui';
import type { Integration, ProviderGatewayView } from '../../../contracts';
import { relativeTime } from '../../../domain/format';
import {
  PROVIDER_META,
  PROVIDER_MODELS,
  PROVIDER_ORDER,
  activateProviderForProject,
  resolveActiveProvider,
  useProviderGateway,
  type ModelProviderId,
} from '../../../domain/providerModels';
import { keys } from '../../../domain/queryKeys';
import { useRotateProviderKeyMutation } from '../mutations/useRotateProviderKeyMutation';
import { useToggleIntegrationMutation } from '../mutations/useToggleIntegrationMutation';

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
  const projectId = useProjectId();
  const localGatewayState = useProviderGateway();

  const {
    data: integrations,
    isLoading: intLoading,
    error: intError,
    refetch: refetchIntegrations,
  } = useIntegrations();

  const { data: serverGateway } = useProviderGatewayQuery();

  const activeFleetProvider = useMemo(
    () =>
      serverGateway?.activeProvider ??
      resolveActiveProvider(projectId, integrations, undefined, localGatewayState),
    [serverGateway?.activeProvider, projectId, integrations, localGatewayState],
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

  const selectedProvider = watch('providerId');

  const now = useNow();
  const isOffline = deriveConnection(connectionStore.get(), now) === 'offline';
  const canManage = useCan('integration.manage');

  const rotateKeyMutation = useRotateProviderKeyMutation();
  const toggleMutation = useToggleIntegrationMutation();
  const switchProviderMutation = useApiMutation<ModelProviderId, ProviderGatewayView>({
    call: (provider) => write.providerGateway.update({ activeProvider: provider }),
    invalidate: (p) => [
      keys.providerGateway(p),
      keys.agents(p),
      keys.fleetStats(p),
    ],
    success: (_data, provider) =>
      `Switched active fleet gateway to ${PROVIDER_META[provider].name}.`,
    subject: (provider) => `${PROVIDER_META[provider].name} gateway`,
  });

  const providerIntegrationsById = useMemo((): Record<ModelProviderId, Integration> => {
    const byId = new Map<string, Integration>();
    for (const item of integrations ?? []) {
      byId.set(item.id, item);
    }
    const result = {} as Record<ModelProviderId, Integration>;
    for (const id of PROVIDER_ORDER) {
      result[id] = byId.get(id) ?? {
        id,
        name: PROVIDER_META[id].name,
        category: 'Model provider',
        status: 'disconnected',
        enabled: false,
        details: '',
        lastVerifiedAt: null,
        webhookUrl: null,
      };
    }
    return result;
  }, [integrations]);

  const selectedMeta = PROVIDER_META[selectedProvider];
  const selectedIntegration = providerIntegrationsById[selectedProvider];
  const isConnected =
    selectedIntegration.enabled && selectedIntegration.status === 'connected';
  const isActiveFleet = activeFleetProvider === selectedProvider;
  const providerModels =
    serverGateway?.modelsByProvider[selectedProvider] ?? PROVIDER_MODELS[selectedProvider];

  const handleSelectProvider = (providerId: ModelProviderId) => {
    setValue('providerId', providerId);
    clearErrors('apiKey');
    setSubmitError(null);
  };

  const handleActivateConnectedProvider = async () => {
    if (!canManage.allowed || isOffline || !isConnected || isActiveFleet) return;
    setSubmitError(null);
    try {
      await switchProviderMutation.mutateAsync(selectedProvider);
      activateProviderForProject(projectId, selectedProvider);
    } catch {
      // handled by mutation toast
    }
  };

  const onSubmit = async (values: ImportProviderKeyFormValues) => {
    if (!canManage.allowed || isOffline) return;

    const trimmed = values.apiKey.trim();
    const meta = PROVIDER_META[values.providerId];
    setSubmitError(null);

    try {
      await rotateKeyMutation.mutateAsync({
        id: values.providerId,
        value: trimmed,
        providerName: meta.name,
      });

      // Dynamically switch the fleet's active provider and load its live models for all agents
      activateProviderForProject(projectId, values.providerId);

      resetField('apiKey');
      setShowKey(false);

      if (!selectedIntegration.enabled) {
        await toggleMutation.mutateAsync({ id: values.providerId, enabled: true });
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

  return (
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
        The crew runs on {selectedMeta.modelLabel} via your {selectedMeta.name} API key. Keys are verified live, encrypted server-side in SQLite, and immediately load {selectedMeta.name} models ({providerModels.map((m) => m.shortLabel).join(', ')}) for all agents on the Fleet page.
      </p>

      {/* Provider Selector Tabs */}
      <div
        role="radiogroup"
        aria-label="Model Provider"
        className="mt-4 inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-fluent-border bg-black/25 p-1"
      >
        {PROVIDER_ORDER.map((id) => {
          const meta = PROVIDER_META[id];
          const integration = providerIntegrationsById[id];
          const active = integration.enabled && integration.status === 'connected';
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
              {isFleetActive && (
                <Badge tone="success" mono className="h-4 px-1 text-[10px]">
                  active
                </Badge>
              )}
            </button>
          );
        })}
      </div>

      {/* Selected Provider Status */}
      <div className="mt-5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Icon name="key" size={20} className="shrink-0 text-on-surface-variant" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="text-[15px] font-semibold text-white">{selectedMeta.name} API key</h3>
              {isActiveFleet && isConnected && (
                <Badge tone="info" mono className="text-[10px] h-4.5 px-1.5">
                  fleet default
                </Badge>
              )}
            </div>
            <p className="mt-0.5 font-mono text-[12px] text-on-surface-variant">
              {isConnected
                ? `connected — live models loaded (${providerModels.map((m) => m.shortLabel).join(', ')})${selectedIntegration.lastVerifiedAt
                  ? ` · verified ${relativeTime(selectedIntegration.lastVerifiedAt, now)}`
                  : ''
                }`
                : `not connected — save a ${selectedMeta.name} key to enable live calls`}
            </p>
          </div>
        </div>

        {isConnected && !isActiveFleet && (
          <Button
            variant="secondary"
            size="sm"
            loading={switchProviderMutation.isPending}
            disabled={!canManage.allowed || isOffline || switchProviderMutation.isPending}
            onClick={() => void handleActivateConnectedProvider()}
            className="shrink-0"
          >
            Use for fleet
          </Button>
        )}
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
                  const meta = PROVIDER_META[formValues.providerId];
                  const trimmed = value.trim();
                  if (!trimmed) {
                    return `Enter a valid ${meta.name} API key.`;
                  }
                  if (trimmed.length < 8) {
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
  );
}
