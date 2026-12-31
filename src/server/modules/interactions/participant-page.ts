import { readFileSync } from 'node:fs';

export const participantHtml = readFileSync(new URL('../../../features/participant/participant.html', import.meta.url));
export const participantCss = Buffer.concat([
  readFileSync(new URL('../../../styles/tokens.css', import.meta.url)),
  readFileSync(new URL('../../../features/participant/participant.css', import.meta.url)),
]);
export const participantJs = readFileSync(new URL('../../../features/participant/participant.js', import.meta.url));
export const participantClassworkJs = readFileSync(new URL('../../../features/participant/participant-classwork.js', import.meta.url));
export const participantQuestionnaireJs = readFileSync(new URL('../../../features/participant/participant-questionnaire.js', import.meta.url));
export const participantCaptionsJs = readFileSync(new URL('../../../features/participant/participant-captions.js', import.meta.url));
export const participantLearnerJs = readFileSync(new URL('../../../features/participant/participant-learner.js', import.meta.url));
export const participantCourseJs = readFileSync(new URL('../../../features/participant/participant-course.js', import.meta.url));
export const participantStudyCourseJs = readFileSync(new URL('../../../features/participant/participant-study-course.js', import.meta.url));
export const participantAdminJs = readFileSync(new URL('../../../features/participant/participant-admin.js', import.meta.url));

// 内置离线字体：手机参与页与桌面共用 public/fonts 下的 Inter + Noto Sans SC 子集。
// 局域网与公网参与入口是独立服务，不经过主应用的 /fonts 路由，需自行提供。
export const participantFontsCss = readFileSync(new URL('../../../../public/fonts/fonts.css', import.meta.url));
const participantFontPattern = /^[a-z0-9-]+\.woff2$/;
const participantFontCache = new Map<string, Buffer>();

export function participantFont(filename: string): Buffer | undefined {
  if (!participantFontPattern.test(filename)) return undefined;
  const cached = participantFontCache.get(filename);
  if (cached) return cached;
  try {
    const data = readFileSync(new URL(`../../../../public/fonts/${filename}`, import.meta.url));
    participantFontCache.set(filename, data);
    return data;
  } catch {
    return undefined;
  }
}

// 发言人头像（鲁宝宝 + 8 款学生）：参与页独立服务与主应用共用 public/avatars 下的同一份 WebP。
// 文件名白名单校验，只读；同一进程内首次读取后缓存。
export const participantAvatarPattern = /^(?:bot|student-[1-8])-(?:128|256)\.webp$/;
const participantAvatarCache = new Map<string, Buffer>();

export function participantAvatar(filename: string): Buffer | undefined {
  if (!participantAvatarPattern.test(filename)) return undefined;
  const cached = participantAvatarCache.get(filename);
  if (cached) return cached;
  try {
    const data = readFileSync(new URL(`../../../../public/avatars/${filename}`, import.meta.url));
    participantAvatarCache.set(filename, data);
    return data;
  } catch {
    return undefined;
  }
}

// 入口页与控台鲁宝宝由 9 张叠加图层组成（/avatars/bot/bot-*.webp），生产 Node 服务
// 需要单独挂载嵌套目录路由；同样按白名单校验文件名并缓存，与静态 Vite 目录表现一致。
const mascotLayers = new Set([
  'bot-base', 'bot-pupils', 'bot-lid', 'bot-eyes-happy', 'bot-brow-l', 'bot-brow-r',
  'bot-mouth-smile', 'bot-mouth-grin', 'bot-mouth-o',
]);
const mascotAvatarCache = new Map<string, Buffer>();

export function mascotAvatar(filename: string): Buffer | undefined {
  if (!/^[a-z0-9-]+\.webp$/.test(filename)) return undefined;
  const name = filename.replace(/\.webp$/, '');
  if (!mascotLayers.has(name)) return undefined;
  const cached = mascotAvatarCache.get(filename);
  if (cached) return cached;
  try {
    const data = readFileSync(new URL(`../../../../public/avatars/bot/${filename}`, import.meta.url));
    mascotAvatarCache.set(filename, data);
    return data;
  } catch {
    return undefined;
  }
}
