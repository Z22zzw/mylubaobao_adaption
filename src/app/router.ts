import { useSyncExternalStore } from 'react';

// 三端隔离：控台（默认落地页）、讲台、档案库各管一摊，手机端走参与链接；
// 侧栏固定讲台在上、控台其次、档案库最后（常驻人员已并入档案库分类）。
export const pageLinks = [
  { id: 'stage', href: '#/stage', label: '讲台', icon: 'screen', command: '打开讲台' },
  { id: 'admin', href: '#/admin', label: '控台', icon: 'grid', command: '打开控台' },
  { id: 'archive', href: '#/archive', label: '档案库', icon: 'folder', command: '打开档案库' },
] as const;

export type Page = typeof pageLinks[number]['id'];

function subscribe(listener: () => void) {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
}

// 默认落地页为控台；未知地址（含已移除的 #/settings、#/meeting、#/agent、#/staff）一律回落到控台。
function currentPage(): Page {
  return pageLinks.find(page => window.location.hash === page.href)?.id ?? 'admin';
}

export function usePage() {
  return useSyncExternalStore(subscribe, currentPage);
}
