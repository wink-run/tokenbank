import { registerPlugin } from '@capacitor/core';
import { useEffect, useState } from 'react';
import { getServerUrl, DEFAULT_TOKEN_SERVER_URL } from '../config';

export const store = registerPlugin('ProStore');
export const proBase = () => getServerUrl() || DEFAULT_TOKEN_SERVER_URL;
export const mobileRelay = id => proBase() + '/relay/mobile/' + encodeURIComponent(id);

export async function proRequest(path = '', data) {
  const token = localStorage.getItem('token');
  if (!token) throw new Error('auth_required');
  const response = await fetch(proBase() + '/user/pro' + path, {
    method: data ? 'POST' : 'GET', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: data && JSON.stringify(data),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.detail || 'unavailable');
  if (data) window.dispatchEvent(new Event('tb:pro'));
  return result;
}

export function usePro(token = localStorage.getItem('token')) {
  const [state, set] = useState(null);
  useEffect(() => {
    set(null);
    if (!token) return undefined;
    let generation = 0;
    const load = async () => {
      if (document.hidden) return;
      const current = ++generation;
      const next = await proRequest().catch(() => null);
      if (generation === current && token === localStorage.getItem('token')) set(next);
    };
    load();
    const timer = setInterval(load, 30000);
    window.addEventListener('tb:pro', load);
    document.addEventListener('visibilitychange', load);
    return () => {
      generation++;
      clearInterval(timer);
      window.removeEventListener('tb:pro', load);
      document.removeEventListener('visibilitychange', load);
    };
  }, [token]);
  return state;
}

export async function deliver(result) {
  for (const item of result.items || []) {
    await proRequest('/apple', { signedPayload: item.signedPayload });
    await store.finish({ id: item.id });
  }
}

export function usePurchaseSync(token) {
  useEffect(() => {
    if (!token || window.Capacitor?.getPlatform?.() !== 'ios') return undefined;
    const sync = () => {
      if (!document.hidden) store.sync({}).then(deliver).catch(() => {});
    };
    const listener = store.addListener('changed', sync);
    sync();
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('online', sync);
    return () => {
      listener.then(l => l.remove()).catch(() => {});
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('online', sync);
    };
  }, [token]);
}
