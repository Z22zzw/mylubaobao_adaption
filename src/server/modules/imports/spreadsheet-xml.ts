export class SpreadsheetError extends Error {
  override name = 'SpreadsheetError';
}

type Tag = { name: string; attributes: Record<string, string> };
type Visitor = {
  open?: (tag: Tag, parents: readonly string[]) => void;
  text?: (text: string, path: readonly string[]) => void;
  close?: (name: string, path: readonly string[]) => void;
};

const malformed = () => new SpreadsheetError('XLSX 中的 XML 格式无效或包含不支持的声明。');

function unescapeXml(value: string) {
  if (!value.includes('&')) return value;
  return value.replace(/&(?:([^&;]{1,15});)?/g, (_match, token: string | undefined) => {
    switch (token) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
    }
    if (!token || !/^#(?:x[0-9a-fA-F]+|[0-9]+)$/.test(token)) throw malformed();
    const point = token.startsWith('#x') ? Number.parseInt(token.slice(2), 16) : Number(token.slice(1));
    if (!((point === 9 || point === 10 || point === 13) ||
      (point >= 0x20 && point <= 0xd7ff) || (point >= 0xe000 && point <= 0xfffd) ||
      (point >= 0x10000 && point <= 0x10ffff))) throw malformed();
    return String.fromCodePoint(point);
  });
}

export function scanSpreadsheetXml(source: string, root: string, visitor: Visitor) {
  const xml = source.includes('\r') ? source.replace(/\r\n?/g, '\n') : source;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(xml)) throw malformed();

  const names: string[] = [];
  const path: string[] = [];
  const namePattern = /[A-Za-z_][\w.:-]*/y;
  const spacePattern = /[\t\n ]*/y;
  let offset = 0;
  let rootSeen = false;
  const skipSpace = () => {
    spacePattern.lastIndex = offset;
    spacePattern.exec(xml);
    offset = spacePattern.lastIndex;
  };
  const takeName = () => {
    namePattern.lastIndex = offset;
    const token = namePattern.exec(xml);
    if (!token) throw malformed();
    offset = namePattern.lastIndex;
    return token[0];
  };
  const text = (value: string, raw = false) => {
    if (!path.length && (raw || value.trim())) throw malformed();
    if (path.length) {
      if (!raw && value.includes(']]>')) throw malformed();
      const decoded = raw ? value : unescapeXml(value);
      visitor.text?.(decoded, path);
    }
  };

  while (offset < xml.length) {
    if (xml[offset] !== '<') {
      const index = xml.indexOf('<', offset);
      const end = index === -1 ? xml.length : index;
      text(xml.slice(offset, end));
      offset = end;
      continue;
    }
    const ignored = xml.startsWith('<!--', offset) ? { size: 4, end: '-->' }
      : xml.startsWith('<?', offset) ? { size: 2, end: '?>' } : undefined;
    if (ignored) {
      const end = xml.indexOf(ignored.end, offset + ignored.size);
      if (end === -1) throw malformed();
      offset = end + ignored.end.length;
      continue;
    }
    if (xml.startsWith('<![CDATA[', offset)) {
      const end = xml.indexOf(']]>', offset + 9);
      if (end === -1) throw malformed();
      text(xml.slice(offset + 9, end), true);
      offset = end + 3;
      continue;
    }

    offset++;
    if (xml[offset] === '/') {
      offset++;
      const name = takeName();
      skipSpace();
      if (xml[offset++] !== '>' || names.at(-1) !== name) throw malformed();
      visitor.close?.(path.at(-1)!, path);
      names.pop();
      path.pop();
      continue;
    }

    const qualified = takeName();
    const name = qualified.split(':').at(-1)!;
    if (!path.length) {
      if (rootSeen || name !== root) throw malformed();
      rootSeen = true;
    }
    if (path.length >= 64) throw malformed();

    const attributes: Record<string, string> = Object.create(null);
    for (let count = 0; ; count++) {
      const beforeSpace = offset;
      skipSpace();
      if (xml[offset] === '/' || xml[offset] === '>') break;
      if (offset === beforeSpace || count >= 128) throw malformed();
      const key = takeName();
      skipSpace();
      if (xml[offset++] !== '=' || Object.hasOwn(attributes, key)) throw malformed();
      skipSpace();
      const quote = xml[offset++];
      if (quote !== '"' && quote !== "'") throw malformed();
      const end = xml.indexOf(quote, offset);
      if (end === -1) throw malformed();
      const value = xml.slice(offset, end);
      if (value.includes('<')) throw malformed();
      attributes[key] = unescapeXml(value.replace(/[\t\n]/g, ' '));
      offset = end + 1;
    }
    const selfClosing = xml[offset] === '/';
    if (selfClosing) offset++;
    if (xml[offset++] !== '>') throw malformed();
    visitor.open?.({ name, attributes }, path);
    path.push(name);
    if (selfClosing) {
      visitor.close?.(name, path);
      path.pop();
    } else {
      names.push(qualified);
    }
  }
  if (!rootSeen || path.length) throw malformed();
}
