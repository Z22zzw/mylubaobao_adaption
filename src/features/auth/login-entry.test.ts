import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';

const main = readFileSync(new URL('../../app/main.tsx', import.meta.url), 'utf8');
const identity = readFileSync(new URL('./identity-entry.tsx', import.meta.url), 'utf8');
const login = readFileSync(new URL('./admin-login.tsx', import.meta.url), 'utf8');
const pairing = readFileSync(new URL('./stage-pairing.tsx', import.meta.url), 'utf8');

test('登录入口：首屏先选身份，配对链接直达讲台，管理人员与主讲人分流', () => {
  assert.match(identity, /title: '管理人员'[\s\S]*?title: '主讲人'/);
  assert.match(identity, /title: '管理人员', sub: '管理员 · 教务人员'/, '管理人员卡片包含教务人员');
  assert.match(main, /useState<EntryMode>\(\(\) => \(queryPairCode\(\)\.length === 6 \? 'stage' : 'choose'\)\)/,
    '默认身份选择，带合法 pair 参数时直达讲台');
  assert.match(main, /setEntry\(id === 'staff' \? 'admin' : 'stage'\)/, '管理人员进账号登录，主讲人进配对码页');
  assert.match(main, /if \(queryPairCode\(\)\.length === 6\) \{[\s\S]*?<StagePairing[\s\S]*?onBack=\{backToChoose\}[\s\S]*?onSwitchAccount=\{useSpeakerAccount\}/,
    '配对链接优先于已登录会话兑换讲台');
  assert.match(main, /useState\(false\)/, '本次进入默认未选定身份，已登录也必须先经过身份选择');
  assert.match(main, /if \(session\.authenticated && entered\) \{\s*return <App role=/,
    '身份选择只在本次已选身份后进入应用，Cookie 有效也不再自动跳过');
  assert.match(main, /const chooseIdentity = \(id: 'staff' \| 'speaker'\) => \{[\s\S]*?role === 'admin' \|\| role === 'staff'[\s\S]*?role === 'stage' \|\| role === 'speaker'/,
    '身份匹配已有会话直接进入，不匹配则显示对应登录 / 配对码页');
  assert.match(main, /url\.searchParams\.delete\('pair'\)/, '离开配对码页时清掉地址里的配对码');
});

test('登录页与配对码页可返回身份选择，云端与本地统一为首次设密 + 身份选择', () => {
  assert.match(login, /onBack\?: \(\) => void; backLabel\?: string; variant\?: 'account' \| 'speaker'/);
  assert.match(login, /admin-login-back[\s\S]*?\{backLabel\}/);
  assert.ok(!login.includes('onSwitchToCode'), '旧的登录页切换入口已由身份选择取代');
  assert.ok(!login.includes('匹配码'), '文案统一为配对码');
  assert.match(pairing, /export function queryPairCode/);
  assert.match(pairing, /onBack\?: \(\) => void; onSwitchAccount\?: \(\) => void/);
  assert.match(pairing, /onSwitchAccount[\s\S]*?使用主讲人账号登录/);
  assert.match(pairing, /onBack && <button[^>]*className="admin-login-back"[^>]*onClick=\{onBack\}>返回身份选择<\/button>/);
  assert.ok(!pairing.includes('匹配码') && !pairing.includes('匹配讲台'), '文案统一为配对码 / 配对讲台');
  assert.match(main, /if \(!session\.initialized\) return <AdminLogin session=\{session\} onSuccess=\{enterAfterLogin\} \/>;/,
    '首次设密不经过身份选择（本地与云端一致）');
  assert.ok(!main.includes('session.cloudMode)'), '云端未登录时不再强制落到口令页');
  assert.ok(!login.includes('访问口令') && !login.includes('访问验证'), '不再出现访问口令 / 访问验证文案');
  assert.match(login, /const setup = !session\.initialized;/, '首次设密判断与云端无关');
});

test('讲台配对：本机保存设备令牌，再次进入先自动续连，失效才回配对码表单', () => {
  assert.match(pairing, /const resumeKey = 'mylubaobao:stage-resume'/);
  assert.match(pairing, /if \(data\.token\) saveResume\(data\.token\)/, '配对成功保存设备令牌');
  assert.match(pairing, /fetch\('\/api\/stage\/resume'/, '进入配对码页先尝试续连');
  assert.match(pairing, /if \(response\.ok\) \{\s*await enterStage\(onEntered\)/, '续连成功直接进讲台');
  assert.match(pairing, /clearResume\(\)/, '续连失败清除失效令牌');
  assert.match(pairing, /正在恢复讲台会话…/, '续连时提示恢复中而非显示配对码表单');
  assert.match(pairing, /本机配对一次后自动记住/, '配对码页说明跨场次自动记住');
  assert.match(pairing, /export function clearSavedStageToken\(\)/, '退出登录可清掉本机设备令牌');
  const app = readFileSync(new URL('../../app/app.tsx', import.meta.url), 'utf8');
  assert.match(app, /clearSavedStageToken\(\)/, '讲台退出登录清除本机记住的设备令牌');
  assert.match(app, /onLogout=\{stageOnly \? \(\) => void logout\(\) : undefined\}/, '配对讲台与主讲人都可退出讲台');
  assert.ok(!pairing.includes('匹配码') && !pairing.includes('匹配讲台'), '文案统一为配对码 / 配对讲台');
});
