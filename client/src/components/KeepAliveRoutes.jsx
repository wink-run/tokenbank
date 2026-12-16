import React, { useContext, useEffect, useMemo, useState } from 'react';
import { matchPath, Navigate, useLocation } from 'react-router-dom';
import { PageActivity } from '../hooks/usePageActivity';
import GuestPreview from './GuestPreview';

/** 按路由配置校验登录/游客权限（仅当前激活页可触发 Navigate，避免缓存页连环重定向） */
function PageGate({ config, user, guest, active, children }) {
  const location = useLocation();
  let blocked = null;
  if (config.requireUser && !user) {
    blocked = { to: '/login', state: undefined };
  } else if (config.requireLogin && !user && guest && config.guestPreview) {
    // 游客：先展示页面价值预览，由用户主动去登录
    return <GuestPreview kind={config.guestPreview} from={location.pathname} />;
  } else if (config.requireLogin && !user) {
    blocked = { to: '/login', state: { from: location.pathname } };
  } else if (config.requireAuthed && !(user || guest)) {
    blocked = { to: '/login', state: undefined };
  }
  if (blocked) {
    // 隐藏的 keep-alive 页禁止 Navigate，否则会与当前路由互相打架导致 Maximum update depth
    if (!active) return null;
    return <Navigate to={blocked.to} replace state={blocked.state} />;
  }
  return children;
}

function findRouteConfig(configs, pathname) {
  for (const cfg of configs) {
    const end = cfg.end ?? !String(cfg.path).includes(':');
    if (matchPath({ path: cfg.path, end }, pathname)) return cfg;
  }
  return null;
}

function matchRouteParams(cfg, pathname) {
  if (!cfg) return {};
  const end = cfg.end ?? !String(cfg.path).includes(':');
  return matchPath({ path: cfg.path, end }, pathname)?.params || {};
}

/**
 * 已访问过的页面保持挂载，切换菜单时用 hidden 隐藏而非 unmount，保留组件 state。
 * 组件始终保留在树中（含跳转登录页时），避免缓存被卸载。
 *
 * 注意：缓存页的 useParams() 会跟着「当前 URL」变，动态段会漂移。
 * 因此把「该缓存 key 对应的 params」经 routeParams 传入，供详情页使用稳定 id。
 */
export default function KeepAliveRoutes({ configs, user, guest }) {
  const location = useLocation();
  const parentActive = useContext(PageActivity);
  const [visitedKeys, setVisitedKeys] = useState([]);

  const activeConfig = useMemo(
    () => findRouteConfig(configs, location.pathname),
    [configs, location.pathname],
  );
  const activeKey = location.pathname;

  useEffect(() => {
    if (!activeConfig) return;
    setVisitedKeys(prev => (prev.includes(activeKey) ? prev : [...prev, activeKey]));
  }, [activeConfig, activeKey]);

  // 退出圈子后丢掉详情页缓存，否则返回时那一页还在
  useEffect(() => {
    const onDrop = (e) => {
      const path = e.detail?.path;
      if (!path) return;
      setVisitedKeys(prev => prev.filter(k => k !== path));
    };
    window.addEventListener('tb-keepalive-drop', onDrop);
    return () => window.removeEventListener('tb-keepalive-drop', onDrop);
  }, []);

  // 首次进入时 useEffect 尚未跑完，也要立刻挂载当前页
  const keysToRender = useMemo(() => {
    if (!activeConfig) return visitedKeys;
    return visitedKeys.includes(activeKey) ? visitedKeys : [...visitedKeys, activeKey];
  }, [visitedKeys, activeConfig, activeKey]);

  if (!keysToRender.length) return null;

  return (
    <>
      {keysToRender.map(key => {
        const cfg = findRouteConfig(configs, key);
        if (!cfg) return null;

        const { Component } = cfg;
        const isActive = key === activeKey && !!activeConfig;
        const routeParams = matchRouteParams(cfg, key);

        return (
          <div
            key={key}
            className={isActive ? 'h-full min-h-0' : 'hidden'}
            aria-hidden={!isActive}
          >
            <PageGate config={cfg} user={user} guest={guest} active={isActive}>
              <PageActivity.Provider value={parentActive && isActive}><Component routePath={key} routeParams={routeParams} /></PageActivity.Provider>
            </PageGate>
          </div>
        );
      })}
    </>
  );
}

/** 从缓存里拿掉某一页（例如已退出的圈子详情） */
export function dropKeptPage(path) {
  if (!path || typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('tb-keepalive-drop', { detail: { path } }));
}

export { findRouteConfig };
