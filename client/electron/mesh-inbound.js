// 我的其他设备派来、在本机执行的任务：单独成一个会话（不占本机游乐场正开着的那一场），记下是哪台设备派来的。
// 游乐场「历史会话」按会话号把这些任务归成一场，点开能看完整过程、执行中的接着实时更新。
'use strict';

const PREFIX = 'mesh-in:';
// 手机 App 连到这台电脑发起的会话（src/mobile/chatStore.js）
const PHONE_PREFIX = 'ios:';

/** 别的设备发来、在本机执行的会话：我的其他设备派来的，或手机 App 连过来发的 */
function isInboundSessionKey(key) {
  return typeof key === 'string' && (key.startsWith(PREFIX) || key.startsWith(PHONE_PREFIX));
}

/**
 * 其他设备派来的任务在本机用的会话号。
 * 续上一轮（previous_response_id）就沿用上一轮的；上一轮不是这类会话就以它的任务号起头。
 * @param {{ previousTaskId?: string, previousContext?: object }} [opts]
 */
function inboundSessionKey({ previousTaskId, previousContext } = {}) {
  const prevKey = previousContext && previousContext.sessionKey;
  if (typeof prevKey === 'string' && prevKey.startsWith(PREFIX)) return prevKey;
  if (previousTaskId) return `${PREFIX}${previousTaskId}`;
  return `${PREFIX}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 经设备网络转来的任务：执行时要带上的选项（会话号、派来的设备名）。
 * @param {{ fromLabel?: string, previousTaskId?: string, previousContext?: object }} opts
 */
function inboundTaskOptions({ fromLabel, previousTaskId, previousContext } = {}) {
  return {
    sessionKey: inboundSessionKey({ previousTaskId, previousContext }),
    meshFrom: String(fromLabel || previousContext?.meshFrom || '').trim() || null,
  };
}

module.exports = { PREFIX, PHONE_PREFIX, isInboundSessionKey, inboundSessionKey, inboundTaskOptions };
