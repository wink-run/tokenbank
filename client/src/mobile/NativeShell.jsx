// iOS App 连了 Docker 后端：底部固定「工作台 / 市场 / 我的」三栏。
// 工作台是完整版，市场和我的是市场模式的页面；各只挂载一次，切换时隐藏不卸载，正在跑的对话和填了一半的内容不丢。
import React, { Suspense, lazy, useState } from 'react';
import { LangProvider, useLang } from '../store/lang';
import TabBarView, { TAB_ICONS } from './TabBarView';

const MarketApp = lazy(() => import('./MarketApp'));

function Bar({ tab, onSelect }) {
  const { t } = useLang();
  return (
    <TabBarView
      tabs={[
        { key: 'work', label: t('mobile.tab.work'), icon: TAB_ICONS.work },
        { key: 'market', label: t('mobile.tab.market'), icon: TAB_ICONS.market },
        { key: 'me', label: t('mobile.tab.me'), icon: TAB_ICONS.me },
      ]}
      active={tab}
      onSelect={onSelect}
    />
  );
}

export default function NativeShell({ App }) {
  const [tab, setTab] = useState('work');
  const [marketOpened, setMarketOpened] = useState(false);
  const select = (key) => {
    if (key !== 'work') setMarketOpened(true);
    setTab(key);
  };
  return (
    <div className="h-full flex flex-col">
      <div className="tb-native-work flex-1 min-h-0" style={tab === 'work' ? undefined : { display: 'none' }}>
        <App />
      </div>
      {marketOpened && (
        <div className="tb-native-market flex-1 min-h-0" style={tab === 'work' ? { display: 'none' } : undefined}>
          <Suspense fallback={null}>
            <MarketApp embed={{ tab: tab === 'work' ? null : tab }} />
          </Suspense>
        </div>
      )}
      <LangProvider><Bar tab={tab} onSelect={select} /></LangProvider>
    </div>
  );
}
