import { useState, type FormEvent } from 'react';
import {
  Button,
  Dialog,
  Field,
  Icon,
  Input,
  Select,
  Textarea,
} from '../../../components/ui';
import type {
  CreateCustomProviderRequest,
  CustomProviderApiFormat,
  CustomProviderConfig,
  UpdateCustomProviderRequest,
} from '../../../contracts';
import {
  API_FORMAT_META,
  parseModelInputList,
  type ProviderModelOption,
} from '../../../domain/providerModels';

interface CustomProviderPreset {
  label: string;
  name: string;
  apiFormat: CustomProviderApiFormat;
  baseUrl: string;
  models: string;
}

const CUSTOM_PROVIDER_PRESETS: readonly CustomProviderPreset[] = [
  {
    label: 'OpenRouter',
    name: 'OpenRouter',
    apiFormat: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: 'anthropic/claude-sonnet-4, openai/gpt-4.1, deepseek/deepseek-r1',
  },
  {
    label: 'Groq',
    name: 'Groq',
    apiFormat: 'openai-compatible',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: 'llama-3.3-70b-versatile, qwen-qwq-32b, llama-3.1-8b-instant',
  },
  {
    label: 'Ollama (Local)',
    name: 'Ollama Local',
    apiFormat: 'openai-compatible',
    baseUrl: 'http://localhost:11434/v1',
    models: 'qwen2.5-coder:32b, llama3.3:70b, deepseek-r1:14b',
  },
  {
    label: 'Together AI',
    name: 'Together AI',
    apiFormat: 'openai-compatible',
    baseUrl: 'https://api.together.xyz/v1',
    models: 'deepseek-ai/DeepSeek-R1, Qwen/Qwen2.5-Coder-32B-Instruct',
  },
];

const API_FORMATS: readonly CustomProviderApiFormat[] = [
  'openai-compatible',
  'anthropic-compatible',
  'google-compatible',
];

interface CustomProviderFormProps {
  editingProvider?: CustomProviderConfig | null;
  existingModels?: readonly ProviderModelOption[];
  isSubmitting: boolean;
  onCancel: () => void;
  onCreate: (payload: CreateCustomProviderRequest) => Promise<void>;
  onUpdate: (id: string, payload: UpdateCustomProviderRequest) => Promise<void>;
}

function CustomProviderForm({
  editingProvider,
  existingModels,
  isSubmitting,
  onCancel,
  onCreate,
  onUpdate,
}: CustomProviderFormProps) {
  const isEdit = Boolean(editingProvider);
  const initialModels = (existingModels ?? []).map((m) => m.pinnedModel).join(', ');

  const [name, setName] = useState(editingProvider?.name ?? '');
  const [apiFormat, setApiFormat] = useState<CustomProviderApiFormat>(
    editingProvider?.apiFormat ?? 'openai-compatible',
  );
  const [baseUrl, setBaseUrl] = useState(editingProvider?.baseUrl ?? '');
  const [modelsText, setModelsText] = useState(initialModels);
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);

  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    baseUrl?: string;
  }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);

  const formatMeta = API_FORMAT_META[apiFormat];

  const applyPreset = (preset: CustomProviderPreset) => {
    setName(preset.name);
    setApiFormat(preset.apiFormat);
    setBaseUrl(preset.baseUrl);
    setModelsText(preset.models);
    setFieldErrors({});
    setSubmitError(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKey.trim();
    const parsedModels = parseModelInputList(modelsText);

    const nextErrors: { name?: string; baseUrl?: string } = {};
    if (trimmedName.length < 2) {
      nextErrors.name = 'Enter a provider name (at least 2 characters).';
    }
    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        nextErrors.baseUrl = 'Base URL must start with http:// or https://.';
      }
    } catch {
      nextErrors.baseUrl = 'Enter a valid http:// or https:// base URL.';
    }

    if (nextErrors.name || nextErrors.baseUrl) {
      setFieldErrors(nextErrors);
      return;
    }

    setFieldErrors({});
    setSubmitError(null);

    try {
      if (editingProvider) {
        await onUpdate(editingProvider.id, {
          name: trimmedName,
          apiFormat,
          baseUrl: trimmedUrl,
          models: parsedModels,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        });
      } else {
        await onCreate({
          name: trimmedName,
          apiFormat,
          baseUrl: trimmedUrl,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
          ...(parsedModels.length > 0 ? { models: parsedModels } : {}),
        });
      }
    } catch (err) {
      setSubmitError(
        err instanceof Error ? err.message : 'Could not save custom model provider.',
      );
    }
  };

  return (
    <form
      id="custom-provider-form"
      onSubmit={(e) => void handleSubmit(e)}
      noValidate
      className="space-y-4"
    >
      {!isEdit && (
        <div className="space-y-1.5">
          <span className="block text-[12px] font-medium text-on-surface-variant">
            Quick presets
          </span>
          <div className="flex flex-wrap gap-1.5">
            {CUSTOM_PROVIDER_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                disabled={isSubmitting}
                onClick={() => applyPreset(preset)}
                className="focus-ring rounded-md border border-fluent-border bg-white/[0.04] px-2.5 py-1 text-[12px] font-medium text-on-surface-variant transition-colors hover:border-fluent-border-high hover:bg-white/[0.08] hover:text-white disabled:opacity-50"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Provider name" required error={fieldErrors.name}>
          {(props) => (
            <Input
              {...props}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (fieldErrors.name) setFieldErrors((prev) => ({ ...prev, name: undefined }));
              }}
              placeholder="e.g. OpenRouter or Ollama Local"
              disabled={isSubmitting}
              autoFocus
            />
          )}
        </Field>

        <Field label="API format" required>
          {(props) => (
            <Select
              {...props}
              value={apiFormat}
              onChange={(e) => setApiFormat(e.target.value as CustomProviderApiFormat)}
              disabled={isSubmitting}
            >
              {API_FORMATS.map((fmt) => (
                <option key={fmt} value={fmt} className="bg-surface-card text-on-surface">
                  {API_FORMAT_META[fmt].label}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>

      <Field
        label="Base URL"
        required
        error={fieldErrors.baseUrl}
        hint={formatMeta.endpointHint}
      >
        {(props) => (
          <Input
            {...props}
            type="url"
            spellCheck={false}
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              if (fieldErrors.baseUrl) setFieldErrors((prev) => ({ ...prev, baseUrl: undefined }));
            }}
            placeholder={formatMeta.defaultPlaceholderUrl}
            disabled={isSubmitting}
            className="font-mono"
          />
        )}
      </Field>

      <Field
        label="Models"
        hint="Comma- or newline-separated model IDs (up to 12). Leave blank to auto-discover from /models."
      >
        {(props) => (
          <Textarea
            {...props}
            rows={3}
            spellCheck={false}
            value={modelsText}
            onChange={(e) => setModelsText(e.target.value)}
            placeholder="e.g. anthropic/claude-sonnet-4, openai/gpt-4.1, deepseek/deepseek-r1"
            disabled={isSubmitting}
            className="font-mono text-[12px]"
          />
        )}
      </Field>

      <Field
        label={isEdit ? 'API key (optional)' : 'API key (optional for local endpoints)'}
        hint={
          isEdit
            ? editingProvider?.keyHint
              ? `Stored key: ${editingProvider.keyHint}. Leave blank to keep it unchanged.`
              : 'No API key stored. Enter one to enable authenticated requests.'
            : 'Encrypted server-side in SQLite and never returned to the browser. Leave blank for local gateways like Ollama.'
        }
      >
        {(props) => (
          <div className="relative">
            <Input
              {...props}
              type={showKey ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={isEdit ? 'Enter a new key to replace...' : 'sk-... (optional)'}
              disabled={isSubmitting}
              className="pr-9 font-mono"
            />
            <button
              type="button"
              onClick={() => setShowKey((prev) => !prev)}
              aria-label={showKey ? 'Hide API key' : 'Show API key'}
              disabled={isSubmitting}
              className="focus-ring absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-on-surface-variant hover:text-white disabled:opacity-50"
            >
              <Icon name={showKey ? 'visibility_off' : 'visibility'} size={16} />
            </button>
          </div>
        )}
      </Field>

      {submitError ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-fluent-error/40 bg-fluent-error-subtle p-3 text-[12px] text-fluent-danger-text"
        >
          <Icon name="error" size={16} className="mt-px shrink-0" />
          <span>{submitError}</span>
        </div>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-2">
        <Button type="button" variant="secondary" onClick={onCancel} disabled={isSubmitting}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" loading={isSubmitting} disabled={isSubmitting}>
          {isEdit ? 'Save changes' : 'Add provider'}
        </Button>
      </div>
    </form>
  );
}

export interface CustomProviderDialogProps {
  open: boolean;
  editingProvider?: CustomProviderConfig | null;
  existingModels?: readonly ProviderModelOption[];
  isSubmitting: boolean;
  onClose: () => void;
  onCreate: (payload: CreateCustomProviderRequest) => Promise<void>;
  onUpdate: (id: string, payload: UpdateCustomProviderRequest) => Promise<void>;
}

export function CustomProviderDialog({
  open,
  editingProvider,
  existingModels,
  isSubmitting,
  onClose,
  onCreate,
  onUpdate,
}: CustomProviderDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      dismissible={!isSubmitting}
      size="md"
      title={editingProvider ? `Edit ${editingProvider.name}` : 'Add custom model provider'}
      description={
        editingProvider
          ? 'Update the endpoint URL, API protocol, pinned model IDs, or rotate the stored key.'
          : 'Connect any OpenAI-, Anthropic-, or Gemini-compatible gateway, proxy, or local model server.'
      }
    >
      <CustomProviderForm
        key={editingProvider?.id ?? 'new'}
        editingProvider={editingProvider}
        existingModels={existingModels}
        isSubmitting={isSubmitting}
        onCancel={onClose}
        onCreate={onCreate}
        onUpdate={onUpdate}
      />
    </Dialog>
  );
}
