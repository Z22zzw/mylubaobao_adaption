import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Button, Field, Select } from '../../components/ui/controls.tsx';
import { studentImportLimits } from '../../contracts/students.ts';
import type { StudentImportImageEdits, StudentImportPreview, StudentImportResult, StudentImportSheet } from '../../contracts/students.ts';
import { studentApi, studentErrorText, StudentRequestError } from './student-api.ts';
import { ArchiveDialog } from './archive-dialog.tsx';

const previewPageSize = 25;
type ImageSelection = {
  headerRowNumber: number | null;
  columnLabels: Record<string, string>;
  cellEdits: Record<number, Record<string, string>>;
};
type SheetSelection = { rows: Set<number>; columns: Set<string>; page: number; image?: ImageSelection };
type ImportActivity = 'loading' | 'committing' | 'cancelling' | null;
type Upload = { controller: AbortController; image: boolean };

function fullSelection(sheet: StudentImportSheet, current: SheetSelection): SheetSelection {
  return {
    ...current,
    rows: new Set(sheet.rows.filter(row => !current.image || row.number > (current.image.headerRowNumber ?? Infinity)).map(row => row.number)),
    columns: new Set(sheet.columns.map(column => column.id)),
  };
}

function initialSelection(sheet: StudentImportSheet): SheetSelection {
  const empty = { rows: new Set<number>(), columns: new Set<string>(), page: 1 };
  return sheet.kind === 'image' ? { ...empty, image: { headerRowNumber: null, columnLabels: {}, cellEdits: {} } }
    : fullSelection(sheet, empty);
}

function toggleSelection<T>(previous: Set<T>, value: T, checked: boolean) {
  const next = new Set(previous);
  if (checked) next.add(value);
  else next.delete(value);
  return next;
}

export function StudentImport({ onImported, disabled }: { onImported: () => void; disabled?: boolean }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const resultPanel = useRef<HTMLElement>(null);
  const uploadRequest = useRef<Upload | null>(null);
  const imageStageId = useRef<string | null>(null);
  const committing = useRef(false);
  const originalImage = useRef<string | null>(null);
  const [open, setOpen] = useState(false);
  const [activity, setActivity] = useState<ImportActivity>(null);
  const [preview, setPreview] = useState<StudentImportPreview | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [sheetId, setSheetId] = useState('');
  const [selections, setSelections] = useState<Record<string, SheetSelection>>({});
  const [result, setResult] = useState<StudentImportResult | null>(null);
  const [error, setError] = useState('');
  const [commitUncertain, setCommitUncertain] = useState(false);

  useEffect(() => {
    if (result) resultPanel.current?.focus({ preventScroll: true });
  }, [result]);
  useEffect(() => () => {
    uploadRequest.current?.controller.abort();
    uploadRequest.current = null;
    if (originalImage.current) URL.revokeObjectURL(originalImage.current);
    originalImage.current = null;
    if (imageStageId.current && !committing.current) void studentApi.cancelImport(imageStageId.current).catch(() => {});
    imageStageId.current = null;
  }, []);

  const sheet = preview?.sheets.find(item => item.id === sheetId);
  const selection = sheet ? selections[sheet.id] : undefined;
  const image = selection?.image;
  const selectedLabels = sheet?.columns.filter(column => selection?.columns.has(column.id))
    .map(column => ({ columnId: column.id, label: image?.columnLabels[column.id] ?? '' })) ?? [];
  const normalizedLabels = selectedLabels.map(item => item.label.trim());
  const labelError = !image ? '' : normalizedLabels.some(label => !label) ? '请补齐所选列的列名。'
    : normalizedLabels.some(label => label.length > studentImportLimits.headerLength) ? '所选列的列名超过长度上限。'
      : new Set(normalizedLabels).size !== normalizedLabels.length ? '所选列的列名不能重复。' : '';

  function changeSheet(nextId: string) {
    const next = preview?.sheets.find(item => item.id === nextId);
    if (!next) return;
    setSheetId(next.id);
    setSelections(current => current[next.id] ? current : { ...current, [next.id]: initialSelection(next) });
  }

  function updateSelection(update: (value: SheetSelection) => SheetSelection) {
    setSelections(current => ({ ...current, [sheetId]: update(current[sheetId]) }));
  }

  function chooseHeader(rowNumber: number) {
    if (!sheet || !image) return;
    const index = sheet.rows.findIndex(row => row.number === rowNumber);
    const row = sheet.rows[index];
    if (!row) return;
    setError('');
    updateSelection(current => fullSelection(sheet, {
      ...current,
      page: Math.floor(index / previewPageSize) + 1,
      image: {
        headerRowNumber: rowNumber,
        columnLabels: Object.fromEntries(sheet.columns.map((column, i) => [column.id, row.values[i] ?? ''])),
        cellEdits: current.image?.cellEdits ?? {},
      },
    }));
  }

  function editColumn(columnId: string, label: string) {
    setError('');
    updateSelection(current => current.image ? ({ ...current, image: {
      ...current.image, columnLabels: { ...current.image.columnLabels, [columnId]: label },
    } }) : current);
  }

  function editCell(rowNumber: number, columnId: string, value: string, original: string) {
    setError('');
    updateSelection(current => {
      if (!current.image) return current;
      const rowEdits = { ...current.image.cellEdits[rowNumber] };
      if (value === original) delete rowEdits[columnId];
      else rowEdits[columnId] = value;
      return { ...current, image: { ...current.image, cellEdits: { ...current.image.cellEdits, [rowNumber]: rowEdits } } };
    });
  }

  function clearPreview() {
    imageStageId.current = null;
    if (originalImage.current) URL.revokeObjectURL(originalImage.current);
    originalImage.current = null;
    setImageUrl(null);
    setPreview(null);
    setSelections({});
    setSheetId('');
  }

  function closePreview() {
    setOpen(false);
    clearPreview();
    setResult(null);
    setError('');
    setCommitUncertain(false);
  }

  async function upload(file: File, image: boolean) {
    if (uploadRequest.current) return;
    setOpen(true);
    clearPreview();
    setResult(null);
    setError('');
    setCommitUncertain(false);
    const extension = image ? /\.(?:png|jpe?g)$/i : /\.(?:csv|tsv|xlsx)$/i;
    if (!extension.test(file.name)) {
      setError(image ? '请选择 PNG 或 JPEG 图片。' : '请选择 CSV、TSV 或 XLSX 表格。');
      return;
    }
    if (file.size > studentImportLimits.fileBytes) {
      setError(image ? `图片不得超过 ${studentImportLimits.fileBytes / 1024 / 1024} MB，请缩小后再导入。`
        : `表格不得超过 ${studentImportLimits.fileBytes / 1024 / 1024} MB，请拆分后再导入。`);
      return;
    }
    if (image) {
      originalImage.current = URL.createObjectURL(file);
      setImageUrl(originalImage.current);
    }
    const request: Upload = { controller: new AbortController(), image };
    uploadRequest.current = request;
    setActivity('loading');
    try {
      const parsed = image ? await studentApi.uploadImage(file, request.controller.signal) : await studentApi.upload(file);
      if (uploadRequest.current !== request || request.controller.signal.aborted) {
        void studentApi.cancelImport(parsed.id).catch(() => {});
        return;
      }
      const first = parsed.sheets[0];
      if (!first || (image && parsed.sheets.some(item => item.kind !== 'image'))) {
        void studentApi.cancelImport(parsed.id).catch(() => {});
        setError(image ? '图片中没有可预览的表格。' : '表格中没有可预览的工作表。');
        return;
      }
      if (image) imageStageId.current = parsed.id;
      setPreview(parsed);
      if (!image || parsed.sheets.length === 1) {
        setSheetId(first.id);
        setSelections({ [first.id]: initialSelection(first) });
      }
    } catch (failure) {
      if (uploadRequest.current === request) {
        setError(studentErrorText(failure, image ? '无法识别图片，请重新选择文件。' : '无法读取表格，请重新选择文件。'));
      }
    } finally {
      if (uploadRequest.current === request) {
        uploadRequest.current = null;
        setActivity(null);
      }
    }
  }

  function chooseFile(event: ChangeEvent<HTMLInputElement>, image: boolean) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (file) void upload(file, image);
  }

  async function dismiss() {
    if (activity === 'loading' && uploadRequest.current?.image) {
      uploadRequest.current.controller.abort();
      uploadRequest.current = null;
      setActivity(null);
      closePreview();
      return;
    }
    if (activity) return;
    if (!preview || result) {
      closePreview();
      return;
    }
    setActivity('cancelling');
    setError('');
    try {
      await studentApi.cancelImport(preview.id);
      if (commitUncertain) onImported();
      closePreview();
    } catch (failure) {
      if (failure instanceof StudentRequestError && [404, 410].includes(failure.status)) {
        if (commitUncertain) onImported();
        closePreview();
      }
      else setError(studentErrorText(failure, '无法清除这次预览，请重试取消。'));
    } finally {
      setActivity(null);
    }
  }

  async function commit() {
    if (!preview || !sheet || !selection?.rows.size || !selection.columns.size || activity || committing.current || labelError) return;
    if (image?.headerRowNumber === null) return;
    const columnIds = sheet.columns.filter(column => selection.columns.has(column.id)).map(column => column.id);
    const rowNumbers = sheet.rows.filter(row => selection.rows.has(row.number)).map(row => row.number);
    const imageEdits: StudentImportImageEdits | undefined = image ? {
      headerRowNumber: image.headerRowNumber,
      columnLabels: selectedLabels,
      cellEdits: rowNumbers.flatMap(rowNumber => columnIds.flatMap(columnId => {
        const value = image.cellEdits[rowNumber]?.[columnId];
        return value === undefined ? [] : [{ rowNumber, columnId, value }];
      })),
    } : undefined;
    committing.current = true;
    setActivity('committing');
    setError('');
    try {
      const saved = await studentApi.commitImport(preview.id, sheet.id, columnIds, rowNumbers, imageEdits);
      if (saved.failures.length === 0 && saved.duplicates.length === 0) {
        closePreview();
        onImported();
        return;
      }
      clearPreview();
      setResult(saved);
      setCommitUncertain(false);
      if (saved.inserted) onImported();
    } catch (failure) {
      const uncertain = !(failure instanceof StudentRequestError) || failure.status >= 500;
      setCommitUncertain(uncertain);
      setError(studentErrorText(failure, '没有收到导入结果，请重试确认。'));
    } finally {
      committing.current = false;
      setActivity(null);
    }
  }

  const pageCount = sheet ? Math.max(1, Math.ceil(sheet.rows.length / previewPageSize)) : 1;
  const start = selection ? (selection.page - 1) * previewPageSize : 0;
  const choicesDisabled = activity !== null || commitUncertain;
  const cancellingRecognition = activity === 'loading' && !!imageUrl;
  const headerChosen = image ? image.headerRowNumber !== null : true;

  return (
    <>
      <Button icon="plus" aria-haspopup="dialog" disabled={disabled}
        onClick={(event) => { event.currentTarget.focus(); fileInput.current?.click(); }}>导入表格</Button>
      <Button icon="plus" aria-haspopup="dialog" disabled={disabled}
        onClick={(event) => { event.currentTarget.focus(); imageInput.current?.click(); }}>导入图片</Button>
      <input ref={fileInput} type="file" aria-label="上传学生表格" accept=".csv,.tsv,.xlsx" hidden disabled={disabled}
        onChange={(event) => chooseFile(event, false)} />
      <input ref={imageInput} type="file" aria-label="上传学生图片" accept=".png,.jpg,.jpeg,image/png,image/jpeg" hidden disabled={disabled}
        onChange={(event) => chooseFile(event, true)} />
      <ArchiveDialog label="选择导入内容" open={open} wide busy={activity !== null && !cancellingRecognition} onDismiss={() => void dismiss()}>
        {activity === 'loading' && <p role="status">{cancellingRecognition ? '正在本机识别图片…' : '正在读取表格…'}</p>}
        {error && <p className="student-feedback" role="alert">{error}</p>}
        {preview && <p className="student-file-name small muted">{preview.fileName}</p>}
        {imageUrl && <div className="archive-dialog-stack">
          <img className="student-import-image" src={imageUrl} alt="待核对的原始图片" />
          {preview && <a className="small" href={imageUrl} target="_blank" rel="noreferrer">在新标签页查看原图</a>}
        </div>}
        {cancellingRecognition && <div className="archive-dialog-actions"><Button onClick={() => void dismiss()}>取消识别</Button></div>}
        {imageUrl && preview && preview.sheets.length > 1 && (
          <div className="student-import-tools">
            <label>识别表格
              <Select aria-label="选择图片表格" value={sheetId} disabled={choicesDisabled} onChange={(event) => changeSheet(event.currentTarget.value)}>
                <option value="" disabled>选择表格</option>
                {preview.sheets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </Select>
            </label>
          </div>
        )}
        {result ? (
          <section ref={resultPanel} className="archive-dialog-stack" aria-label="未导入的行" tabIndex={-1}>
            <ul className="student-import-failures">
              {result.failures.map(({ rowNumber, message }) => <li key={`f-${rowNumber}`}>第 {rowNumber} 行：{message}</li>)}
              {result.duplicates.map(({ rowNumber, message }) => <li key={`d-${rowNumber}`}>第 {rowNumber} 行：{message}</li>)}
            </ul>
            <div className="archive-dialog-actions">
              <Button variant="primary" onClick={closePreview}>完成</Button>
            </div>
          </section>
        ) : sheet && selection ? (
          <div className="archive-dialog-stack">
            <div className="student-import-tools">
              {image ? (
                <label>表头行
                  <Select aria-label="选择表头行" value={image.headerRowNumber ?? ''} disabled={choicesDisabled}
                    onChange={(event) => chooseHeader(Number(event.currentTarget.value))}>
                    <option value="" disabled>选择表头行</option>
                    {sheet.rows.map(row => <option key={row.number} value={row.number}>第 {row.number} 行 · {row.values.join(' | ').slice(0, 80)}</option>)}
                  </Select>
                </label>
              ) : (
                <label>工作表
                  <Select aria-label="选择工作表" value={sheet.id} disabled={choicesDisabled} onChange={(event) => changeSheet(event.currentTarget.value)}>
                    {preview?.sheets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </Select>
                </label>
              )}
              <div className="student-inline-actions">
                <Button disabled={choicesDisabled || !headerChosen} onClick={() => updateSelection(current => fullSelection(sheet, current))}>全选</Button>
                <Button disabled={choicesDisabled || !headerChosen} onClick={() => updateSelection(current => ({ ...current, rows: new Set(), columns: new Set() }))}>清空选择</Button>
              </div>
            </div>
            {labelError && <p className="student-feedback" role="alert">{labelError}</p>}
            <div className="student-table-scroll student-import-table-scroll" tabIndex={0} role="region" aria-label="导入预览表格">
              <table className="student-grid student-import-grid" aria-label="学生档案导入预览">
                <thead>
                  <tr>
                    <th scope="col">行号</th>
                    {sheet.columns.map((column, index) => (
                      <th scope="col" key={column.id}>
                        <div className={image ? 'student-import-column-edit' : undefined}>
                          <label className="student-import-check">
                            <input type="checkbox" aria-label={`导入列 ${image ? `第 ${index + 1} 列` : column.label}`} checked={selection.columns.has(column.id)}
                              disabled={choicesDisabled || !headerChosen}
                              onChange={(event) => {
                                const checked = event.currentTarget.checked;
                                updateSelection(current => ({ ...current, columns: toggleSelection(current.columns, column.id, checked) }));
                              }} />
                            <span>{image ? `第 ${index + 1} 列` : column.label}</span>
                          </label>
                          {image && headerChosen && (
                            <Field aria-label={`第 ${index + 1} 列列名`} value={image.columnLabels[column.id] ?? ''}
                              readOnly={choicesDisabled} maxLength={studentImportLimits.headerLength}
                              onChange={(event) => editColumn(column.id, event.currentTarget.value)} />
                          )}
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sheet.rows.slice(start, start + previewPageSize).map(row => {
                    const isHeader = row.number === image?.headerRowNumber;
                    const eligible = !image || (image.headerRowNumber !== null && row.number > image.headerRowNumber);
                    return (
                      <tr key={row.number}>
                        <th scope="row">
                          <label className="student-import-check">
                            <input type="checkbox" aria-label={`导入第 ${row.number} 行`} checked={selection.rows.has(row.number)}
                              disabled={choicesDisabled || !eligible}
                              onChange={(event) => {
                                const checked = event.currentTarget.checked;
                                updateSelection(current => ({ ...current, rows: toggleSelection(current.rows, row.number, checked) }));
                              }} />
                            <span>{row.number}{isHeader && ' · 表头'}</span>
                          </label>
                        </th>
                        {sheet.columns.map((column, index) => {
                          const original = row.values[index] ?? '';
                          return <td key={column.id}>{image && eligible ? (
                            <textarea className="field student-import-cell" aria-label={`第 ${row.number} 行第 ${index + 1} 列`} rows={2}
                              value={image.cellEdits[row.number]?.[column.id] ?? original} readOnly={choicesDisabled} maxLength={studentImportLimits.cellLength}
                              onChange={(event) => editCell(row.number, column.id, event.currentTarget.value, original)} />
                          ) : original}</td>;
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {pageCount > 1 && (
              <nav className="student-pagination" aria-label="导入预览分页">
                <Button disabled={choicesDisabled || selection.page <= 1}
                  onClick={() => updateSelection(current => ({ ...current, page: current.page - 1 }))}>上一页</Button>
                <span className="small muted">第 {selection.page} / {pageCount} 页</span>
                <Button disabled={choicesDisabled || selection.page >= pageCount}
                  onClick={() => updateSelection(current => ({ ...current, page: current.page + 1 }))}>下一页</Button>
              </nav>
            )}
            <div className="archive-dialog-actions">
              <Button disabled={activity !== null} onClick={() => void dismiss()}>{activity === 'cancelling' ? '正在取消…' : '取消'}</Button>
              <Button variant="primary" disabled={activity !== null || !headerChosen || !!labelError || !selection.rows.size || !selection.columns.size}
                onClick={() => void commit()}>
                {activity === 'committing' ? '正在导入…' : commitUncertain ? '重试确认导入' : '导入选中内容'}
              </Button>
            </div>
          </div>
        ) : activity !== 'loading' && (
          <div className="archive-dialog-actions">
            <Button disabled={activity !== null} onClick={() => void dismiss()}>{activity === 'cancelling' ? '正在取消…' : preview ? '取消' : '关闭'}</Button>
          </div>
        )}
      </ArchiveDialog>
    </>
  );
}
