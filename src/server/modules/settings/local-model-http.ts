import { request as requestHttp, type IncomingMessage } from 'node:http';
import { request as requestHttps } from 'node:https';
import { qianwenBaseUrl } from '../../../contracts/model-configuration.ts';
import { aiCapabilities } from '../../../contracts/ai-capabilities.ts';
import { isProviderLoopback } from './provider-input.ts';

type ModelRequestOptions = {
  credential?: string;
  signal: AbortSignal;
  body?: string;
};

export function openLocalModelResponse(baseUrl: URL, path: 'models' | 'chat/completions', options: ModelRequestOptions) {
  const url = new URL(baseUrl);
  if (!isProviderLoopback(url.hostname) || !['http:', 'https:'].includes(url.protocol)
    || url.username || url.password || url.search || url.hash) {
    throw new Error('本机模型请求需要回环地址。');
  }

  const host = url.host;
  const servername = url.hostname === 'localhost' ? 'localhost' : undefined;
  if (servername) url.hostname = '127.0.0.1';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' + path;
  return openModelResponse(url, options, { host, servername });
}

export function openQianwenChatResponse(options: Required<ModelRequestOptions>) {
  // Token Plan 单 Key 走专属端点；按量 Key 保持原端点，兼容性不变。
  const baseUrl = options.credential.startsWith('sk-sp-') ? aiCapabilities.chat.baseUrl : qianwenBaseUrl;
  const url = new URL(`${baseUrl}/chat/completions`);
  return openModelResponse(url, options, { host: url.host, rejectUnauthorized: true });
}

function openModelResponse(url: URL, options: ModelRequestOptions, tls: {
  host: string;
  servername?: string;
  rejectUnauthorized?: boolean;
}) {
  const { body, credential, signal } = options;
  const { host, servername, rejectUnauthorized } = tls;
  const request = url.protocol === 'https:' ? requestHttps : requestHttp;

  return new Promise<IncomingMessage>((resolve, reject) => {
    // Use an isolated agent to bypass global proxy settings and release each connection after use.
    const connection = request(url, {
      agent: false,
      servername,
      rejectUnauthorized,
      signal,
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Host: host,
        Accept: body === undefined ? 'application/json' : 'text/event-stream',
        'Accept-Encoding': 'identity',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        ...(credential ? { Authorization: 'Bearer ' + credential } : {}),
      },
    }, resolve);
    connection.once('error', reject);
    connection.end(body);
  });
}
