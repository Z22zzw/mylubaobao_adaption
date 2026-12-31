/**
 * 头像契约：鲁宝宝 + 8 位学生头像资源（/avatars/{asset}-{128|256}.webp）。
 * 学生头像按稳定键（学生 id / participant id）做 FNV-1a 哈希分配，跨端、跨会议保持一致；
 * 姓名哈希仅作为旧数据或未绑定身份的兜底，与讲台 / 控台的旧逻辑保持同一算法。
 */
export type StudentAvatarNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export type StudentAvatarAsset = `student-${StudentAvatarNumber}`;
export type AvatarAsset = 'bot' | StudentAvatarAsset;

export const studentAvatarAssets: readonly StudentAvatarAsset[] = [
  'student-1', 'student-2', 'student-3', 'student-4', 'student-5', 'student-6', 'student-7', 'student-8',
];
export const avatarAssets: readonly AvatarAsset[] = ['bot', ...studentAvatarAssets];

const avatarAssetSet = new Set<string>(avatarAssets);

export function isAvatarAsset(value: unknown): value is AvatarAsset {
  return typeof value === 'string' && avatarAssetSet.has(value);
}

/** FNV-1a（32 位）哈希：同名/同 id 在手机、讲台、控台落到同一张头像。 */
export function avatarHash(key: string | undefined | null): number {
  const clean = String(key ?? '').trim();
  if (!clean) return 2166136261;
  let hash = 2166136261;
  for (const char of clean) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

/** 按稳定键分配学生头像；空键固定第 1 张（与历史首字兜底行为一致）。 */
export function avatarForKey(key: string | undefined | null): StudentAvatarAsset {
  const clean = String(key ?? '').trim();
  if (!clean) return 'student-1';
  return `student-${(avatarHash(clean) % 8) + 1}` as StudentAvatarAsset;
}

/** 学生 id 是头像分配的主键：同名不同人也有不同头像，换设备 / 换会议不变。 */
export function avatarForStudentId(studentId: string): StudentAvatarAsset {
  return avatarForKey(studentId);
}

export function avatarSrc(asset: AvatarAsset, size: 128 | 256 = 128): string {
  return `/avatars/${asset}-${size}.webp`;
}
