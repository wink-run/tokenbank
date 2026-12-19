// 与网关使用相同的本地可用列表。已投射的模板也可能缺少技能或运行应用。
export async function assistantRuntime(api, resourceId) {
  if (!resourceId) return { action: 'create' };
  try {
    // 先刷新可启动的应用，避免缺失检查使用旧的运行时缓存。
    const available = await api.listAgents({ force: true });
    const blocked = await api.listBlocked();
    if (!available?.success || !blocked?.success) return { action: 'unknown' };
    const issue = blocked.agents?.find(a => a.resourceId === resourceId);
    if (issue) return { action: 'blocked', issue };
    const agent = available.agents?.find(a => a.type === 'assistant' && a.resourceId === resourceId);
    if (!agent) return { action: 'create' };
    if (agent.guardian || agent.id === 'assistant:tb-guardian' || !agent.id) return { action: 'unknown' };
    return { action: 'try', agent };
  } catch {
    return { action: 'unknown' };
  }
}
