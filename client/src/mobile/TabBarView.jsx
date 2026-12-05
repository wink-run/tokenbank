// iOS App 底部标签栏（只管样子）：市场模式和连了后端的完整版共用。
import React from 'react';

export const TAB_ICONS = {
  work: 'M4 5h16v11H4zM8 20h8M12 16v4',
  market: 'M3 9l1.5-5h15L21 9M3 9v11h18V9M3 9h18M9 20v-6h6v6',
  me: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0',
};

/** tabs: [{ key, label, icon }]；active 为当前 key */
export default function TabBarView({ tabs, active, onSelect }) {
  return (
    <nav className="tb-ios-tabbar shrink-0 flex justify-around border-t border-zinc-900/10 dark:border-white/10 bg-white/90 dark:bg-zinc-950/90 backdrop-blur">
      {tabs.map((tab) => {
        const on = tab.key === active;
        return (
          <button
            key={tab.key}
            type="button"
            onClick={() => onSelect(tab.key)}
            className={`flex flex-col items-center gap-0.5 pt-2 px-6 text-[10px] ${on ? 'text-zinc-900 dark:text-white font-semibold' : 'text-zinc-400'}`}
          >
            <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth={on ? 2 : 1.6} strokeLinecap="round" strokeLinejoin="round"><path d={tab.icon} /></svg>
            {tab.label}
          </button>
        );
      })}
    </nav>
  );
}
