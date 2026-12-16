import { rpc } from './rpc';
export async function loopApi(action, data = {}) {
  if (window.electronAPI?.agent?.loops) return window.electronAPI.agent.loops(action, data);
  return rpc('agent:loops', [action, data]);
}
