import React from 'react';
import GuardianChat from '../components/GuardianChat';

/**
 * 智能管家页：就是和智能管家的对话。侧边栏底部菜单点进来；有新消息或异常时菜单上有标记。
 * 没有设置区和列表：做过什么、定过什么规矩、换执行应用，都在对话里问、在对话里办。
 */
export default function Guardian() {
  return (
    <div className="h-full min-h-0 flex">
      <GuardianChat />
    </div>
  );
}
