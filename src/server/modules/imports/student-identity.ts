/**
 * 学生身份契约纯函数：规范化姓名 / 班级、生成身份键、按身份分组选代表。
 * 同名同班（含都未填班级）视为同一人；同名不同班保留为不同人。
 * 不读写数据库，便于单测与前后端共用同一套比较规则。
 */

/** 规范化：去首尾空白 → NFKC（全角/兼容字符归一）→ 合并连续空白 → 去首尾空白。 */
export function normalizeIdentityText(value: unknown): string {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
}

export function normalizeName(value: unknown): string {
  return normalizeIdentityText(value);
}

export function normalizeClass(value: unknown): string {
  return normalizeIdentityText(value);
}

/** 身份键：姓名 + 单元分隔符 + 班级；仅用于分组比较，不落库。 */
export function identityKey(name: unknown, className: unknown): string {
  return `${normalizeName(name)}\u001f${normalizeClass(className)}`;
}

/** 姓名为空的记录不参与合并（缺少身份依据，不能把空名行都认成同一个人）。 */
export function identityKeyOrNull(name: unknown, className: unknown): string | null {
  const normalized = normalizeName(name);
  return normalized ? `${normalized}\u001f${normalizeClass(className)}` : null;
}

export interface RosterIdentityFields {
  name: string;
  className: string;
  admin?: boolean;
  revision: number;
  ordinal: number;
}

export interface IdentityGroup<T> {
  /** 身份键；姓名为空的行没有身份键，每条单独成组。 */
  key: string | null;
  firstOrdinal: number;
  /** 代表：管理员优先 → revision 高优先 → ordinal 新（大）优先。 */
  representative: T;
  members: T[];
}

/** 代表优先级：负数表示 a 更优先。 */
export function compareRosterPriority(a: RosterIdentityFields, b: RosterIdentityFields): number {
  if (!!a.admin !== !!b.admin) return a.admin ? -1 : 1;
  if (a.revision !== b.revision) return b.revision - a.revision;
  return b.ordinal - a.ordinal;
}

/**
 * 按 identityKey 分组并选出代表；组顺序按组内最早 ordinal（与导入顺序一致）。
 * 同一 identityKey 的成员按代表优先级排序，members[0] 即 representative。
 */
export function groupByRosterIdentity<T>(
  rows: readonly T[],
  read: (row: T) => RosterIdentityFields,
): IdentityGroup<T>[] {
  const groups = new Map<string | symbol, { key: string | null; firstOrdinal: number; members: T[] }>();
  for (const row of rows) {
    const fields = read(row);
    const key = identityKeyOrNull(fields.name, fields.className);
    const mapKey: string | symbol = key ?? Symbol('anonymous');
    let group = groups.get(mapKey);
    if (!group) {
      group = { key, firstOrdinal: fields.ordinal, members: [] };
      groups.set(mapKey, group);
    }
    group.firstOrdinal = Math.min(group.firstOrdinal, fields.ordinal);
    group.members.push(row);
  }
  return [...groups.values()]
    .sort((a, b) => a.firstOrdinal - b.firstOrdinal)
    .map(group => {
      const members = [...group.members].sort((a, b) => compareRosterPriority(read(a), read(b)));
      return { key: group.key, firstOrdinal: group.firstOrdinal, representative: members[0]!, members };
    });
}
