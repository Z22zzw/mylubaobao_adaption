import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { maxAssetBytes, type Asset, type AssetPurpose } from '../../../contracts/assets.ts';
import { validateAsset } from './asset-formats.ts';

/**
 * 单片字节数：托管网关（stgw）把单请求体卡在 100 MiB，
 * 这里取 8 MiB，既留出足够安全余量，也让一次上传的请求数不至于过多。
 */
export const uploadChunkBytes = 8 * 1024 * 1024;
/** 会话有效期：现场网络可能中断几分钟，超过这个时间要求重新上传，避免暂存区堆积。 */
const sessionTtlMs = 30 * 60_000;
const uploadIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class UploadSessionError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type AssetInput = Pick<Asset, 'name' | 'kind' | 'mime' | 'purpose'>;
type AssetSink = {
  configured: boolean;
  directory: string | undefined;
  save(input: AssetInput, bytes: Buffer): Promise<Asset>;
};

export type UploadSessionState = {
  id: string;
  size: number;
  chunkBytes: number;
  chunks: number;
  received: number;
};

type Session = UploadSessionState & {
  name: string;
  mime: string | undefined;
  purpose: AssetPurpose;
  createdAt: number;
  written: number;
};

function sessionState(session: Session): UploadSessionState {
  return {
    id: session.id, size: session.size, chunkBytes: session.chunkBytes,
    chunks: session.chunks, received: session.written,
  };
}

function chunkLength(session: Session, sequence: number) {
  return Math.min(session.chunkBytes, session.size - sequence * session.chunkBytes);
}

export function createUploadSessions(store: AssetSink) {
  const sessions = new Map<string, Session>();
  const stagingRoot = store.directory ? join(store.directory, '.uploads') : undefined;

  function sessionDirectory(id: string) {
    return stagingRoot && join(stagingRoot, id);
  }

  async function discard(id: string) {
    sessions.delete(id);
    const directory = sessionDirectory(id);
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }

  function sweep() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.createdAt > sessionTtlMs) void discard(id);
    }
  }

  function lookup(id: string) {
    if (!uploadIdPattern.test(id)) throw new UploadSessionError(404, 'ASSET_UPLOAD_UNKNOWN', '上传会话已失效，请重新上传。');
    const session = sessions.get(id);
    if (!session) throw new UploadSessionError(404, 'ASSET_UPLOAD_UNKNOWN', '上传会话已失效，请重新上传。');
    return session;
  }

  return {
    /** 开始一次分片上传。size 由前端声明，complete 时会与实际字节数严格比对。 */
    begin(input: {
      name: string | string[] | undefined;
      mime: string | string[] | undefined;
      purpose: AssetPurpose;
      size: unknown;
    }): UploadSessionState {
      if (!store.configured || !stagingRoot) {
        throw new UploadSessionError(503, 'ASSET_STORAGE_UNAVAILABLE', '本机课件存储尚未配置。');
      }
      sweep();
      // 只接受 JSON 数字：Number() 会把 "9"、"" 之类模糊值悄悄转成数字，
      // 声明的大小一旦不可信，complete 时的字节数比对就失去意义。
      const size = typeof input.size === 'number' ? input.size : NaN;
      if (!Number.isSafeInteger(size) || size <= 0) {
        throw new UploadSessionError(400, 'ASSET_UPLOAD_SIZE_INVALID', '请提供文件大小。');
      }
      if (size > maxAssetBytes) {
        throw new UploadSessionError(413, 'ASSET_TOO_LARGE',
          `文件大小不能超过 ${maxAssetBytes / 1024 / 1024} MB。`);
      }
      const session: Session = {
        id: randomUUID(),
        name: typeof input.name === 'string' ? input.name : '',
        mime: typeof input.mime === 'string' && input.mime.trim() ? input.mime.trim() : undefined,
        purpose: input.purpose,
        size,
        chunkBytes: uploadChunkBytes,
        chunks: Math.ceil(size / uploadChunkBytes),
        createdAt: Date.now(),
        written: 0,
        received: 0,
      };
      sessions.set(session.id, session);
      return sessionState(session);
    },

    /** 写入一片。必须按顺序发送；重复发送已写过的分片按幂等处理，便于前端重试。 */
    async write(id: string, sequence: number, bytes: Buffer): Promise<UploadSessionState> {
      const session = lookup(id);
      if (!Number.isInteger(sequence) || sequence < 0 || sequence >= session.chunks) {
        throw new UploadSessionError(400, 'ASSET_UPLOAD_CHUNK_INVALID', '分片序号超出范围。');
      }
      if (sequence < session.written) return sessionState(session);
      if (sequence > session.written) {
        throw new UploadSessionError(409, 'ASSET_UPLOAD_OUT_OF_ORDER', '分片顺序错误，请按顺序上传。');
      }
      const expected = chunkLength(session, sequence);
      if (bytes.length !== expected) {
        throw new UploadSessionError(400, 'ASSET_UPLOAD_CHUNK_SIZE', '分片大小与声明不符。');
      }
      const directory = sessionDirectory(id)!;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = await open(join(directory, String(sequence)), 'w', 0o600);
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      session.written += 1;
      session.received += bytes.length;
      return sessionState(session);
    },

    /** 合并分片、校验内容并落库。校验或保存失败都会丢弃会话，前端需重新上传。 */
    async complete(id: string) {
      const session = lookup(id);
      if (session.written !== session.chunks) {
        throw new UploadSessionError(400, 'ASSET_UPLOAD_INCOMPLETE', '分片尚未全部到达，请重试。');
      }
      // 先摘除会话，避免并发 complete 或后续分片写入。
      sessions.delete(id);
      try {
        const parts = await Promise.all(Array.from({ length: session.chunks }, (_, sequence) =>
          readFile(join(sessionDirectory(id)!, String(sequence)))));
        const bytes = Buffer.concat(parts, session.size);
        const checked = validateAsset(session.name, session.mime, bytes);
        if ('error' in checked) throw new UploadSessionError(checked.status, 'ASSET_INVALID_FILE', checked.error);
        if (session.purpose === 'background' && checked.kind !== 'image') {
          throw new UploadSessionError(415, 'ASSET_INVALID_BACKGROUND', '画布背景只支持图片。');
        }
        const asset = await store.save({ ...checked, purpose: session.purpose }, bytes);
        return asset;
      } finally {
        await discard(id);
      }
    },

    discard,
  };
}
