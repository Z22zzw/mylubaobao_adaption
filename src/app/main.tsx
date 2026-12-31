import { StudentEntry } from '../features/auth/student-entry.tsx';
import { StrictMode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.tsx';
import { AdminLogin, type AdminSession } from '../features/auth/admin-login.tsx';
import { EntryLoading, IdentityEntry, type EntryIdentity } from '../features/auth/identity-entry.tsx';
import { StagePairing, queryPairCode } from '../features/auth/stage-pairing.tsx';
import '../styles/tokens.css';
import '../styles/app.css';

// 管理接口返回 401 时通知登录闸门重新读取会话；本机与云端共用同一份登录界面。
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const response = await nativeFetch(input, init);
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (response.status === 401 && url.startsWith('/api/') && !url.startsWith('/api/auth/')) {
    window.dispatchEvent(new Event('admin:unauthorized'));
  }
  return response;
};

type EntryMode = 'choose' | 'admin' | 'speaker' | 'stage' | 'student';

function roleOf(data: AdminSession) {
  if (!data.authenticated) return null;
  // 常驻人员账号带 role；讲台配对会话只有 stageOnly；其余按管理员处理。
  if (data.role === 'staff' || data.role === 'speaker') return data.role;
  return data.stageOnly === true ? 'stage' : 'admin';
}

function Root() {
  const [session, setSession] = useState<AdminSession | null>(null);
  const [failed, setFailed] = useState(false);
  // 每次进入（含已登录）都先选身份（管理人员 / 主讲人）；配对链接 /?pair=XXXXXX 直接进入讲台。
  const [entry, setEntry] = useState<EntryMode>(() => (queryPairCode().length === 6 ? 'stage' : 'choose'));
  // 本次进入是否已选定身份：即使浏览器保留有效登录 Cookie，也不自动跳过身份选择页。
  const [entered, setEntered] = useState(false);
  const [notice, setNotice] = useState('');
  const hadSession = useRef(false);
  const lastRole = useRef<ReturnType<typeof roleOf>>(null);
  // 上次选择的身份：从登录 / 配对 / 学生页返回身份首屏时用于恢复焦点。
  const lastChoice = useRef<EntryIdentity | null>(null);
  const inApp = session?.authenticated === true && entered;

  // 进入应用时给「进入前那条历史记录」打上 choose 标记，再压一条 app 记录：
  // 浏览器「返回」落到 choose 标记即回身份选择页（可直接换身份），不会离开站点。
  // 用历史 state 标记而不是比对 URL：应用内切页会改 hash，且讲台/教务会强制改写地址。
  useEffect(() => {
    if (!inApp) return;
    if (window.history.state?.mylubaobaoEntry === 'app') return;
    const href = window.location.href;
    window.history.replaceState({ mylubaobaoEntry: 'choose' }, '', href);
    window.history.pushState({ mylubaobaoEntry: 'app' }, '', href);
  }, [inApp]);

  useEffect(() => {
    if (!entered) return;
    function handlePop() {
      if (window.history.state?.mylubaobaoEntry !== 'choose') return;
      // 退到进入应用前的那条记录：回到身份选择页，保留登录态以便直接换其他身份；清掉路由 hash 避免下一身份落错页。
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      setEntered(false);
      setEntry('choose');
      setNotice('');
    }
    window.addEventListener('popstate', handlePop);
    return () => window.removeEventListener('popstate', handlePop);
  }, [entered]);

  useEffect(() => {
    let alive = true;
    async function load() {
      try {
        const response = await fetch('/api/auth/session', { cache: 'no-store' });
        if (!response.ok) throw new Error('session unavailable');
        const data = await response.json() as AdminSession;
        if (!alive) return;
        if (data.authenticated) {
          hadSession.current = true;
          lastRole.current = roleOf(data);
          setNotice('');
        } else if (hadSession.current) {
          setEntered(false);
          // 会话被撤销、换码、会议结束或登录失效：回到对应的入口并说明原因。
          const previous = lastRole.current;
          hadSession.current = false;
          lastRole.current = null;
          // 同身份在另一端登录会把本机挤下线：优先给出明确提示，其余情况沿用原有「会话失效」文案。
          const superseded = data.superseded === true;
          if (previous === 'stage') {
            setEntry('stage');
            setNotice(superseded ? '讲台已在另一台设备打开，本机已下线；请重新输入配对码。' : '讲台会话已失效，请重新输入配对码。');
          } else if (previous === 'speaker') {
            setEntry('speaker');
            setNotice(superseded ? '该账号已在其他设备登录，本机已下线，请重新登录。' : '登录状态已失效，请重新登录。');
          } else if (previous) {
            setEntry('admin');
            setNotice(superseded ? (previous === 'admin' ? '管理员已在其他设备登录，本机已下线，请重新登录。' : '该账号已在其他设备登录，本机已下线，请重新登录。') : '登录状态已失效，请重新登录。');
          }
        }
        setSession(data);
        setFailed(false);
      } catch {
        if (alive) setFailed(true);
      }
    }
    void load();
    window.addEventListener('admin:unauthorized', load);
    return () => {
      alive = false;
      window.removeEventListener('admin:unauthorized', load);
    };
  }, []);

  if (failed) return (
    <main className="app-loading" role="alert">
      <p className="muted">无法连接服务。</p>
      <button className="btn" type="button" onClick={() => { setFailed(false); window.location.reload(); }}>重试</button>
    </main>
  );
  if (!session) return <EntryLoading />;

  const clearPairParam = () => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('pair')) {
      url.searchParams.delete('pair');
      window.history.replaceState(null, '', url.toString());
    }
  };
  const backToChoose = () => { clearPairParam(); setEntry('choose'); setNotice(''); };
  const useSpeakerAccount = () => { clearPairParam(); setEntry('speaker'); setNotice(''); };

  async function refreshSession(): Promise<AdminSession | null> {
    try {
      const response = await fetch('/api/auth/session', { cache: 'no-store' });
      if (!response.ok) return null;
      const data = await response.json() as AdminSession;
      setSession(data);
      setFailed(false);
      return data;
    } catch { return null; }
  }
  // 登录 / 首次设密 / 配对成功后进入对应界面；不整页刷新，避免刷新后又回到身份选择。
  const enterAfterLogin = async () => {
    const data = await refreshSession();
    if (data?.authenticated) { setEntry('choose'); setNotice(''); setEntered(true); }
    else window.location.reload();
  };
  const enterStage = async () => {
    const data = await refreshSession();
    if (data?.authenticated) { setEntry('choose'); setNotice(''); setEntered(true); }
    else window.location.reload();
  };
  // 选择身份：已有该身份的会话直接进入；否则显示对应登录 / 配对码页。
  const chooseIdentity = (id: 'staff' | 'speaker' | 'student') => {
    lastChoice.current = id;
    setNotice('');
    if (id === 'student') { setEntry('student'); return; }
    const role = session.authenticated ? roleOf(session) : null;
    if (id === 'staff' && (role === 'admin' || role === 'staff')) { setEntry('choose'); setEntered(true); return; }
    if (id === 'speaker' && (role === 'stage' || role === 'speaker')) { setEntry('choose'); setEntered(true); return; }
    setEntry(id === 'staff' ? 'admin' : 'stage');
  };

  // 配对链接（/?pair=XXXXXX）优先兑换讲台会话：即使当前浏览器已登录管理员/教务账号，
  // 也先退出账号会话再进入讲台；失效码在配对码页提示。
  if (queryPairCode().length === 6) {
    return <StagePairing notice={notice} onBack={backToChoose} onSwitchAccount={useSpeakerAccount} onEntered={enterStage} />;
  }
  // 首次部署（本地与云端一致）必须先设置管理员密码，不经过身份选择。
  if (!session.initialized) return <AdminLogin session={session} onSuccess={enterAfterLogin} />;
  // 本次已选定身份且会话有效：按角色进入对应界面；否则一律先显示身份选择页。
  if (session.authenticated && entered) {
    return <App role={roleOf(session) ?? 'admin'} name={session.name} />;
  }

  if (entry === 'student') return <StudentEntry onBack={backToChoose} />;
  if (entry === 'admin') return <AdminLogin session={session} onBack={backToChoose} onSuccess={enterAfterLogin} />;
  if (entry === 'speaker') {
    return <AdminLogin session={session} variant="speaker" backLabel="返回配对码页面"
      onBack={() => { setEntry('stage'); setNotice(''); }} onSuccess={enterAfterLogin} />;
  }
  if (entry === 'stage') {
    return <StagePairing notice={notice} onBack={backToChoose} onSwitchAccount={useSpeakerAccount} onEntered={enterStage} />;
  }
  return <IdentityEntry notice={notice} restoreFocus={lastChoice.current} onSelect={chooseIdentity} />;
}

const root = document.getElementById('root');
if (!root) throw new Error('应用入口不存在');
createRoot(root).render(<StrictMode><Root /></StrictMode>);
