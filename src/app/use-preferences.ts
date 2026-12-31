import { useEffect, useRef, useState } from 'react';
import { defaultPreferences } from '../contracts/settings.ts';
import type { AppPreferences } from '../contracts/settings.ts';

type PreferencesPatch = Partial<AppPreferences>;
type Status = 'loading' | 'ready' | 'saving' | 'load-error' | 'save-error';

function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

async function preferencesRequest(method: 'GET' | 'PATCH', options: RequestInit = {}): Promise<AppPreferences> {
  const response = await fetch('/api/settings/preferences', { ...options, method, cache: 'no-store' });
  if (!response.ok) throw new Error('无法访问界面设置');
  return response.json();
}

export function usePreferences() {
  const [preferences, setPreferences] = useState<AppPreferences>(defaultPreferences);
  const [status, setStatus] = useState<Status>('loading');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const pending = useRef<PreferencesPatch>({});
  const writing = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    preferencesRequest('GET', { signal }).then(
      (saved) => {
        if (controller.signal.aborted) return;
        setPreferences(saved);
        setStatus('ready');
      },
      () => {
        if (!controller.signal.aborted) setStatus('load-error');
      },
    );
    return () => controller.abort();
  }, [loadAttempt]);

  async function flush() {
    if (writing.current) return;
    writing.current = true;
    setStatus('saving');
    window.addEventListener('beforeunload', warnBeforeUnload);
    try {
      while (Object.keys(pending.current).length) {
        const patch = pending.current;
        pending.current = {};
        try {
          const saved = await preferencesRequest('PATCH', {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
            signal: AbortSignal.timeout(5_000),
          });
          setPreferences({ ...saved, ...pending.current });
        } catch {
          pending.current = { ...patch, ...pending.current };
          setStatus('save-error');
          return;
        }
      }
      setStatus('ready');
    } finally {
      writing.current = false;
      window.removeEventListener('beforeunload', warnBeforeUnload);
    }
  }

  function update(patch: PreferencesPatch) {
    setPreferences((previous) => ({ ...previous, ...patch }));
    pending.current = { ...pending.current, ...patch };
    void flush();
  }

  function retry() {
    if (writing.current) return;
    if (status === 'save-error') {
      void flush();
      return;
    }
    setStatus('loading');
    setLoadAttempt((attempt) => attempt + 1);
  }

  return { preferences, status, update, retry };
}
