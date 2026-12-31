import { chatLimits, type ChatStreamEvent, type ChatTurn } from '../../../contracts/chat.ts';
import { modelIntegrationPending, qianwenBaseUrl, type ProviderConfiguration } from '../../../contracts/model-configuration.ts';
import type { createProviderStore } from '../settings/provider-store.ts';
import { ChatInputError, parseChatSend } from './chat-input.ts';
import type { createChatStore, StoredChatAttachment } from './chat-store.ts';
import { ChatModelError, type ModelChatMessage, type streamLocalChat, validateLocalChatProvider } from './local-chat-model.ts';
import type { createMeetingHarnessReply } from './meeting-harness-chat.ts';

type Store = ReturnType<typeof createChatStore>;
type Providers = ReturnType<typeof createProviderStore>;
type ModelPart = Extract<ModelChatMessage['content'], unknown[]>[number];
type ActiveTurn = { controller: AbortController; output: string };
const interrupted = '对话连接已中断，已保留收到的回复。';
const flushIntervalMs = 250;

function modelMessages(store: Store, conversationId: string, input: ReturnType<typeof parseChatSend>,
  provider: ProviderConfiguration) {
  const messages: ModelChatMessage[] = [];
  const cloud = provider.baseUrl === qianwenBaseUrl;
  if (cloud && input.attachments.length) {
    throw new ChatInputError(400, 'CHAT_QIANWEN_TEXT_ONLY', '千问对话当前只支持文字消息，请先移除附件。');
  }
  let textBytes = 0;
  let imageBytes = 0;
  const textDecoder = new TextDecoder('utf-8', { fatal: true });

  function addText(text: string) {
    textBytes += Buffer.byteLength(text);
    if (textBytes > chatLimits.contextTextBytes) {
      throw new ChatInputError(413, 'CHAT_CONTEXT_LIMIT', '对话文字和附件超出上下文上限，请缩减本次内容或新建对话。');
    }
  }

  function addUser(prompt: string, attachments: StoredChatAttachment[]) {
    const text = [prompt];
    const images: ModelPart[] = [];
    for (const attachment of attachments) {
      if (attachment.mime === 'text/plain') {
        text.push(`【TXT 附件 ${attachment.name}】\n${textDecoder.decode(attachment.bytes)}\n【附件结束】`);
        continue;
      }
      if (!provider.capabilities.includes('vision')) {
        throw new ChatInputError(400, 'CHAT_VISION_REQUIRED', '此对话包含图片，请选择声明视觉能力的模型。');
      }
      imageBytes += attachment.size;
      if (imageBytes > chatLimits.contextImageBytes) {
        throw new ChatInputError(413, 'CHAT_CONTEXT_LIMIT', '对话图片超出上下文上限，请减少图片或新建对话。');
      }
      text.push(`【图片附件 ${attachment.name}】`);
      images.push({ type: 'image_url', image_url: { url: `data:${attachment.mime};base64,${attachment.bytes.toString('base64')}` } });
    }
    const content = text.join('\n\n');
    addText(content);
    messages.push({ role: 'user', content: images.length ? [{ type: 'text', text: content }, ...images] : content });
  }

  // A cloud request only continues turns that used this same saved cloud configuration.
  for (const { turn, attachments } of store.contextTurns(conversationId, cloud ? provider : undefined)) {
    addUser(turn.prompt, attachments);
    addText(turn.output);
    messages.push({ role: 'assistant', content: turn.output });
  }
  addUser(input.prompt, input.attachments);
  return messages;
}

export function createChatService(store: Store, providers: Providers, stream?: typeof streamLocalChat,
  validateProvider = validateLocalChatProvider, harness?: ReturnType<typeof createMeetingHarnessReply>) {
  const active = new Map<string, ActiveTurn>();
  store.recoverInterrupted();

  function interrupt(id: string, handle: ActiveTurn) {
    if (handle.controller.signal.aborted) return;
    handle.controller.abort();
    store.finishTurn(id, 'failed', handle.output, interrupted);
  }

  return {
    open(conversationId: string, raw: unknown): { events: AsyncIterable<ChatStreamEvent>; disconnect: () => void } {
      const input = parseChatSend(raw);
      const { requestId, providerId, providerRevision, fingerprint } = input;
      const previous = store.replayTurn(conversationId, requestId, fingerprint);
      if (previous) {
        if (previous.status === 'running') {
          throw new ChatInputError(409, 'CHAT_ALREADY_RUNNING', '这条消息仍在生成，请稍后查看会话。');
        }
        return {
          events: (async function* () { yield { type: 'final', turn: previous } as const; })(),
          disconnect: () => {},
        };
      }

      if (!stream) throw new ChatModelError(503, modelIntegrationPending.code, modelIntegrationPending.message);
      const streamReply = stream;
      const provider = providers.get(providerId);
      if (!provider || provider.revision !== providerRevision) {
        throw new ChatInputError(409, 'CHAT_PROVIDER_CHANGED', '模型配置已变更，请重新读取并选择模型。');
      }
      validateProvider(provider);
      const selectedProvider = provider;
      const messages = modelMessages(store, conversationId, input, provider);
      const selectedHarness = harness?.applies(provider, input.prompt) ? harness : undefined;
      const turn = store.startTurn({ ...input, conversationId, modelId: provider.modelId });
      const handle: ActiveTurn = { controller: new AbortController(), output: '' };
      active.set(turn.id, handle);

      async function* events(): AsyncIterable<ChatStreamEvent> {
        const { signal } = handle.controller;
        let persistedAt = Date.now();
        try {
          yield { type: 'turn', turn };
          let final: ChatTurn;
          try {
            const reply = selectedHarness
              ? selectedHarness.stream(selectedProvider, turn, messages, signal)
              : streamReply(selectedProvider, messages, signal, { requireComplete: true });
            for await (const text of reply) {
              if (signal.aborted) break;
              if (typeof text !== 'string') {
                yield text;
                continue;
              }
              handle.output += text;
              const now = Date.now();
              if (now - persistedAt >= flushIntervalMs) {
                if (!store.appendOutput(turn.id, handle.output)) break;
                persistedAt = now;
              }
              yield { type: 'delta', turnId: turn.id, text };
            }
            if (signal.aborted) final = store.finishTurn(turn.id, 'failed', handle.output, interrupted);
            else if (!handle.output.trim()) {
              final = store.finishTurn(turn.id, 'failed', handle.output, '模型未返回可显示的回复，请重试或更换模型。');
            } else final = store.finishTurn(turn.id, 'completed', handle.output, null);
          } catch (error) {
            const message = error instanceof ChatModelError ? error.message : '本机对话中断，请检查模型服务后重试。';
            final = store.finishTurn(turn.id, 'failed', handle.output, message);
          }
          yield { type: 'final', turn: final };
        } finally {
          try {
            if (store.findTurn(turn.id)?.status === 'running') interrupt(turn.id, handle);
          } finally {
            active.delete(turn.id);
          }
        }
      }

      return {
        events: events(),
        disconnect: () => {
          if (active.get(turn.id) === handle) interrupt(turn.id, handle);
        },
      };
    },

    cancel(id: string) {
      const turn = store.findTurn(id);
      if (!turn) throw new ChatInputError(404, 'NOT_FOUND', '找不到这次对话请求。');
      if (turn.status !== 'running') return turn;
      const handle = active.get(id);
      const final = store.finishTurn(id, 'cancelled', handle?.output ?? turn.output, null);
      handle?.controller.abort();
      return final;
    },

    shutdown() {
      for (const [id, handle] of active) interrupt(id, handle);
    },
  };
}
