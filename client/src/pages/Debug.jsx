import { useAgentMention } from '../components/AgentMention';
import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { isWebBridge } from '../api/webBridge';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { getConfig, getLocalConfig, getGateway, getApps } from '../api/adapter';
import { loopApi } from '../api/loops';
import { loopHref } from '../lib/loop-board.mjs';
import { loadGatewayAvailableModels, peekGatewayAvailableModels, resolveGatewayModelType, resolveLocalGatewayBase } from '../api/gatewayModels';
import { encodeTierModelRoute, parseRouteBinding, routeSelectValue } from '../lib/route-binding';
import RouteSelect, { usableSceneRoutes, formatModelDropdownLabel, routeOptionValue } from '../components/RouteSelect';
import {
  agentSessionKey,
  getStoreSession,
  mergeTaskIntoStore,
  patchStoreSession,
  readStoreSnapshot,
  resolveTaskRoute,
  resolveSessionKey,
  routeTask,
  routeTaskMirror,
  resolveMirrorRoute,
  resolveFinalizeKey,
  resolveTaskInstance,
  beginSessionInstance,
  eventMatchesSession,
  eventMatchesAgentMirror,
  sessionTaskInstanceMatches,
  setStoreSelectedAgentId,
  getStoreSelectedAgentId,
  releaseAllExecutingSessions,
  releaseExecutingForTask,
  clearSessionTaskState,
  isFreshAgentSession,
  inferSessionKeyFromTask,
  stepsFromTaskStatus,
  resolveArchiveSteps,
  preferRicherSteps,
  getCachedAgentsList,
  setCachedAgentsList,
  archiveCompletedTurn,
  patchDelegation,
  syncDelegatedToAgentTab,
  syncDelegatedMirrorToAgentTab,
  shouldContinueTurn,
  displayPromptOf,
  originalRequestOf,
  execWorkingDirFor,
  localWorkingDirFor,
  isMeshDefaultWorkspace,
  canResumeInterruptedSession,
  buildInterruptedContinuePrompt,
  buildTimeoutContinuePrompt,
  turnTimedOut,
  normalizeWorkingDir,
  workingDirBasename,
  hasOpenToolCalls,
  closePendingToolSteps,
  isInboundSessionKey,
  isUnroutedInboundEvent,
  forgetTaskRoute,
  hasTaskRoute,
  conversationRanLocally,
} from '../lib/debug-agent-store';
import { useLang } from '../store/lang';
import { usePinBottomScroll } from '../lib/use-pin-bottom-scroll';
import {
  mergeStreamText,
  splitInlineReasoning,
  looksLikeInlineReasoning,
  normalizeLoose,
  stripDuplicateThinkingPrefix,
  stripReasoningLeakage,
  looksLikeLeakedReasoning,
  sanitizeThinkingOutputPairs,
} from '../../shared/stream-text-merge.js';
import AgentTabBar from '../components/AgentTabBar';
import ExecutionLog from '../components/ExecutionLog';
import AgentSessionHistoryPanel from '../components/AgentSessionHistoryPanel';
import LlmSessionHistoryPanel from '../components/LlmSessionHistoryPanel';
import LocalFilePreviewHost from '../components/LocalFilePreview';
import { StreamMarkdownContent } from '../components/RichMediaContent';
import CopyMessageButton from '../components/CopyMessageButton';
import { onMessageCopy } from '../lib/copy-message';
import { openLocalPath, setLocalPathContext } from '../lib/local-path';
import { saveAgentSessionSnapshot, saveLlmSessionSnapshot, listAgentSessionSnapshots, listLlmSessionSnapshots, findAgentSessionForContinue, historySnapshotMatchesOpenSession, isAgentHistoryTaskHidden } from '../lib/debug-session-history';
import {
  B64_OMITTED, persistImageList, resolveImageList, serializeImageSrc, isImageRef,
  collectImageRefIds, deleteUnreferencedImageIds, fileMarker,
} from '../lib/debug-image-store';
import { presentRemoteAgentResult, presentRemoteAgentSteps } from '../../shared/remote-artifact-paths.js';
import { useResolvedImageSrc } from '../components/ResolvedDebugImage';
import { mergeMeshAgents, useMeshDevices, withMeshAgents } from '../api/meshDevices';

/** 下拉 value：同 id 跨层时用 tier:id，避免 HTML option 重复 value 选中错位 */
function modelSelectValue(m) {
  if (!m) return '';
  const id = m.name || m.id || '';
  return m.tier ? encodeTierModelRoute(m.tier, id) : id;
}

/** 同一分组里 tier+模型名相同的只留第一条，option key 才能唯一。 */
function uniqueBySelectValue(list) {
  const seen = new Set();
  const out = [];
  for (const m of list) {
    const key = modelSelectValue(m);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** 合并 Agent 流式步骤；output 去重/剥离已展示的 thinking */
function coalesceAgentSteps(prev, stepData) {
  const next = appendCoalescedStep(prev || [], stepData);
  return sanitizeSteps(next);
}

/** 合并相邻/被泄漏 output 分隔的重复 thinking 步骤 */
function dedupeThinkingSteps(steps) {
  if (!steps?.length) return steps;
  const out = [];
  for (const step of steps) {
    if (step.stepType !== 'thinking') {
      out.push(step);
      continue;
    }
    let j = out.length - 1;
    while (j >= 0 && out[j].stepType === 'output' && looksLikeLeakedReasoning(out[j].content)) {
      j -= 1;
    }
    if (j >= 0 && out[j].stepType === 'thinking') {
      const last = out[j];
      const merged = mergeStreamText(last.content, step.content, {
        isSnapshot: !!step.is_snapshot,
        isDelta: !!step.is_delta,
      });
      const la = normalizeLoose(last.content);
      const lb = normalizeLoose(step.content);
      const lm = normalizeLoose(merged);
      if (la === lb || la === lm || lb === lm || la.startsWith(lb) || lb.startsWith(la)) {
        out[j] = {
          ...last,
          content: String(merged).length >= String(last.content).length
            ? merged
            : last.content,
          timestamp: step.timestamp || last.timestamp,
        };
        continue;
      }
    }
    out.push(step);
  }
  return out;
}

/** 合并被重复 output 步骤（快照与 delta 交替）
 * 仅合并「相邻」output（中间可夹泄漏 thinking）；禁止跨 tool_* 合并，
 * 否则会把工具后的终稿拽到工具前，造成回复/调用顺序错乱。
 */
function dedupeOutputSteps(steps) {
  if (!steps?.length) return steps;
  const out = [];
  for (const step of steps) {
    if (step.stepType !== 'output') {
      out.push(step);
      continue;
    }
    let j = out.length - 1;
    while (j >= 0 && out[j].stepType === 'thinking' && looksLikeLeakedReasoning(out[j].content)) {
      j -= 1;
    }
    // 必须紧邻（跳过泄漏 thinking 后仍是 output）；中间有工具则保留独立步骤
    const prevOut = (j >= 0 && out[j].stepType === 'output') ? out[j] : null;
    if (prevOut) {
      const prevLeaked = looksLikeLeakedReasoning(prevOut.content);
      const nextLeaked = looksLikeLeakedReasoning(step.content);
      // 泄漏推理与用户正文分开保留，避免合并后 sanitize 误删正文
      if (prevLeaked !== nextLeaked) {
        out.push(step);
        continue;
      }
      const merged = mergeStreamText(prevOut.content, step.content, {
        isSnapshot: !!step.is_snapshot,
        isDelta: !!step.is_delta,
      });
      const pa = normalizeLoose(prevOut.content);
      const pb = normalizeLoose(step.content);
      const pm = normalizeLoose(merged);
      if (pa === pb || pa === pm || pb === pm || pa.startsWith(pb) || pb.startsWith(pa)) {
        prevOut.content = String(merged).length >= String(prevOut.content).length
          ? merged
          : prevOut.content;
        prevOut.timestamp = step.timestamp || prevOut.timestamp;
        continue;
      }
    }
    out.push(step);
  }
  return out;
}

/** 全量清理：去掉误分类混合 output + 修复边界 + 尾部剥离 */
function sanitizeSteps(steps) {
  return sanitizeTailOutput(sanitizeThinkingOutputPairs(
    dedupeOutputSteps(dedupeThinkingSteps(dropOrphanMixedOutputs(steps))),
  ));
}

/** 已有 thinking 或后续干净 output 时，删除前面的混合 output */
function dropOrphanMixedOutputs(steps) {
  if (!steps?.length) return steps;
  return steps.filter((step, i, arr) => {
    if (step.stepType !== 'output' || !looksLikeLeakedReasoning(step.content)) return true;
    const hasThinking = arr.some(s => s.stepType === 'thinking');
    const hasLaterClean = arr.slice(i + 1).some(s =>
      s.stepType === 'output' && s.content?.trim() && !looksLikeLeakedReasoning(s.content),
    );
    return !(hasThinking || hasLaterClean);
  });
}

function appendCoalescedStep(steps, stepData) {
  const last = steps[steps.length - 1];
  const type = stepData.stepType || 'output';

  if (last && last.stepType === type && (type === 'output' || type === 'thinking')) {
    const merged = mergeStreamText(last.content, stepData.content, {
      isDelta: !!stepData.is_delta,
      isSnapshot: !!stepData.is_snapshot,
    });
    if (normalizeLoose(merged) === normalizeLoose(last.content)
      && normalizeLoose(merged) === normalizeLoose(stepData.content)) {
      if (merged === last.content) return steps;
      // 正文相同、只是多了换行：留下能排版的那份
      const breaks = (s) => (String(s).match(/\n/g) || []).length;
      if (breaks(merged) <= breaks(last.content)) return steps;
    }
    if (merged === last.content && merged === stepData.content) return steps;
    return [
      ...steps.slice(0, -1),
      {
        ...last,
        ...stepData,
        content: merged,
        timestamp: stepData.timestamp || last.timestamp,
        is_delta: undefined,
        is_snapshot: undefined,
      },
    ];
  }

  // 相邻 thinking 内容相同 → 跳过重复
  if (type === 'thinking' && last?.stepType === 'thinking'
    && normalizeLoose(last.content) === normalizeLoose(stepData.content)) {
    return steps;
  }

  if (last && last.stepType === type && last.content === stepData.content) return steps;
  return [...steps, stepData];
}

/** 清理尾部 output：剥离重复推理，仅在无 thinking 步骤时才拆分 */
function sanitizeTailOutput(steps) {
  const last = steps[steps.length - 1];
  if (!last || last.stepType !== 'output') return steps;

  const lastThinking = [...steps].reverse().find(s => s.stepType === 'thinking');
  let content = last.content;

  if (lastThinking) {
    content = stripReasoningLeakage(content, lastThinking.content);
  } else if (looksLikeInlineReasoning(content)) {
    const parts = splitInlineReasoning(content);
    if (parts.some(p => p.stepType === 'thinking')) {
      let acc = steps.slice(0, -1);
      for (const part of parts) {
        acc = appendCoalescedStep(acc, {
          ...last,
          stepType: part.stepType,
          content: part.content,
          is_delta: undefined,
          is_snapshot: undefined,
        });
      }
      return acc;
    }
    const outputs = parts.filter(p => p.stepType === 'output');
    if (outputs.length) content = outputs.map(o => o.content).join('');
  }

  if (content === last.content) return steps;
  // 剥离后为空则丢弃该 output，避免空气泡覆盖已有正文
  if (!String(content || '').trim()) return steps.slice(0, -1);
  return [...steps.slice(0, -1), { ...last, content }];
}

function isAnthropicUrl(url) {
  try { return /anthropic/i.test(new URL(url).hostname + new URL(url).pathname); } catch { return false; }
}

function buildChatUrl(base, anthropic) {
  const b = base.replace(/\/+$/, '');
  return b + (anthropic ? '/v1/messages' : '/v1/chat/completions');
}

function buildImageUrl(base) {
  return base.replace(/\/+$/, '') + '/v1/images/generations';
}

/** 附图上限：个数 / 图片 5MB / 其它文件 20MB */
const ATTACH_MAX_COUNT = 4;
const ATTACH_MAX_BYTES = 5 * 1024 * 1024;
const ATTACH_FILE_MAX_BYTES = 20 * 1024 * 1024;
const ATTACH_ACCEPT = 'image/jpeg,image/png,image/gif,image/webp';

/** 可走视觉通道的位图；其余（pdf、文本、视频等）当普通文件 */
function isRasterImageFile(file) {
  const type = String(file?.type || '').toLowerCase();
  if (/^image\/(jpeg|jpg|png|gif|webp)$/.test(type)) return true;
  if (!type && /\.(jpe?g|png|gif|webp)$/i.test(file?.name || '')) return true;
  return false;
}

/** File → data URL（供 image_url 使用） */
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

/**
 * 组装 OpenAI 多模态 content：无图保持 string；有图则 parts 数组。
 * images 为 data:/http URL 列表。
 */
function buildMultimodalContent(text, images = []) {
  const urls = (images || []).filter(u => u && u !== B64_OMITTED);
  const trimmed = String(text || '').trim();
  if (!urls.length) return trimmed;
  const parts = [];
  if (trimmed) parts.push({ type: 'text', text: trimmed });
  for (const url of urls) parts.push({ type: 'image_url', image_url: { url } });
  return parts;
}

/** OpenAI image_url part → Anthropic image block（对齐网关 oaiImagePartToAnth） */
function oaiImagePartToAnth(part) {
  const url = part?.image_url?.url || '';
  const mm = /^data:([^;]+);base64,(.*)$/s.exec(url);
  if (mm) return { type: 'image', source: { type: 'base64', media_type: mm[1], data: mm[2] } };
  if (url) return { type: 'image', source: { type: 'url', url } };
  return null;
}

/** OAI content（string | parts）→ Anthropic content */
function oaiContentToAnth(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content || '');
  const blocks = [];
  for (const p of content) {
    if (!p) continue;
    if (p.type === 'text' && p.text != null) blocks.push({ type: 'text', text: String(p.text) });
    else if (p.type === 'image_url') {
      const im = oaiImagePartToAnth(p);
      if (im) blocks.push(im);
    }
  }
  return blocks.length ? blocks : '';
}

function toAnthropicBody(messages, model, stream) {
  const sys = messages.find(m => m.role === 'system');
  const sysText = !sys ? undefined
    : typeof sys.content === 'string' ? sys.content
    : Array.isArray(sys.content) ? sys.content.map(b => b.text || '').join('') : '';
  return {
    model, max_tokens: 8096, stream: !!stream,
    // 多模态：把 OAI image_url 转成 Anthropic image，直连 Anthropic 才能看图
    messages: messages.filter(m => m.role !== 'system').map(m => ({
      ...m,
      content: oaiContentToAnth(m.content),
    })),
    ...(sysText ? { system: sysText } : {}),
  };
}

function parseSseLines(lines, anthropic, firstTokenTime, onChunk, evRef) {
  for (const line of lines) {
    const t = line.trimEnd();
    if (!t) { evRef.v = null; continue; }
    if (anthropic) {
      if (t.startsWith('event: ')) { evRef.v = t.slice(7).trim(); }
      else if (t.startsWith('data: ') && evRef.v === 'content_block_delta') {
        try {
          const d = JSON.parse(t.slice(6));
          const text = d.delta?.type === 'text_delta' ? d.delta.text : '';
          if (text) { if (firstTokenTime.v === null) firstTokenTime.v = Date.now(); onChunk(text); }
        } catch {}
      }
    } else {
      if (t === 'data: [DONE]') continue;
      if (t.startsWith('data: ')) {
        try {
          const d = JSON.parse(t.slice(6));
          const delta = d.choices?.[0]?.delta?.content ?? '';
          if (delta) { if (firstTokenTime.v === null) firstTokenTime.v = Date.now(); onChunk(delta); }
        } catch {}
      }
    }
  }
}

/** 从非 SSE / 错误 JSON 体中提取可读错误信息 */
function extractStreamError(raw, fallback) {
  const text = String(raw || '').trim();
  if (!text) return fallback;
  try {
    const j = JSON.parse(text);
    const msg = j.error?.message || j.message || j.detail;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  } catch { /* 非 JSON */ }
  // 截断过长原文，避免把整段 HTML/堆栈塞进气泡
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

async function doStreamChat({ baseUrl, token, model, messages, stream, anthropic, onChunk, onDone, onError, emptyError }) {
  const url = buildChatUrl(baseUrl, anthropic);
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    if (anthropic) { headers['x-api-key'] = token; headers['anthropic-version'] = '2023-06-01'; }
    else headers['Authorization'] = `Bearer ${token}`;
  }
  const body = JSON.stringify(anthropic ? toAnthropicBody(messages, model, stream) : { model, messages, stream });
  const startTime = Date.now();
  const firstTokenTime = { v: null };
  const emptyMsg = emptyError || 'Empty response from model';

  const finishEmptyOrDone = (gotContent, rawBuf) => {
    if (gotContent) {
      onDone({ firstTokenMs: firstTokenTime.v ? firstTokenTime.v - startTime : null, totalMs: Date.now() - startTime });
      return;
    }
    onError(extractStreamError(rawBuf, emptyMsg));
  };

  const useIpc = !!window.electronAPI?.llm?.stream;   // Docker 网页版只有 llm.fetch，没有 stream：直接请求网关
  if (useIpc) {
    if (!stream) {
      try {
        const r = await window.electronAPI.llm.fetch(url, { method: 'POST', headers, body });
        if (r.status >= 300) { onError(`HTTP ${r.status}: ${r.body}`); return; }
        const data = JSON.parse(r.body);
        const content = anthropic
          ? (data.content || []).map(b => b.text || '').join('')
          : (data.choices?.[0]?.message?.content ?? '');
        if (!String(content || '').trim()) { onError(extractStreamError(r.body, emptyMsg)); return; }
        onChunk(content);
        onDone({ firstTokenMs: Date.now() - startTime, totalMs: Date.now() - startTime });
      } catch (e) { onError(e.message); }
      return;
    }
    await new Promise(resolve => {
      let buf = ''; let full = ''; const evRef = { v: null }; let gotContent = false;
      const wrapChunk = (text) => { if (text) gotContent = true; onChunk(text); };
      window.electronAPI.llm.stream({ url, method: 'POST', headers, body },
        raw => {
          full += raw;
          buf += raw;
          const lines = buf.split('\n'); buf = lines.pop();
          parseSseLines(lines, anthropic, firstTokenTime, wrapChunk, evRef);
        },
        () => { finishEmptyOrDone(gotContent, full + buf); resolve(); },
        err => { onError(err); resolve(); }
      );
    });
    return;
  }

  try {
    const resp = await fetch(url, { method: 'POST', headers, body });
    if (!resp.ok) { onError(`HTTP ${resp.status}: ${await resp.text()}`); return; }
    if (!stream) {
      const text = await resp.text();
      const data = JSON.parse(text);
      const content = anthropic
        ? (data.content || []).map(b => b.text || '').join('')
        : (data.choices?.[0]?.message?.content ?? '');
      if (!String(content || '').trim()) { onError(extractStreamError(text, emptyMsg)); return; }
      onChunk(content);
      onDone({ firstTokenMs: Date.now() - startTime, totalMs: Date.now() - startTime });
      return;
    }
    const reader = resp.body.getReader(); const decoder = new TextDecoder();
    let buf = ''; let full = ''; const evRef = { v: null }; let gotContent = false;
    const wrapChunk = (text) => { if (text) gotContent = true; onChunk(text); };
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      const raw = decoder.decode(value, { stream: true });
      full += raw;
      buf += raw;
      const lines = buf.split('\n'); buf = lines.pop();
      parseSseLines(lines, anthropic, firstTokenTime, wrapChunk, evRef);
    }
    finishEmptyOrDone(gotContent, full + buf);
  } catch (e) { onError(e.message); }
}

async function doGenerateImage({ baseUrl, token, model, prompt, ratio, resolution, onDone, onError, t }) {
  const url = buildImageUrl(baseUrl);
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const extra = {};
  if (ratio) extra.ratio = ratio;
  if (resolution) extra.resolution = resolution;
  const body = JSON.stringify({ model, prompt, n: 1, response_format: 'b64_json', ...extra });
  const startTime = Date.now();

  const parse = async (text) => {
    let data = JSON.parse(text);
    // 网关曾把截断后的 JSON 字符串二次序列化，需再 parse 一层
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { throw new Error(t('debug.emptyImageList', { text: text.slice(0, 200) })); }
    }
    const errMsg = data.detail
      || (typeof data.error === 'string' ? data.error : data.error?.message);
    if (errMsg) throw new Error(errMsg);
    const images = (Array.isArray(data.data) ? data.data : [])
      .map(item => (item && (item.b64_json || item.url || item.image?.url)) || '')
      .filter(Boolean);
    if (!images.length) throw new Error(t('debug.emptyImageList', { text: text.slice(0, 200) }));
    onDone({ images, totalMs: Date.now() - startTime });
  };

  try {
    if (window.electronAPI?.llm) {
      const r = await window.electronAPI.llm.fetch(url, {
        method: 'POST', headers, body, timeoutMs: IMAGE_FETCH_TIMEOUT_MS,
      });
      if (r.status >= 300 || r.status === 0) {
        onError(r.status === 0 ? (r.body || t('debug.imageTimeout')) : `HTTP ${r.status}: ${r.body}`);
        return;
      }
      await parse(r.body);
    } else {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), IMAGE_FETCH_TIMEOUT_MS) : null;
      try {
        const resp = await fetch(url, { method: 'POST', headers, body, signal: ctrl?.signal });
        if (!resp.ok) { onError(`HTTP ${resp.status}: ${await resp.text()}`); return; }
        await parse(await resp.text());
      } catch (e) {
        if (e?.name === 'AbortError') onError(t('debug.imageTimeout'));
        else onError(e.message);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  } catch (e) { onError(e.message); }
}

// ── Constants ─────────────────────────────────────────────────────────────────

/** 图像生成 IPC/HTTP 超时（须 ≥ 上游轮询耗时，如即梦 ~30–60s） */
const IMAGE_FETCH_TIMEOUT_MS = 300_000;

const LOCAL_GW = { id: '__local_gw__', base_url: 'http://127.0.0.1:11430', token: '', models: [] };
const CUSTOM   = { id: '__custom__',   base_url: '', token: '', models: [] };

const TIER_ORDER = ['free', 'p2p', 'paid'];

function normModel(m) { return typeof m === 'string' ? { name: m, type: 'chat' } : { name: m.name, type: m.type || 'chat' }; }

function providerOptions(cfg, localCfg, localGw, t) {
  // 本地网关模型由 loadGatewayAvailableModels() 动态拉取（含 free/p2p/paid）
  const opts = [{ ...localGw, label: t('debug.localGw'), models: [] }];
  for (const p of (cfg?.providers || [])) {
    if (!p.enabled || p.type === 'p2p' || !p.base_url) continue;
    const label = (() => { try { return new URL(p.base_url).hostname; } catch { return p.id; } })();
    opts.push({ id: p.id, label, base_url: p.base_url, token: p.token || '', models: (p.models || []).map(normModel) });
  }
  // P2P backend from local-config cloud_config
  const cc = localCfg?.cloud_config;
  if (cc?.url) {
    const label = (() => { try { return new URL(cc.url).hostname; } catch { return t('debug.p2pBackend'); } })();
    opts.push({ id: '__p2p__', label: `🌐 ${label}`, base_url: cc.url, token: cc.token || '', models: [] });
  }
  opts.push({ ...CUSTOM, label: t('debug.custom') });
  return opts;
}

/** localStorage 键：调试页聊天记录（切换页面/重启后恢复） */
const DEBUG_CHAT_KEY = 'tokenbank.debug.chat';
const DEBUG_CHAT_MAX = 200;

const defaultLane = () => ({
  conversation: [],
  input: '',
  systemPrompt: '',
  showSystem: false,
  selectedPromptId: '',
});

/** 对话 / 图像分车道，避免切换模式时共用聊天记录与输入框 */
const defaultPanel = () => ({
  imageMode: false,
  streamMode: true,
  imageRatio: '',
  imageResolution: '',
  chat: defaultLane(),
  image: defaultLane(),
});

const PANEL_LANE_KEYS = new Set(['conversation', 'input', 'systemPrompt', 'showSystem', 'selectedPromptId']);

function panelLaneKey(imageMode) {
  return imageMode ? 'image' : 'chat';
}

function normalizeLane(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const conversation = (Array.isArray(src.conversation) ? src.conversation : [])
    .slice(-DEBUG_CHAT_MAX)
    .map(m => ({ ...m, streaming: false, generating: false }));
  // 系统提示词编辑 UI 已移除；加载时丢弃残留，避免不可见脏数据跨会话注入
  // （历史会话恢复仍会通过 restoreLlmSession 显式写回 systemPrompt）
  return {
    ...defaultLane(),
    systemPrompt: '',
    showSystem: false,
    selectedPromptId: src.selectedPromptId || '',
    input: typeof src.input === 'string' ? src.input : '',
    conversation,
  };
}

/** 合并 panel 补丁：车道字段写入当前（或补丁指定的）对话/图像车道 */
function patchDebugPanel(prevMain, patch) {
  const shared = {};
  const lanePatch = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (PANEL_LANE_KEYS.has(k)) lanePatch[k] = v;
    else shared[k] = v;
  }
  let next = { ...prevMain, ...shared };
  if (Object.keys(lanePatch).length) {
    const key = panelLaneKey(
      Object.prototype.hasOwnProperty.call(patch, 'imageMode') ? patch.imageMode : prevMain.imageMode,
    );
    next = { ...next, [key]: { ...(prevMain[key] || defaultLane()), ...lanePatch } };
  }
  return next;
}

/** 底部对话栏输入框高度（拖中间框线调整） */
const COMPOSER_H_KEY = 'tokenbank.debug.composerTextH';
const COMPOSER_H_MIN = 56;
const COMPOSER_H_MAX = 360;

function clampComposerTextH(h) {
  return Math.min(COMPOSER_H_MAX, Math.max(COMPOSER_H_MIN, Math.round(Number(h) || COMPOSER_H_MIN)));
}

function readComposerTextH() {
  try {
    const n = Number(localStorage.getItem(COMPOSER_H_KEY));
    if (Number.isFinite(n)) return clampComposerTextH(n);
  } catch { /* ignore */ }
  return COMPOSER_H_MIN;
}

/** 持久化前清洗：去掉流式态；裸 base64 丢掉，tbimg/http 保留 */
function serializeDebugMessage(msg) {
  const base = { ...msg, streaming: false, generating: false };
  if (!Array.isArray(base.images)) return base;
  return {
    ...base,
    images: base.images.map(serializeImageSrc),
  };
}

function PersistableGenImage({ src, t, onPreview }) {
  const url = useResolvedImageSrc(src);
  if (url === undefined) {
    return <div className="h-36 w-full max-w-xs rounded-lg bg-zinc-100 dark:bg-zinc-800 animate-pulse" />;
  }
  if (!url) {
    return <p className="px-2 pb-1 text-xs text-zinc-400 dark:text-zinc-500">{t('debug.imageNotRestored')}</p>;
  }
  return (
    <div className="relative group">
      <img src={url} alt="" className="rounded-xl max-w-full cursor-zoom-in" onClick={() => onPreview(url)} />
      <div className="absolute bottom-2 right-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
        <button onClick={async () => { try { const b = await (await fetch(url)).blob(); await navigator.clipboard.write([new ClipboardItem({ [b.type]: b })]); } catch {} }}
          className="px-2 py-1 text-xs bg-black/60 hover:bg-black/80 text-white rounded-lg backdrop-blur-sm">{t('debug.copy')}</button>
        <button onClick={() => { const a = document.createElement('a'); a.href = url; a.download = `gen-${Date.now()}.png`; a.click(); }}
          className="px-2 py-1 text-xs bg-black/60 hover:bg-black/80 text-white rounded-lg backdrop-blur-sm">{t('debug.saveImage')}</button>
      </div>
    </div>
  );
}

function PersistableThumb({ src, omittedLabel, onPreview }) {
  const url = useResolvedImageSrc(src);
  if (!src || src === B64_OMITTED || url === '') {
    return <span className="text-[11px] opacity-80 px-1.5 py-1 rounded bg-white/15">{omittedLabel}</span>;
  }
  if (url === undefined) {
    return <div className="h-16 w-16 rounded-lg bg-white/15 animate-pulse" />;
  }
  return (
    <img
      src={url}
      alt=""
      className="h-16 w-16 object-cover rounded-lg cursor-zoom-in border border-white/20"
      onClick={() => onPreview(url)}
    />
  );
}

function loadDebugPanel() {
  try {
    const raw = localStorage.getItem(DEBUG_CHAT_KEY);
    if (!raw) return defaultPanel();
    const data = JSON.parse(raw);
    const imageMode = !!data.imageMode;
    const base = {
      ...defaultPanel(),
      imageMode,
      streamMode: data.streamMode !== false,
      imageRatio: data.imageRatio || '',
      imageResolution: data.imageResolution || '',
    };
    // 新格式：chat / image 分车道
    if (data.chat || data.image) {
      return {
        ...base,
        chat: normalizeLane(data.chat),
        image: normalizeLane(data.image),
      };
    }
    // 旧格式：单一 conversation → 归入当时模式对应车道
    const legacy = normalizeLane({
      conversation: data.conversation,
      systemPrompt: data.systemPrompt,
      showSystem: data.showSystem,
    });
    return {
      ...base,
      chat: imageMode ? defaultLane() : legacy,
      image: imageMode ? legacy : defaultLane(),
    };
  } catch {
    return defaultPanel();
  }
}

function persistDebugPanel(panel) {
  try {
    const serLane = (lane) => ({
      conversation: (lane?.conversation || []).slice(-DEBUG_CHAT_MAX).map(serializeDebugMessage),
      systemPrompt: lane?.systemPrompt || '',
      showSystem: !!lane?.showSystem,
    });
    localStorage.setItem(DEBUG_CHAT_KEY, JSON.stringify({
      imageMode: !!panel.imageMode,
      streamMode: panel.streamMode !== false,
      imageRatio: panel.imageRatio || '',
      imageResolution: panel.imageResolution || '',
      chat: serLane(panel.chat),
      image: serLane(panel.image),
    }));
  } catch { /* quota 超限等：忽略，不影响当前会话 */ }
}

// ── Agent 模式常量 ─────────────────────────────────────────────────────────────

const MAIN_AGENT_STORAGE_KEY = 'tokenbank.mainAgentId';
/** 聚合入口固定使用开发模式 Profile（含 Agent 桥 + 已纳管 MCP） */
const MCP_PROFILE_DEVELOPMENT = 'development'; // fixed: no multi-profile UI
const AGENT_WORKING_DIR_KEY = 'tokenbank.agentWorkingDir';
const DEBUG_MODE_KEY = 'tokenbank.debugMode';

function loadMainAgentId() {
  try { return localStorage.getItem(MAIN_AGENT_STORAGE_KEY) || ''; } catch { return ''; }
}

function saveMainAgentId(id) {
  try {
    if (id) localStorage.setItem(MAIN_AGENT_STORAGE_KEY, id);
    else localStorage.removeItem(MAIN_AGENT_STORAGE_KEY);
  } catch {}
}

function loadAgentWorkingDir() {
  try {
    const saved = localStorage.getItem(AGENT_WORKING_DIR_KEY) || '';
    if (saved) return saved;
  } catch { /* 读不到就用默认 */ }
  // 没选过：本机执行不传目录，由执行端选本机可用目录；远程仍用那台的默认工作区
  return '';
}

/** 本机标签当前该用的目录：会话目录，否则上次选的本机目录 */
function currentLocalWorkingDir(sessionDir, uiDir = '') {
  return localWorkingDirFor(sessionDir || uiDir, loadAgentWorkingDir());
}

function saveAgentWorkingDir(dir) {
  try {
    if (dir) localStorage.setItem(AGENT_WORKING_DIR_KEY, dir);
    else localStorage.removeItem(AGENT_WORKING_DIR_KEY);
  } catch {}
}

/** 空会话才用上次目录当种子；已有轮次的会话尊重其自身绑定。mesh 默认目录不算本机绑定 */
function seedEmptySessionWorkingDir(key) {
  if (!key) return;
  const sess = getStoreSession(key);
  const current = normalizeWorkingDir(sess.sessionWorkingDir);
  const last = loadAgentWorkingDir();
  const next = currentLocalWorkingDir(current);
  // 已被自动绑到 mesh 默认目录：改回上次选的本机目录，并丢掉旧 cwd 的 CLI 会话
  if (current && next && current !== next) {
    patchStoreSession(key, { sessionWorkingDir: next, cliSessionId: null });
    return;
  }
  if (current) return;
  if (sess.conversationTurns?.length || sess.cliSessionId) return;
  if (last) patchStoreSession(key, { sessionWorkingDir: last });
}

function loadDebugMode() {
  try { return localStorage.getItem(DEBUG_MODE_KEY) || 'llm'; } catch { return 'llm'; }
}

function saveDebugMode(mode) {
  try { localStorage.setItem(DEBUG_MODE_KEY, mode); } catch {}
}

function normalizeAppList(raw) {
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.apps)) return raw.apps;
  return [];
}

/** 路由 id → 展示用模型名：场景用名称，分层路由用模型 id */
function agentRouteModelLabel(routeId, routes) {
  const id = String(routeId || '').trim();
  if (!id) return '';
  const parsed = parseRouteBinding(id, routes);
  if (parsed.isScene && parsed.scene) {
    return String(parsed.scene.scene_name || parsed.scene.model_key || id).trim();
  }
  return String(parsed.modelId || id).trim();
}

function labelsFromApp(app, routes) {
  const ids = [
    ...(Array.isArray(app?.route_ids) ? app.route_ids : []),
    app?.route_id,
  ];
  const out = [];
  for (const rid of ids) {
    const label = agentRouteModelLabel(rid, routes);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

/** 社区智能体的模型由出租者配置，游乐场不提供选择。 */
function isCommunityPlaygroundAgent(agent) {
  if (!agent) return false;
  return agent.type === 'community' || agent.community === true
    || String(agent.id || '').startsWith('community:');
}

/** 不在本机跑的智能体（社区智能体、外部智能体）：不需要本机工作目录 */
function isRemotePlaygroundAgent(agent) {
  if (!agent) return false;
  return isCommunityPlaygroundAgent(agent) || agent.type === 'external' || String(agent.id || '').startsWith('external:');
}

/** 输入框里的发送快捷键：Mac 写 ⌘+Enter，其它写 Ctrl+Enter，触屏不写 */
const SEND_KEY = (() => {
  try {
    if (window.matchMedia?.('(pointer: coarse)').matches) return '';
    return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '') ? '⌘+Enter' : 'Ctrl+Enter';
  } catch { return ''; }
})();

/** 可在游乐场改路由的应用。Cursor 直连用 CLI 模型，不走网关路由。 */
function routeAppForAgent(agent, apps) {
  if (!agent || isCommunityPlaygroundAgent(agent)) return null;
  const runtime = agent.runtimeAgentId || agent.id;
  if (runtime === 'cursor' || agent.id === 'cursor') return null;
  const ids = new Set([agent.id, agent.runtimeAgentId].filter(Boolean));
  const matches = (apps || []).filter(a => a && ids.has(a.agent_id) && a.link_method !== 'direct');
  return matches.find(a => a.link_method === 'shim')
    || matches.find(a => a.link_method === 'api-key' || a.link_method === 'session')
    || matches[0]
    || null;
}

function assistantModelFromContent(content) {
  const text = String(content || '').trim();
  if (!text.startsWith('{')) return '';
  try {
    const raw = JSON.parse(text);
    return String(raw?.model || raw?.parameters?.model || '').trim();
  } catch {
    return '';
  }
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function Debug() {
  const { t } = useLang();
  const location = useLocation();
  const navigate = useNavigate();
  const isDebugRouteRef = useRef(location.pathname === '/debug');
  isDebugRouteRef.current = location.pathname === '/debug';
  
  // 模式切换：'llm' | 'agent'
  const [mode, setMode] = useState(() => loadDebugMode());
  
  // LLM 模式状态
  const [cfg,            setCfg]           = useState(null);
  const [provOpts,       setProvOpts]      = useState([]);
  const [selectedId,     setSelectedId]    = useState('__local_gw__');
  const [manualBaseUrl,  setManualBaseUrl] = useState('');
  const [token,          setToken]         = useState('');
  const [showToken,      setShowToken]     = useState(false);
  // 网关地址、API Key、手动输入模型名、流式：平时收起，点「高级」才出来（自定义地址或填过 Key 时一直显示）
  const [showAdvanced,   setShowAdvanced]  = useState(false);
  const [models,         setModels]        = useState([]);   // {name, type}[]
  const [sceneRoutes,    setSceneRoutes]   = useState([]);   // 本地网关场景路由（对话下拉用）
  const [model,          setModel]         = useState('');
  const [manualModel,    setManualModel]   = useState(false);
  const [loadingModels,  setLoadingModels] = useState(false);
  const [panels,         setPanels]        = useState(() => ({ main: loadDebugPanel() }));
  const [sending,        setSending]       = useState(false);
  const [lightbox,       setLightbox]      = useState(null);
  // 待发附件（图片 dataURL；Agent 模式还可带普通文件）
  const [pendingImages,  setPendingImages] = useState([]);
  const [attachError,    setAttachError]   = useState('');
  const fileInputRef = useRef(null);
  // LLM 模式：从资产加载的提示词列表，选中后填入输入框（按对话/图像分车道）
  const [promptList,     setPromptList]    = useState([]);

  // Agent 模式状态
  const pendingAgentEntry = useRef(null);
  const [agentsError, setAgentsError] = useState('');
  const agentLoadGeneration = useRef(0);
  const [agents, setAgents] = useState(() => getCachedAgentsList() || []);
  const [selectedAgent, setSelectedAgent] = useState(null);
  // 聚合入口用哪条智能体路由（网关页「路由」里配）；记在本机
  const [hubRoutes, setHubRoutes] = useState([]);
  const [hubRouteId, setHubRouteIdRaw] = useState(() => {
    try { return localStorage.getItem('tb.play.hubRoute') || 'agent-router-default'; } catch { return 'agent-router-default'; }
  });
  const setHubRouteId = (id) => {
    setHubRouteIdRaw(id);
    try { localStorage.setItem('tb.play.hubRoute', id); } catch { /* 只在本次生效 */ }
  };
  useEffect(() => {
    Promise.resolve(window.electronAPI?.agent?.routesList?.())
      .then(r => { if (r?.success) setHubRoutes(r.routes || []); })
      .catch(() => {});
  }, [mode]);
  // 智能管家有自己的对话页，不在游乐场里出现
  const isGuardianEntry = (a) => !!a && (a.guardian || a.id === 'assistant:tb-guardian');
  // 其他设备上的智能体先摊平，再按智能体并成一行（设备在对话框里选）
  const mesh = useMeshDevices();
  const showDev = mesh.enabled && mesh.devices.length > 1;
  const allAgents = useMemo(() => (showDev ? withMeshAgents(agents, mesh.devices) : (agents || [])), [agents, showDev, mesh.devices]);
  // 其他设备上的智能体：在那台设备的哪个工作区里做（空 = 它的默认工作区）
  const [meshWorkspace, setMeshWorkspace] = useState('');
  // 对话框里选的设备。空 = 用这一行的默认设备（本机优先）
  const [playDeviceId, setPlayDeviceId] = useState('');
  // 侧栏一个智能体一行；同一智能体的各台设备收在 variants 里
  const playAgents = useMemo(
    () => mergeMeshAgents((allAgents || []).filter(a => a && !isGuardianEntry(a))),
    [allAgents], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // 之前选中过智能管家：回到聚合入口
  useEffect(() => {
    if (isGuardianEntry(selectedAgent)) switchAgent(null);
  }, [selectedAgent?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // 当前 Agent 的模型：网关路由，或智能体正文里写死的模型
  const [agentHostedApps, setAgentHostedApps] = useState([]);
  const [agentSceneRoutes, setAgentSceneRoutes] = useState([]);
  const [agentAvailableModels, setAgentAvailableModels] = useState([]);
  const [assistantModelById, setAssistantModelById] = useState({});
  const [assistantById, setAssistantById] = useState({});
  const [cursorModels, setCursorModels] = useState([]);
  const [cursorPick, setCursorPick] = useState('');
  const [savingAgentModel, setSavingAgentModel] = useState(false);
  const [loadingAgents, setLoadingAgents] = useState(false);
  const [installingCursorCli, setInstallingCursorCli] = useState(false);
  const [loggingInCursorCli, setLoggingInCursorCli] = useState(false);
  const [cursorInstallError, setCursorInstallError] = useState('');
  const [agentPrompt, setAgentPrompt] = useState('');
  // 从 Loop 页点试跑过来时，顶栏提示这是哪一条，并跟着看这次执行
  const [loopTrial, setLoopTrial] = useState(null);
  const pendingLoopTrial = useRef(null);
  // 游乐场侧栏列出已发布、未归档的 Loop
  const [playLoops, setPlayLoops] = useState([]);
  const [loopTrialBusy, setLoopTrialBusy] = useState(false);
  const [loopTrialError, setLoopTrialError] = useState('');
  const loadPlayLoops = useCallback(() => {
    loopApi('list').then(res => {
      setPlayLoops((res?.loops || []).filter(loop => !loop.archived));
    }).catch(() => {});
  }, []);
  // 网关「游乐场-模型」点过来时要选中的模型。列表还在加载时先记下，避免被默认的第一个盖掉
  const pendingPlayModel = useRef('');
  // 「说一句话就办」把做事的请求交过来：放进输入框，用户确认后发送
  useEffect(() => {
    const p = location.state?.prompt;
    // Loop 试跑：打开对应智能体，等任务号出来后把过程铺到当前标签
    if (location.state?.loopTrial) {
      const trial = location.state.loopTrial;
      setLoopTrial(trial);
      setMode('agent');
      followLoopTrial(trial);
      navigate(location.pathname, { replace: true, state: null });
      return;
    }
    // 通用智能体「游乐场-模型」：切到模型对话，并选中该行路由里的模型
    if (location.state?.playground === 'model') {
      const want = String(location.state.model || '').trim();
      setMode('llm');
      if (want) {
        pendingPlayModel.current = want;
        setPanel({ imageMode: location.state.modelType === 'image' });
        if (selectedId !== '__local_gw__') setSelectedId('__local_gw__');
        else if (models.length && !loadingModels) {
          setModel(want);
          pendingPlayModel.current = '';
        }
      }
      navigate(location.pathname, { replace: true, state: null });
      return;
    }
    // 通用智能体「游乐场-智能体」但这个应用本身跑不了任务：只切到智能体模式
    if (location.state?.playground === 'agent' && !location.state?.agentId) {
      setMode('agent');
      navigate(location.pathname, { replace: true, state: null });
      return;
    }
    // 网关页路由「在游乐场试」：切到聚合入口，用这条路由
    if (location.state?.hubRoute) {
      setHubRouteId(location.state.hubRoute);
      switchAgent(null, { draft: location.state.draft });
      setMode('agent');
      navigate(location.pathname, { replace: true, state: null });
      return;
    }
    // 网关页「去游乐场试」只带智能体：切过去就行，不动输入框
    const onlyAgent = location.state?.agentId && !(typeof p === 'string' && p.trim());
    if (onlyAgent) {
      const wantId = location.state.agentId;
      const entry = { id: wantId, newSession: !!location.state.newSession,
        resumeSession: !!location.state.resumeSession, draft: location.state.draft };
      const hit = playAgents.find(a => a.id === wantId || a.variants?.some(v => v.id === wantId));
      if (hit) {
        pendingAgentEntry.current = null;
        switchAgent(hit, entry);
        if (hit.id !== wantId || entry.draft) setPlayDeviceId(wantId);
      } else {
        pendingAgentEntry.current = entry;
        setStoreSelectedAgentId(wantId);
      }
      setMode('agent');
      navigate(location.pathname, { replace: true, state: null });
      return;
    }
    if (typeof p === 'string' && p.trim()) {
      // 看护那边「有疑问？」点过来的：切到看护的执行应用，和它对话
      const wantId = location.state?.agentId;
      let target = selectedAgentRef.current;
      if (wantId && wantId !== target?.id) {
        const hit = (agentsRef.current || []).find(a => a.id === wantId);
        if (hit) { switchAgent(hit); target = hit; }
        else { setStoreSelectedAgentId(wantId); target = { id: wantId }; }   // 列表还没加载：加载后按这个选中
      }
      // 进页时会从会话草稿恢复输入框，所以草稿里也写一份，再在恢复之后补一次
      try { patchStoreSession(agentSessionKey(target), { agentPrompt: p }); } catch { /* ignore */ }
      setMode('agent');   // 做事的请求交给智能体
      setAgentPrompt(p);
      setTimeout(() => setAgentPrompt(p), 300);
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location.state]); // eslint-disable-line react-hooks/exhaustive-deps
  const [agentWorkingDir, setAgentWorkingDir] = useState(() => loadAgentWorkingDir());
  const [dirError, setDirError] = useState('');
  const [currentUserPrompt, setCurrentUserPrompt] = useState('');
  const [currentUserImages, setCurrentUserImages] = useState([]);
  const [currentTask, setCurrentTask] = useState(null);
  const [taskSteps, setTaskSteps] = useState([]);
  const [taskResult, setTaskResult] = useState(null);
  const [executing, setExecuting] = useState(false);
  const [mainAgentId, setMainAgentId] = useState(() => loadMainAgentId());
  const [delegations, setDelegations] = useState({});
  const [conversationTurns, setConversationTurns] = useState([]);
  // 本机执行：回复里的相对目录按当前会话解析。跨设备 / 社区回复不按本机目录找文件
  useEffect(() => {
    const key = selectedAgent ? agentSessionKey(selectedAgent) : '__hub__';
    const sess = getStoreSession(key);
    const lastTaskId = currentTask?.id || conversationTurns?.[conversationTurns.length - 1]?.taskId || '';
    const localRun = conversationRanLocally({
      agent: selectedAgent,
      sessionKey: key,
      taskId: lastTaskId,
      playDeviceId: sess?.playDeviceId || '',
    });
    setLocalPathContext(localRun ? {
      workingDir: agentWorkingDir,
      historyThreadId: sess?.historyThreadId || '',
      resolveRelative: true,
    } : { resolveRelative: false });
    return () => setLocalPathContext(null);
  }, [selectedAgent, agentWorkingDir, conversationTurns, currentTask]);
  // 外部智能体就某个任务后来推的消息（它自己的定时任务等），按任务 id 分组
  const [pushedByTask, setPushedByTask] = useState({});
  // 和外部智能体的当前对话：它这段时间给别的任务推来的消息（定时任务等）
  const [strayPushes, setStrayPushes] = useState([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [llmHistoryOpen, setLlmHistoryOpen] = useState(false);
  // 底部输入框高度（拖中间框线调整，持久化）
  const [composerTextH, setComposerTextH] = useState(readComposerTextH);
  const composerTextHRef = useRef(composerTextH);
  composerTextHRef.current = composerTextH;
  const [composerResizing, setComposerResizing] = useState(false);
  // 任意会话 executing 变化时递增，驱动侧栏运行绿点刷新
  const [runningRev, setRunningRev] = useState(0);
  const agentTextareaRef = useRef(null);
  const mention = useAgentMention(allAgents, agentTextareaRef, agentPrompt, setAgentPrompt);
  const selectedAgentRef = useRef(null);
  selectedAgentRef.current = selectedAgent;
  const executeAgentRef = useRef(null);
  const maybeAutoContinueRef = useRef(null);
  const agentsRef = useRef([]);
  agentsRef.current = allAgents;
  const syncSessionToStateRef = useRef(null);
  const finalizeTaskInUiRef = useRef(null);
  const finishDelegatedChildRef = useRef(null);

  // 当前生效的 Agent：直调 tab 或聚合入口的主 Agent
  const routeMainId = !selectedAgent && hubRoutes.find(r => r.id === hubRouteId)?.mainAgentId;
  const mainAgent = (routeMainId && agents.find(a => a.id === routeMainId && a.type === 'cli' && !a.mesh && a.installed !== false))
    || agents.find(a => a.id === mainAgentId && !a.custom && a.installed !== false)
    || agents.find(a => a.type === 'cli' && a.installed !== false)
    || null;
  const pushTaskIdsKey = [...(conversationTurns || []).map(tr => tr?.taskId), currentTask?.id].filter(Boolean).join(',');
  const pushAgentId = (selectedAgent?.type === 'external' || String(selectedAgent?.id || '').startsWith('external:')) ? selectedAgent.id : '';
  // 这段对话从什么时候开始：之后它推来的都显示在这里
  const pushSince = (() => {
    const first = (conversationTurns || [])[0];
    return Number(first?.sentAt || first?.timestamp || currentTask?.created_at || 0) || 0;
  })();
  useEffect(() => {
    const api = window.electronAPI?.agent;
    if (!api?.taskMessages) return undefined;
    const ids = pushTaskIdsKey ? pushTaskIdsKey.split(',') : [];
    const load = () => {
      if (!ids.length) { setPushedByTask({}); setStrayPushes([]); return; }
      const opts = pushAgentId && pushSince ? { agentId: pushAgentId, since: pushSince } : {};
      Promise.resolve(api.taskMessages(ids, opts)).then(r => {
        if (!r?.success) return;
        setPushedByTask(r.byTask || {});
        const own = new Set(ids);
        setStrayPushes((r.byAgent || []).filter(m => !own.has(m.rootTaskId) && !own.has(m.taskId)));
      }).catch(() => {});
    };
    load();
    const off = api.onTaskMessage?.((d) => {
      if (!d || ids.includes(d.rootTaskId) || ids.includes(d.taskId) || (pushAgentId && d.agentId === pushAgentId)) load();
    });
    return () => { if (typeof off === 'function') off(); };
  }, [pushTaskIdsKey, pushAgentId, pushSince]);
  const isHubMode = !selectedAgent;
  const activeAgent = isHubMode ? mainAgent : selectedAgent;
  // 选中智能体之后，在对话框里换设备：对话还是这一行，真正执行用选中的那一台
  const deviceVariants = (!isHubMode && selectedAgent?.variants?.length > 1) ? selectedAgent.variants : null;
  const execAgent = deviceVariants
    ? (deviceVariants.find((v) => v.id === playDeviceId)
      || deviceVariants.find((v) => v.id === selectedAgent.preferredId)
      || deviceVariants[0])
    : activeAgent;

  // 聚合入口看主 Agent；直调看选中的 Agent。网关路由优先于 CLI 自带模型。
  const activeAgentModelLabel = useMemo(() => {
    const agent = activeAgent;
    if (!agent) return '';
    if (agent.resourceId) {
      const bound = assistantModelById[agent.resourceId];
      if (bound) return bound;
    }
    const ids = new Set([agent.id, agent.runtimeAgentId].filter(Boolean));
    const labels = [];
    for (const app of agentHostedApps) {
      if (!ids.has(app.agent_id)) continue;
      for (const label of labelsFromApp(app, agentSceneRoutes)) {
        if (!labels.includes(label)) labels.push(label);
      }
    }
    if (labels.length) return labels.join(' · ');
    return String(agent.modelLabel || '').trim();
  }, [activeAgent, agentHostedApps, agentSceneRoutes, assistantModelById]);

  useEffect(() => {
    if (mode !== 'agent') return undefined;
    let cancelled = false;
    const load = async () => {
      try {
        const [appsRaw, lc, res, gwModels] = await Promise.all([
          getApps().list?.().catch(() => []),
          getLocalConfig().get().catch(() => null),
          window.electronAPI?.resource?.listResources?.({ type: 'assistant' }).catch(() => null),
          loadGatewayAvailableModels().catch(() => []),
        ]);
        if (cancelled) return;
        setAgentHostedApps(normalizeAppList(appsRaw).map(a => ({
          id: a.id,
          name: a.name,
          icon: a.icon,
          agent_id: a.agent_id || '',
          link_method: a.link_method || '',
          route_id: a.route_id || '',
          route_ids: Array.isArray(a.route_ids) ? a.route_ids : [],
          route_multi_select: !!a.route_multi_select,
          hosted: !!a.hosted,
          _virtual: !!a._virtual,
        })));
        setAgentSceneRoutes(Array.isArray(lc?.scene_routes) ? lc.scene_routes : []);
        setAgentAvailableModels(Array.isArray(gwModels) ? gwModels : []);
        const byId = {};
        const resources = {};
        for (const item of res?.resources || []) {
          if (!item?.id) continue;
          resources[item.id] = item;
          const model = assistantModelFromContent(item.content);
          if (model) byId[item.id] = model;
        }
        setAssistantById(resources);
        setAssistantModelById(byId);
      } catch {
        // 模型标签失败不影响对话
      }
    };
    load();
    window.addEventListener('focus', load);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', load);
    };
  }, [mode]);

  const agentRouteApp = useMemo(
    () => routeAppForAgent(activeAgent, agentHostedApps),
    [activeAgent, agentHostedApps],
  );
  const communityAgent = isCommunityPlaygroundAgent(activeAgent);
  const usesCursorModel = !communityAgent && !!activeAgent && (
    activeAgent.id === 'cursor' || activeAgent.runtimeAgentId === 'cursor'
  );

  useEffect(() => {
    setCursorPick('');
  }, [activeAgent?.id]);

  useEffect(() => {
    if (mode !== 'agent' || !usesCursorModel) return undefined;
    if (!window.electronAPI?.agent?.listCursorModels) return undefined;
    let cancelled = false;
    window.electronAPI.agent.listCursorModels().then((r) => {
      if (cancelled || !r?.models?.length) return;
      setCursorModels(r.models);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [mode, usesCursorModel, activeAgent?.id]);

  const cursorModelId = cursorPick
    || (activeAgent?.resourceId ? assistantModelById[activeAgent.resourceId] : '')
    || cursorModels.find(m => m.current)?.id
    || cursorModels[0]?.id
    || '';
  const cursorModelOptions = cursorModelId && !cursorModels.some(m => m.id === cursorModelId)
    ? [{ id: cursorModelId, name: cursorModelId, current: false }, ...cursorModels]
    : cursorModels;

  async function changeCursorModel(modelId) {
    const picked = cursorModelOptions.find(m => m.id === modelId);
    const name = picked?.name || modelId;
    setCursorPick(modelId);
    setSavingAgentModel(true);
    try {
      if (activeAgent?.resourceId) {
        const resource = assistantById[activeAgent.resourceId];
        if (!resource) throw new Error('missing assistant');
        let raw = {};
        try { raw = JSON.parse(resource.content || '{}'); } catch { raw = {}; }
        raw.model = modelId;
        const content = JSON.stringify(raw, null, 2);
        const saved = await window.electronAPI.resource.saveResource({
          id: resource.id,
          type: 'assistant',
          name: resource.name,
          display_name: resource.display_name || resource.name,
          description: resource.description || '',
          content,
          metadata: resource.metadata || {},
        });
        if (saved && saved.success === false) throw new Error(saved.error || 'save failed');
        setAssistantModelById(prev => ({ ...prev, [resource.id]: modelId }));
        setAssistantById(prev => ({ ...prev, [resource.id]: { ...resource, content } }));
      } else if (window.electronAPI?.agent?.setCursorModel) {
        const r = await window.electronAPI.agent.setCursorModel({ id: modelId, name });
        if (!r?.success) throw new Error(r?.error || 'save failed');
        setAgents(prev => prev.map(a => (
          a.id === 'cursor' ? { ...a, modelLabel: name } : a
        )));
      } else {
        throw new Error('unsupported');
      }
      setCursorModels(prev => prev.map(m => ({ ...m, current: m.id === modelId })));
    } catch (e) {
      setCursorPick('');
      alert(t('debug.agent.modelSaveFail', { error: e?.message || String(e) }));
    } finally {
      setSavingAgentModel(false);
    }
  }

  async function changeAgentRoute(app, val) {
    const routeIds = app.route_multi_select
      ? (Array.isArray(val) ? val.filter(Boolean) : [])
      : (val ? [val] : []);
    const primary = routeIds[0] || null;
    setSavingAgentModel(true);
    try {
      let appId = app.id;
      if (app._virtual && app.agent_id && getApps().ensureShimApp) {
        const created = await getApps().ensureShimApp({
          agent_id: app.agent_id, name: app.name, icon: app.icon,
        }).catch(() => null);
        if (created?.id) appId = created.id;
      }
      const updated = await getApps().update({
        id: appId,
        route_id: primary,
        route_ids: routeIds.length ? routeIds : null,
        ...(primary ? { hosted: true } : {}),
      });
      if (updated && updated.ok === false) throw new Error(updated.error || 'update failed');
      if (app.link_method === 'shim' && app.agent_id && window.electronAPI?.agents) {
        if (primary) await window.electronAPI.agents.apply(app.agent_id).catch(() => {});
        else await window.electronAPI.agents.revert(app.agent_id).catch(() => {});
      }
      setAgentHostedApps(prev => prev.map(a => (
        a.id === app.id || (app.agent_id && a.agent_id === app.agent_id)
          ? { ...a, id: appId, route_id: primary || '', route_ids: routeIds, hosted: primary ? true : a.hosted, _virtual: false }
          : a
      )));
    } catch (e) {
      alert(t('debug.agent.modelSaveFail', { error: e?.message || String(e) }));
    } finally {
      setSavingAgentModel(false);
    }
  }

  /** 将当前标签页已完成对话写入本地历史（新会话前/归档后） */
  function persistCurrentSessionHistory(key) {
    if (!key) return;
    const sess = getStoreSession(key);
    if (!sess.conversationTurns?.length) return;
    saveAgentSessionSnapshot(key, {
      conversationTurns: sess.conversationTurns,
      sessionWorkingDir: sess.sessionWorkingDir,
      cliSessionId: sess.cliSessionId,
      historyThreadId: sess.historyThreadId,
    });
  }

  /** 恢复历史会话到当前标签页 */
  function applyHistorySnapshot(execKey, snapshot) {
    if (!execKey || !snapshot) return;
    // 恢复时按时间戳排轮次，避免合并治愈后仍显示乱序
    const turns = [...(snapshot.conversationTurns || [])].sort((a, b) => {
      const ta = Number(a?.timestamp) || 0;
      const tb = Number(b?.timestamp) || 0;
      if (ta > 0 && tb > 0 && ta !== tb) return ta - tb;
      return 0;
    });
    const threadId = snapshot.historyThreadId
      || snapshot.sessionKey
      || (turns[0]?.taskId ? `task:${turns[0].taskId}` : null)
      || null;
    // 先归档当前未保存会话，再切入目标 session，互不影响
    persistCurrentSessionHistory(execKey);
    patchSession(execKey, {
      conversationTurns: turns,
      currentUserPrompt: '',
      currentUserImages: [],
      taskSteps: [],
      taskResult: null,
      currentTask: null,
      executing: false,
      delegations: {},
      agentPrompt: '',
      // 目录跟这条历史走，不写进全局以免污染其它会话
      sessionWorkingDir: snapshot.sessionWorkingDir || getStoreSession(execKey).sessionWorkingDir || '',
      cliSessionId: snapshot.cliSessionId || null,
      historyThreadId: threadId,
      skipHistoryRecover: Date.now(),
    });
    // 其他设备派来、还在本机跑的那一轮：接到这个标签上，后面的步骤和收尾照常实时进来
    const live = snapshot.liveTask;
    if (live?.id) {
      routeTask(live.id, execKey);
      patchSession(execKey, {
        currentUserPrompt: live.prompt || '',
        // inbound：不是本机这里发起的，切走时只是不再看，不停它
        currentTask: { id: live.id, status: 'running', created_at: live.created_at || Date.now(), inbound: true },
        taskSteps: live.steps || [],
        executing: true,
      });
      pollTaskUntilTerminal(live.id, execKey, { inbound: true });
    }
    syncSessionToState(execKey);
  }

  /**
   * 切走、开新会话、删掉当前这场之前：本机发起的照常停下；
   * 其他设备派来的那场只是不再看（它在本机接着跑完，结果回给派它的设备）。
   */
  function stopBeforeLeaving() {
    const execKey = agentSessionKey(selectedAgent);
    const sess = getStoreSession(execKey);
    if (sess.currentTask?.inbound) {
      forgetTaskRoute(sess.currentTask.id);
      patchSession(execKey, {
        executing: false,
        currentTask: null,
        currentUserPrompt: '',
        currentUserImages: [],
        taskSteps: [],
        taskResult: null,
      });
      return Promise.resolve();
    }
    return cancelAgent();
  }

  function restoreHistorySession(snapshot) {
    const execKey = agentSessionKey(selectedAgent);
    if (executing) {
      stopBeforeLeaving().then(() => applyHistorySnapshot(execKey, snapshot));
      return;
    }
    applyHistorySnapshot(execKey, snapshot);
  }

  /** 删掉的历史正是当前窗口时，清掉气泡。不归档，否则刚删的会话会写回去。 */
  function forgetOpenSessionIfDeleted(item) {
    const execKey = agentSessionKey(selectedAgent);
    const sess = getStoreSession(execKey);
    if (!historySnapshotMatchesOpenSession(item, sess)) return;
    const keepDir = normalizeWorkingDir(
      sess.sessionWorkingDir || agentWorkingDir || loadAgentWorkingDir(),
    );
    const wipe = () => {
      clearSessionTaskState(execKey);
      if (keepDir) patchStoreSession(execKey, { sessionWorkingDir: keepDir });
      syncSessionToState(execKey);
    };
    if (sess.executing || sess.currentTask) {
      wipe();
      // 停止会把 cli 会话号写回，清完再抹一次
      stopBeforeLeaving().finally(wipe);
      return;
    }
    wipe();
  }

  const panel = panels.main;
  const { streamMode, imageMode, imageRatio, imageResolution } = panel;
  const activeLane = panel[panelLaneKey(imageMode)] || defaultLane();
  const {
    conversation,
    input,
    systemPrompt,
    selectedPromptId = '',
  } = activeLane;

  const messagesEndRef = useRef(null);
  const textareaRef    = useRef(null);

  // LLM 对话：仅贴底时跟随（必须与其它 hooks 同层，不可放在中部函数之后）
  const llmPinKey = useMemo(() => {
    const lastUser = [...conversation].reverse().find((m) => m.role === 'user');
    return `${conversation.filter((m) => m.role === 'user').length}|${String(lastUser?.content || '').slice(0, 80)}`;
  }, [conversation]);
  usePinBottomScroll(messagesEndRef, conversation, { forcePinKey: llmPinKey });

  // 向上拖中间框线 → 增高底部输入区（提前声明，避免 hooks 穿插在普通函数中间）
  const onComposerResizeStart = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startH = composerTextHRef.current;
    setComposerResizing(true);
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev) => {
      const next = clampComposerTextH(startH + (startY - ev.clientY));
      composerTextHRef.current = next;
      setComposerTextH(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      setComposerResizing(false);
      try { localStorage.setItem(COMPOSER_H_KEY, String(composerTextHRef.current)); } catch { /* ignore */ }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  // 进入游乐场即预加载 Agent / 提示词（切换模式时无需再等）
  useEffect(() => {
    loadAgents();
    loadPromptList();
    loadPlayLoops();
  }, []);

  // 主进程先返回安装结果，版本和 Cursor 登录随后推过来
  useEffect(() => {
    const off = window.electronAPI?.agent?.onListUpdated?.((list) => {
      if (!Array.isArray(list)) return;
      setCachedAgentsList(list);
      setAgents(list);
      setLoadingAgents(false);
    });
    return () => { off?.(); };
  }, []);

  // 游乐场 keep-alive：从「资产」返回时强制刷新智能体与提示词
  const prevDebugPathRef = useRef(location.pathname);
  useEffect(() => {
    const wasActive = prevDebugPathRef.current === '/debug';
    prevDebugPathRef.current = location.pathname;
    if (location.pathname === '/debug' && !wasActive) {
      loadAgents({ force: true });
      loadPromptList();
      loadPlayLoops();
    }
  }, [location.pathname]);

  // 切到 LLM 模式时刷新提示词（资产页新建后可立即选用）
  useEffect(() => {
    if (mode === 'llm') loadPromptList();
  }, [mode]);

  // Load Agents when switching to agent mode（缓存为空时补拉）
  useEffect(() => {
    // 左侧「和谁说话」两种模式都显示，所以模型对话时也要有智能体列表
    if (agents.length === 0 && !loadingAgents) {
      loadAgents();
    }
  }, [mode]);

  const autoFinalizeTimersRef = useRef({});

  /** 同步 JSON 步骤到齐后延迟收尾（IPC completed 丢失兜底） */
  function scheduleAutoFinalize(taskId, key) {
    if (!taskId || !key) return;
    const timers = autoFinalizeTimersRef.current;
    if (timers[taskId]) clearTimeout(timers[taskId]);
    timers[taskId] = setTimeout(async () => {
      delete timers[taskId];
      const sess = getStoreSession(key);
      if (isFreshAgentSession(sess)) return;
      if (!sessionTaskInstanceMatches(sess, taskId)) return;
      if (!sess.executing) return;
      const routed = resolveTaskRoute(taskId, null, null, agentsRef.current);
      const mirrorKey = resolveMirrorRoute(taskId);
      const isMirrorTab = mirrorKey === key
        || (sess.currentTask?.parentTaskId && sess.currentTask?.id === taskId);
      if (routed && routed !== key && !isMirrorTab) return;
      if (sess.currentTask?.id && sess.currentTask.id !== taskId) return;

      try {
        const res = await window.electronAPI.agent.getTaskStatus(taskId);
        if (res.success && ['completed', 'failed', 'cancelled'].includes(res.status?.status)) {
          const status = res.status;
          const terminal = status.status;
          if (status.context?.parentTaskId || sess.currentTask?.parentTaskId) {
            finishDelegatedChildRef.current?.(
              { taskId, agentId: status.agent_id, sessionInstanceId: status.context?.sessionInstanceId, result: status.result },
              status,
              terminal,
            );
            return;
          }
          const steps = resolveTaskSteps(status, { taskId, result: status.result }, key);
          finalizeTaskInUiRef.current?.(taskId, key, {
            currentTask: { ...status, status: status.status },
            currentUserPrompt: displayPromptOf(status.prompt) || sess.currentUserPrompt,
            taskResult: status.result || null,
            taskSteps: preferRicherSteps(steps, sess.taskSteps || []),
          });
          return;
        }
      } catch { /* ignore */ }

      // 跨设备任务要等产出拉回本机。还在跑时不能按正文提前收尾，否则成品清单是空的
      if (String(taskId).startsWith('mesh:')) return;

      if (!sess.taskSteps?.some(s => s.content?.trim())) return;
      // 仍有未闭合工具：只是在等结果，绝不可提前收尾成「未收到结果/失败」
      if (hasOpenToolCalls(sess.taskSteps)) return;
      // 派发镜像：有步骤但 DB 未终态时，仍走委派收尾
      if (sess.currentTask?.parentTaskId) {
        finishDelegatedChildRef.current?.(
          { taskId, sessionInstanceId: resolveTaskInstance(taskId) },
          null,
          'completed',
        );
        return;
      }
      // 尚无用户可见正文时不提前收尾（避免只归档推理过程）
      const hasCleanOutput = sess.taskSteps.some(s =>
        s.stepType === 'output' && s.content?.trim() && !looksLikeLeakedReasoning(s.content),
      );
      if (!hasCleanOutput) return;

      const summary = sess.taskSteps
        .filter(s => s.stepType === 'output' && s.content?.trim())
        .map(s => s.content)
        .join('\n\n')
        || sess.taskSteps
          .filter(s => s.stepType === 'thinking' && s.content?.trim())
          .map(s => s.content)
          .join('\n\n')
        || null;
      finalizeTaskInUiRef.current?.(taskId, key, {
        currentTask: { id: taskId, status: 'completed', completed_at: Date.now() },
        currentUserPrompt: sess.currentUserPrompt,
        taskResult: {
          ...(summary ? { summary } : {}),
          cliSessionId: sess.cliSessionId || null,
        },
        taskSteps: sess.taskSteps,
      });
    }, 600);
  }
  const scheduleAutoFinalizeRef = useRef(scheduleAutoFinalize);
  scheduleAutoFinalizeRef.current = scheduleAutoFinalize;

  /** 切换标签时恢复会话：优先本地多轮历史，避免只捞 DB 最近 1 条把续跑拆成新会话 */
  const recoverSessionHistory = useCallback(async (syncKey) => {
    if (!syncKey || syncKey === '__hub__') return;
    const sess = getStoreSession(syncKey);
    if (sess.currentUserPrompt || sess.taskSteps?.length || sess.executing || sess.conversationTurns?.length) return;
    // 「新会话」后切换窗口/标签，不回填任何历史（含旧派发）
    if (sess.skipHistoryRecover) return;

    try {
      const local = findAgentSessionForContinue(syncKey, {
        workingDir: sess.sessionWorkingDir || loadAgentWorkingDir(),
        cliSessionId: sess.cliSessionId,
      }) || listAgentSessionSnapshots(syncKey)[0];
      if (local?.conversationTurns?.length) {
        // 回填时按时间排序，避免历史合并残留乱序
        const turns = [...local.conversationTurns].sort((a, b) => {
          const ta = Number(a?.timestamp) || 0;
          const tb = Number(b?.timestamp) || 0;
          if (ta > 0 && tb > 0 && ta !== tb) return ta - tb;
          return 0;
        });
        const threadId = local.sessionKey
          || (turns[0]?.taskId ? `task:${turns[0].taskId}` : null);
        const recoveredDir = normalizeWorkingDir(local.sessionWorkingDir);
        const localDir = currentLocalWorkingDir(recoveredDir);
        patchStoreSession(syncKey, {
          conversationTurns: turns,
          sessionWorkingDir: localDir || '',
          // 目录从 mesh 默认工作区改回本机目录时，不能拿旧 cwd 的 CLI 会话续跑
          cliSessionId: (recoveredDir && localDir && recoveredDir !== localDir) ? null : (local.cliSessionId || null),
          historyThreadId: threadId,
          currentUserPrompt: '',
          currentUserImages: [],
          taskSteps: [],
          taskResult: null,
          currentTask: null,
          executing: false,
          delegations: {},
        });
        syncSessionToStateRef.current?.(syncKey);
        return;
      }

      if (!window.electronAPI?.agent?.listRecentTasks) return;
      const res = await window.electronAPI.agent.listRecentTasks({ agentId: syncKey, limit: 8 });
      if (!res.success || !res.tasks?.length) return;
      // 其他设备派来的不自动铺进标签（在「历史会话」里点开）
      const recent = res.tasks.find(task => task?.id && !isAgentHistoryTaskHidden(task.id)
        && !task.context?.loopId && !String(task.context?.sessionKey || '').startsWith('loop:')
        && !isInboundSessionKey(task.context?.sessionKey));
      if (!recent) return;
      // 列表只有摘要，步骤得再取这一条
      const full = await window.electronAPI.agent.getTaskStatus(recent.id);
      if (!full?.success || !full.status) return;
      const current = getStoreSession(syncKey);
      if (current.sessionInstanceId !== sess.sessionInstanceId || current.skipHistoryRecover) return;
      mergeTaskIntoStore(full.status);
      syncSessionToStateRef.current?.(syncKey);
    } catch (err) {
      console.warn('[Debug] recoverSessionHistory failed:', err);
    }
  }, []);

  // Agent 列表加载后，校验主 Agent 偏好并恢复上次选中的 Agent 标签
  useEffect(() => {
    if (!agents.length) return;
    // 主 Agent 仅从已安装 CLI 里选
    const cliAgents = agents.filter(a => a.type === 'cli' && a.installed !== false);
    if (cliAgents.length) {
      if (!mainAgentId || !cliAgents.some(a => a.id === mainAgentId)) {
        const fallback = cliAgents[0].id;
        setMainAgentId(fallback);
        saveMainAgentId(fallback);
      }
    }
    const pendingEntry = pendingAgentEntry.current;
    const pendingAgent = pendingEntry && (
      playAgents.find((a) => a.id === pendingEntry.id)
      || playAgents.find((a) => (a.variants || []).some((v) => v.id === pendingEntry.id))
    );
    if (pendingAgent) {
      pendingAgentEntry.current = null;
      switchAgent(pendingAgent, pendingEntry);
      // switchAgent 会清掉设备；指定了某一台时再选回去
      if (pendingEntry.id !== pendingAgent.id || pendingEntry.draft) setPlayDeviceId(pendingEntry.id);
      return;
    }
    if (pendingLoopTrial.current) {
      const trial = pendingLoopTrial.current;
      pendingLoopTrial.current = null;
      followLoopTrial(trial);
      return;
    }
    const savedId = getStoreSelectedAgentId();
    // 侧栏是合并后的一行；以前选中过某台设备（…@mine/设备）时，回到这一行并选中那台
    const savedRow = playAgents.find((a) => a.id === savedId)
      || playAgents.find((a) => (a.variants || []).some((v) => v.id === savedId));
    if (savedRow && selectedAgent?.id !== savedRow.id) {
      if (savedId !== savedRow.id) setPlayDeviceId(savedId);
      setSelectedAgent(savedRow);
      selectedAgentRef.current = savedRow;
      seedEmptySessionWorkingDir(savedRow.id);
      syncSessionToState(savedRow.id);
      recoverSessionHistory(savedRow.id);
    }
  }, [allAgents, playAgents, mainAgentId]);

  // 设备列表刷新后，选中行换成合并后的那一条（带着最新的各台设备）。
  // 内容没变就不动，避免每次轮询都把当前对话的恢复逻辑再跑一遍。
  useEffect(() => {
    const prev = selectedAgentRef.current;
    if (!prev?.id || !playAgents.length) return;
    const row = playAgents.find((a) => a.id === prev.id)
      || playAgents.find((a) => (a.variants || []).some((v) => v.id === prev.id));
    if (!row || row === prev) return;
    const sig = (a) => (a.variants || [a]).map((v) => [
      v.id, v.installed, v.version || '', v.needsCliLogin, v.canInstallCli,
      v.mesh?.device?.online, v.mesh?.why || '',
    ].join(':')).join('|');
    if (prev.id === row.id && sig(prev) === sig(row)) return;
    if (prev.id !== row.id) setPlayDeviceId(prev.id);
    selectedAgentRef.current = row;
    setSelectedAgent(row);
  }, [playAgents]);

  function setMainAgent(agent) {
    if (!agent?.id || agent.custom || agent.type === 'assistant') return;
    if (agent.installed === false) return;
    setMainAgentId(agent.id);
    saveMainAgentId(agent.id);
  }

  /**
   * @param {string} key
   * @param {{ preserveAgentPrompt?: boolean }} [opts]
   *   preserveAgentPrompt：保留输入框正文（轮询/步骤推送时勿用 store 空串覆盖）
   */
  function syncSessionToState(key, opts = {}) {
    const saved = readStoreSnapshot(key);
    if (!opts.preserveAgentPrompt) {
      setAgentPrompt(saved.agentPrompt || '');
    }
    setCurrentUserPrompt(saved.currentUserPrompt || '');
    setCurrentUserImages(Array.isArray(saved.currentUserImages) ? saved.currentUserImages : []);
    setCurrentTask(saved.currentTask || null);
    setTaskSteps(saved.taskSteps || []);
    setTaskResult(saved.taskResult || null);
    setExecuting(!!saved.executing);
    setDelegations(saved.delegations || {});
    setConversationTurns(saved.conversationTurns || []);
    // 作曲栏展示当前会话目录。本机若被自动绑到 mesh 默认目录，改回上次选的本机目录
    const rawDir = normalizeWorkingDir(saved.sessionWorkingDir);
    const localDir = currentLocalWorkingDir(rawDir);
    if (localDir !== rawDir) {
      patchStoreSession(key, {
        sessionWorkingDir: localDir,
        ...(rawDir ? { cliSessionId: null } : {}),
      });
    }
    setAgentWorkingDir(localDir || '');
  }
  syncSessionToStateRef.current = syncSessionToState;

  /** 更新模块级会话；当前标签页被修改时立即同步 React state */
  function patchSession(key, patch) {
    const prevExec = !!getStoreSession(key).executing;
    patchStoreSession(key, patch);
    if ('executing' in patch && !!patch.executing !== prevExec) {
      setRunningRev(r => r + 1);
    }
    if (!isDebugRouteRef.current) return getStoreSession(key);

    const activeKey = agentSessionKey(selectedAgentRef.current);
    if (activeKey === key) {
      // 未显式改 agentPrompt 时保留输入框，避免步骤/轮询把正在输入的内容清掉
      syncSessionToState(key, { preserveAgentPrompt: !('agentPrompt' in patch) });
      return getStoreSession(key);
    }

    // 子 Agent 任务完成时，若当前正在看聚合入口，同步 hub 派发状态
    const patchTaskId = patch.currentTask?.id;
    const routedKey = patchTaskId
      ? resolveTaskRoute(patchTaskId, null, null, agentsRef.current)
      : null;
    if (activeKey === '__hub__' && (key === '__hub__' || routedKey === '__hub__')) {
      syncSessionToState('__hub__', { preserveAgentPrompt: !('agentPrompt' in patch) });
    } else if (patch.executing === false && routedKey === activeKey) {
      syncSessionToState(activeKey, { preserveAgentPrompt: true });
    }
    return getStoreSession(key);
  }

  /** 任务结束：释放 executing、归档对话轮次并同步当前标签页 */
  function finalizeTaskInUi(taskId, key, patch) {
    const resolvedKey = resolveFinalizeKey(taskId, key, agentsRef.current);
    if (!resolvedKey) return;
    const sess = getStoreSession(resolvedKey);

    // 用户已开新会话：仅释放 executing 锁，避免迟到事件把旧输出写回空白页
    if (isFreshAgentSession(sess)) {
      releaseExecutingForTask(taskId, { status: patch.currentTask?.status });
      return;
    }

    const touched = releaseExecutingForTask(taskId, {
      status: patch.currentTask?.status,
    });
    const terminal = patch.currentTask?.status;
    if (resolvedKey && terminal && ['completed', 'failed', 'cancelled'].includes(terminal)) {
      let rawSteps = preferRicherSteps(patch.taskSteps || [], sess.taskSteps || []);
      // 社区 / 跨设备：步骤里仍是对方机器上的路径，收尾时换成能打开的地址或文件名
      if (String(resolvedKey).startsWith('community:') || String(taskId || '').startsWith('mesh:')) {
        const remoteResult = patch.taskResult || sess.taskResult || null;
        const arts = remoteResult?.artifacts;
        rawSteps = presentRemoteAgentSteps(rawSteps, arts);
        if (patch.taskResult) patch.taskResult = presentRemoteAgentResult(patch.taskResult, arts);
      }
      const archiveSteps = closePendingToolSteps(
        rawSteps,
        terminal === 'cancelled' ? t('debug.agent.aborted') : t('debug.agent.noResult'),
      );
      archiveCompletedTurn(resolvedKey, {
        user: patch.currentUserPrompt || sess.currentUserPrompt,
        images: sess.currentUserImages || [],
        steps: archiveSteps,
        delegations: sess.delegations || {},
        result: patch.taskResult || sess.taskResult || null,
        status: terminal === 'cancelled' ? 'failed' : terminal,
        taskId,
        cliSessionId: patch.taskResult?.cliSessionId || sess.cliSessionId || null,
        workingDir: normalizeWorkingDir(sess.sessionWorkingDir || agentWorkingDir.trim()),
        timestamp: patch.currentTask?.completed_at || Date.now(),
        sentAt: patch.currentTask?.created_at || patch.currentTask?.started_at || sess.currentTask?.created_at || null,
      });
    }

    if (resolvedKey) {
      const afterArchive = getStoreSession(resolvedKey);
      const wasRunning = !!afterArchive.executing;
      patchStoreSession(resolvedKey, {
        currentTask: patch.currentTask,
        executing: false,
        // 已归档到 conversationTurns，避免与当前轮重复展示
        currentUserPrompt: '',
        currentUserImages: [],
        taskSteps: [],
        taskResult: null,
        delegations: {},
        conversationTurns: afterArchive.conversationTurns,
        // 中止也保留 sessionId，便于停止后续接
        cliSessionId: patch.taskResult?.cliSessionId || afterArchive.cliSessionId || null,
        sessionWorkingDir: afterArchive.sessionWorkingDir,
      });
      if (wasRunning) setRunningRev(r => r + 1);
      persistCurrentSessionHistory(resolvedKey);
    }

    if (!isDebugRouteRef.current) return;
    const activeKey = agentSessionKey(selectedAgentRef.current);
    const routedKey = resolveTaskRoute(taskId, null, null, agentsRef.current);
    const mirrorKey = resolveMirrorRoute(taskId);
    const activeSess = getStoreSession(activeKey);
    const shouldSync = touched.includes(activeKey)
      || activeKey === resolvedKey
      || activeKey === mirrorKey
      || routedKey === activeKey
      || activeSess.currentTask?.id === taskId
      || (activeSess.executing && (routedKey === activeKey || mirrorKey === activeKey));
    if (shouldSync) syncSessionToState(activeKey);
  }
  finalizeTaskInUiRef.current = finalizeTaskInUi;

  const recoverActiveTasks = useCallback(async (syncKey) => {
    if (!window.electronAPI?.agent?.listActiveTasks) return false;
    try {
      const res = await window.electronAPI.agent.listActiveTasks();
      if (!res.success) return false;
      const tasks = res.tasks || [];
      for (const task of tasks) mergeTaskIntoStore(task);

      // 当前标签：后端仍在跑但 UI 已空闲 → 强制拉回进行中
      const key = syncKey || agentSessionKey(selectedAgentRef.current);
      const activeForKey = tasks.find((t) => {
        const k = inferSessionKeyFromTask(t);
        return k === key && ['running', 'pending'].includes(t.status);
      });
      const sess = getStoreSession(key);
      if (activeForKey && !sess.executing) {
        mergeTaskIntoStore(activeForKey);
        setRunningRev(r => r + 1);
      }
      // 后端已无进行中任务，但 UI 仍锁着 → 用状态收尾（避免假「执行中」）
      if (!activeForKey && sess.executing && sess.currentTask?.id) {
        try {
          const st = await window.electronAPI.agent.getTaskStatus(sess.currentTask.id);
          if (st.success && ['completed', 'failed', 'cancelled'].includes(st.status?.status)) {
            finalizeTaskInUiRef.current?.(sess.currentTask.id, key, {
              currentTask: { ...st.status, status: st.status.status },
              currentUserPrompt: displayPromptOf(st.status.prompt) || sess.currentUserPrompt,
              taskResult: st.status.result || null,
              taskSteps: preferRicherSteps(
                stepsFromTaskStatus(st.status),
                sess.taskSteps || [],
              ),
            });
          }
        } catch { /* ignore */ }
      }

      // 对账只刷新任务态，绝不覆盖输入框
      syncSessionToStateRef.current?.(key, { preserveAgentPrompt: true });
      return tasks.some(t => ['running', 'pending'].includes(t.status));
    } catch (err) {
      console.warn('[Debug] recoverActiveTasks failed:', err);
      return false;
    }
  }, []);

  /** 镜像标签卡在 executing 时，从 DB 拉取子任务终态并收尾 */
  async function recoverStuckMirrorTask(agentKey) {
    if (!agentKey || agentKey === '__hub__' || !window.electronAPI?.agent) return;
    const sess = getStoreSession(agentKey);
    if (!sess.executing || !sess.currentTask?.id || !sess.currentTask?.parentTaskId) return;
    if (!sessionTaskInstanceMatches(sess, sess.currentTask.id)) return;
    try {
      const res = await window.electronAPI.agent.getTaskStatus(sess.currentTask.id);
      if (!res.success) return;
      const status = res.status;
      if (!['completed', 'failed', 'cancelled'].includes(status.status)) return;
      finishDelegatedChildRef.current?.(
        {
          taskId: sess.currentTask.id,
          agentId: status.agent_id,
          sessionInstanceId: status.context?.sessionInstanceId,
          result: status.result,
        },
        status,
        status.status,
      );
      syncSessionToState(agentKey);
    } catch {
      // ignore
    }
  }

  // 切换侧边栏回到调试页时，从 store / 后端恢复进行中的任务
  useEffect(() => {
    if (location.pathname !== '/debug') return;
    const key = agentSessionKey(selectedAgent);
    // 空会话才用上次目录当种子；已有会话尊重其自身绑定
    seedEmptySessionWorkingDir(key);
    syncSessionToState(key);
    recoverActiveTasks(key);
    syncDelegatedMirrorToAgentTab(key, agentsRef.current);
    syncSessionToState(key);
    recoverStuckMirrorTask(key);
    recoverSessionHistory(key);
  }, [location.pathname, selectedAgent, recoverActiveTasks, recoverSessionHistory]);

  // 定期与后端对账：避免 UI 已显示「执行」而进程仍在跑
  useEffect(() => {
    if (location.pathname !== '/debug' || mode !== 'agent') return undefined;
    let alive = true;
    const tick = async () => {
      if (!alive || !isDebugRouteRef.current) return;
      const key = agentSessionKey(selectedAgentRef.current);
      await recoverActiveTasks(key);
    };
    tick();
    const id = setInterval(tick, 2000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [location.pathname, mode, selectedAgent, recoverActiveTasks]);

  useEffect(() => {
    saveDebugMode(mode);
  }, [mode]);

  const agentNameMap = useMemo(
    () => Object.fromEntries((agents || []).map(a => [a.id, a.name])),
    [agents],
  );

  // 侧栏呼吸绿点：扫描各 Agent / 聚合入口会话是否在执行
  const runningAgentKeys = useMemo(() => {
    const keys = new Set();
    if (getStoreSession('__hub__').executing) keys.add('__hub__');
    for (const a of agents || []) {
      if (a?.id && getStoreSession(a.id).executing) keys.add(a.id);
    }
    // 并成一行之后，侧栏看的是合并后的 id（只有远程的那行不在本机列表里）
    for (const a of playAgents || []) {
      if (a?.id && getStoreSession(a.id).executing) keys.add(a.id);
    }
    return keys;
    // executing / runningRev：覆盖当前页与后台标签的启停
  }, [agents, playAgents, executing, runningRev]);

  // 切换 Agent 标签时保存/恢复会话状态
  function switchAgent(agent, { newSession = false, resumeSession = false, draft } = {}) {
    const prevKey = agentSessionKey(selectedAgent);
    persistCurrentSessionHistory(prevKey);
    patchStoreSession(prevKey, {
      agentPrompt,
      currentUserPrompt,
      currentTask,
      taskSteps,
      taskResult,
      executing,
      delegations,
      conversationTurns,
      sessionWorkingDir: normalizeWorkingDir(agentWorkingDir) || getStoreSession(prevKey).sessionWorkingDir,
    });

    const key = agentSessionKey(agent);
    const snapshot = getStoreSession(key);
    if (newSession && !snapshot.executing) {
      persistCurrentSessionHistory(key);
      const keepDir = snapshot.sessionWorkingDir;
      clearSessionTaskState(key);
      if (keepDir) patchStoreSession(key, { sessionWorkingDir: keepDir });
    }
    if (typeof draft === 'string' && draft.trim()) patchStoreSession(key, { agentPrompt: draft });
    if (resumeSession && !snapshot.executing) patchStoreSession(key, { skipHistoryRecover: 0 });
    // 换了智能体才重置设备；同一行里换设备不走这里
    if ((agent?.id ?? null) !== (selectedAgent?.id ?? null)) {
      setPlayDeviceId('');
      setMeshWorkspace('');
    }
    setStoreSelectedAgentId(agent?.id ?? null);
    selectedAgentRef.current = agent;
    setSelectedAgent(agent);
    seedEmptySessionWorkingDir(key);
    syncSessionToState(key);
    setDirError('');
    syncDelegatedMirrorToAgentTab(key, agentsRef.current);
    syncSessionToState(key);
    recoverStuckMirrorTask(key);
    recoverSessionHistory(key);
  }

  /** Loop 试跑：切到执行入口，隔离旧对话，落到 Loop 工作目录，再把这次执行铺到当前标签 */
  async function followLoopTrial(trial) {
    if (!trial?.id) return;
    const agentId = String(trial.agentId || '');
    const route = agentId.startsWith('agent-router-');
    const hit = route ? null : playAgents.find(a => a.id === agentId || a.variants?.some(v => v.id === agentId));
    if (route) {
      setHubRouteId(agentId);
      switchAgent(null);
    } else if (!hit) {
      pendingLoopTrial.current = trial;
      if (agentId) setStoreSelectedAgentId(agentId);
      return;
    } else {
      // 试跑单独开一场，避免游乐场旧对话盖住这次过程
      switchAgent(hit, { newSession: true });
      if (hit.id !== agentId) setPlayDeviceId(agentId);
    }
    const key = agentSessionKey(hit);
    persistCurrentSessionHistory(key);
    clearSessionTaskState(key);
    let workingDir = String(trial.workingDir || '').trim();
    let taskId = String(trial.taskId || '');
    // 刚启动时任务号可能还没写上，短轮询等到出现；同时补上 Loop 工作目录
    for (let i = 0; i < 25 && !taskId; i++) {
      try {
        if (trial.build) {
          const build = await loopApi('buildGet', { id: trial.id });
          if (!taskId) taskId = String(build?.trials?.at(-1)?.taskId || '');
          if (!workingDir) workingDir = String(build?.plan?.working_dir || '').trim();
        } else {
          const row = await loopApi('get', { id: trial.id });
          if (!taskId) taskId = String(row?.lastRun?.task_id || '');
          if (!workingDir) workingDir = String(row?.working_dir || '').trim();
        }
      } catch { /* 下一轮再取 */ }
      if (taskId) break;
      await new Promise(r => setTimeout(r, 300));
    }
    if (workingDir) {
      patchStoreSession(key, { sessionWorkingDir: workingDir, cliSessionId: null });
      setAgentWorkingDir(workingDir);
    }
    syncSessionToState(key);
    if (!taskId || !window.electronAPI?.agent?.getTaskStatus) return;
    routeTask(taskId, key);
    try {
      const full = await window.electronAPI.agent.getTaskStatus(taskId);
      if (!full?.success || !full.status) return;
      const status = full.status;
      const running = ['running', 'pending', 'starting'].includes(status.status);
      const taskDir = String(status.context?.workingDir || workingDir || '').trim();
      patchStoreSession(key, {
        currentUserPrompt: displayPromptOf(status.prompt) || status.prompt || '',
        currentTask: { id: taskId, status: status.status, created_at: status.created_at || Date.now() },
        taskSteps: stepsFromTaskStatus(status),
        taskResult: status.result || null,
        executing: running,
        skipHistoryRecover: 1,
        conversationTurns: [],
        ...(taskDir ? { sessionWorkingDir: taskDir, cliSessionId: null } : {}),
      });
      if (taskDir) setAgentWorkingDir(taskDir);
      syncSessionToState(key);
      if (running) pollTaskUntilTerminal(taskId, key, { inbound: true });
    } catch (err) {
      console.warn('[Debug] followLoopTrial failed:', err);
    }
  }

  /** 侧栏选中一条 Loop：切到它的执行入口，先不启动 */
  function selectPlayLoop(loop) {
    if (!loop?.id) return;
    setMode('agent');
    setLoopTrialError('');
    setLoopTrial({ id: loop.id, name: loop.name, agentId: loop.target, build: false });
    const agentId = String(loop.target || '');
    const route = agentId.startsWith('agent-router-');
    const hit = route ? null : playAgents.find(a => a.id === agentId || a.variants?.some(v => v.id === agentId));
    if (route) {
      setHubRouteId(agentId);
      switchAgent(null);
    } else if (hit) {
      switchAgent(hit);
      if (hit.id !== agentId) setPlayDeviceId(agentId);
    }
  }

  /** 在游乐场启动当前选中 Loop 的试跑，并跟上这次执行 */
  async function startLoopTrial() {
    if (!loopTrial?.id || loopTrial.build || loopTrialBusy) return;
    const row = playLoops.find(loop => loop.id === loopTrial.id);
    if (row?.trigger?.kind === 'loopApproved') return;
    setLoopTrialBusy(true);
    setLoopTrialError('');
    try {
      const run = await loopApi('run', { id: loopTrial.id });
      const trial = { ...loopTrial, runId: run.id, taskId: run.task_id || '' };
      setLoopTrial(trial);
      await followLoopTrial(trial);
      loadPlayLoops();
    } catch (err) {
      setLoopTrialError(err.message || String(err));
    } finally {
      setLoopTrialBusy(false);
    }
  }

  /** 将事件里的 agentId 规范化为当前标签页 session key */
  function eventSessionKey(agentId, sessionKey) {
    return resolveSessionKey(sessionKey, agentsRef.current)
      || resolveSessionKey(agentId, agentsRef.current)
      || sessionKey
      || agentId
      || null;
  }

  /** 从任务状态/完成事件补全步骤（DB 无步骤时用 summary/stdout 兜底） */
  function resolveTaskSteps(status, data, key) {
    const stored = getStoreSession(key).taskSteps || [];
    const dbSteps = status ? stepsFromTaskStatus(status) : [];
    const merged = resolveArchiveSteps(dbSteps, stored);
    if (merged.length) return merged;
    const out = status?.result?.summary
      || status?.result?.output
      || data?.result?.summary
      || data?.result?.output;
    if (out && String(out).trim()) {
      return [{
        taskId: status?.id || data?.taskId,
        stepType: 'output',
        content: String(out).trim(),
        timestamp: status?.completed_at || Date.now(),
        agentId: status?.agent_id || data?.agentId,
      }];
    }
    return [];
  }

  // 监听 Agent 事件：路由到对应标签页（主 Agent / 被派发子 Agent）
  useEffect(() => {
    if (!window.electronAPI?.agent) return;

    const finishDelegatedChild = (data, status, terminalStatus) => {
      const parentId = status?.context?.parentTaskId || data.parentTaskId;
      if (!parentId) return false;

      const parentKey = resolveTaskRoute(parentId, null, null, agentsRef.current) || '__hub__';
      const childId = data.taskId;
      const instanceId = status?.context?.sessionInstanceId
        || data.sessionInstanceId
        || resolveTaskInstance(childId);

      // 过期 session：若镜像标签仍匹配，继续收尾镜像页
      if (instanceId && !eventMatchesSession(parentKey, instanceId)) {
        const agentId = status?.agent_id || data.agentId;
        const agentKey = resolveSessionKey(agentId, agentsRef.current) || eventSessionKey(agentId, data.sessionKey);
        if (agentKey && eventMatchesAgentMirror(agentKey, instanceId)) {
          routeTaskMirror(childId, agentKey);
          let resolvedSteps = resolveTaskSteps(status, data, agentKey);
          if (!resolvedSteps.length) {
            resolvedSteps = getStoreSession(agentKey).taskSteps || [];
          }
          if (!resolvedSteps.length) {
            const summary = status?.result?.summary || data?.result?.summary;
            if (summary) {
              resolvedSteps = [{ stepType: 'output', content: String(summary), timestamp: Date.now(), agentId }];
            }
          }
          finalizeTaskInUiRef.current?.(childId, agentKey, {
            currentTask: status
              ? { ...status, status: terminalStatus }
              : { id: childId, status: terminalStatus, error: data.error },
            currentUserPrompt: displayPromptOf(status?.prompt) || data.prompt || getStoreSession(agentKey).currentUserPrompt,
            taskResult: status?.result || data.result || null,
            taskSteps: resolvedSteps,
          });
          return true;
        }
        releaseExecutingForTask(childId, { status: terminalStatus });
        return true;
      }
      const agentId = status?.agent_id || data.agentId;
      const agentKey = resolveSessionKey(agentId, agentsRef.current) || eventSessionKey(agentId, data.sessionKey);
      const mirrorKey = resolveMirrorRoute(childId) || agentKey;

      const prevDel = getStoreSession(parentKey).delegations?.[childId] || {};
      const mirrorStored = prevDel.steps?.length
        ? prevDel.steps
        : (getStoreSession(mirrorKey).taskSteps || []);
      const dbSteps = status ? stepsFromTaskStatus(status) : [];
      let resolvedSteps = preferRicherSteps(dbSteps, mirrorStored);
      if (!resolvedSteps.length) {
        resolvedSteps = prevDel.steps || getStoreSession(mirrorKey).taskSteps || [];
      }
      if (!resolvedSteps.length) {
        const summary = status?.result?.summary || data?.result?.summary;
        if (summary) {
          resolvedSteps = [{
            stepType: 'output',
            content: String(summary),
            timestamp: status?.completed_at || Date.now(),
            agentId,
          }];
        }
      }
      const nextDel = {
        ...prevDel,
        agentId,
        status: terminalStatus,
        result: status?.result || data.result || null,
        steps: resolvedSteps,
      };
      patchSession(parentKey, {
        delegations: {
          ...(getStoreSession(parentKey).delegations || {}),
          [childId]: nextDel,
        },
      });

      // 子 Agent 标签同步收尾归档
      if (agentKey && agentKey !== parentKey) {
        routeTaskMirror(childId, agentKey);
        finalizeTaskInUiRef.current?.(childId, agentKey, {
          currentTask: status
            ? { ...status, status: terminalStatus }
            : { id: childId, status: terminalStatus, error: data.error },
          currentUserPrompt: nextDel.prompt || status?.prompt || data.prompt || '',
          taskResult: status?.result || data.result || null,
          taskSteps: resolvedSteps.length ? resolvedSteps : (nextDel.steps || getStoreSession(agentKey).taskSteps),
        });
      } else {
        releaseExecutingForTask(childId, { status: terminalStatus });
      }
      return true;
    };
    finishDelegatedChildRef.current = finishDelegatedChild;

    const finishTask = async (data) => {
      if (!data?.taskId) return;
      if (isUnroutedInboundEvent(data)) return;

      // 收到 completed/failed 事件时，DB 可能仍为 running（写入延迟），需强制终态
      const eventTerminal = data.error ? 'failed' : 'completed';

      // 优先用已注册路由，确保子 Agent 标签页能正确收尾
      let key = resolveTaskRoute(data.taskId, null, null, agentsRef.current)
        || resolveTaskRoute(
          data.taskId,
          data.agentId,
          data.sessionKey,
          agentsRef.current,
        );

      try {
        const statusResult = await window.electronAPI.agent.getTaskStatus(data.taskId);
        if (statusResult.success) {
          const status = statusResult.status;
          key = key || inferSessionKeyFromTask(status);
          key = resolveSessionKey(key, agentsRef.current) || key;
          if (!key) key = data.sessionKey || data.agentId || resolveTaskRoute(data.taskId) || null;
          if (!key) return;

          const steps = resolveTaskSteps(status, data, key);
          const terminalStatus = ['completed', 'failed', 'cancelled'].includes(status.status)
            ? status.status
            : eventTerminal;

          const parentId = status.context?.parentTaskId || data.parentTaskId;
          if (parentId && finishDelegatedChild(data, status, terminalStatus)) {
            return;
          }

          const taskInstanceId = status.context?.sessionInstanceId
            || data.sessionInstanceId
            || resolveTaskInstance(data.taskId);
          if (taskInstanceId && key && !eventMatchesSession(key, taskInstanceId)) {
            releaseExecutingForTask(data.taskId, { status: terminalStatus });
            return;
          }

          finalizeTaskInUiRef.current?.(data.taskId, key, {
            currentTask: { ...status, status: terminalStatus },
            currentUserPrompt: displayPromptOf(status.prompt) || getStoreSession(key).currentUserPrompt,
            taskResult: status.result || data.result || null,
            taskSteps: preferRicherSteps(steps, getStoreSession(key).taskSteps || []),
          });
          const timeoutHint = [status.error, status.result?.error, status.result?.stderr, data.error]
            .filter(Boolean).join(' ');
          maybeAutoContinueRef.current?.(key, timeoutHint, terminalStatus);
          return;
        }
      } catch (err) {
        console.warn('[Debug] finishTask getTaskStatus failed:', err);
      }

      // DB 不可用或查询失败时仍释放 UI 锁，避免一直「正在执行…」
      key = key || eventSessionKey(data.agentId, data.sessionKey) || data.agentId || data.sessionKey;
      if (!key) return;
      const steps = resolveTaskSteps(null, data, key);
      const terminalStatus = data.error ? 'failed' : 'completed';

      const parentId = data.parentTaskId;
      if (parentId && finishDelegatedChild(data, null, terminalStatus)) {
        return;
      }

      finalizeTaskInUiRef.current?.(data.taskId, key, {
        currentUserPrompt: getStoreSession(key).currentUserPrompt || data.prompt,
        currentTask: { id: data.taskId, status: terminalStatus, error: data.error },
        taskResult: data.result || null,
        taskSteps: steps.length ? steps : getStoreSession(key).taskSteps,
      });
      const timeoutHint = [data.error, data.result?.error, data.result?.stderr].filter(Boolean).join(' ');
      maybeAutoContinueRef.current?.(key, timeoutHint, terminalStatus);
    };

    const handleDispatched = ({ parentTaskId, childTaskId, agentId, prompt, parentSessionKey, parentSessionInstanceId }) => {
      if (!childTaskId || !agentId) return;
      if (isUnroutedInboundEvent({ taskId: parentTaskId, sessionKey: parentSessionKey })) return;

      // 编排派发：子任务归属父窗口 session（当前标签页）
      if (parentTaskId) {
        const parentKey = resolveTaskRoute(parentTaskId, null, null, agentsRef.current)
          || parentSessionKey
          || '__hub__';
        const instanceId = parentSessionInstanceId
          || getStoreSession(parentKey).sessionInstanceId;
        if (instanceId && !eventMatchesSession(parentKey, instanceId)) return;

        routeTask(childTaskId, parentKey, instanceId);
        routeTask(parentTaskId, parentKey, instanceId);

        const parent = getStoreSession(parentKey);
        patchSession(parentKey, {
          delegations: {
            ...(parent.delegations || {}),
            [childTaskId]: {
              agentId,
              prompt,
              steps: [],
              status: 'running',
              result: null,
              sessionInstanceId: instanceId,
            },
          },
        });

        // 镜像到子 Agent 标签，切换过去也能看到执行过程
        const agentKey = resolveSessionKey(agentId, agentsRef.current)
          || eventSessionKey(agentId, agentId);
        if (agentKey && agentKey !== parentKey) {
          routeTaskMirror(childTaskId, agentKey);
          patchSession(agentKey, {
            currentUserPrompt: prompt,
            currentTask: { id: childTaskId, status: 'running', parentTaskId, created_at: Date.now() },
            taskSteps: [],
            taskResult: null,
            executing: true,
            mirroredSessionInstanceId: instanceId,
            // 认领子标签会话：即便刚点了「新会话」，派发也要落到该会话
            skipHistoryRecover: 0,
          });
          scheduleAutoFinalizeRef.current?.(childTaskId, agentKey);
        }
        return;
      }

      // 无父任务：直调子 Agent 标签
      const ownerKey = eventSessionKey(agentId, agentId);
      routeTask(childTaskId, ownerKey);
      patchSession(ownerKey, {
        currentUserPrompt: prompt,
        currentTask: { id: childTaskId, status: 'running', created_at: Date.now() },
        taskSteps: [],
        taskResult: null,
        executing: true,
      });
    };

    const handleStep = (stepData) => {
      const { taskId, parentTaskId, agentId, sessionKey, sessionInstanceId, stepType } = stepData;
      if (isUnroutedInboundEvent(stepData)) return;

      if (stepType === 'delegation') {
        const hubKey = resolveTaskRoute(taskId, null, null, agentsRef.current) || '__hub__';
        const instanceId = sessionInstanceId || resolveTaskInstance(taskId);
        if (instanceId && !eventMatchesSession(hubKey, instanceId)) return;
        if (hubKey) {
          const hub = getStoreSession(hubKey);
          patchSession(hubKey, {
            taskSteps: [...(hub.taskSteps || []), stepData],
          });
          if (stepData.phase === 'complete' && stepData.childTaskId) {
            const dels = { ...(hub.delegations || {}) };
            if (dels[stepData.childTaskId]) {
              dels[stepData.childTaskId] = {
                ...dels[stepData.childTaskId],
                status: stepData.status || 'completed',
              };
            }
            patchSession(hubKey, { delegations: dels });
          }
        }
        return;
      }

      // 派发子任务步骤：父窗口 delegations + 子 Agent 标签镜像
      const mirrorKey = resolveMirrorRoute(taskId);
      const isDelegatedChild = !!parentTaskId || !!mirrorKey;
      if (isDelegatedChild) {
        const parentKey = parentTaskId
          ? (resolveTaskRoute(parentTaskId, null, null, agentsRef.current) || '__hub__')
          : (resolveTaskRoute(taskId, null, null, agentsRef.current) || '__hub__');
        const instanceId = sessionInstanceId
          || resolveTaskInstance(taskId)
          || resolveTaskInstance(parentTaskId);
        if (instanceId && !eventMatchesSession(parentKey, instanceId)) return;
        const parent = getStoreSession(parentKey);
        const dels = { ...(parent.delegations || {}) };
        const del = dels[taskId] || { agentId, prompt: '', steps: [], status: 'running' };
        del.steps = coalesceAgentSteps(del.steps || [], stepData);
        dels[taskId] = del;
        patchSession(parentKey, { delegations: dels });

        const agentKey = mirrorKey
          || resolveSessionKey(agentId, agentsRef.current)
          || eventSessionKey(agentId, sessionKey);
        if (agentKey && agentKey !== parentKey) {
          if (instanceId && !eventMatchesAgentMirror(agentKey, instanceId)) return;
          const agentSess = getStoreSession(agentKey);
          patchSession(agentKey, {
            currentUserPrompt: del.prompt || agentSess.currentUserPrompt,
            currentTask: {
              id: taskId,
              status: 'running',
              parentTaskId: parentTaskId || agentSess.currentTask?.parentTaskId,
              created_at: agentSess.currentTask?.created_at || Date.now(),
            },
            taskSteps: coalesceAgentSteps(agentSess.taskSteps || [], stepData),
            executing: true,
          });
          if (stepData.content?.trim() || stepData.is_snapshot) {
            scheduleAutoFinalizeRef.current?.(taskId, agentKey);
          }
        }
        return;
      }

      const ownerKey = resolveTaskRoute(
        taskId,
        agentId,
        sessionKey,
        agentsRef.current,
      ) || eventSessionKey(agentId, sessionKey);
      if (ownerKey) {
        const instanceId = sessionInstanceId || resolveTaskInstance(taskId);
        if (instanceId && !eventMatchesSession(ownerKey, instanceId)) return;
        const sess = getStoreSession(ownerKey);
        const sameTask = !sess.currentTask || sess.currentTask.id === taskId;
        if (sameTask) {
          const prev = sess.taskSteps || [];
          // 收到步骤时拉回 executing，避免锁被误释放后无法停止/继续
          if (instanceId) routeTask(taskId, ownerKey, instanceId);
          patchSession(ownerKey, {
            currentTask: sess.currentTask?.id === taskId
              ? { ...sess.currentTask, status: 'running' }
              : { id: taskId, status: 'running', parentTaskId: parentTaskId || sess.currentTask?.parentTaskId },
            taskSteps: coalesceAgentSteps(prev, stepData),
            executing: true,
            // 刷新后本地没有实例号，接上这条还在跑的任务，不另开一轮
            ...(instanceId && !sess.sessionInstanceId ? { sessionInstanceId: instanceId } : {}),
          });
          // 同步 JSON 批量步骤到达后延迟收尾
          if (stepData.content?.trim() || stepData.is_snapshot) {
            scheduleAutoFinalizeRef.current?.(taskId, ownerKey);
          }
        }
      }
    };

    const handleCancelled = (data) => {
      if (isUnroutedInboundEvent(data)) return;
      const key = resolveTaskRoute(
        data.taskId,
        data.agentId,
        data.sessionKey,
        agentsRef.current,
      ) || eventSessionKey(data.agentId, data.sessionKey);
      if (key) {
        const sess = getStoreSession(key);
        const cliSid = data.result?.cliSessionId || sess.cliSessionId || null;
        finalizeTaskInUiRef.current?.(data.taskId, key, {
          currentTask: { id: data.taskId, status: 'cancelled' },
          currentUserPrompt: sess.currentUserPrompt,
          taskSteps: closePendingToolSteps(sess.taskSteps || [], t('debug.agent.aborted')),
          taskResult: {
            ...(sess.taskResult || {}),
            ...(data.result || {}),
            cliSessionId: cliSid,
            cancelled: true,
          },
        });
      }
    };

    /** 流式阶段尽早记住 sessionId，停止后即可 --resume */
    const handleCliSession = (data) => {
      if (!data?.taskId || !data?.cliSessionId) return;
      if (isUnroutedInboundEvent(data)) return;
      const key = resolveTaskRoute(
        data.taskId,
        data.agentId,
        data.sessionKey,
        agentsRef.current,
      ) || eventSessionKey(data.agentId, data.sessionKey);
      if (!key) return;
      const sess = getStoreSession(key);
      if (sess.currentTask?.id && sess.currentTask.id !== data.taskId) return;
      patchSession(key, { cliSessionId: data.cliSessionId });
    };

    const removeStep = window.electronAPI.agent.onStep(handleStep);
    const removeDispatched = window.electronAPI.agent.onDispatched
      ? window.electronAPI.agent.onDispatched(handleDispatched)
      : () => {};
    const removeCompleted = window.electronAPI.agent.onCompleted(finishTask);
    const removeFailed = window.electronAPI.agent.onFailed(finishTask);
    const removeCancelled = window.electronAPI.agent.onCancelled
      ? window.electronAPI.agent.onCancelled(handleCancelled)
      : () => {};
    const removeCliSession = window.electronAPI.agent.onCliSession
      ? window.electronAPI.agent.onCliSession(handleCliSession)
      : () => {};

    return () => {
      removeStep?.();
      removeDispatched?.();
      removeCompleted?.();
      removeFailed?.();
      removeCancelled?.();
      removeCliSession?.();
    };
  }, []);

  // Load available agents（有缓存则先展示，后台刷新）
  async function loadAgents({ force = false } = {}) {
    if (!window.electronAPI?.agent) {
      console.warn('Agent API not available');
      return;
    }

    const cached = getCachedAgentsList();
    // 旧缓存无 installed 字段时丢弃，避免未安装项误显示为彩色
    const cacheOk = cached?.length && !cached.some(
      (a) => a.type === 'cli' && typeof a.installed !== 'boolean',
    );
    if (cacheOk && !force) {
      setAgents(cached);
      setLoadingAgents(false);
    } else {
      setLoadingAgents(true);
    }

    const generation = ++agentLoadGeneration.current;
    let timeout;
    try {
      const result = await Promise.race([
        window.electronAPI.agent.list({ force }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(t('reliability.agentTimeout'))), 15000); }),
      ]);
      if (generation !== agentLoadGeneration.current) return;
      if (!result.success) throw new Error(result.error || t('reliability.partialFailure'));
      setAgentsError('');
      if (result.success) {
        const list = result.agents || [];
        setCachedAgentsList(list);
        setAgents(list);
        // 若当前选中 Cursor 且已装好 CLI，同步刷新 selectedAgent
        setSelectedAgent((prev) => {
          if (!prev?.id) return prev;
          // 合并后的一行带着各台设备，别被本机列表盖掉
          if (prev.variants?.length) return prev;
          const next = list.find((a) => a.id === prev.id);
          return next || prev;
        });
      }
    } catch (error) {
      if (generation === agentLoadGeneration.current) setAgentsError(error.message);
      console.error('Failed to load agents:', error);
    } finally {
      clearTimeout(timeout);
      if (generation === agentLoadGeneration.current) setLoadingAgents(false);
    }
  }

  /** 游乐场一键安装 Cursor Agent CLI（官方脚本） */
  async function installCursorCli({ confirm = true } = {}) {
    if (!window.electronAPI?.agent?.installCursorCli) {
      alert(t('debug.agent.cursorNeedCli'));
      return false;
    }
    if (installingCursorCli) return false;
    if (confirm && !window.confirm(t('debug.agent.cursorInstallConfirm'))) return false;
    setInstallingCursorCli(true);
    setCursorInstallError('');
    try {
      const res = await window.electronAPI.agent.installCursorCli();
      if (!res?.success) {
        const msg = t('debug.agent.cursorInstallFail', { error: res?.error || 'unknown' });
        setCursorInstallError(msg);
        alert(msg);
        return false;
      }
      await loadAgents({ force: true });
      alert(res.already ? t('debug.agent.cursorInstallAlready') : t('debug.agent.cursorInstallOk'));
      return true;
    } catch (err) {
      const msg = t('debug.agent.cursorInstallFail', { error: err?.message || String(err) });
      setCursorInstallError(msg);
      alert(msg);
      return false;
    } finally {
      setInstallingCursorCli(false);
    }
  }

  /** 浏览器登录 Agent CLI（与 Cursor IDE 登录无关） */
  async function loginCursorCli({ confirm = true } = {}) {
    if (!window.electronAPI?.agent?.loginCursorCli) {
      alert(t('debug.agent.cursorLoginManual'));
      return false;
    }
    if (loggingInCursorCli) return false;
    if (confirm && !window.confirm(t('debug.agent.cursorLoginConfirm'))) return false;
    setLoggingInCursorCli(true);
    setCursorInstallError('');
    try {
      const res = await window.electronAPI.agent.loginCursorCli();
      if (!res?.success) {
        const msg = t('debug.agent.cursorLoginFail', { error: res?.error || 'unknown' });
        setCursorInstallError(msg);
        alert(msg);
        return false;
      }
      await loadAgents({ force: true });
      alert(res.already ? t('debug.agent.cursorLoginAlready') : t('debug.agent.cursorLoginOk'));
      return true;
    } catch (err) {
      const msg = t('debug.agent.cursorLoginFail', { error: err?.message || String(err) });
      setCursorInstallError(msg);
      alert(msg);
      return false;
    } finally {
      setLoggingInCursorCli(false);
    }
  }

  /** 从资产加载已纳管的提示词，供 LLM 模式选用为 System */
  async function loadPromptList() {
    if (!window.electronAPI?.resource?.listResources) return;
    try {
      const res = await window.electronAPI.resource.listResources({ type: 'prompt' });
      if (res.success) {
        setPromptList(res.resources || []);
        // 列表刷新后若原选项已删除，清空选中态（保留已填入正文）
        setPanels(prev => {
          const main = prev.main;
          const key = panelLaneKey(main.imageMode);
          const lane = main[key] || defaultLane();
          const id = lane.selectedPromptId;
          if (!id) return prev;
          if ((res.resources || []).some(p => p.id === id)) return prev;
          return {
            ...prev,
            main: { ...main, [key]: { ...lane, selectedPromptId: '' } },
          };
        });
      }
    } catch (error) {
      console.warn('[PlayGround] loadPromptList failed:', error);
    }
  }

  /** 选择提示词模版 → 用模版全文覆盖输入框（取消选择则清空） */
  function applyPromptSelection(promptId) {
    if (!promptId) {
      // 顺带清掉历史残留的 systemPrompt（模版已改为写入 input，不再写系统提示）
      setPanel({ selectedPromptId: '', input: '', systemPrompt: '', showSystem: false });
      return;
    }
    const prompt = promptList.find(p => p.id === promptId);
    if (!prompt) return;
    setPanel({
      selectedPromptId: promptId,
      input: prompt.content || '',
      systemPrompt: '',
      showSystem: false,
    });
  }

  /** 当前轮仍有未闭合工具 / 任务未终态 → 视为进行中（可停止） */
  const taskCanStop = !!(
    executing
    || ['running', 'pending'].includes(currentTask?.status)
    || (currentUserPrompt && hasOpenToolCalls(taskSteps))
  );

  /** 停止后可一键续接（同工作目录 + 有 session / 中止轮） */
  const canResumeContinue = !mention.selected && !taskCanStop && !!activeAgent && !!agentWorkingDir.trim()
    && canResumeInterruptedSession(agentSessionKey(selectedAgent), normalizeWorkingDir(agentWorkingDir.trim()));

  /** 停止后点「继续」：带 --resume / 进度摘要续跑 */
  function continueInterruptedAgent() {
    if (taskCanStop || !activeAgent) return;
    const text = agentPrompt.trim() || t('debug.agent.resumePrompt');
    executeAgent(text);
  }

  /** UI 展示用任务状态：与停止按钮同源，避免假「已完成」 */
  function displayTaskStatus() {
    if (taskCanStop) return 'running';
    const s = currentTask?.status;
    if (s === 'running' || s === 'pending') return 'completed';
    return s;
  }

  /** 轮询任务状态直到终态（IPC 事件兜底） */
  async function pollTaskUntilTerminal(taskId, execKey, { inbound = false } = {}) {
    // 其他设备派来的可能跑很久：看着的时候一直跟（切走后路由清掉就停）
    const maxAttempts = inbound ? 48 * 3600 * 2 : 1200; // ~10min
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (inbound && !hasTaskRoute(taskId)) return;
      const sess = getStoreSession(execKey);
      if (isFreshAgentSession(sess)) return;
      if (!sessionTaskInstanceMatches(sess, taskId)) return;
      if (!sess.executing && sess.currentTask?.id === taskId
        && ['completed', 'failed', 'cancelled'].includes(sess.currentTask?.status)) {
        return;
      }

      // 不在此处提前收尾：1s 时往往只有推理、尚无正文，会导致归档后最终输出消失
      try {
        const res = await window.electronAPI.agent.getTaskStatus(taskId);
        if (!res.success) continue;
        const status = res.status;
        if (!['completed', 'failed', 'cancelled'].includes(status.status)) continue;

        if (status.context?.parentTaskId || sess.currentTask?.parentTaskId) {
          finishDelegatedChildRef.current?.(
            { taskId, agentId: status.agent_id, sessionInstanceId: status.context?.sessionInstanceId, result: status.result },
            status,
            status.status,
          );
          return;
        }

        const steps = resolveTaskSteps(status, { taskId, result: status.result }, execKey);
        finalizeTaskInUiRef.current?.(taskId, execKey, {
          currentTask: { ...status, status: status.status },
          currentUserPrompt: displayPromptOf(status.prompt) || sess.currentUserPrompt,
          taskResult: status.result || null,
          taskSteps: steps.length ? steps : sess.taskSteps,
        });
        const timeoutHint = [status.error, status.result?.error, status.result?.stderr].filter(Boolean).join(' ');
        maybeAutoContinueRef.current?.(execKey, timeoutHint, status.status);
        return;
      } catch {
        // 继续轮询
      }
    }
  }

  // Execute agent task（promptOverride 供「继续」一键续接，避免等 setState）
  async function executeAgent(promptOverride, opts) {
    const autoContinue = !!(opts && opts.autoContinue);
    const text = String(promptOverride != null ? promptOverride : agentPrompt).trim();
    const attachList = promptOverride != null ? [] : pendingImages;
    const imageItems = attachList.filter(p => p.kind !== 'file');
    const fileItems = attachList.filter(p => p.kind === 'file');
    const attachPayload = imageItems.map(p => ({ dataUrl: p.dataUrl, name: p.name }));
    const filePayload = fileItems.map(p => ({ dataUrl: p.dataUrl, name: p.name }));
    // 没写字时给默认提示，否则 CLI 无任务描述
    const attachFallback = filePayload.length
      ? t('debug.agent.attachOnlyPrompt')
      : (attachPayload.length ? t('debug.agent.imageOnlyPrompt') : '');
    const assignment = promptOverride == null ? mention.selected : mention.parse(text);
    if (assignment?.invalid) return;
    const prompt = (assignment ? assignment.body.trim() : text) || attachFallback;
    const useRoute = isHubMode && !assignment;
    if ((!activeAgent && !assignment) || !prompt || !window.electronAPI?.agent) {
      return;
    }
    // 超时续跑时 React 状态可能还没刷新，以 store 里的 executing 为准
    if (!autoContinue && (executing || taskCanStop)) return;
    if (useRoute && activeAgent.custom) {
      return;
    }
    // 未安装的 CLI 不可执行；Cursor 引导一键安装官方 Agent CLI
    // 用对话框里选中的那一台，不看侧栏那一行（一行里可能本机没装、别的设备有）
    const runAgent = assignment?.agent || execAgent || activeAgent;
    const runCommunity = isCommunityPlaygroundAgent(runAgent);
    if (runAgent.type === 'cli' && runAgent.installed === false) {
      if (runAgent.id === 'cursor' && runAgent.canInstallCli) {
        await installCursorCli({ confirm: true });
      } else {
        alert(t('debug.agent.notInstalled', { name: runAgent.name }));
      }
      return;
    }
    // 其他设备上的：派之前先说清能不能跑
    if (runAgent.mesh?.device && !runAgent.mesh.device.online) {
      // 同一个智能体在别的在线设备（或本机）上有：问要不要换过去接着做
      const variants = selectedAgent?.variants || [];
      const alt = variants.find((v) => v.id !== runAgent.id && !v.mesh && v.installed !== false)
        || variants.find((v) => v.id !== runAgent.id && v.mesh?.device?.online && !v.mesh?.why);
      const label = runAgent.mesh.device.label;
      if (alt && window.confirm(t('debug.mesh.switchAsk', { device: label, alt: alt.mesh?.device?.label || t('debug.mesh.self') }))) {
        setPlayDeviceId(alt.id);
        setMeshWorkspace('');
        return;
      }
      if (!alt) alert(t('debug.mesh.offline', { device: label }));
      return;
    }
    if (runAgent.mesh?.why) {
      alert(t('debug.tabs.meshBlocked', { device: runAgent.mesh.device?.label || '', why: runAgent.mesh.why }));
      return;
    }
    const execKey = agentSessionKey(selectedAgent);
    if (autoContinue && getStoreSession(execKey).executing) return;
    const workDir = runAgent?.mesh
      ? normalizeWorkingDir(getStoreSession(execKey).sessionWorkingDir || agentWorkingDir.trim())
      : currentLocalWorkingDir(
        getStoreSession(execKey).sessionWorkingDir || agentWorkingDir.trim(),
      );
    // 没选目录也照发：本机由执行端选本机可用目录，远程在那台的默认工作区里跑

    setDirError('');
    // 气泡展示原文；图片缩略图与文件名一起放进 currentUserImages
    const displayPrompt = assignment ? assignment.token + ' ' + prompt : prompt;
    let displayImages = attachPayload.map(p => p.dataUrl).filter(Boolean);
    try { displayImages = await persistImageList(displayImages); } catch { /* 落盘失败仍用内存图 */ }
    displayImages = displayImages.concat(filePayload.map(p => fileMarker(p.name)));
    setAgentPrompt(displayPrompt);
    let sess = getStoreSession(execKey);

    // 内存轮次空但非「新会话」：从本地历史回填，避免跟一嘴就拆成新历史条
    if (!sess.conversationTurns?.length && !isFreshAgentSession(sess)) {
      const hist = findAgentSessionForContinue(execKey, {
        workingDir: workDir,
        cliSessionId: sess.cliSessionId,
      });
      if (hist?.conversationTurns?.length) {
        const threadId = hist.sessionKey
          || (hist.conversationTurns[0]?.taskId ? `task:${hist.conversationTurns[0].taskId}` : null);
        patchStoreSession(execKey, {
          conversationTurns: hist.conversationTurns,
          historyThreadId: threadId,
          cliSessionId: sess.cliSessionId || hist.cliSessionId || null,
          sessionWorkingDir: workDir || hist.sessionWorkingDir || '',
        });
        sess = getStoreSession(execKey);
        syncSessionToState(execKey, { preserveAgentPrompt: true });
      }
    }

    const lastTurn = sess.conversationTurns?.length
      ? sess.conversationTurns[sess.conversationTurns.length - 1]
      : null;
    // 换了设备就不续上一台的命令行会话（上下文还在这条对话里，执行是新的一轮）
    const runDevice = runAgent?.mesh?.device?.device_id || 'self';
    const knownDevice = sess.playDeviceId || (runAgent?.mesh ? '' : 'self');
    // A one-turn assignment must never resume another agent's CLI session (in either direction).
    const isolated = !!assignment || !!sess.assignedAgentId || String(lastTurn?.user || '').trimStart().startsWith('@');
    const continueSession = !isolated && knownDevice === runDevice && shouldContinueTurn(runAgent, execKey, workDir);
    const resumeCliSessionId = continueSession
      ? (sess.cliSessionId || lastTurn?.cliSessionId || lastTurn?.result?.cliSessionId || undefined)
      : undefined;
    // 无 sessionId 时把上次进度写进 prompt，避免停止后续接「失忆」
    // 没有可恢复的 CLI 会话时，超时续跑要把已生成正文整段带上
    const execPrompt = (!isolated && (autoContinue || turnTimedOut(lastTurn)) && !resumeCliSessionId)
      ? buildTimeoutContinuePrompt(prompt, lastTurn)
      : (continueSession && !resumeCliSessionId
        && ['cancelled', 'failed'].includes(lastTurn?.status))
        ? buildInterruptedContinuePrompt(prompt, lastTurn)
        : prompt;
    if (autoContinue) {
      const n = getStoreSession(execKey).timeoutContinues || 0;
      if (n >= 2) return;
      patchStoreSession(execKey, { timeoutContinues: n + 1 });
    } else {
      patchStoreSession(execKey, { timeoutContinues: 0, timeoutContinuePending: false });
    }
    const instanceId = beginSessionInstance(execKey);

    // 粘住历史线程：有轮次时务必带上 historyThreadId，防止后续归档按新 taskId 拆条。
    // 第一条消息也要有稳定 id，本机看图目录和远程工作目录才不会落到「没有会话」的共用层。
    const stickyThread = sess.historyThreadId
      || (sess.conversationTurns?.[0]?.taskId
        ? `task:${sess.conversationTurns[0].taskId}`
        : null)
      || instanceId;

    patchSession(execKey, {
      currentUserPrompt: displayPrompt,
      currentUserImages: displayImages,
      agentPrompt: '',
      executing: true,
      taskSteps: [],
      taskResult: null,
      currentTask: null,
      delegations: {},
      sessionWorkingDir: workDir,
      sessionInstanceId: instanceId,
      playDeviceId: runDevice,
      // 续接时保留 id，避免新一轮开始前被清空
      assignedAgentId: assignment?.agent.id || null,
      stopAssignment: false,
      cliSessionId: isolated ? null : (resumeCliSessionId || sess.cliSessionId || null),
      historyThreadId: stickyThread,
    });
    setPendingImages([]);
    setAttachError('');

    // 聚合入口 = 主 Agent 编排；Agent tab = 直调
    const execMode = useRoute ? 'orchestrator' : 'direct';

    // 看护：聚合入口里紧接着的追问如果是在纠正上一次的汇总，算一次汇总失败（异步复盘，不影响这次执行）
    if (useRoute && !isolated && !autoContinue && lastTurn?.taskId && lastTurn.status === 'completed') {
      try { window.electronAPI?.guardian?.dispatchFeedback?.({ type: 'followup', mode: 'orchestrator', prompt, prevTaskId: lastTurn.taskId }); } catch { /* ignore */ }
    }

    try {
      const result = await window.electronAPI.agent.execute({
        agentId: runAgent.id,
        prompt: execPrompt,
        options: {
          skipOrganize: autoContinue || execPrompt !== prompt,
          workingDir: execWorkingDirFor(runAgent, workDir, loadAgentWorkingDir()),
          mode: execMode,
          assignedIds: assignment?.agent.assignedIds,
          mainAgentId: useRoute ? activeAgent.id : assignment ? undefined : mainAgentId,
          mcpProfile: useRoute ? MCP_PROFILE_DEVELOPMENT : undefined,
          // 聚合入口走智能体路由：和外部系统调智能体接口是同一套
          agentRouteId: useRoute ? (hubRouteId || 'agent-router-default') : undefined,
          sessionKey: execKey,
          sessionInstanceId: instanceId,
          continueSession,
          cliSessionId: resumeCliSessionId,
          // 社区智能体和本机 Claude 都按这条对话分目录，不跟同一项目里的其他会话混用
          historyThreadId: stickyThread || undefined,
          images: attachPayload.length ? attachPayload : undefined,
          files: filePayload.length ? filePayload : undefined,
          // Cursor 把选中的模型传给 CLI；网关 Agent 的模型在路由里，不从这里传。
          // 社区智能体用出租者的模型，不把本机选择传过去。
          model: !runCommunity && (runAgent.runtimeAgentId || runAgent.id) === 'cursor'
            ? (cursorModelId || undefined)
            : undefined,
          // 游乐场要边执行边显示过程，等价于接口里的 stream: true
          stream: runCommunity ? true : undefined,
          workspace: runAgent?.mesh && runAgent.id === execAgent?.id && meshWorkspace ? meshWorkspace : undefined,
        },
      });

      if (result.success) {
        routeTask(result.taskId, execKey, instanceId);
        patchSession(execKey, {
          currentUserPrompt: displayPrompt,
          currentUserImages: displayImages,
          executing: true,
          taskSteps: [],
          taskResult: null,
          currentTask: { id: result.taskId, status: 'running', created_at: Date.now() },
          agentPrompt: '',
          // 本机没选目录时，只记下真正的本机目录；mesh 默认工作区留给远程执行
          ...(!workDir && result.workingDir && (runAgent?.mesh || !isMeshDefaultWorkspace(result.workingDir))
            ? { sessionWorkingDir: normalizeWorkingDir(result.workingDir) }
            : {}),
        });
        if (assignment?.agent.assignedIds && getStoreSession(execKey).stopAssignment) {
          await window.electronAPI.agent.cancel(result.taskId);
        }
        // IPC 完成事件丢失时的轮询兜底
        pollTaskUntilTerminal(result.taskId, execKey);
      } else {
        patchSession(execKey, { executing: false });
        setExecuting(false);
        // 续聊时上一轮的设备离线：问要不要换一台接着做（新会话，之前的上下文带不过去）
        // alternatives.harnessId 是某一台设备上的 id（本机或 …@mine/设备）
        const alt = result.code === 'mesh_prev_offline' && (result.alternatives || [])
          .map((a) => (selectedAgent?.variants || []).find((v) => v.id === a.harnessId)).find(Boolean);
        if (alt && window.confirm(t('debug.mesh.switchAsk', { device: result.device, alt: alt.mesh?.device?.label || t('debug.mesh.self') }))) {
          setPlayDeviceId(alt.id);
          setMeshWorkspace('');
          setAgentPrompt(displayPrompt);
          return;
        }
        setAgentPrompt(text);
        alert(t('debug.agent.execFailed', { msg: result.error || t('debug.agent.unknownError') }));
      }
    } catch (error) {
      setExecuting(false);
      patchSession(execKey, { executing: false, agentPrompt: text });
      setAgentPrompt(text);
      console.error('Agent execution error:', error);
      alert(t('debug.agent.execFailed', { msg: error.message }));
    }
  }
  executeAgentRef.current = executeAgent;

  /** 看护：对上一轮不满意时「重做」（算一次纠正，用于场景路由修正和汇总复盘） */
  const finishedTurn = !executing && !taskCanStop && conversationTurns.length
    ? conversationTurns[conversationTurns.length - 1]
    : null;
  const finishedAssignment = mention.parse(String(finishedTurn?.user || ''));
  const finishedPrompt = finishedAssignment?.body ?? finishedTurn?.user;
  function redoLastTurn() {
    if (!finishedTurn?.user) return;
    if (finishedAssignment?.invalid) {
      alert(mention.invalid);
      return;
    }
    // 上一轮若已是重做，剥掉旧提示，避免「不满意」那句叠多层
    const originalPrompt = originalRequestOf(finishedPrompt);
    try {
      window.electronAPI?.guardian?.dispatchFeedback?.({
        type: 'redo', mode: isHubMode && !finishedAssignment ? 'orchestrator' : 'direct',
        agentId: finishedAssignment?.agent?.id || activeAgent?.id, prompt: originalPrompt, taskId: finishedTurn.taskId,
      });
    } catch { /* ignore */ }
    const redo = t('debug.guardian.redoPrompt', { prompt: originalPrompt });
    executeAgent(finishedAssignment ? finishedAssignment.token + ' ' + redo : redo);
  }
  const turnFooter = finishedTurn?.user ? (
    <div className="flex flex-wrap items-center gap-2 pl-1 text-[11px] text-zinc-400">
      <span>{t('debug.guardian.unhappy')}</span>
      <button type="button" onClick={redoLastTurn}
        className="px-2 py-0.5 rounded-md border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-white dark:hover:bg-zinc-800">
        {t('debug.guardian.redo')}
      </button>
    </div>
  ) : null;

  /** 超时结束后自动再开一轮，最多两次。用户取消或换了标签则不续。 */
  maybeAutoContinueRef.current = (key, errorText, status) => {
    if (status === 'cancelled') return;
    if (!/timeout/i.test(String(errorText || ''))) return;
    if (agentSessionKey(selectedAgentRef.current) !== key) return;
    const sess = getStoreSession(key);
    if (sess.assignedAgentId || sess.executing || sess.timeoutContinuePending) return;
    if ((sess.timeoutContinues || 0) >= 2) return;
    // 完成事件和轮询可能各触发一次，先占住，避免连开两轮
    const stamp = Date.now();
    patchStoreSession(key, { timeoutContinuePending: stamp });
    setTimeout(() => {
      if (getStoreSession(key).timeoutContinuePending !== stamp) return;
      patchStoreSession(key, { timeoutContinuePending: false });
      if (getStoreSession(key).executing) return;
      if (agentSessionKey(selectedAgentRef.current) !== key) return;
      executeAgentRef.current?.(t('debug.agent.resumePrompt'), { autoContinue: true });
    }, 500);
  };

  async function pickWorkingDir() {
    if (!window.electronAPI?.agent?.pickWorkingDir) return;
    if (executing || taskCanStop) return;
    try {
      // Docker / Web 版没有系统文件对话框：直接填容器内路径（默认 /workspace，即挂载的项目目录）
      let pickOpts = agentWorkingDir.trim() ? { defaultPath: agentWorkingDir.trim() } : {};
      if (isWebBridge()) {
        const typed = window.prompt(t('debug.agent.webPickDir'), agentWorkingDir.trim() || '/workspace');
        if (typed == null) return;
        pickOpts = { defaultPath: typed.trim() || '/workspace' };
      }
      const result = await window.electronAPI.agent.pickWorkingDir(pickOpts);
      if (!result.success && result.error && isWebBridge()) setDirError(result.error);
      if (result.success && result.path) {
        const execKey = agentSessionKey(selectedAgent);
        const path = normalizeWorkingDir(result.path);
        const sess = getStoreSession(execKey);
        const prev = normalizeWorkingDir(sess.sessionWorkingDir);
        const hadTurns = !!(sess.conversationTurns?.length || sess.cliSessionId);
        // 绑到当前会话；已有对话换目录则丢掉 CLI resume，避免 --resume 到错误 cwd
        patchSession(execKey, {
          sessionWorkingDir: path,
          ...(hadTurns && prev && prev !== path ? { cliSessionId: null } : {}),
        });
        setAgentWorkingDir(path);
        saveAgentWorkingDir(path); // 仅作新会话种子
        setDirError('');
      }
    } catch (error) {
      console.error('Failed to pick directory:', error);
    }
  }

  async function cancelAgent() {
    if (!window.electronAPI?.agent) return;
    const execKey = agentSessionKey(selectedAgent);
    const snap = readStoreSnapshot(execKey);
    const closedSteps = closePendingToolSteps(snap.taskSteps || [], t('debug.agent.aborted'));
    const taskId = currentTask?.id || snap.currentTask?.id;
    const multi = getStoreSession(execKey).assignedAgentId === 'multi-assignment';
    if (multi && !taskId) {
      patchStoreSession(execKey, { stopAssignment: true });
      return;
    }
    // 停止前记下 session，取消接口也会回传已解析的 id
    let cliSid = snap.cliSessionId || snap.taskResult?.cliSessionId || null;

    try {
      // 其他设备派来的那场：只停它这一轮，不动本机别的任务
      if ((snap.currentTask?.inbound || multi) && taskId) {
        const res = await window.electronAPI.agent.cancel(taskId);
        if (res?.cliSessionId) cliSid = res.cliSessionId;
      } else if (window.electronAPI.agent.cancelAllActive) {
        const res = await window.electronAPI.agent.cancelAllActive();
        if (res?.cliSessionId) cliSid = res.cliSessionId;
      } else if (taskId) {
        const res = await window.electronAPI.agent.cancel(taskId);
        if (res?.cliSessionId) cliSid = res.cliSessionId;
      }
      if (taskId && !cliSid) {
        const st = await window.electronAPI.agent.getTaskStatus(taskId);
        cliSid = st?.status?.result?.cliSessionId || cliSid;
      }
    } catch (error) {
      console.error('Failed to cancel agent:', error);
    }

    // 无论后端是否找到进程，都释放 UI 锁并闭合未完成工具，避免卡死
    if (!multi) releaseAllExecutingSessions();
    const task = currentTask?.id
      ? { ...currentTask, status: 'cancelled' }
      : snap.currentTask?.id
        ? { ...snap.currentTask, status: 'cancelled' }
        : null;
    const resultWithSession = {
      ...(snap.taskResult || {}),
      cliSessionId: cliSid || snap.taskResult?.cliSessionId || null,
      cancelled: true,
    };
    // 有用户输入时归档本轮；保留 cliSessionId 供下一轮 --resume
    if (snap.currentUserPrompt || (snap.currentUserImages || []).length) {
      archiveCompletedTurn(execKey, {
        user: snap.currentUserPrompt || t('debug.agent.imageOnlyPrompt'),
        images: snap.currentUserImages || [],
        steps: closedSteps,
        delegations: snap.delegations || {},
        result: resultWithSession,
        status: 'cancelled',
        taskId: task?.id || null,
        cliSessionId: cliSid || null,
        workingDir: normalizeWorkingDir(snap.sessionWorkingDir || agentWorkingDir.trim()),
        timestamp: Date.now(),
        sentAt: task?.created_at || task?.started_at || null,
      });
      patchSession(execKey, {
        executing: false,
        currentTask: task,
        currentUserPrompt: '',
        currentUserImages: [],
        taskSteps: [],
        taskResult: null,
        delegations: {},
        cliSessionId: cliSid || getStoreSession(execKey).cliSessionId || null,
        conversationTurns: getStoreSession(execKey).conversationTurns,
      });
    } else {
      patchSession(execKey, {
        executing: false,
        currentTask: task,
        taskSteps: closedSteps,
        cliSessionId: cliSid || snap.cliSessionId || null,
      });
    }
  }

  /** 清空当前标签页对话，便于开启新任务（目录继承当前会话，类似 Cursor 同工程开新 chat） */
  function startNewAgentSession() {
    const execKey = agentSessionKey(selectedAgent);
    const keepDir = normalizeWorkingDir(
      getStoreSession(execKey).sessionWorkingDir || agentWorkingDir || loadAgentWorkingDir(),
    );
    const doClear = () => {
      persistCurrentSessionHistory(execKey);
      clearSessionTaskState(execKey);
      if (keepDir) patchStoreSession(execKey, { sessionWorkingDir: keepDir });
      syncSessionToState(execKey);
    };
    if (executing || taskCanStop) {
      stopBeforeLeaving().then(() => {
        persistCurrentSessionHistory(execKey);
        clearSessionTaskState(execKey);
        if (keepDir) patchStoreSession(execKey, { sessionWorkingDir: keepDir });
        syncSessionToState(execKey);
      });
      return;
    }
    doClear();
  }

  // Load config + gateway status (to get actual running port)
  useEffect(() => {
    Promise.all([
      getConfig().read().catch(() => null),
      getLocalConfig().get().catch(() => null),
      getGateway().status().catch(() => null),
    ]).then(([c, lc, gwStatus]) => {
      setCfg(c);
      const gwPort = gwStatus?.port || 11430;
      const localGw = { ...LOCAL_GW, base_url: resolveLocalGatewayBase(gwPort).replace(/\/v1\/?$/, '') };
      setProvOpts(providerOptions(c, lc, localGw, t));
    });
  }, [t]);

  // 对话 / 图像各记一个上次选的模型：来回切换时恢复，不跳回列表第一个
  const imageModeRef = useRef(imageMode);
  imageModeRef.current = imageMode;
  const lastModelByMode = useRef({ chat: '', image: '' });
  useEffect(() => {
    if (model) lastModelByMode.current[imageModeRef.current ? 'image' : 'chat'] = model;
  }, [model]);

  // When selected provider changes（切对话 / 图像不重拉列表，由下面按类型换模型）
  useEffect(() => {
    const imageMode = imageModeRef.current;
    const opt = provOpts.find(o => o.id === selectedId) || LOCAL_GW;
    if (selectedId === '__custom__') {
      setToken(''); setModels([]); setSceneRoutes([]); setModel(''); setManualModel(true); return;
    }
    setToken(opt.token || '');

    // 本地网关：拉 /v1/models + P2P 在线，按 free/p2p/paid 分层
    if (selectedId === '__local_gw__') {
      let cancelled = false;
      const mapList = (list, c) => {
        const provById = Object.fromEntries((c?.providers || []).map(p => [p.id, p]));
        // 付费源未配 Key（如 Claude Code 官方订阅透传）：只能由对应客户端带自身登录凭证调用，游乐场直接发会失败
        const needsClientAuth = (m) => {
          if (m.personal || m.tier !== 'paid' || !m.owner) return false;
          const p = provById[m.owner];
          return !!p && p.type === 'paid' && !p.token;
        };
        return (list || []).map((m) => ({
          name: m.id,
          id: m.id,
          tier: m.tier,
          providerName: m.providerName,
          owner: m.owner,
          type: c ? resolveGatewayModelType(m.id, c) : (m.type || 'chat'),
          ...(needsClientAuth(m) ? { needsClientAuth: true } : {}),
        }));
      };
      // commitWant：只有最终结果才消化「从网关页带过来的模型」，半成品列表不能把它清掉
      const applyMapped = (mapped, lc, commitWant) => {
        setModels(mapped);
        setManualModel(mapped.length === 0);
        setLoadingModels(false);
        const want = pendingPlayModel.current;
        if (want && !commitWant) return;
        if (lc) setSceneRoutes(Array.isArray(lc.scene_routes) ? lc.scene_routes : []);
        const preferred = mapped.filter(m => imageMode ? m.type === 'image' : m.type !== 'image');
        // 默认选第一个游乐场能直接调用的模型；都不可用时仍选第一个，由输入区提示引导
        const usable = preferred.filter(m => !m.needsClientAuth);
        const first = usable[0] || preferred[0] || mapped[0];
        const scenes = Array.isArray(lc?.scene_routes) ? lc.scene_routes : [];
        const wantOk = !!want && (
          scenes.some(r => (r.model_key || r.id) === want)
          || mapped.some(m => modelSelectValue(m) === want || routeOptionValue(m) === want || m.id === want || want === `p2p:${m.id}`)
        );
        if (want) pendingPlayModel.current = '';
        setModel(wantOk ? want : (first ? routeOptionValue(first) : ''));
      };
      // 上次的列表先上屏，不必等这一轮请求
      const cached = peekGatewayAvailableModels();
      if (cached?.length) applyMapped(mapList(cached, null), null, false);
      else { setLoadingModels(true); setModels([]); setModel(''); setManualModel(false); }
      (async () => {
        try {
          const [list, c, lc] = await Promise.all([
            loadGatewayAvailableModels({
              // 本机模型到了就先换上，社区名单稍后到再覆盖
              onUpdate: cached?.length ? undefined : (partial) => {
                if (!cancelled && partial?.length) applyMapped(mapList(partial, null), null, false);
              },
            }),
            getConfig().read().catch(() => null),
            getLocalConfig().get().catch(() => null),
          ]);
          if (cancelled) return;
          applyMapped(mapList(list, c), lc, true);
        } catch {
          if (!cancelled) { setModels([]); setManualModel(true); }
        } finally {
          if (!cancelled) setLoadingModels(false);
        }
      })();
      return () => { cancelled = true; };
    }

    const staticMods = opt.models || [];
    if (staticMods.length > 0) {
      setModels(staticMods);
      const preferred = staticMods.filter(m => imageMode ? m.type === 'image' : m.type !== 'image');
      setModel((preferred[0] || staticMods[0])?.name || '');
      setManualModel(false);
      return;
    }
    // Try to fetch /v1/models from the provider
    const base = (opt.base_url || '').replace(/\/+$/, '');
    if (!base) { setModels([]); setModel(''); setManualModel(true); return; }
    const url = base + '/v1/models';
    const headers = {};
    if (opt.token) {
      if (/anthropic/i.test(base)) { headers['x-api-key'] = opt.token; headers['anthropic-version'] = '2023-06-01'; }
      else headers['Authorization'] = `Bearer ${opt.token}`;
    }
    setLoadingModels(true); setModels([]); setModel(''); setManualModel(false);
    const doFetch = async () => {
      try {
        let data;
        if (window.electronAPI?.llm) {
          const r = await window.electronAPI.llm.fetch(url, { headers });
          data = JSON.parse(r.body);
        } else {
          data = await fetch(url, { headers }).then(r => r.json());
        }
        const list = (data.data || []).map(m => ({ name: m.id || m.name, type: m.model_type || 'chat' })).filter(m => m.name);
        setModels(list);
        const preferred = list.filter(m => imageMode ? m.type === 'image' : m.type !== 'image');
        setModel((preferred[0] || list[0])?.name || '');
        setManualModel(list.length === 0);
      } catch {
        setModels([]); setManualModel(true);
      } finally {
        setLoadingModels(false);
      }
    };
    doFetch();
  }, [selectedId, provOpts]); // eslint-disable-line react-hooks/exhaustive-deps

  // When imageMode changes, try to switch to right model type
  useEffect(() => {
    if (!models.length) return;
    const preferred = models.filter(m => imageMode ? m.type === 'image' : m.type !== 'image');
    // 对话模式且当前选中场景路由 → 保留，勿被「非 image 模型列表」冲掉
    const sceneKeys = new Set(
      usableSceneRoutes(sceneRoutes, models).map(r => r.model_key || r.id).filter(Boolean),
    );
    if (!imageMode && sceneKeys.has(model)) return;
    // 选中值可能是 tier:模型、钉账户的值、裸模型名（降级链头）或社区值，都认
    const matches = (m) => modelSelectValue(m) === model || routeOptionValue(m) === model || m.id === model
      || model === `p2p:${m.id}`;
    if (preferred.length && !preferred.some(matches)) {
      // 先回到这个模式上次选的那个
      const prev = lastModelByMode.current[imageMode ? 'image' : 'chat'];
      const back = prev && preferred.some(m => modelSelectValue(m) === prev || routeOptionValue(m) === prev || m.id === prev || prev === `p2p:${m.id}`);
      setModel(back ? prev : routeOptionValue(preferred.find(m => !m.needsClientAuth) || preferred[0]));
    }
  }, [imageMode, models, model, sceneRoutes]);

  // 切到文生图时清空待发附图
  useEffect(() => {
    if (imageMode) {
      setPendingImages([]);
      setAttachError('');
    }
  }, [imageMode]);

  // Esc 关闭全屏预览
  useEffect(() => {
    if (!lightbox) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setLightbox(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  // LLM ↔ Agent 切换时清空待发附图（两边共用 pendingImages）
  useEffect(() => {
    setPendingImages([]);
    setAttachError('');
  }, [mode]);

  // 聊天记录落盘：流式/生成中不写，避免频繁 IO
  useEffect(() => {
    if (sending) return;
    if (conversation.some(m => m.streaming || m.generating)) return;
    persistDebugPanel(panel);
  }, [panel, sending, conversation]);

  function setPanel(patch) {
    setPanels(prev => ({ ...prev, main: patchDebugPanel(prev.main, patch) }));
  }

  /** 更新当前模式车道的 conversation（流式/生图回调用） */
  function patchActiveConversation(mutator) {
    setPanels(prev => {
      const main = prev.main;
      const key = panelLaneKey(main.imageMode);
      const lane = main[key] || defaultLane();
      const nextConv = mutator([...(lane.conversation || [])]);
      return { ...prev, main: { ...main, [key]: { ...lane, conversation: nextConv } } };
    });
  }

  function handleClearChat() {
    if (!window.confirm(t('debug.clearConfirm'))) return;
    const doomed = collectImageRefIds(conversation);
    const otherLane = panel[imageMode ? 'chat' : 'image']?.conversation;
    const keep = collectImageRefIds(
      otherLane,
      listLlmSessionSnapshots().map((it) => it.conversation),
    );
    deleteUnreferencedImageIds(doomed, keep).catch(() => {});
    // 只清空当前模式车道，保留另一模式的聊天记录
    // 同步清空 systemPrompt：编辑 UI 已移除，残留会成不可见脏数据（如旧菜谱模版）
    setPanel({ conversation: [], input: '', selectedPromptId: '', systemPrompt: '', showSystem: false });
    setPendingImages([]);
    setAttachError('');
  }

  /** 用户消息是否可归档（有文字或附图） */
  function hasLlmUserTurn(msgs) {
    return (msgs || []).some(m =>
      m.role === 'user' && (String(m.content || '').trim() || (Array.isArray(m.images) && m.images.length > 0))
    );
  }

  /** 归档当前对话后开新会话 */
  function startNewLlmSession() {
    if (sending) return;
    const msgs = conversation || [];
    if (hasLlmUserTurn(msgs)) {
      saveLlmSessionSnapshot({
        conversation: msgs,
        systemPrompt,
        imageMode,
      });
    }
    // 必须清 systemPrompt：旧版「提示词→系统提示词」残留会跨会话继续注入
    setPanel({ conversation: [], input: '', selectedPromptId: '', systemPrompt: '', showSystem: false });
    setPendingImages([]);
    setAttachError('');
  }

  /** 恢复历史：先归档当前，再载入快照 */
  function restoreLlmSession(snapshot) {
    if (sending) return;
    const msgs = conversation || [];
    if (hasLlmUserTurn(msgs)) {
      saveLlmSessionSnapshot({
        conversation: msgs,
        systemPrompt,
        imageMode,
      });
    }
    const nextConv = (snapshot.conversation || []).map(m => ({
      ...m,
      streaming: false,
      generating: false,
    }));
    const nextImageMode = snapshot.imageMode != null ? !!snapshot.imageMode : imageMode;
    setPanel({
      imageMode: nextImageMode,
      conversation: nextConv,
      input: '',
      selectedPromptId: '',
      systemPrompt: snapshot.systemPrompt != null ? snapshot.systemPrompt : systemPrompt,
      showSystem: !!(snapshot.systemPrompt && String(snapshot.systemPrompt).trim()),
    });
    setPendingImages([]);
    setAttachError('');
  }

  const effectiveBase = selectedId === '__custom__' ? manualBaseUrl : (provOpts.find(o => o.id === selectedId)?.base_url || '');
  const anthropic     = isAnthropicUrl(effectiveBase);
  const filteredModels = models.filter(m => imageMode ? m.type === 'image' : m.type !== 'image');
  // 本地网关下无可直接调用的模型（列表为空，或选中的是需客户端凭证的源且未填 Key）→ 输入区给出引导
  const selectedModelEntry = models.find(m => modelSelectValue(m) === model || routeOptionValue(m) === model || m.id === model);
  const modelBlockReason = (selectedId !== '__local_gw__' || loadingModels || manualModel || token) ? null
    : filteredModels.length === 0 ? 'none'
    : selectedModelEntry?.needsClientAuth ? 'clientAuth'
    : null;
  // 仅本地网关 + 对话模式展示场景路由（图像生成走图片类模型）
  const debugSceneRoutes = (selectedId === '__local_gw__' && !imageMode)
    ? usableSceneRoutes(sceneRoutes, models)
    : [];

  async function handleSend() {
    const text = input.trim();
    const attachUrls = pendingImages.map(p => p.dataUrl).filter(Boolean);
    // 对话模式：有文字或附图即可；文生图仍要求文字
    if (!model || !effectiveBase || sending || modelBlockReason) return;
    if (imageMode ? !text : (!text && !attachUrls.length)) return;

    if (imageMode) {
      const idx = conversation.length + 1;
      // 图像 API 无独立 system：将系统提示词前缀拼进最终 prompt
      const imagePrompt = systemPrompt.trim()
        ? `${systemPrompt.trim()}\n\n${text}`
        : text;
      setPanel({ input: '', conversation: [...conversation, { role: 'user', content: text }, { role: 'assistant', images: null, generating: true }] });
      setSending(true);
      await doGenerateImage({
        baseUrl: effectiveBase, token, model, prompt: imagePrompt,
        ratio: imageRatio || undefined, resolution: imageResolution || undefined, t,
        onDone: ({ images, totalMs }) => {
          persistImageList(images).then((stored) => {
            patchActiveConversation((next) => {
              next[idx] = { ...next[idx], images: stored, generating: false, timing: { totalMs } };
              return next;
            });
            setSending(false);
          }).catch(() => {
            patchActiveConversation((next) => {
              next[idx] = { ...next[idx], images, generating: false, timing: { totalMs } };
              return next;
            });
            setSending(false);
          });
        },
        onError: msg => {
          patchActiveConversation((next) => {
            next[idx] = { ...next[idx], generating: false, error: msg };
            return next;
          });
          setSending(false);
        },
      });
      return;
    }

    const apiMessages = [];
    if (systemPrompt.trim()) apiMessages.push({ role: 'system', content: systemPrompt.trim() });
    // 跳过空/失败的 assistant，避免上游报 messages.content 为空；历史用户附图一并带上
    for (const m of conversation) {
      if (m.role === 'user') {
        const raw = Array.isArray(m.images) ? m.images.filter(u => u && u !== B64_OMITTED) : [];
        let histImgs = raw;
        try { histImgs = await resolveImageList(raw); } catch { /* 用原列表 */ }
        histImgs = (histImgs || []).filter(u => u && u !== B64_OMITTED && !isImageRef(u));
        apiMessages.push({ role: 'user', content: buildMultimodalContent(m.content, histImgs) });
      } else if (m.role === 'assistant' && !m.error && String(m.content || '').trim()) {
        apiMessages.push({ role: 'assistant', content: m.content });
      }
    }
    apiMessages.push({ role: 'user', content: buildMultimodalContent(text, attachUrls) });

    let storedAttach = attachUrls;
    try { storedAttach = await persistImageList(attachUrls); } catch { /* 展示内存图 */ }
    const userMsg = storedAttach.length
      ? { role: 'user', content: text, images: storedAttach }
      : { role: 'user', content: text };
    const assistantIdx = conversation.length + 1;
    setPanel({ input: '', conversation: [...conversation, userMsg, { role: 'assistant', content: '', streaming: true }] });
    setPendingImages([]);
    setAttachError('');
    setSending(true);

    await doStreamChat({
      baseUrl: effectiveBase, token, model, messages: apiMessages, stream: streamMode, anthropic,
      emptyError: t('debug.emptyReply'),
      onChunk: delta => {
        patchActiveConversation((next) => {
          next[assistantIdx] = { ...next[assistantIdx], content: next[assistantIdx].content + delta };
          return next;
        });
      },
      onDone: timing => {
        patchActiveConversation((next) => {
          next[assistantIdx] = { ...next[assistantIdx], streaming: false, timing };
          return next;
        });
        setSending(false);
      },
      onError: msg => {
        patchActiveConversation((next) => {
          next[assistantIdx] = { ...next[assistantIdx], streaming: false, error: msg };
          return next;
        });
        setSending(false);
      },
    });
  }

  function handleKeyDown(e) { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handleSend(); } }
  function handleInputChange(e) {
    setPanel({ input: e.target.value });
  }

  /** 校验并加入待发附件。LLM 只收图片；Agent 还可上传普通文件。 */
  async function addAttachFiles(fileList) {
    const allowFiles = mode === 'agent';
    const raw = Array.from(fileList || []).filter(Boolean);
    const files = allowFiles ? raw : raw.filter(f => f.type.startsWith('image/'));
    if (!files.length) return;
    setAttachError('');
    const room = ATTACH_MAX_COUNT - pendingImages.length;
    const limitMsg = t(allowFiles ? 'debug.attachAnyLimit' : 'debug.attachLimit', { n: ATTACH_MAX_COUNT });
    if (room <= 0) {
      setAttachError(limitMsg);
      return;
    }
    const take = files.slice(0, room);
    if (files.length > room) setAttachError(limitMsg);
    const next = [...pendingImages];
    for (const file of take) {
      const asFile = allowFiles && !isRasterImageFile(file);
      const tooBig = file.size > (asFile ? ATTACH_FILE_MAX_BYTES : ATTACH_MAX_BYTES);
      if (tooBig) {
        setAttachError(t(asFile ? 'debug.attachFileSizeError' : 'debug.attachSizeError'));
        continue;
      }
      try {
        // 系统对话框已经读好内容；网页 file input / 粘贴仍走 FileReader
        const dataUrl = file.preloaded ? file.dataUrl : await fileToDataUrl(file);
        if (!dataUrl) continue;
        next.push({
          id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          dataUrl,
          name: file.name || (asFile ? 'file' : 'image'),
          kind: asFile ? 'file' : 'image',
        });
      } catch {
        setAttachError(t(asFile ? 'debug.attachFileSizeError' : 'debug.attachSizeError'));
      }
    }
    setPendingImages(next.slice(0, ATTACH_MAX_COUNT));
  }

  /** Agent 回形针：系统「打开文件」对话框，不限类型 */
  async function openAgentFilePicker() {
    if (window.electronAPI?.agent?.pickFiles) {
      try {
        const result = await window.electronAPI.agent.pickFiles(
          agentWorkingDir.trim() ? { defaultPath: agentWorkingDir.trim() } : {},
        );
        if (result?.success && result.files?.length) {
          await addAttachFiles(result.files.map(f => ({
            name: f.name,
            type: f.mime || '',
            size: Number(f.size) || 0,
            dataUrl: f.dataUrl,
            preloaded: !!f.dataUrl,
          })));
        } else if (result && !result.canceled && result.error) {
          setAttachError(result.error);
        }
      } catch (e) {
        setAttachError(e?.message || t('debug.attachFileSizeError'));
      }
      return;
    }
    // 浏览器预览才走 input；Electron 里这个对话框会把文件置灰
    fileInputRef.current?.click();
  }

  function handleComposerPaste(e) {
    // 文生图模式不附图；Agent 可粘贴图片和文件，LLM 对话只收图片
    if (mode === 'llm' && imageMode) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const picked = [];
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const f = item.getAsFile();
      if (!f) continue;
      if (mode === 'agent' || f.type.startsWith('image/')) picked.push(f);
    }
    if (!picked.length) return;
    e.preventDefault();
    addAttachFiles(picked);
  }

  function removePendingImage(id) {
    setPendingImages(prev => prev.filter(p => p.id !== id));
    setAttachError('');
  }

  // 共用：分段控件 — 轨道略深，选中白片才够对比（避免与浅色顶栏糊成一片）
  const segTrack = 'inline-flex rounded-lg p-0.5 bg-zinc-200/70 dark:bg-zinc-800/80 border border-zinc-300/50 dark:border-white/10';
  const segItem = (on) => `
    px-3 py-1 text-sm font-medium rounded-md transition-colors active:scale-[0.97]
    ${on
      ? 'bg-white dark:bg-zinc-700 text-zinc-900 dark:text-zinc-100 font-semibold shadow-[0_1px_2px_rgb(15_23_42/0.08)]'
      : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100'
    }`;
  const segItemXs = (on) => `
    px-3 py-1.5 text-xs font-medium rounded-md transition-colors active:scale-[0.97]
    ${on
      ? 'bg-white dark:bg-zinc-700 text-zinc-900 dark:text-zinc-100 font-semibold shadow-[0_1px_2px_rgb(15_23_42/0.08)]'
      : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-300/40 dark:hover:bg-white/5'
    }`;
  const primaryBtn = 'shrink-0 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded-lg flex items-center justify-center gap-2 transition-[transform,colors,opacity] duration-100 active:scale-[0.97]';
  const chromeTop = 'shrink-0 border-b border-white/40 dark:border-white/[0.06] bg-white/25 dark:bg-zinc-900/35 backdrop-blur-xl backdrop-saturate-150 relative z-40';
  const chromeBottom = 'shrink-0 border-t border-white/40 dark:border-white/[0.06] bg-white/40 dark:bg-zinc-900/45 backdrop-blur-xl backdrop-saturate-150 electron-no-drag relative z-40';
  const fieldCls = 'tb-soft-field rounded-lg text-xs text-zinc-900 dark:text-zinc-100';
  const ghostBtn = 'tb-soft-tile shrink-0 px-2.5 py-1.5 text-xs rounded-lg text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 disabled:opacity-40';
  // 正文 14px；占位提示小一号，输入后的文字仍是 14px
  const composerField = 'tb-soft-field flex-1 rounded-xl px-3 py-2.5 text-sm leading-normal text-zinc-900 dark:text-zinc-100 placeholder:text-xs placeholder-zinc-400 overflow-y-auto disabled:opacity-50';


  return (
    /* 顶栏拉通；智能体列表仅在 Agent 模式内容区内 */
    <div className="tb-debug-root relative h-full min-h-0 flex flex-col bg-transparent">
      {loopTrial && <div className="electron-no-drag flex items-center gap-3 px-4 py-2 text-sm border-b border-zinc-200 dark:border-zinc-700 bg-blue-50 dark:bg-blue-950/40">
        <span className="min-w-0 truncate">{t('ia.loop.trialPlay')} · {loopTrial.name || loopTrial.id}</span>
        {loopTrialError && <span className="min-w-0 truncate text-red-600">{loopTrialError}</span>}
        <button type="button" className="ml-auto text-blue-600 dark:text-blue-400 shrink-0" onClick={()=>{
          setLoopTrial(null);
          setLoopTrialError('');
          // 草稿试跑回到刚才的建设页；已投产 Loop 回到详情
          if (loopTrial.build) { navigate(-1); return; }
          const href = loopHref(loopTrial.id);
          navigate(href.to, href.state ? { state: href.state } : undefined);
        }}>{t('ia.loop.trialBack')}</button>
      </div>}
      {/* ── 顶栏两层：模式+连接 / 模型（对话选项下沉到输入区上方）── */}
      <div className={`${chromeTop} px-4 pt-3 pb-2 electron-drag ${mode === 'llm' ? 'space-y-2' : ''}`}>

        {/* 第 1 层：LLM|Agent + 供给源 + URL + API Key */}
        {/* 窄屏按行排开：模式和网关一行，地址一行，密钥一行 */}
        <div className="flex flex-col gap-2 md:flex-row md:gap-2 md:items-center md:flex-wrap md:min-h-[2rem]">
          <div className="electron-no-drag flex items-center gap-2 flex-nowrap min-w-0">
            {/* 模型对话 / 智能体在左侧「和谁说话」里选，这里不再放切换 */}
            {mode === 'agent' && (() => {
              // 智能体模式的页头：在和谁说话、在哪个目录里干活
              const dir = normalizeWorkingDir(agentWorkingDir);
              const name = selectedAgent
                ? (selectedAgent.guardian ? t('debug.tabs.guardian') : selectedAgent.name)
                : t('debug.tabs.hub');
              return (
                <span className="flex items-baseline gap-2 min-w-0 flex-wrap">
                  <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-50 truncate">{name}</span>
                  {!selectedAgent && hubRoutes.length > 0 && (
                    <label className="electron-no-drag inline-flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
                      {t('debug.header.route')}
                      <select value={hubRoutes.some(r => r.id === hubRouteId) ? hubRouteId : 'agent-router-default'} onChange={e => setHubRouteId(e.target.value)}
                        className="min-h-[32px] bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-2 text-xs text-zinc-900 dark:text-zinc-100">
                        {hubRoutes.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
                      </select>
                    </label>
                  )}
                  <span className="text-xs text-zinc-500 dark:text-zinc-400 truncate" title={`${selectedAgent?.name || ''} · ${execAgent?.mesh?.device?.label || t('reliability.local')} · ${dir || ''}`}>
                    {isCommunityPlaygroundAgent(selectedAgent) ? t('debug.header.remote')
                      : isRemotePlaygroundAgent(selectedAgent) ? t('debug.header.external')
                      : execAgent?.mesh ? t('mesh.runsOnDevice', { name: execAgent.mesh.device.label })
                      : dir ? t('debug.header.inDir', { dir }) : t('debug.header.noDir')}
                  </span>
                  {loopTrial && !loopTrial.build && (() => {
                    const row = playLoops.find(loop => loop.id === loopTrial.id);
                    const gated = row?.trigger?.kind === 'loopApproved';
                    // 以当前标签是否在跑为准，避免列表里的上次状态把按钮一直锁住
                    return <button type="button" className="electron-no-drag shrink-0 rounded-lg bg-blue-600 px-2.5 py-1 text-xs text-white disabled:opacity-40"
                      disabled={loopTrialBusy || executing || gated} onClick={startLoopTrial}>{t('ia.create.trial')}</button>;
                  })()}
                </span>
              );
            })()}
            {mode === 'llm' && (
              <select value={selectedId} onChange={e => setSelectedId(e.target.value)}
                className="min-w-0 flex-1 md:flex-none bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-2 py-1.5 text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-blue-500">
                {provOpts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
            )}
            {mode === 'llm' && selectedId !== '__custom__' && !token && (
              <button type="button" onClick={() => setShowAdvanced(v => !v)} aria-expanded={showAdvanced}
                className="shrink-0 min-h-[32px] px-2 text-xs text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200">
                {showAdvanced ? t('debug.advancedHide') : t('debug.advanced')}
              </button>
            )}
          </div>
          {mode === 'llm' && (showAdvanced || selectedId === '__custom__' || !!token) && (
            <div className="electron-no-drag flex flex-col gap-2 md:flex-row md:items-center md:flex-wrap md:flex-1 md:min-w-0">
              {selectedId === '__custom__' ? (
                <input value={manualBaseUrl} onChange={e => setManualBaseUrl(e.target.value)}
                  placeholder={t('debug.baseUrlPh')}
                  className="w-full md:flex-1 md:min-w-[160px] bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-1.5 text-xs font-mono text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 focus:outline-none focus:border-blue-500" />
              ) : (
                <code className="text-xs font-mono text-zinc-500 dark:text-zinc-400 break-all md:truncate md:max-w-[220px]">{effectiveBase}</code>
              )}
              <div className="flex gap-1 items-center w-full md:w-auto md:ml-auto">
                {anthropic && effectiveBase && (
                  <span className="text-xs px-1.5 py-0.5 rounded-lg border border-zinc-200 dark:border-zinc-600 text-zinc-500 dark:text-zinc-400 shrink-0">{t('debug.protocolAnthropic')}</span>
                )}
                <input value={token} onChange={e => setToken(e.target.value)}
                  type={showToken ? 'text' : 'password'} placeholder={t('debug.apiKeyPh')} autoComplete="off"
                  className="min-w-0 flex-1 md:flex-none md:w-36 bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-2 py-1.5 text-xs font-mono text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 focus:outline-none focus:border-blue-500" />
                <button onClick={() => setShowToken(v => !v)}
                  className="text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors shrink-0 whitespace-nowrap">
                  {showToken ? t('debug.hide') : t('debug.show')}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 第 2 层：对话/图像 → 模型 → 流式 */}
        {mode === 'llm' && (
          <div className="electron-no-drag flex gap-2 items-center flex-wrap">
            <div className={`${segTrack} shrink-0`}>
              {[{ v: false, l: t('debug.modeChat') }, { v: true, l: t('debug.modeImage') }].map(({ v, l }) => (
                <button key={String(v)} type="button" onClick={() => setPanel({ imageMode: v })}
                  className={segItemXs(imageMode === v)}>{l}</button>
              ))}
            </div>
            {loadingModels ? (
              <span className="text-xs text-zinc-400 dark:text-zinc-500 flex items-center gap-1.5">
                <span className="inline-block h-3 w-16 rounded bg-zinc-200 dark:bg-zinc-700 animate-pulse" />
                {t('debug.loadingModels')}
              </span>
            ) : !manualModel && (filteredModels.length > 0 || debugSceneRoutes.length > 0) ? (
              // 和网关页同一个选模型下拉框：按厂商分组、每个模型一行、写出来源、可搜索、可指定账户
              <div className="min-w-0 w-full md:w-[280px]">
                <RouteSelect
                  value={model}
                  onChange={(val) => { if (val) setModel(val); }}
                  routes={selectedId === '__local_gw__' && !imageMode ? sceneRoutes : []}
                  availableModels={filteredModels}
                  showOfficial={false}
                  t={t}
                />
              </div>
            ) : (
              <input value={model} onChange={e => setModel(e.target.value)}
                placeholder={t('debug.modelPh')}
                className="bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-3 py-1.5 text-xs font-mono text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 focus:outline-none focus:border-blue-500 w-44" />
            )}
            {!loadingModels && models.length > 0 && (showAdvanced || manualModel) && (
              <button onClick={() => setManualModel(v => !v)}
                className="text-xs text-zinc-400 hover:text-blue-500 transition-colors shrink-0">
                {manualModel ? t('debug.pickFromList') : t('debug.manualInput')}
              </button>
            )}
            {!imageMode && (showAdvanced || !streamMode) && (
              <label className="flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-400 cursor-pointer select-none">
                <input type="checkbox" checked={streamMode} onChange={e => setPanel({ streamMode: e.target.checked })} className="w-3.5 h-3.5 accent-blue-600" />
                {t('debug.stream')}
              </label>
            )}
            {/* 图像：比例 / 分辨率放顶部 */}
            {imageMode && (
              <>
                <select value={imageRatio} onChange={e => setPanel({ imageRatio: e.target.value })}
                  className={`${fieldCls} px-2 py-1.5`}>
                  <option value="">{t('debug.ratioDefault')}</option>
                  {['1:1','4:3','3:4','16:9','9:16','3:2','2:3','21:9'].map(r => <option key={r} value={r}>{r}</option>)}
                </select>
                <select value={imageResolution} onChange={e => setPanel({ imageResolution: e.target.value })}
                  className={`${fieldCls} px-2 py-1.5`}>
                  <option value="">{t('debug.resolutionDefault')}</option>
                  {['1k','2k','4k'].map(r => <option key={r} value={r}>{r}</option>)}
                </select>
              </>
            )}
          </div>
        )}

      </div>

      {agentsError && <div role="alert" className="px-4 py-2 text-sm text-amber-700 dark:text-amber-300">{t('reliability.partialFailure')}: {agentsError} <button className="underline" onClick={() => loadAgents({ force: true })}>{t('reliability.retry')}</button></div>}
      {/* ── 主体：Agent 模式下左侧智能体列表 + 右侧对话 ── */}
      <div className="tb-debug-body flex flex-nowrap flex-1 min-h-0 min-w-0">
        {(
          <AgentTabBar
            agents={playAgents}
            selectedAgent={selectedAgent}
            mainAgentId={mainAgentId}
            onSelect={(agent) => { setLoopTrial(null); setLoopTrialError(''); if (mode !== 'agent') setMode('agent'); switchAgent(agent); }}
            modelChat={{ active: mode === 'llm', onSelect: () => { setLoopTrial(null); setLoopTrialError(''); setMode('llm'); } }}
            loops={playLoops}
            selectedLoopId={loopTrial && !loopTrial.build ? loopTrial.id : ''}
            onSelectLoop={selectPlayLoop}
            onHireMore={() => navigate('/gateway', { state: { gatewayTab: 'community', communityMarket: true } })}
            onForgetCommunity={async (agent) => {
              try { await window.electronAPI?.agent?.forgetCommunity?.(agent.id); } catch { /* 移不掉就留着 */ }
              loadAgents();
            }}
            loading={loadingAgents && agents.length === 0}
            runningKeys={runningAgentKeys}
            meshDevices={showDev ? mesh.devices : null}
            onInstallCursorCli={() => installCursorCli({ confirm: true })}
            installingCursorCli={installingCursorCli}
            onLoginCursorCli={() => loginCursorCli({ confirm: true })}
            loggingInCursorCli={loggingInCursorCli}
          />
        )}

        {/* 对话与预览并排；预览宽度相对这一列计算，打开时约占一半 */}
        <div className="flex flex-nowrap flex-1 min-w-0 min-h-0 rounded-br-[var(--tb-radius-shell)] overflow-hidden">
        <div className="flex flex-col flex-1 min-w-0 min-h-0 tb-chat-well overflow-hidden">
      {/* ── Message list / Agent UI（井底略深，衬出气泡对比）── */}
      <div className="flex-1 overflow-y-auto px-4 pt-3 pb-4 space-y-4 min-h-0 tb-scroll-layer">
        {mode === 'llm' ? (
          /* LLM Mode: Chat messages */
          <>
        {conversation.length === 0 && (
          <div className="flex flex-col items-center justify-center h-full text-center text-zinc-400 dark:text-zinc-500 select-none">
            <p className="text-[14px] leading-normal max-w-sm">{imageMode ? t('debug.emptyImage') : t('debug.emptyChat2')}</p>
            {/* 点一个示例就填进输入框，改一改再发 */}
            <div className="mt-3 flex flex-wrap justify-center gap-2 max-w-md select-auto">
              {(imageMode ? ['debug.sampleImage1', 'debug.sampleImage2'] : ['debug.sampleChat1', 'debug.sampleChat2', 'debug.sampleChat3']).map(k => (
                <button key={k} type="button" onClick={() => { setPanel({ input: t(k) }); textareaRef.current?.focus(); }}
                  className="min-h-[36px] px-3 rounded-full border border-zinc-200 dark:border-zinc-700 bg-white/70 dark:bg-zinc-900/50 text-xs text-zinc-600 dark:text-zinc-300 hover:border-blue-300 hover:text-blue-600">
                  {t(k)}
                </button>
              ))}
            </div>
          </div>
        )}

        {conversation.map((msg, i) => (
          <div key={i} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div className="max-w-[75%]">
              {msg.error ? (
                <div className="bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-xl px-4 py-2.5 text-[14px] leading-normal text-red-600 dark:text-red-400">{msg.error}</div>
              ) : msg.role === 'assistant' && msg.images !== undefined ? (
                <div className="rounded-xl overflow-hidden tb-soft-bubble">
                  {msg.generating ? (
                    <div className="px-4 py-6 space-y-2">
                      <div className="h-3 w-28 rounded bg-zinc-200 dark:bg-zinc-700 animate-pulse" />
                      <div className="h-36 w-full max-w-xs rounded-lg bg-zinc-100 dark:bg-zinc-800 animate-pulse" />
                      <p className="text-xs text-zinc-400">{t('debug.generating')}</p>
                    </div>
                  ) : (() => {
                    const displayImages = (msg.images || []).filter(src => src && src !== B64_OMITTED);
                    const hasOmitted = (msg.images || []).some(src => src === B64_OMITTED);
                    if (displayImages.length > 0) {
                      return (
                    <div className="space-y-2 p-2">
                      {displayImages.map((src, j) => (
                        <PersistableGenImage key={j} src={src} t={t} onPreview={setLightbox} />
                      ))}
                      {hasOmitted && (
                        <p className="px-2 pb-1 text-xs text-zinc-400 dark:text-zinc-500">{t('debug.imageNotRestored')}</p>
                      )}
                    </div>
                      );
                    }
                    if (hasOmitted) {
                      return <div className="px-4 py-3 text-sm text-zinc-400 dark:text-zinc-500">{t('debug.imageNotRestored')}</div>;
                    }
                    return <div className="px-4 py-3 text-sm text-zinc-400 dark:text-zinc-500">{t('debug.noImage')}</div>;
                  })()}
                </div>
              ) : (
                <div
                  className={`relative group rounded-xl px-4 py-2.5 text-[14px] leading-normal select-text ${
                    msg.role === 'user'
                      ? 'bg-blue-600 text-white whitespace-pre-wrap'
                      : 'tb-soft-bubble text-zinc-900 dark:text-zinc-100'
                  }`}
                  onCopy={onMessageCopy}
                >
                  {!msg.streaming && (
                    <CopyMessageButton
                      text={msg.content || ''}
                      images={msg.images}
                      tone={msg.role === 'user' ? 'onBlue' : 'soft'}
                    />
                  )}
                  {msg.role === 'assistant' ? (
                    <>
                      <StreamMarkdownContent
                        content={msg.content || ''}
                        live={!!msg.streaming}
                        density="reading"
                        className="text-[14px] leading-normal"
                      />
                      {msg.streaming && (
                        <span className="animate-pulse text-blue-400 dark:text-blue-400 ml-0.5">▊</span>
                      )}
                    </>
                  ) : (
                    <>
                      {/* 用户附图缩略图（持久化后可能为占位） */}
                      {Array.isArray(msg.images) && msg.images.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 mb-1.5">
                          {msg.images.map((src, j) => (
                            <PersistableThumb
                              key={j}
                              src={src}
                              omittedLabel={t('debug.imageNotRestored')}
                              onPreview={setLightbox}
                            />
                          ))}
                        </div>
                      )}
                      {msg.content || null}
                    </>
                  )}
                </div>
              )}
              {msg.timing && (
                <p className="text-xs text-zinc-400 dark:text-zinc-400 mt-1 px-1 flex items-center gap-2">
                  <span>
                    {msg.timing.firstTokenMs != null ? t('debug.firstToken', { ms: msg.timing.firstTokenMs }) : ''}{t('debug.total', { ms: msg.timing.totalMs })}
                  </span>
                </p>
              )}
            </div>
          </div>
        ))}
        <div ref={messagesEndRef} />
          </>
        ) : (
          /* Agent Mode：右侧对话流。min-h-full 让长对话高出滚动区，手机上才能滚 */
          <div className="min-h-full flex flex-col">
            {isHubMode ? (
              /* 聚合入口：由主 Agent 编排 */
              !mainAgent ? (
                loadingAgents ? (
                  <div className="flex-1" />
                ) : (
                  <div className="flex-1 flex items-center justify-center text-center text-zinc-400 dark:text-zinc-500">
                    <p className="text-[14px] leading-normal">{t(loadingAgents ? 'reliability.sourceLoading' : 'debug.agent.noAgents')}</p>
                  </div>
                )
              ) : !conversationTurns.length && !currentUserPrompt && !currentUserImages.length && !taskSteps.length && !executing ? (
                <div className="flex-1 flex items-center justify-center text-center text-zinc-400 dark:text-zinc-500 px-6">
                  <div className="max-w-md">
                    <p className="text-[14px] leading-normal font-medium text-zinc-500 dark:text-zinc-400 mb-2">{t('debug.tabs.hub')}</p>
                    <p className="text-xs leading-normal mb-4">{t('debug.agent.hubEmpty')}</p>
                    <div className="flex items-center justify-center gap-2 text-sm">
                      <span className="text-zinc-500">{t('debug.agent.mainAgentColon')}</span>
                      <select
                        value={mainAgentId}
                        onChange={e => {
                          const agent = agents.find(a => a.id === e.target.value);
                          if (agent) setMainAgent(agent);
                        }}
                        className="bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-2 py-1 text-zinc-900 dark:text-zinc-100"
                      >
                        {agents.filter(a => a.type === 'cli' && a.installed !== false).map(a => (
                          <option key={a.id} value={a.id}>{a.name}</option>
                        ))}
                      </select>
                    </div>
                    <p className="text-xs text-zinc-400 mt-3">
                      {t('debug.agent.setMainHint')}
                    </p>
                  </div>
                </div>
              ) : (
                <ExecutionLog
                  conversationTurns={conversationTurns}
                  userPrompt={currentUserPrompt}
                  userImages={currentUserImages}
                  steps={taskSteps}
                  status={displayTaskStatus()}
                  result={taskResult}
                  task={currentTask}
                  agentName={t('debug.agent.mainSuffix', { name: mainAgent.name })}
                  delegations={delegations}
                  agentNames={agentNameMap}
                  onPreviewImage={setLightbox}
                  footer={turnFooter}
                  pushedByTask={pushedByTask}
                />
              )
            ) : selectedAgent?.id === 'cursor' && selectedAgent.installed === false ? (
              /* Cursor 缺 Agent CLI：默认展示一键安装引导 */
              <div className="flex-1 flex items-center justify-center text-center px-6">
                <div className="max-w-md space-y-3">
                  <p className="text-[14px] leading-normal font-medium text-zinc-700 dark:text-zinc-200">
                    {t('debug.agent.cursorInstallTitle')}
                  </p>
                  <p className="text-[14px] leading-normal text-zinc-500 dark:text-zinc-400">
                    {t('debug.agent.cursorInstallBody')}
                  </p>
                  {selectedAgent.idePresent && (
                    <p className="text-xs text-emerald-600 dark:text-emerald-400">
                      {t('debug.agent.cursorInstallIdeNote')}
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={installingCursorCli}
                    onClick={() => installCursorCli({ confirm: true })}
                    className="inline-flex items-center justify-center px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-sm font-medium disabled:opacity-60"
                  >
                    {installingCursorCli ? t('debug.tabs.installingCli') : t('debug.tabs.installCli')}
                  </button>
                  {cursorInstallError && (
                    <p className="text-xs text-red-500 dark:text-red-400">{cursorInstallError}</p>
                  )}
                  <p className="text-[11px] text-zinc-400 dark:text-zinc-500 font-mono break-all">
                    {t('debug.agent.cursorInstallManual')}
                  </p>
                  <p className="text-[11px] text-zinc-400 dark:text-zinc-500 font-mono break-all">
                    {t('debug.agent.cursorInstallManualWin')}
                  </p>
                </div>
              </div>
            ) : selectedAgent?.id === 'cursor' && selectedAgent.needsCliLogin ? (
              /* CLI 已装但未登录：IDE 登录不能替代 */
              <div className="flex-1 flex items-center justify-center text-center px-6">
                <div className="max-w-md space-y-3">
                  <p className="text-[14px] leading-normal font-medium text-zinc-700 dark:text-zinc-200">
                    {t('debug.agent.cursorNeedLoginTitle')}
                  </p>
                  <p className="text-[14px] leading-normal text-zinc-500 dark:text-zinc-400">
                    {t('debug.agent.cursorNeedLoginBody')}
                  </p>
                  <button
                    type="button"
                    disabled={loggingInCursorCli}
                    onClick={() => loginCursorCli({ confirm: true })}
                    className="inline-flex items-center justify-center px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-white text-sm font-medium disabled:opacity-60"
                  >
                    {loggingInCursorCli ? t('debug.tabs.loggingInCli') : t('debug.tabs.loginCli')}
                  </button>
                  {cursorInstallError && (
                    <p className="text-xs text-red-500 dark:text-red-400 whitespace-pre-wrap">{cursorInstallError}</p>
                  )}
                  <p className="text-[11px] text-zinc-400 dark:text-zinc-500 font-mono">
                    {t('debug.agent.cursorLoginManual')}
                  </p>
                </div>
              </div>
            ) : (
              <ExecutionLog
                conversationTurns={conversationTurns}
                userPrompt={currentUserPrompt}
                userImages={currentUserImages}
                steps={taskSteps}
                status={displayTaskStatus()}
                result={taskResult}
                task={currentTask}
                agentName={selectedAgent?.name}
                onPreviewImage={setLightbox}
                footer={turnFooter}
                pushedByTask={pushedByTask}
                strayPushes={strayPushes}
                externalAgent={isRemotePlaygroundAgent(selectedAgent) && !isCommunityPlaygroundAgent(selectedAgent)
                  ? { name: selectedAgent.name, intervalMs: selectedAgent.intervalMs || 0, lastSeenAt: selectedAgent.lastSeenAt || 0, receive: selectedAgent.receive || 'poll' }
                  : null}
              />
            )}
          </div>
        )}
      </div>

      {/* ── Input bar（毛玻璃；顶缘可拖调高）── */}
      <div className={`${chromeBottom} px-4 py-3${composerResizing ? ' select-none' : ''}`}>
        {/* 顶缘隐式拖拽热区：无蓝线/分割条，仅 cursor 提示可调高输入区 */}
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('debug.composerResize')}
          title={t('debug.composerResize')}
          onMouseDown={onComposerResizeStart}
          className="absolute left-0 right-0 top-0 h-2 -mt-1 z-50 cursor-row-resize bg-transparent"
        />
        {mode === 'llm' ? (
          <div className="space-y-2">
            {modelBlockReason && (
              <div className="flex items-center gap-3 rounded-lg border border-blue-200/70 dark:border-blue-900/50 bg-blue-50/70 dark:bg-blue-950/30 px-3 py-2 text-xs text-zinc-600 dark:text-zinc-300">
                <span className="flex-1">
                  {modelBlockReason === 'none' ? t('debug.noUsableModel') : t('debug.clientAuthModel')}
                </span>
                <button type="button" onClick={() => navigate('/providers')}
                  className="shrink-0 px-2.5 py-1 rounded-md bg-blue-600 text-white hover:bg-blue-700 transition-colors">
                  {t('debug.goProviders')}
                </button>
              </div>
            )}
            {/* 提示词模板 / 历史 */}
            <div className="flex gap-2 items-center flex-wrap">
              {(() => {
                // 图像模式只列图片类；对话模式只列文本类（缺省视为文本）。一个都没有就不显示这个下拉框
                const modePrompts = promptList.filter(p => {
                  const kind = p?.metadata?.promptKind === 'image' ? 'image' : 'text';
                  return imageMode ? kind === 'image' : kind === 'text';
                });
                if (!modePrompts.length) return null;
                return (
                  <select
                    value={selectedPromptId}
                    onChange={e => applyPromptSelection(e.target.value)}
                    title={t('debug.promptSelectTitle')}
                    className={`${fieldCls} px-2 py-1 max-w-[280px]`}
                  >
                    <option value="">{t('debug.promptNone')}</option>
                    {modePrompts.map(p => (
                      <option key={p.id} value={p.id}>{p.display_name || p.name}</option>
                    ))}
                  </select>
                );
              })()}
              <div className="ml-auto flex items-center gap-2 shrink-0">
                <button type="button" onClick={() => setLlmHistoryOpen(true)} className={ghostBtn}>
                  {t('debug.agent.history')}
                </button>
                {conversation.length > 0 && (
                  <button type="button" onClick={startNewLlmSession} disabled={sending} className={ghostBtn}>
                    {t('debug.agent.newSession')}
                  </button>
                )}
                {conversation.length > 0 && (
                  <button type="button" onClick={handleClearChat}
                    className="text-xs text-zinc-400 dark:text-zinc-500 hover:text-red-500 dark:hover:text-red-400 transition-colors px-1"
                    title={t('debug.clearChat')}>
                    {t('debug.clearChat')}
                  </button>
                )}
              </div>
            </div>
            {/* 待发附图缩略图（仅对话模式） */}
            {!imageMode && pendingImages.length > 0 && (
              <div className="flex flex-wrap gap-2 items-center">
                {pendingImages.map(p => (
                  <div key={p.id} className="relative group">
                    <img
                      src={p.dataUrl}
                      alt={p.name}
                      className="h-14 w-14 object-cover rounded-lg border border-zinc-200 dark:border-zinc-600"
                    />
                    <button
                      type="button"
                      onClick={() => removePendingImage(p.id)}
                      title={t('debug.removeImage')}
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-zinc-800 text-white text-xs leading-none opacity-80 hover:opacity-100"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
            {attachError && !imageMode && (
              <p className="text-xs text-red-500 dark:text-red-400">{attachError}</p>
            )}
            <div className="flex gap-2 items-end">
              {!imageMode && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={ATTACH_ACCEPT}
                    multiple
                    className="hidden"
                    onChange={e => {
                      addAttachFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={sending || pendingImages.length >= ATTACH_MAX_COUNT}
                    title={t('debug.attachImage')}
                    className={`${ghostBtn} w-9 h-9 shrink-0 flex items-center justify-center`}
                  >
                    {/* 回形针图标：选图附图 */}
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                    </svg>
                  </button>
                </>
              )}
              <textarea
                ref={textareaRef}
                value={input}
                onChange={handleInputChange}
                onKeyDown={handleKeyDown}
                onPaste={handleComposerPaste}
                placeholder={(imageMode ? t('debug.inputImagePh2') : t('debug.inputChatPh2')) + (SEND_KEY ? t('debug.sendKeyHint', { key: SEND_KEY }) : '')}
                rows={2}
                style={{ resize: 'none', height: composerTextH, minHeight: COMPOSER_H_MIN }}
                className={composerField}
              />
              <button
                type="button"
                onClick={handleSend}
                disabled={
                  sending
                  || !model
                  || !effectiveBase
                  || !!modelBlockReason
                  || (imageMode ? !input.trim() : (!input.trim() && pendingImages.length === 0))
                }
                className={`${primaryBtn} w-9 h-9`}
              >
                {sending
                  ? <span className="w-3.5 h-3.5 rounded-sm bg-white/70 animate-pulse" />
                  : <span className="text-white text-sm">↑</span>}
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            {/* 工作目录 + 历史 / 新会话：始终可见 */}
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              {/* 同一个智能体有多台设备：在这里换，不在左侧列表里各占一行 */}
              {deviceVariants && (
                <label className="shrink-0 inline-flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400" title={t('mobile.chat.device')}>
                  <span className="shrink-0">{t('debug.agent.device')}</span>
                  <select
                    value={execAgent?.id || ''}
                    onChange={(e) => { setPlayDeviceId(e.target.value); setMeshWorkspace(''); }}
                    disabled={executing || taskCanStop}
                    className="tb-soft-field text-xs px-2 py-1 rounded-lg max-w-[10rem]"
                    aria-label={t('mobile.chat.device')}
                  >
                    {deviceVariants.map((v) => {
                      const name = v.mesh?.device?.label || t('debug.mesh.self');
                      const off = v.mesh && !v.mesh.device?.online;
                      return <option key={v.id} value={v.id}>{off ? `${name} · ${t('mesh.statusOffline')}` : name}</option>;
                    })}
                  </select>
                </label>
              )}
              {/* 在我的其他设备上执行：用那台设备的工作区，本机目录用不上 */}
              {execAgent?.mesh ? (() => {
                const dev = mesh.devices.find(d => d.device_id === execAgent.mesh.device.device_id);
                const wss = dev?.workspaces || [];
                return (
                  <span className="flex-1 min-w-0 flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400" title={t('mesh.runsOnDeviceHint')}>
                    <span className="shrink-0">{t('mesh.runsOnDeviceIn', { name: execAgent.mesh.device.label })}</span>
                    <select value={meshWorkspace} onChange={(e) => setMeshWorkspace(e.target.value)} disabled={executing || taskCanStop}
                      className="tb-soft-field text-xs px-2 py-1 rounded-lg min-w-0 max-w-[14rem]" aria-label={t('mesh.workspacePick')}>
                      <option value="">{t('mesh.workspaceDefault')}{wss.find(w => w.default) ? `（${wss.find(w => w.default).name}）` : ''}</option>
                      {wss.map(w => <option key={w.name} value={w.name}>{w.name}{w.repo ? ` · ${w.repo}` : ''}</option>)}
                    </select>
                  </span>
                );
              })() : (<>
              <button
                type="button"
                onClick={pickWorkingDir}
                disabled={!activeAgent || executing || taskCanStop}
                title={t('debug.agent.pickDirHint')}
                className={ghostBtn}
              >
                {t('debug.agent.pickDir')}
              </button>
              {isHubMode && mainAgent && (
                <span className="shrink-0 text-[11px] text-zinc-500 dark:text-zinc-400">
                  {t('debug.agent.mainShort', { name: mainAgent.name })}
                </span>
              )}
              {agentWorkingDir ? (
                <span className="group/dir relative flex-1 min-w-[16rem] basis-[16rem]">
                  <button
                    type="button"
                    onClick={() => openLocalPath(agentWorkingDir)}
                    title={agentWorkingDir}
                    className="block w-full min-w-0 break-all text-xs font-mono text-left text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
                  >
                    <span className="font-sans font-medium text-zinc-700 dark:text-zinc-200">
                      {workingDirBasename(agentWorkingDir)}
                    </span>
                    <span className="text-zinc-400 dark:text-zinc-500 ml-1.5">{agentWorkingDir}</span>
                  </button>
                  {/* 路径被截断时，悬停显示完整目录（按钮自身 overflow 会裁掉内部提示） */}
                  <span
                    role="tooltip"
                    className="pointer-events-none absolute left-0 bottom-full z-50 mb-1 hidden max-w-[70vw] group-hover/dir:block whitespace-normal break-all rounded-md bg-zinc-900 px-2 py-1 text-[11px] font-mono leading-snug text-white shadow-lg dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    {agentWorkingDir}
                  </span>
                </span>
              ) : (
                <span className="flex-1 min-w-[16rem] basis-[16rem] break-all text-xs font-mono text-zinc-400 dark:text-zinc-500">
                  {t('debug.agent.noWorkingDir')}
                </span>
              )}
              </>)}
              {!communityAgent && agentRouteApp ? (
                <div className="shrink-0 w-full sm:w-[200px] min-w-0" title={t('debug.agent.modelPick')}>
                  <RouteSelect
                    compact
                    multi={!!agentRouteApp.route_multi_select}
                    value={routeSelectValue(agentRouteApp.route_id, agentAvailableModels, agentSceneRoutes)}
                    values={(agentRouteApp.route_ids?.length ? agentRouteApp.route_ids : (agentRouteApp.route_id ? [agentRouteApp.route_id] : []))
                      .map(id => routeSelectValue(id, agentAvailableModels, agentSceneRoutes))}
                    routes={agentSceneRoutes}
                    availableModels={agentAvailableModels}
                    t={t}
                    disabled={executing || taskCanStop || savingAgentModel || !activeAgent}
                    onChange={(val) => changeAgentRoute(agentRouteApp, val)}
                  />
                </div>
              ) : usesCursorModel && cursorModelOptions.length ? (
                <select
                  aria-label={t('debug.agent.modelPick')}
                  title={t('debug.agent.usingModel', {
                    model: cursorModelOptions.find(m => m.id === cursorModelId)?.name || cursorModelId,
                  })}
                  value={cursorModelId}
                  disabled={executing || taskCanStop || savingAgentModel || !activeAgent}
                  onChange={(e) => changeCursorModel(e.target.value)}
                  className="shrink-0 max-w-[220px] truncate text-[11px] font-medium text-zinc-700 dark:text-zinc-200 bg-zinc-100/80 dark:bg-zinc-800/80 border border-zinc-200/80 dark:border-white/10 rounded-md px-1.5 py-0.5 outline-none disabled:opacity-40"
                >
                  {cursorModelOptions.map(m => (
                    <option key={m.id} value={m.id}>{m.name}</option>
                  ))}
                </select>
              ) : !communityAgent && activeAgentModelLabel ? (
                <span
                  title={t('debug.agent.usingModel', { model: activeAgentModelLabel })}
                  className="shrink-0 max-w-[220px] truncate text-[11px] font-medium text-zinc-600 dark:text-zinc-300 px-1.5 py-0.5 rounded-md bg-zinc-100/80 dark:bg-zinc-800/80"
                >
                  {activeAgentModelLabel}
                </span>
              ) : null}
              <button type="button" onClick={() => setHistoryOpen(true)} className={`${ghostBtn} ml-auto`}>
                {t('debug.agent.history')}
              </button>
              {(conversationTurns.length > 0 || currentUserPrompt || currentUserImages.length > 0 || taskSteps.length > 0 || executing || taskCanStop) && (
                <button type="button" onClick={startNewAgentSession} className={ghostBtn}>
                  {t('debug.agent.newSession')}
                </button>
              )}
            </div>
            {dirError && <p className="text-xs text-red-500 dark:text-red-400">{dirError}</p>}

            {/* 待发附件：图片缩略图，其它文件显示文件名 */}
            {pendingImages.length > 0 && (
              <div className="flex flex-wrap gap-2 items-center">
                {pendingImages.map(p => (
                  <div key={p.id} className="relative group">
                    {p.kind === 'file' ? (
                      <div
                        title={p.name}
                        className="flex items-center h-8 max-w-[14rem] pl-2 pr-1 rounded-lg border border-zinc-200 dark:border-zinc-600 bg-zinc-50 dark:bg-zinc-800 text-xs text-zinc-700 dark:text-zinc-200"
                      >
                        <span className="truncate">{p.name}</span>
                      </div>
                    ) : (
                      <img
                        src={p.dataUrl}
                        alt={p.name}
                        className="h-14 w-14 object-cover rounded-lg border border-zinc-200 dark:border-zinc-600"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => removePendingImage(p.id)}
                      title={p.kind === 'file' ? t('debug.removeFile') : t('debug.removeImage')}
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-zinc-800 text-white text-xs leading-none opacity-80 hover:opacity-100"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
            {attachError && (
              <p className="text-xs text-red-500 dark:text-red-400">{attachError}</p>
            )}

            {mention.panel}
            <div
              className="flex gap-2 items-end"
              onDragOver={e => {
                const types = e.dataTransfer?.types;
                if (types && [...types].includes('Files')) e.preventDefault();
              }}
              onDrop={e => {
                const dropped = e.dataTransfer?.files;
                if (!dropped?.length || !activeAgent || taskCanStop) return;
                e.preventDefault();
                addAttachFiles(dropped);
              }}
            >
              {/* Agent 不限制类型：位图走视觉，其它文件落盘后把路径交给智能体 */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={e => {
                  addAttachFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                onClick={openAgentFilePicker}
                disabled={!activeAgent || taskCanStop || pendingImages.length >= ATTACH_MAX_COUNT}
                title={t('debug.attachFile')}
                className={`${ghostBtn} w-9 h-9 shrink-0 flex items-center justify-center`}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
              </button>
              <textarea
                ref={agentTextareaRef}
                value={agentPrompt}
                {...mention.events}
                onPaste={handleComposerPaste}
                onKeyDown={e => {
                  if (mention.keyDown(e) || e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    if (!taskCanStop && (activeAgent || mention.selected) && (agentPrompt.trim() || pendingImages.length > 0)) executeAgent();
                  }
                }}
                disabled={!activeAgent && !allAgents.length}
                // 智能体路由用完整提示：默认策略执行，也可 @ 指派；直连某个智能体不显示
                placeholder={!activeAgent
                  ? t('debug.agent.needAgent')
                  : ((isHubMode
                    ? mention.hint
                    : t('debug.agent.directPlaceholder', { name: selectedAgent.name })
                      // 社区智能体：发之前就知道要花积分
                      + (isCommunityPlaygroundAgent(selectedAgent) ? t('debug.agent.communityCostHint') : ''))
                    + (SEND_KEY ? t('debug.sendKeyHint', { key: SEND_KEY }) : ''))
                }
                rows={2}
                style={{ resize: 'none', height: composerTextH, minHeight: COMPOSER_H_MIN }}
                className={`${composerField} resize-none`}
              />
              {taskCanStop ? (
                <button type="button" onClick={cancelAgent}
                  className="shrink-0 px-4 h-9 bg-red-600 hover:bg-red-500 text-white rounded-lg flex items-center justify-center gap-2 transition-[transform,colors] duration-100 active:scale-[0.97]">
                  <span className="w-3 h-3 bg-white rounded-sm" />
                  <span className="text-sm">{t('debug.agent.stop')}</span>
                </button>
              ) : canResumeContinue ? (
                <button type="button" onClick={continueInterruptedAgent} title={t('debug.agent.continueTitle')}
                  className={`${primaryBtn} px-4 h-9`}>
                  <span className="text-sm">{t('debug.agent.continue')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => executeAgent()}
                  disabled={mention.selected?.invalid || (!activeAgent && !mention.selected) || (!(mention.selected?.body ?? agentPrompt).trim() && pendingImages.length === 0)}
                  className={`${primaryBtn} px-4 h-9`}
                >
                  <span className="text-sm">{t('debug.agent.execute')}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      </div>

      {/* 右侧：文件夹 / 文本 / 图片预览，与对话对半 */}
      <LocalFilePreviewHost />
        </div>
      </div>

      {/* ── 历史会话 ── */}
      <LlmSessionHistoryPanel
        open={llmHistoryOpen && mode === 'llm'}
        onClose={() => setLlmHistoryOpen(false)}
        onRestore={restoreLlmSession}
      />
      <AgentSessionHistoryPanel
        key={agentSessionKey(selectedAgent)}
        open={historyOpen && mode === 'agent'}
        onClose={() => setHistoryOpen(false)}
        agentKey={agentSessionKey(selectedAgent)}
        agentLabel={isHubMode ? t('debug.agent.hubLabel', { name: mainAgent?.name || '' }) : selectedAgent?.name}
        listAgentId={isHubMode ? mainAgent?.id : selectedAgent?.id}
        onRestore={restoreHistorySession}
        onDeleted={forgetOpenSessionIfDeleted}
      />

      {/* 全屏预览挂到 body；须 electron-no-drag，否则顶部拖拽条会吞掉关闭点击 */}
      {lightbox && createPortal(
        <div className="electron-no-drag fixed inset-0 z-[9999]" role="dialog" aria-modal="true">
          {/* 独立遮罩层：整屏可点关闭 */}
          <button
            type="button"
            className="electron-no-drag absolute inset-0 bg-black/85 border-0 cursor-default"
            onClick={() => setLightbox(null)}
            aria-label={t('debug.preview.close')}
          />
          {/* 关闭钮避开顶部 h-11 拖拽热区（App.jsx electron-drag） */}
          <button
            type="button"
            onClick={() => setLightbox(null)}
            className="electron-no-drag fixed top-12 right-4 z-[10001] w-11 h-11 rounded-full bg-zinc-900/80 text-white text-xl leading-none flex items-center justify-center hover:bg-zinc-800 border border-white/20 shadow-lg"
            aria-label={t('debug.preview.close')}
          >
            ✕
          </button>
          <div className="relative z-[10000] flex h-full w-full items-center justify-center p-6 pt-16 pointer-events-none">
            <img
              src={lightbox}
              alt="preview"
              className="max-w-full max-h-full object-contain pointer-events-auto shadow-2xl"
            />
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
