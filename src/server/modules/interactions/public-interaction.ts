import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import type { InteractionEntry } from '../../../contracts/interaction.ts';
import { InteractionError, type createInteractionStore } from './interaction-store.ts';
import {
  createParticipantCore, createParticipantInvitation, participantError, protectParticipantReply, registerParticipantPage, storePersistence,
  type Participant, type ParticipantInvitation,
} from './participant-core.ts';

export interface PublicInteractionConfig { origin: string; port: number }
type Store = ReturnType<typeof createInteractionStore>;
type ActiveEntry = { invitation: ParticipantInvitation; entry: InteractionEntry };

const loopback = '127.0.0.1';
const maxQuestionsPerWindow = 10;
const questionWindowMs = 10_000;

function validOrigin(config: PublicInteractionConfig | undefined) {
  if (!config || !Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) return null;
  try {
    const url = new URL(config.origin);
    if (url.protocol === 'https:' && url.origin === config.origin && /^[a-z0-9.-]{1,253}$/.test(url.hostname)) return url;
  } catch { /* Invalid configuration cannot open an entry. */ }
  return null;
}

export function createPublicInteraction(store: Store, config?: PublicInteractionConfig, now = () => performance.now()) {
  const origin = validOrigin(config);
  const port = config?.port;
  let active: ActiveEntry | undefined;
  let server: ReturnType<typeof Fastify> | undefined;
  let pending = Promise.resolve();
  let shuttingDown = false;
  const questionsByParticipant = new WeakMap<Participant, number[]>();

  function requireRunning() {
    if (shuttingDown) throw new InteractionError(503, 'PUBLIC_INTERACTION_UNAVAILABLE', '服务正在关闭，公网入口无法开启。');
  }

  function limitQuestion(participant: Participant) {
    const at = now();
    const recent = questionsByParticipant.get(participant)?.filter(time => at - time < questionWindowMs) ?? [];
    if (recent.length >= maxQuestionsPerWindow) {
      throw new InteractionError(429, 'PARTICIPANT_QUESTION_RATE', '提问过于频繁，请稍后重试。');
    }
    return () => {
      recent.push(at);
      questionsByParticipant.set(participant, recent);
    };
  }

  function serialize<T>(operation: () => T | Promise<T>) {
    const result = pending.then(operation);
    pending = result.then(() => {}, () => {});
    return result;
  }

  function openMeeting(meetingId: string) {
    try { return store.publicMeeting(meetingId); }
    catch (error) {
      if (!(error instanceof InteractionError) || error.statusCode !== 410) throw error;
      return null;
    }
  }

  function revoke() {
    active?.invitation.identities.clear();
    active = undefined;
  }

  function entry(meetingId: string) {
    return active?.invitation.meetingId === meetingId && openMeeting(meetingId) ? active.entry : null;
  }

  async function listen(publicOrigin: URL, listenerPort: number) {
    const app = Fastify({ bodyLimit: 4096, forceCloseConnections: true, logger: false, trustProxy: false,
      requestTimeout: 10_000, connectionTimeout: 10_000 });
    app.addHook('onRequest', async (request, reply) => {
      protectParticipantReply(reply);
      const requestOrigin = request.headers.origin;
      if (request.ip !== loopback || request.headers.host !== publicOrigin.host ||
          (requestOrigin === undefined ? !['GET', 'HEAD'].includes(request.method) : requestOrigin !== publicOrigin.origin)) {
        return reply.code(403).send({ code: 'FORBIDDEN', message: '请使用主持人提供的公网加入地址。' });
      }
    });
    app.setErrorHandler((error, _request, reply) => participantError(error, reply));
    app.setNotFoundHandler((_request, reply) => reply.code(404).send({ code: 'NOT_FOUND', message: '找不到请求的资源。' }));
    registerParticipantPage(app, 'public');
    // 身份必须持久化：否则本机代理进程一重启，所有已扫码的手机 token 全部失效，只能重新扫码。
    createParticipantCore(store, () => active?.invitation, now, undefined,
      storePersistence(store, 'public', () => active?.invitation?.meetingId)).register(app, {
      capacityMessage: '本次公网入口已达到临时加入上限。', beforeQuestionInsert: limitQuestion,
    });
    try { await app.listen({ host: loopback, port: listenerPort }); }
    catch {
      await app.close();
      throw new InteractionError(503, 'PUBLIC_INTERACTION_LISTEN_FAILED', '无法在本机开启公网代理入口，请检查端口占用后重试。');
    }
    return app;
  }

  return {
    entry,
    snapshot: (meetingId: string) => ({ entry: entry(meetingId), origin: origin?.origin ?? null }),

    // 本机模式用独立端口，URL 不需要平台网关票据；第二个参数仅为与云端实现签名兼容而保留。
    start(meetingId: string, shareCode?: string): Promise<InteractionEntry> {
      void shareCode; // 本机模式用独立端口，URL 不需要平台网关票据；参数仅为与云端实现签名兼容。
      return serialize(async () => {
        requireRunning();
        if (!origin || port === undefined) {
          throw new InteractionError(503, 'PUBLIC_INTERACTION_UNAVAILABLE', '公网入口尚未配置有效的 HTTPS 地址和本机代理端口。');
        }
        store.publicMeeting(meetingId);
        if (active?.invitation.meetingId === meetingId) return active.entry;
        revoke();
        server ??= await listen(origin, port);
        requireRunning();
        store.publicMeeting(meetingId);
        // 未主动删除档案时复用持久化邀请码与二维码版本：重开入口后链接与手机身份都还成立。
        const saved = store.loadEntry('public', meetingId);
        const reusable = saved && saved.location === origin.origin;
        const { invite, invitation } = createParticipantInvitation(meetingId, reusable ? saved.invite : undefined);
        const entry = {
          address: origin.hostname, url: origin.origin + '/p#' + invite,
          qrVersion: reusable ? saved.qrVersion : randomUUID(),
        };
        active = { invitation, entry };
        for (const identity of store.loadIdentities('public', meetingId)) {
          invitation.identities.set(identity.tokenDigest, {
            id: identity.participantId, lastSeenAt: now(), hasInteracted: false,
            ...(identity.profile ? { profile: identity.profile } : {}),
            ...(identity.studentId ? { studentId: identity.studentId } : {}),
          });
        }
        store.saveEntry('public', meetingId, { invite, qrVersion: entry.qrVersion, url: entry.url, location: origin.origin });
        return entry;
      });
    },

    stop(meetingId: string) {
      // 关闭只停止接入，不作废邀请码与身份：重开后同一批手机凭既有 token 自动回来。
      return serialize(() => { if (active?.invitation.meetingId === meetingId) revoke(); });
    },

    /** 仅在会议档案被删除时调用：作废入口并清空参会身份。 */
    forgetMeeting(meetingId: string) {
      return serialize(() => {
        if (active?.invitation.meetingId === meetingId) revoke();
        store.closeEntry('public', meetingId);
      });
    },

    closeEnded(meetingId: string) {
      // 会后保留入口为只读；写入由 store.publicMeeting 在 ended 阶段拒绝。
      void meetingId;
      return Promise.resolve();
    },

    shutdown() {
      shuttingDown = true;
      revoke();
      return serialize(async () => {
        const listener = server;
        server = undefined;
        await listener?.close();
      });
    },
  };
}
