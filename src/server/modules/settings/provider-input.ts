import {
  isProviderCredentialRef, modelCapabilities, providerCredentialPrefix,
  type ProviderModelRequest, type ProviderSaveRequest,
} from '../../../contracts/model-configuration.ts';

const endpointFields = ['protocol', 'baseUrl', 'credentialRef'];
const loopbackHosts = new Set(['127.0.0.1', '[::1]', 'localhost']);
const supportedCapabilities = new Set<unknown>(modelCapabilities.map(({ id }) => id));

export class ProviderError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function invalid(message: string): never {
  throw new ProviderError(400, 'INVALID_REQUEST', message);
}

function hasFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

export function isProviderLoopback(hostname: string): boolean {
  return loopbackHosts.has(hostname);
}

function normalizeBaseUrl(value: unknown): string {
  const invalidUrl = () => invalid('请填写有效的 HTTPS 地址或本机回环 HTTP 地址，且不包含凭据、查询参数或片段。');
  if (typeof value !== 'string' || value.length > 2_048 || /[\\?#\p{Cc}]/u.test(value)) return invalidUrl();

  const input = value.trim();
  const host = /^https?:\/\/(\[[^\]]+\]|[^:/]+)(?::\d+)?(?:\/.*)?$/i.exec(input)?.[1];
  const address = URL.parse(input);
  if (!host || host.includes('@') || /\s/u.test(input) || !address || address.port === '0') return invalidUrl();

  const isLoopback = isProviderLoopback(address.hostname);
  if ((address.protocol === 'http:' && !isLoopback) ||
      (isLoopback && !isProviderLoopback(host.toLowerCase()))) return invalidUrl();

  return address.href.replace(/\/+$/, '');
}

function parseEndpointFields(value: Record<string, unknown>): ProviderModelRequest {
  const { protocol, credentialRef } = value;
  if (protocol !== 'openai-compatible') invalid('请选择受支持的接口协议。');
  if (credentialRef !== null && !isProviderCredentialRef(credentialRef)) {
    invalid(`凭据引用应为以 ${providerCredentialPrefix} 开头的服务端环境变量名。`);
  }
  return { protocol, baseUrl: normalizeBaseUrl(value.baseUrl), credentialRef };
}

export function parseProviderModelRequest(value: unknown): ProviderModelRequest {
  if (!hasFields(value, endpointFields)) invalid('请选择有效的模型服务配置。');
  return parseEndpointFields(value);
}

export function parseProviderCapabilityRequest(value: unknown) {
  if (!hasFields(value, ['expectedRevision', 'capability'])) invalid('请选择一项已保存的模型能力。');
  const { expectedRevision, capability } = value;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    invalid('请刷新页面后重新测试模型能力。');
  }
  if (capability !== 'chat' && capability !== 'vision') invalid('请选择聊天或视觉能力进行测试。');
  return { expectedRevision, capability } as const;
}

export function parseProviderRemoveRequest(value: unknown): number {
  if (!hasFields(value, ['expectedRevision'])) invalid('请选择要删除的模型配置。');
  const { expectedRevision } = value;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    invalid('请刷新页面后重新删除模型配置。');
  }
  return expectedRevision;
}

export function isProviderModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value === value.trim() && !/\p{Cc}/u.test(value);
}

export function parseProviderSaveRequest(value: unknown): ProviderSaveRequest {
  if (!hasFields(value, ['expectedRevision', 'configuration'])) invalid('请检查模型配置表单。');
  const { expectedRevision, configuration } = value;
  if (expectedRevision !== null &&
      (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
    invalid('请刷新页面后重新编辑模型配置。');
  }
  if (!hasFields(configuration, [...endpointFields, 'name', 'modelId', 'capabilities'])) {
    invalid('请检查模型配置表单。');
  }

  const name = typeof configuration.name === 'string' ? configuration.name.trim() : '';
  const modelId = typeof configuration.modelId === 'string' ? configuration.modelId.trim() : '';
  if (!name || name.length > 120 || /\p{Cc}/u.test(name)) invalid('请填写 1 到 120 字的配置名称。');
  if (!isProviderModelId(modelId)) invalid('请填写 1 到 256 字的模型 ID，且不包含控制字符。');
  const { capabilities } = configuration;
  if (!Array.isArray(capabilities) || !capabilities.every(value => supportedCapabilities.has(value))) {
    invalid('请检查声明的模型能力。');
  }
  return {
    expectedRevision,
    configuration: {
      ...parseEndpointFields(configuration), name, modelId,
      capabilities: modelCapabilities.filter(({ id }) => capabilities.includes(id)).map(({ id }) => id),
    },
  };
}

export function resolveProviderCredential(ref: string | null): string | undefined {
  if (!isProviderCredentialRef(ref)) return undefined;
  const secret = process.env[ref];
  return secret && /^[!-~]{1,4096}$/.test(secret) ? secret : undefined;
}
