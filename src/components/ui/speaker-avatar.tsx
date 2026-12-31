import './speaker-avatar.css';
import type { AvatarAsset } from '../../contracts/avatars.ts';

export type SpeakerKind = 'bot' | 'student';

/** 鲁宝宝品牌名：任何入口传入它都直接使用鲁宝宝头像，不参与学生哈希。 */
const botNames = new Set(['鲁宝宝', '鲁班宝宝']);

/** 与手机端 participant.js 共用的 FNV-1a（32 位）哈希：同名在任何端落到同一张学生头像。 */
export function speakerAvatarIndex(name: string | undefined): number {
  const clean = (name ?? '').trim();
  if (!clean) return 1;
  let hash = 2166136261;
  for (const char of clean) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return (hash % 8) + 1;
}

/** 头像文件基名：bot 或 student-1..8；空名回落到 student-1。 */
export function speakerAvatarAsset(name: string | undefined, kind: SpeakerKind = 'student'): string {
  const clean = (name ?? '').trim();
  if (kind === 'bot' || (clean && botNames.has(clean))) return 'bot';
  return `student-${speakerAvatarIndex(clean)}`;
}

const cdnBase = (import.meta.env.VITE_CDN_BASE ?? '').replace(/\/+$/, '');

export function speakerAvatarSrc(name: string | undefined, kind: SpeakerKind = 'student', size: 128 | 256 = 128): string {
  return `${cdnBase}/avatars/${speakerAvatarAsset(name, kind)}-${size}.webp`;
}

/**
 * 发言人真实头像：鲁宝宝 + 8 位学生软胶手办头像（透明 WebP），按姓名稳定分配。
 * 纯装饰性图像，语义由相邻姓名胶囊承担；alt 仅在单独使用时传入。
 */
export function SpeakerAvatar({ name, kind = 'student', asset: fixedAsset, className = '', alt }: {
  name?: string;
  kind?: SpeakerKind;
  /** 服务端给定的头像快照（authorAvatar / student.avatar）；缺省时按姓名哈希兜底。 */
  asset?: AvatarAsset;
  className?: string;
  alt?: string;
}) {
  const asset = fixedAsset ?? speakerAvatarAsset(name, kind);
  const isBot = asset === 'bot';
  return (
    <img
      className={`speaker-avatar${isBot ? ' speaker-avatar-bot' : ''}${className ? ` ${className}` : ''}`}
      src={`${cdnBase}/avatars/${asset}-128.webp`}
      srcSet={`${cdnBase}/avatars/${asset}-128.webp 1x, ${cdnBase}/avatars/${asset}-256.webp 2x`}
      width={128}
      height={128}
      alt={alt ?? ''}
      aria-hidden={alt ? undefined : true}
      draggable={false}
      loading="lazy"
      decoding="async"
    />
  );
}
