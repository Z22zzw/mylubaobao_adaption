import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';

interface EntrySize {
  path: string;
  size: number;
}

type Entry = { path: string; bytes: Buffer } | (EntrySize & { checksum: number; parts: Iterable<Buffer> });

const localHeaderSize = 30;
const centralHeaderSize = 46;
const endRecordSize = 22;
const zip32MaxBytes = 0xffff_fffe;
const zip32MaxEntries = 0xfffe;
const version = 20;
const utf8Flag = 1 << 11;
const chunkSize = 64 * 1024;

export function fitsZip32(entries: EntrySize[]) {
  const totalSize = entries.reduce((total, { path, size }) => (
    total + localHeaderSize + centralHeaderSize + Buffer.byteLength(path) * 2 + size
  ), endRecordSize);
  return entries.length <= zip32MaxEntries && totalSize <= zip32MaxBytes;
}

function zipTimestamp(milliseconds: number | null) {
  const date = new Date(milliseconds ?? 0);
  const year = date.getUTCFullYear();
  if (year < 1980 || year > 2107 || !Number.isFinite(year)) return { date: 0x21, time: 0 };

  return {
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1),
  };
}

async function* writeZip(entries: AsyncIterable<Entry>, endedAt: number | null) {
  const timestamp = zipTimestamp(endedAt);
  const directory: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for await (const entry of entries) {
    const name = Buffer.from(entry.path);
    const size = 'bytes' in entry ? entry.bytes.length : entry.size;
    const checksum = 'bytes' in entry ? crc32(entry.bytes) : entry.checksum;
    const local = Buffer.alloc(localHeaderSize + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(version, 4);
    local.writeUInt16LE(utf8Flag, 6);
    local.writeUInt16LE(timestamp.time, 10);
    local.writeUInt16LE(timestamp.date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, localHeaderSize);

    const central = Buffer.alloc(centralHeaderSize + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(version, 4);
    central.writeUInt16LE(version, 6);
    central.writeUInt16LE(utf8Flag, 8);
    central.writeUInt16LE(timestamp.time, 12);
    central.writeUInt16LE(timestamp.date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, centralHeaderSize);
    directory.push(central);
    directorySize += central.length;
    offset += local.length + size;

    yield local;
    let written = 0;
    for (const bytes of 'bytes' in entry ? [entry.bytes] : entry.parts) {
      written += bytes.length;
      if (written > size) throw new Error('ZIP 文件长度校验失败。');
      for (let start = 0; start < bytes.length; start += chunkSize) {
        yield bytes.subarray(start, start + chunkSize);
      }
    }
    if (written !== size) throw new Error('ZIP 文件长度校验失败。');
  }

  yield* directory;
  const end = Buffer.alloc(endRecordSize);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length, 8);
  end.writeUInt16LE(directory.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  yield end;
}

export function zipStream(entries: AsyncIterable<Entry>, endedAt: number | null) {
  return Readable.from(writeZip(entries, endedAt), { objectMode: false });
}

/** 小型内存条目（如 Excel 工作簿）同步打包，便于导出前做体积预算。 */
export function zipBytes(entries: Iterable<{ path: string; bytes: Buffer }>, endedAt: number | null) {
  const timestamp = zipTimestamp(endedAt);
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let directorySize = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path);
    const checksum = crc32(entry.bytes);
    const local = Buffer.alloc(localHeaderSize + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(version, 4);
    local.writeUInt16LE(utf8Flag, 6);
    local.writeUInt16LE(timestamp.time, 10);
    local.writeUInt16LE(timestamp.date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(entry.bytes.length, 18);
    local.writeUInt32LE(entry.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, localHeaderSize);

    const central = Buffer.alloc(centralHeaderSize + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(version, 4);
    central.writeUInt16LE(version, 6);
    central.writeUInt16LE(utf8Flag, 8);
    central.writeUInt16LE(timestamp.time, 12);
    central.writeUInt16LE(timestamp.date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(entry.bytes.length, 20);
    central.writeUInt32LE(entry.bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, centralHeaderSize);
    parts.push(local, entry.bytes);
    directory.push(central);
    directorySize += central.length;
    offset += local.length + entry.bytes.length;
  }
  const end = Buffer.alloc(endRecordSize);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length, 8);
  end.writeUInt16LE(directory.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}
