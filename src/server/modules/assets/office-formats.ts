import { crc32, inflateRawSync } from 'node:zlib';

type OfficeKind = 'ppt' | 'word';

const officeParts = {
  ppt: ['ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'],
  word: ['word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'],
} as const;

type ZipEntry = { start: number; size: number; expanded: number; method: number; checksum: number };

export function readZipXml(bytes: Buffer, entry: ZipEntry, maxBytes = 1024 * 1024) {
  if (entry.expanded < 1 || entry.expanded > maxBytes) return undefined;
  try {
    const compressed = bytes.subarray(entry.start, entry.start + entry.size);
    const xml = entry.method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: entry.expanded });
    if (xml.length !== entry.expanded || crc32(xml) !== entry.checksum) return undefined;
    const encoding = xml[0] === 0xff && xml[1] === 0xfe ? 'utf-16le'
      : xml[0] === 0xfe && xml[1] === 0xff ? 'utf-16be'
        : 'utf-8';
    const content = new TextDecoder(encoding, { fatal: true }).decode(xml);
    return /<!DOCTYPE|<!ENTITY/i.test(content) ? undefined : content;
  } catch {
    return undefined;
  }
}

export function zipEntries(bytes: Buffer, maxEntries = 65535) {
  if (bytes.length < 22 || bytes.readUInt32LE(0) !== 0x04034b50) return undefined;
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 22 - 65535)) {
    if (bytes.readUInt32LE(end) === 0x06054b50 && end + 22 + bytes.readUInt16LE(end + 20) === bytes.length) break;
    end--;
  }
  if (end < Math.max(0, bytes.length - 22 - 65535)) return undefined;
  const count = bytes.readUInt16LE(end + 10);
  const directory = bytes.readUInt32LE(end + 16);
  if (count > maxEntries || bytes.readUInt32LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== count ||
    directory + bytes.readUInt32LE(end + 12) !== end) return undefined;

  const entries = new Map<string, ZipEntry>();
  let offset = directory;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) return undefined;
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const checksum = bytes.readUInt32LE(offset + 16);
    const size = bytes.readUInt32LE(offset + 20);
    const expanded = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const header = bytes.readUInt32LE(offset + 42);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    if (!nameLength || offset > end || header + 30 > directory || (flags & 1) ||
      (method !== 0 && method !== 8) || (method === 0 && size !== expanded) ||
      bytes.readUInt32LE(header) !== 0x04034b50 || bytes.readUInt16LE(header + 6) !== flags ||
      bytes.readUInt16LE(header + 8) !== method || bytes.readUInt16LE(header + 26) !== nameLength ||
      !name.equals(bytes.subarray(header + 30, header + 30 + nameLength))) return undefined;
    const start = header + 30 + nameLength + bytes.readUInt16LE(header + 28);
    if (start + size > directory) return undefined;
    if (!(flags & 8) && (bytes.readUInt32LE(header + 14) !== checksum ||
      bytes.readUInt32LE(header + 18) !== size || bytes.readUInt32LE(header + 22) !== expanded)) return undefined;
    const path = name.toString('utf8');
    if (path.startsWith('/') || /[\\\u0000]/.test(path) || path.split('/').includes('..') || entries.has(path)) return undefined;
    entries.set(path, { start, size, expanded, method, checksum });
  }
  return offset === end ? entries : undefined;
}

function attribute(tag: string, name: string) {
  return new RegExp('\\s' + name + '\\s*=\\s*(["\'])(.*?)\\1').exec(tag)?.[2];
}

function startsWithRoot(content: string, name: string) {
  let offset = 0;
  while (offset < content.length) {
    while (/\s/.test(content[offset] ?? '')) offset++;
    const endMarker = content.startsWith('<?xml ', offset) ? '?>'
      : content.startsWith('<!--', offset) ? '-->' : undefined;
    if (!endMarker) break;
    const end = content.indexOf(endMarker, offset + 4);
    if (end === -1) return false;
    offset = end + endMarker.length;
  }
  return new RegExp('^<(?:[\\w.-]+:)?' + name + '(?:\\s|/?>)').test(content.slice(offset));
}

export function isOoxml(bytes: Buffer, kind: OfficeKind) {
  const entries = zipEntries(bytes);
  if (!entries) return false;
  const [part, contentType] = officeParts[kind];
  const typesEntry = entries.get('[Content_Types].xml');
  const rootRelationshipsEntry = entries.get('_rels/.rels');
  const main = entries.get(part);
  if (!typesEntry || !rootRelationshipsEntry || !main?.expanded) return false;
  const types = readZipXml(bytes, typesEntry);
  const relationships = readZipXml(bytes, rootRelationshipsEntry);
  const mainXml = readZipXml(bytes, main, 16 * 1024 * 1024);
  const rootName = kind === 'ppt' ? 'presentation' : 'document';
  if (!types || !relationships || !mainXml || !startsWithRoot(mainXml, rootName) ||
    !startsWithRoot(types, 'Types') || !startsWithRoot(relationships, 'Relationships') ||
    /macroEnabled/i.test(types) || [...entries.keys()].some((name) => /(?:^|\/)vbaProject\.bin$/i.test(name))) return false;
  return (types.match(/<(?:[\w.-]+:)?Override\s[^>]*>/g) ?? []).some((tag) => (
    attribute(tag, 'PartName') === '/' + part && attribute(tag, 'ContentType') === contentType
  )) && (relationships.match(/<(?:[\w.-]+:)?Relationship\s[^>]*>/g) ?? []).some((tag) => (
    attribute(tag, 'Type')?.endsWith('/officeDocument') &&
    attribute(tag, 'Target')?.replace(/^\//, '') === part && attribute(tag, 'TargetMode') !== 'External'
  ));
}

const endOfChain = 0xfffffffe;
const noStream = 0xffffffff;

function sectorChain(first: number, next: (index: number) => number | undefined, limit: number) {
  const sectors: number[] = [];
  const seen = new Set<number>();
  let sector: number | undefined = first;
  while (sector !== endOfChain) {
    if (sector === undefined || sector >= limit || seen.has(sector)) return undefined;
    sectors.push(sector);
    seen.add(sector);
    sector = next(sector);
  }
  return sectors;
}

function compoundDocument(bytes: Buffer) {
  if (bytes.length < 1536 || bytes.readBigUInt64BE(0) !== 0xd0cf11e0a1b11ae1n ||
    bytes.readUInt16LE(28) !== 0xfffe || bytes.readUInt16LE(32) !== 6 || bytes.readUInt32LE(56) !== 4096) return undefined;
  const version = bytes.readUInt16LE(26);
  const shift = bytes.readUInt16LE(30);
  if (!((version === 3 && shift === 9) || (version === 4 && shift === 12))) return undefined;
  const sectorSize = 1 << shift;
  if (bytes.length % sectorSize || bytes.length < 3 * sectorSize) return undefined;
  const sectorCount = bytes.length / sectorSize - 1;
  const entriesPerSector = sectorSize / 4;
  const offsetOf = (sector: number) => (sector + 1) * sectorSize;
  const fatCount = bytes.readUInt32LE(44);
  if (!fatCount || fatCount > sectorCount || fatCount * entriesPerSector < sectorCount) return undefined;
  const fat: number[] = [];
  for (let i = 0; i < Math.min(109, fatCount); i++) fat.push(bytes.readUInt32LE(76 + i * 4));
  const difatCount = bytes.readUInt32LE(72);
  const difat = sectorChain(bytes.readUInt32LE(68), (index) => bytes.readUInt32LE(offsetOf(index) + sectorSize - 4), sectorCount);
  if (!difat || difat.length !== difatCount) return undefined;
  for (const sector of difat) {
    for (let i = 0; i < entriesPerSector - 1 && fat.length < fatCount; i++) {
      fat.push(bytes.readUInt32LE(offsetOf(sector) + i * 4));
    }
  }
  if (fat.length !== fatCount || fat.some((sector) => sector >= sectorCount) || new Set(fat).size !== fat.length) return undefined;
  const nextSector = (index: number) => bytes.readUInt32LE(offsetOf(fat[Math.floor(index / entriesPerSector)]) + (index % entriesPerSector) * 4);
  // macOS textutil also writes an end-of-chain marker for its FAT sector.
  if (!fat.every((index) => [0xfffffffd, endOfChain].includes(nextSector(index))) ||
    !difat.every((index) => nextSector(index) === 0xfffffffc)) return undefined;

  const directory = sectorChain(bytes.readUInt32LE(48), nextSector, sectorCount);
  if (!directory?.length || (version === 4 && directory.length !== bytes.readUInt32LE(40))) return undefined;
  const entriesPerDirectorySector = sectorSize / 128;
  const entryCount = directory.length * entriesPerDirectorySector;
  const entry = (index: number) => {
    const offset = offsetOf(directory[Math.floor(index / entriesPerDirectorySector)]) + (index % entriesPerDirectorySector) * 128;
    return bytes.subarray(offset, offset + 128);
  };
  const root = entry(0);
  if (root[66] !== 5) return undefined;

  const streams = new Map<string, Buffer>();
  const pending = [root.readUInt32LE(76)];
  const visited = new Set<number>();
  while (pending.length) {
    const index = pending.pop()!;
    if (index === noStream) continue;
    if (!index || index >= entryCount || visited.has(index)) return undefined;
    visited.add(index);
    const node = entry(index);
    const nameSize = node.readUInt16LE(64);
    if (nameSize < 4 || nameSize > 64 || (nameSize & 1) || node.readUInt16LE(nameSize - 2) !== 0) return undefined;
    const name = node.toString('utf16le', 0, nameSize - 2).toLowerCase();
    if (node[66] === 2) {
      if (streams.has(name)) return undefined;
      streams.set(name, node);
    } else if (node[66] !== 1) return undefined;
    pending.push(node.readUInt32LE(68), node.readUInt32LE(72));
  }

  const streamSize = (node: Buffer) => Number(version === 3 ? node.readUInt32LE(120) : node.readBigUInt64LE(120));
  const miniFat = sectorChain(bytes.readUInt32LE(60), nextSector, sectorCount);
  const miniStream = sectorChain(root.readUInt32LE(116), nextSector, sectorCount);
  if (!miniFat || !miniStream || miniFat.length !== bytes.readUInt32LE(64) ||
    miniStream.length !== Math.ceil(streamSize(root) / sectorSize)) return undefined;
  const miniSectorSize = 64;
  const maxMiniSector = Math.min(miniFat.length * entriesPerSector, Math.floor(streamSize(root) / miniSectorSize));
  const nextMiniSector = (index: number) => bytes.readUInt32LE(offsetOf(miniFat[Math.floor(index / entriesPerSector)]) + (index % entriesPerSector) * 4);
  const offsetOfMiniSector = (index: number) => {
    const offset = index * miniSectorSize;
    return offsetOf(miniStream[Math.floor(offset / sectorSize)]) + (offset % sectorSize);
  };

  return (name: string) => {
    const node = streams.get(name);
    if (!node) return undefined;
    const size = streamSize(node);
    if (size <= 0 || size > bytes.length) return undefined;
    const small = size < 4096;
    const unit = small ? miniSectorSize : sectorSize;
    const offsetOfUnit = small ? offsetOfMiniSector : offsetOf;
    const units = sectorChain(node.readUInt32LE(116), small ? nextMiniSector : nextSector, small ? maxMiniSector : sectorCount);
    if (!units || units.length !== Math.ceil(size / unit)) return undefined;
    return {
      size,
      read(offset: number, length: number) {
        if (offset + length > size) return undefined;
        const content = Buffer.alloc(length);
        let written = 0;
        while (written < length) {
          const within = offset % unit;
          const start = offsetOfUnit(units[Math.floor(offset / unit)]) + within;
          const amount = Math.min(length - written, unit - within);
          bytes.copy(content, written, start, start + amount);
          written += amount;
          offset += amount;
        }
        return content;
      },
    };
  };
}

export function isLegacyOffice(bytes: Buffer, kind: OfficeKind) {
  const stream = compoundDocument(bytes);
  if (!stream) return false;
  if (kind === 'word') {
    const header = stream('worddocument')?.read(0, 32);
    if (!header || header.readUInt16LE(0) !== 0xa5ec) return false;
    const flags = header.readUInt16LE(10);
    if (flags & 0x8100) return false; // Encrypted and obfuscated files cannot be checked.
    return Boolean(stream(flags & 0x0200 ? '1table' : '0table'));
  }

  const current = stream('current user');
  const document = stream('powerpoint document');
  const header = current?.read(0, 28);
  if (!current || !document || !header || header.readUInt16LE(2) !== 0x0ff6 ||
    header.readUInt32LE(4) + 8 > current.size || header.readUInt32LE(8) !== 20 ||
    header.readUInt32LE(12) !== 0xe391c05f) return false;
  const editOffset = header.readUInt32LE(16);
  const edit = document.read(editOffset, 8);
  return Boolean(edit && edit.readUInt16LE(2) === 0x0ff5 && editOffset + 8 + edit.readUInt32LE(4) <= document.size);
}
