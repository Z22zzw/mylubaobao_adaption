import { posix } from 'node:path';
import { studentImportLimits as limits } from '../../../contracts/students.ts';
import { readZipXml, zipEntries } from '../assets/office-formats.ts';
import { scanSpreadsheetXml, SpreadsheetError } from './spreadsheet-xml.ts';

export type SourceSheet = { name: string; rows: { number: number; values: string[] }[] };
type Relationship = { type: string; target: string; external: boolean };

const invalidWorkbook = () => new SpreadsheetError('XLSX 内容缺失、损坏或格式不受支持。');
const worksheetLinkType = /^https?:\/\/(?:schemas\.openxmlformats\.org\/officeDocument\/2006|purl\.oclc\.org\/ooxml\/officeDocument)\/relationships\//;
const workbookContentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
const numeric = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?$/;
const secondsPerDay = 86400;
const millisecondsPerDay = secondsPerDay * 1000;

function relationships(source: string) {
  const relations = new Map<string, Relationship>();
  scanSpreadsheetXml(source, 'Relationships', {
    open({ name, attributes }, parents) {
      if (name !== 'Relationship' || parents.length !== 1) return;
      const { Id, Type, Target, TargetMode } = attributes;
      if (!Id || !Type || !Target || relations.has(Id)) throw invalidWorkbook();
      relations.set(Id, { type: Type.replace(worksheetLinkType, ''), target: Target, external: TargetMode === 'External' });
    },
  });
  return relations;
}

function relatedPart(owner: string, relation: Relationship) {
  if (relation.external) throw new SpreadsheetError('XLSX 工作表引用了外部文件，无法预览。');
  try {
    const target = decodeURIComponent(relation.target);
    if (!target || /[\\:\u0000-\u001f?#]/u.test(target)) throw invalidWorkbook();
    const path = target.startsWith('/') ? posix.normalize(target.slice(1)) : posix.join(posix.dirname(owner), target);
    if (path === '.' || path === '..' || path.startsWith('../') || path.startsWith('/')) throw invalidWorkbook();
    return path;
  } catch {
    throw invalidWorkbook();
  }
}

function uniqueRelation(relations: Map<string, Relationship>, type: string) {
  const matches = [...relations.values()].filter((relation) => relation.type === type);
  if (matches.length > 1) throw invalidWorkbook();
  return matches[0];
}

function checkText(value: string) {
  if (value.length > limits.cellLength) throw new SpreadsheetError('单元格文字超过长度上限。');
  return value;
}

function excelText(value: string) {
  const text = value.replace(/_x([\da-fA-F]{4})_/g, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]|[\uD800-\uDFFF]/u.test(text)) {
    throw new SpreadsheetError('XLSX 中含有无法导入的字符。');
  }
  return checkText(text);
}

function appendText(current: string, addition: string) {
  if (current.length + addition.length > limits.cellLength * 7) {
    throw new SpreadsheetError('单元格文字超过长度上限。');
  }
  return current + addition;
}

function richTextPath(path: readonly string[], container: string) {
  return path.at(-1) === 't' &&
    (path.at(-2) === container || (path.at(-2) === 'r' && path.at(-3) === container));
}

function readSharedStrings(source: string) {
  const values: string[] = [];
  let value: string | undefined;
  let run = '';
  scanSpreadsheetXml(source, 'sst', {
    open({ name }, parents) {
      if (name === 'si' && parents.length === 1) value = '';
      if (name === 't' && value !== undefined) run = '';
    },
    text(text, path) {
      if (value !== undefined && richTextPath(path, 'si')) run = appendText(run, text);
    },
    close(name, path) {
      if (value === undefined) return;
      if (richTextPath(path, 'si')) value = checkText(value + excelText(run));
      if (name === 'si' && path.length === 2) {
        if (values.length >= limits.cells) throw new SpreadsheetError('XLSX 文本条目数量超过上限。');
        values.push(value);
        value = undefined;
      }
    },
  });
  return values;
}

type CellFormat = { kind: 'raw' | 'date' | 'time' | 'datetime' | 'duration' } | { kind: 'zeroes'; width: number };
const raw: CellFormat = { kind: 'raw' };

function cellFormat(id: number, format?: string): CellFormat {
  if (id === 22) return { kind: 'datetime' };
  if ([18, 19, 20, 21, 32, 33, 45, 47].includes(id)) return { kind: 'time' };
  if (id === 46) return { kind: 'duration' };
  if ((id >= 14 && id <= 17) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return { kind: 'date' };
  if (!format) return raw;

  const first = format.replace(/"(?:[^"]|"")*"|[\\_*]./g, '').split(';', 1)[0].toLowerCase();
  if (/^0{2,128}$/.test(first) && /^0+(?:;|$)/.test(format)) return { kind: 'zeroes', width: first.length };
  if (/\[(?:h+|m+|s+)\]/.test(first)) return { kind: 'duration' };
  const dateTokens = first.replace(/\[[^\]]*\]/g, '');
  const date = /[dy]/.test(dateTokens);
  const time = /[hs]/.test(dateTokens) || /am\/pm|a\/p/.test(dateTokens);
  if (date && time) return { kind: 'datetime' };
  if (time) return { kind: 'time' };
  if (date || /m/.test(dateTokens)) return { kind: 'date' };
  return raw;
}

function uint(value: string) {
  if (!/^\d{1,10}$/.test(value)) throw invalidWorkbook();
  return Number(value);
}

function readStyles(source: string) {
  const custom = new Map<number, string>();
  const styleIds: number[] = [];
  scanSpreadsheetXml(source, 'styleSheet', {
    open({ name, attributes }, parents) {
      if (parents.length !== 2) return;
      if (name === 'numFmt' && parents[1] === 'numFmts') {
        const id = uint(attributes.numFmtId ?? '');
        if (attributes.formatCode === undefined || custom.has(id)) throw invalidWorkbook();
        custom.set(id, attributes.formatCode);
      }
      if (name === 'xf' && parents[1] === 'cellXfs') styleIds.push(uint(attributes.numFmtId ?? '0'));
    },
  });
  return styleIds.map((id) => cellFormat(id, custom.get(id)));
}

function formatNumber(value: string, format: CellFormat, date1904: boolean) {
  if (!numeric.test(value)) throw invalidWorkbook();
  if (format.kind === 'raw') return value;
  if (format.kind === 'zeroes') {
    const integer = /^([+-]?)([0-9]+)(?:\.0*)?$/.exec(value);
    return integer ? integer[1] + integer[2].padStart(format.width, '0') : value;
  }

  const serial = Number(value);
  const roundedSeconds = Math.round(serial * secondsPerDay);
  if (!Number.isSafeInteger(roundedSeconds) || serial < 0) return value;
  const seconds = roundedSeconds % secondsPerDay;
  const time = [
    Math.floor((format.kind === 'duration' ? roundedSeconds : seconds) / 3600),
    Math.floor(seconds / 60) % 60,
    seconds % 60,
  ].map((part) => String(part).padStart(2, '0')).join(':');
  if (format.kind === 'time' || format.kind === 'duration') return time;
  const days = format.kind === 'date' ? Math.floor(serial) : Math.floor(roundedSeconds / secondsPerDay);
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const offset = date1904 || days < 60 ? days : days - 1;
  const timestamp = base + offset * millisecondsPerDay;
  if (timestamp > Date.UTC(9999, 11, 31)) return value;
  const date = !date1904 && days === 60 ? '1900-02-29' : new Date(timestamp).toISOString().slice(0, 10);
  return format.kind === 'datetime' ? date + ' ' + time : date;
}

type Cell = { type: string; column: number; style: number; value: string; inline: string; run: string; cacheSeen: boolean };

function resolveCell(cell: Cell, shared: string[], styles: CellFormat[], date1904: boolean) {
  const value = cell.value.trim();
  if (cell.type === 'inlineStr') return checkText(cell.inline);
  if (cell.type === 'str') return excelText(cell.value);
  if (!value) return '';
  switch (cell.type) {
    case 's': {
      const found = shared[uint(value)];
      if (found === undefined) throw invalidWorkbook();
      return found;
    }
    case 'b':
      if (value !== '0' && value !== '1') throw invalidWorkbook();
      return value === '1' ? 'TRUE' : 'FALSE';
    case 'e':
    case 'd':
      return checkText(value);
    case 'n':
      return checkText(formatNumber(value, styles[cell.style] ?? raw, date1904));
    default:
      throw invalidWorkbook();
  }
}

function readWorksheet(source: string, name: string, options: {
  shared: string[];
  styles: CellFormat[];
  date1904: boolean;
  countCell: () => void;
}): SourceSheet {
  const rows: SourceSheet['rows'] = [];
  let row: SourceSheet['rows'][number] | undefined;
  let lastRow = 0;
  let nextColumn = 0;
  let cell: Cell | undefined;
  let sheetDataSeen = false;

  scanSpreadsheetXml(source, 'worksheet', {
    open({ name: tag, attributes }, parents) {
      if (tag === 'sheetData' && parents.length === 1) {
        if (sheetDataSeen) throw invalidWorkbook();
        sheetDataSeen = true;
      }
      if (tag === 'row' && parents.length === 2 && parents[1] === 'sheetData') {
        if (rows.length > limits.rowsPerSheet) throw new SpreadsheetError('工作表数据行数超过上限。');
        const number = attributes.r ? uint(attributes.r) : lastRow + 1;
        if (number <= lastRow || number > 1048576) throw invalidWorkbook();
        row = { number, values: [] };
        nextColumn = 0;
      }
      if (tag === 'c' && row && parents.length === 3 && parents[2] === 'row') {
        options.countCell();
        let column = nextColumn;
        if (attributes.r !== undefined) {
          const address = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(attributes.r);
          if (!address || Number(address[2]) !== row.number) throw invalidWorkbook();
          column = [...address[1]].reduce((index, char) => index * 26 + char.charCodeAt(0) - 64, 0) - 1;
        }
        if (column < nextColumn) throw invalidWorkbook();
        if (column >= limits.columnsPerSheet) throw new SpreadsheetError('工作表列数超过上限。');
        const style = attributes.s === undefined ? 0 : uint(attributes.s);
        if (style > 0 && style >= options.styles.length) throw invalidWorkbook();
        cell = { type: attributes.t ?? 'n', column, style, value: '', inline: '', run: '', cacheSeen: false };
        nextColumn = column + 1;
      }
      if (tag === 't' && cell) cell.run = '';
      if (tag === 'v' && cell && parents.length === 4 && parents[3] === 'c') {
        if (cell.cacheSeen) throw invalidWorkbook();
        cell.cacheSeen = true;
      }
    },
    text(text, path) {
      if (!cell) return;
      if (path.length === 5 && path[4] === 'v') cell.value = appendText(cell.value, text);
      if (richTextPath(path, 'is')) cell.run = appendText(cell.run, text);
    },
    close(tag, path) {
      if (cell && richTextPath(path, 'is')) cell.inline = checkText(cell.inline + excelText(cell.run));
      if (tag === 'c' && path.length === 4 && row && cell) {
        row.values[cell.column] = resolveCell(cell, options.shared, options.styles, options.date1904);
        cell = undefined;
      }
      if (tag === 'row' && path.length === 3 && row) {
        lastRow = row.number;
        rows.push(row);
        row = undefined;
      }
    },
  });
  if (!sheetDataSeen) throw invalidWorkbook();
  return { name, rows };
}

export function readWorkbook(bytes: Buffer): SourceSheet[] {
  const archive = zipEntries(bytes, 1024);
  if (!archive) throw invalidWorkbook();
  let total = 0;
  for (const [name, entry] of archive) {
    if (/(?:^|\/)vbaProject\.bin$/i.test(name)) throw new SpreadsheetError('请选择不含宏的 XLSX 文件。');
    total += entry.expanded;
    if (total > limits.decodedBytes) throw new SpreadsheetError('XLSX 解压后的体积超过上限。');
  }
  const xml = (name: string) => {
    const entry = archive.get(name);
    const content = entry && readZipXml(bytes, entry, limits.decodedBytes);
    if (!content) throw invalidWorkbook();
    return content;
  };

  const workbook = uniqueRelation(relationships(xml('_rels/.rels')), 'officeDocument');
  if (!workbook) throw invalidWorkbook();
  const bookPath = relatedPart('', workbook);
  let workbookType = '';
  scanSpreadsheetXml(xml('[Content_Types].xml'), 'Types', {
    open({ name, attributes }, parents) {
      if (name !== 'Override' || parents.length !== 1 || attributes.PartName !== '/' + bookPath) return;
      if (workbookType) throw invalidWorkbook();
      workbookType = attributes.ContentType ?? '';
    },
  });
  if (workbookType !== workbookContentType) throw new SpreadsheetError('请选择不含宏的普通 XLSX 工作簿。');

  const sheets: { name: string; relationId: string }[] = [];
  let date1904 = false;
  scanSpreadsheetXml(xml(bookPath), 'workbook', {
    open({ name, attributes }, parents) {
      if (name === 'workbookPr' && parents.length === 1) date1904 = ['1', 'true'].includes(attributes.date1904);
      if (name !== 'sheet' || parents.length !== 2 || parents[1] !== 'sheets') return;
      const idAttributes = Object.keys(attributes).filter((key) => key.endsWith(':id'));
      const relationId = idAttributes.length === 1 ? attributes[idAttributes[0]] : '';
      const sheetName = attributes.name ?? '';
      if (!relationId || !sheetName.trim() || sheetName.length > 128) throw invalidWorkbook();
      if (sheets.length >= limits.sheets) throw new SpreadsheetError('XLSX 工作表数量超过上限。');
      sheets.push({ name: sheetName, relationId });
    },
  });

  const bookRels = relationships(xml(posix.join(posix.dirname(bookPath), '_rels', posix.basename(bookPath) + '.rels')));
  const sharedPart = uniqueRelation(bookRels, 'sharedStrings');
  const stylePart = uniqueRelation(bookRels, 'styles');
  const shared = sharedPart ? readSharedStrings(xml(relatedPart(bookPath, sharedPart))) : [];
  const styles = stylePart ? readStyles(xml(relatedPart(bookPath, stylePart))) : [];
  let cells = 0;
  const countCell = () => {
    if (++cells > limits.cells) throw new SpreadsheetError('表格单元格数量超过上限。');
  };

  const used = new Set<string>();
  const result: SourceSheet[] = [];
  for (const sheet of sheets) {
    const relation = bookRels.get(sheet.relationId);
    if (!relation) throw invalidWorkbook();
    if (relation.type === 'chartsheet') continue;
    if (relation.type !== 'worksheet') throw invalidWorkbook();
    const target = relatedPart(bookPath, relation);
    if (used.has(target)) throw invalidWorkbook();
    used.add(target);
    result.push(readWorksheet(xml(target), sheet.name, { shared, styles, date1904, countCell }));
  }
  if (!result.length) throw new SpreadsheetError('XLSX 中没有可读取的数据工作表。');
  return result;
}
