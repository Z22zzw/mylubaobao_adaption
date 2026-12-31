import { useState } from 'react';
import { Button, Select } from '../../components/ui/controls.tsx';
import './interaction-settings.css';
import type { useInteractionEntrySetup } from './use-interaction-entry-setup.ts';

type Setup = ReturnType<typeof useInteractionEntrySetup>;

function EntryJoinDetails({ url, qrUrl, label }: { url: string; qrUrl: string; label: string }) {
  const [notice, setNotice] = useState('');

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setNotice('已复制加入链接。');
    } catch {
      setNotice('复制失败，可选中链接手动复制。');
    }
  }

  return (
    <div className="interaction-join-details">
      <img className="interaction-settings-qr" src={qrUrl} alt={label} width="112" height="112" />
      <div className="interaction-join-info">
        <div className="interaction-join-row">
          <a href={url} target="_blank" rel="noreferrer" className="interaction-join-link small" title={url}>{url}</a>
          <Button onClick={() => void copy()}>复制链接</Button>
        </div>
        {notice && <p role="status" className="small muted">{notice}</p>}
      </div>
    </div>
  );
}

/**
 * 放映模块「互动码」节点的内嵌配置：由互动码开关一键识别环境并配置入口，
 * 这里展示当前生效入口、局域网接口手动切换、二维码与加入链接。
 */
export function InteractionEntrySettings({ setup, live, blocked, qrEnabled }: {
  setup: Setup;
  live: boolean;
  blocked: boolean;
  qrEnabled: boolean;
}) {
  const {
    cloudMode, activeEntry, activeQrUrl, publicEntry,
    interfaces, selected, scanError, refreshInterfaces, selectAddress,
    loading, pending, error, actionError,
  } = setup;
  const switching = pending || publicEntry.pending;
  const actionMessage = error || scanError || actionError || publicEntry.readError || publicEntry.actionError;
  const notice = !live ? '本课程已结束，互动入口已关闭'
    : loading ? '读取中…'
      : switching ? '更新中…'
        : activeEntry ? ''
          : !qrEnabled ? (cloudMode ? '点击上方互动码开关开启公网入口'
            : '点击上方互动码开关自动选择局域网接口')
            : '正在自动配置手机入口…';
  const showInterfaces = !cloudMode && live && qrEnabled && !activeEntry && !loading && !switching;

  return (
    <div className="interaction-entry-settings">
      {notice && <p className="small muted" role={loading || switching ? 'status' : undefined}>{notice}</p>}
      {actionMessage && <p className="small" role="alert">{actionMessage}</p>}
      {showInterfaces && (
        <div className="interaction-interface">
          <Select aria-label="局域网接口" value={selected} disabled={!interfaces?.length || blocked}
            onChange={event => selectAddress(event.currentTarget.value)}>
            <option value="">{!interfaces && !scanError ? '正在读取接口…'
              : interfaces?.length === 0 ? '无可用接口' : '选择局域网接口'}</option>
            {interfaces?.map(({ name, address }) => <option value={address} key={address}>{name} · {address}</option>)}
          </Select>
          <Button disabled={blocked} onClick={refreshInterfaces}>刷新接口</Button>
        </div>
      )}
      {live && activeEntry && activeQrUrl && !switching && (
        <EntryJoinDetails url={activeEntry.url} qrUrl={activeQrUrl}
          label={cloudMode ? '公网加入二维码' : '手机加入二维码'} />
      )}
    </div>
  );
}
