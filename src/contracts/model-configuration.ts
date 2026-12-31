export const providerConfigurationPath = '/api/settings/providers';
export const providerCredentialPrefix = 'MYLUBAOBAO_MODEL_KEY_';
export const modelIntegrationPending = { code: 'MODEL_INTEGRATION_PENDING', message: '模型服务待接入。' } as const;
export const qianwenBaseUrl = 'https://maas.qianwenaiapi.com/compatible-mode/v1';
export const qianwenCredentialRef = 'MYLUBAOBAO_MODEL_KEY_QIANWEN';
export const qianwenDefaultModelId = 'qwen3.8-flash';

export function isProviderCredentialRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(providerCredentialPrefix) &&
    /^[A-Z0-9_]{1,64}$/.test(value.slice(providerCredentialPrefix.length));
}

export const modelCapabilities = [
  { id: 'chat', label: '聊天' },
  { id: 'tools', label: '工具调用' },
  { id: 'vision', label: '视觉' },
  { id: 'asr', label: '语音识别' },
  { id: 'tts', label: '语音合成' },
  { id: 'realtime-audio', label: '实时双向音频' },
] as const;

export type ModelCapability = typeof modelCapabilities[number]['id'];

export interface ProviderModelRequest {
  protocol: 'openai-compatible';
  baseUrl: string;
  credentialRef: string | null;
}

export interface ProviderFields extends ProviderModelRequest {
  name: string;
  modelId: string;
  capabilities: ModelCapability[];
}

export interface ProviderConfiguration extends ProviderFields {
  id: string;
  revision: number;
  credentialStatus: 'none' | 'available' | 'missing';
}

export interface ProviderConfigurationList {
  status: 'unconfigured' | 'configured';
  providers: ProviderConfiguration[];
  qianwenCredentialAvailable?: true;
}

export interface ProviderSaveRequest {
  expectedRevision: number | null;
  configuration: ProviderFields;
}

export const detectableModelCapabilities = ['chat', 'vision'] as const;
export type DetectableModelCapability = typeof detectableModelCapabilities[number];

export interface ModelCapabilityDetection {
  providerId: string;
  revision: number;
  capability: DetectableModelCapability;
  status: 'passed' | 'failed' | 'untested';
  message: string;
}
