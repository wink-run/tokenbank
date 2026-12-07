import React, { createContext, useContext, useEffect, useState } from 'react';
import { makeT } from '../i18n';

const LangContext = createContext(null);

/** HMR 或 Provider 未就绪时的回退，避免 Layout 解构报错 */
const defaultLang = {
  lang: 'zh',
  setLang: () => {},
  t: makeT('zh'),
};

export function LangProvider({ children }) {
  const [lang, setLangState] = useState(
    () => localStorage.getItem('lang') || 'zh'
  );

  function setLang(l) {
    localStorage.setItem('lang', l);
    setLangState(l);
    window.electronAPI?.tray?.setLang?.(l);
    // 同一页面里可能挂着好几个 LangProvider（iOS 外壳的底栏、工作台、智能体页各一个），一起切
    window.dispatchEvent(new CustomEvent('tb:lang', { detail: l }));
  }

  useEffect(() => {
    const sync = (e) => setLangState(e.detail);
    window.addEventListener('tb:lang', sync);
    return () => window.removeEventListener('tb:lang', sync);
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    window.electronAPI?.tray?.setLang?.(lang);
  }, [lang]);

  const t = makeT(lang);

  return (
    <LangContext.Provider value={{ lang, setLang, t }}>
      {children}
    </LangContext.Provider>
  );
}

export function useLang() {
  return useContext(LangContext) ?? defaultLang;
}
