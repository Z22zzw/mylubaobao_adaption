import { createContext, useContext } from 'react';

/** admin=管理员（全部页面）；staff=教务组（仅档案库）；speaker=主讲人（仅讲台）；stage=讲台配对会话（仅讲台）。 */
export type AppRole = 'admin' | 'staff' | 'speaker' | 'stage';

export type SessionIdentity = {
  role: AppRole;
  name?: string;
};

export const SessionIdentityContext = createContext<SessionIdentity>({ role: 'admin' });

export function useSessionIdentity(): SessionIdentity {
  return useContext(SessionIdentityContext);
}

/** 档案库里的删除会议、重试生成纪要、语音指令等只留给管理员；教务组只做查阅与导出。 */
export function useIsAdmin(): boolean {
  return useSessionIdentity().role === 'admin';
}
