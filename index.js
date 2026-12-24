/**
 * Token 翻页卡片 — DeepSeek Harness 插件 · Host 半边
 *
 * 两张卡片的口径（按用户定义）：
 *  - 「本次对话」= 一问一答：当前（最近一轮）turn 内所有模型调用的用量之和，从 turn/start 起算；新一轮提问自动归零重计
 *  - 「全部对话」= 这一页对话：Client 直接读宿主的 `tokenUsage` 投影（与输入框下方的用量胶囊同一数据源），Host 不经手
 *
 * Host 负责：
 *  1. 按会话事件折叠出当前一轮（一问一答）的已结算用量；在线会话读内存日志，冷会话打开一次日志即可
 *  2. 监听 `agent/assistant-stream`，对正在生成的回复按流式字数实时估算 token，随帧下发（结算后由真实用量替代）
 *  3. 同源路由 `/dsh-local-token-flap/usage?session=<id>`：
 *     - `Accept: text/event-stream` → SSE 实时推送（用量 / 估算变化即推一帧，每 20 秒整帧重同步兼保活）
 *     - 其它 GET → 一次性 JSON 快照
 *
 * 兼容：DSH 0.3.x（需要 sessionProjections / sessionQuery 服务）。
 */

export const inject = ['sessionProjections', 'sessionQuery'];

const ROUTE = '/dsh-local-token-flap/usage';
const KEY = 'tokenUsage';
const PUBLISH_MIN_INTERVAL_MS = 80;
const RESYNC_MS = 20000;
/** 流式估算：中文约 0.6 token/字，其它约 0.3 token/字符（与 DeepSeek 文档的经验值一致） */
const CJK_TOKENS_PER_CHAR = 0.6;
const OTHER_TOKENS_PER_CHAR = 0.3;
const CJK_RE = /[\u3000-\u303f\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g;

const zero = () => ({ uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/** 提供方上报的 TokenUsage（inputTokens / outputTokens …）→ 四桶 */
function fromUsage(usage) {
  if (!usage) return zero();
  return {
    uncachedInputTokens: num(usage.inputTokens),
    outputTokens: num(usage.outputTokens),
    cacheReadTokens: num(usage.cacheReadTokens),
    cacheWriteTokens: num(usage.cacheWriteTokens),
  };
}

function addInto(target, buckets) {
  target.uncachedInputTokens += buckets.uncachedInputTokens;
  target.outputTokens += buckets.outputTokens;
  target.cacheReadTokens += buckets.cacheReadTokens;
  target.cacheWriteTokens += buckets.cacheWriteTokens;
}

function subFrom(target, buckets) {
  target.uncachedInputTokens -= buckets.uncachedInputTokens;
  target.outputTokens -= buckets.outputTokens;
  target.cacheReadTokens -= buckets.cacheReadTokens;
  target.cacheWriteTokens -= buckets.cacheWriteTokens;
}

function sameBuckets(a, b) {
  return a.uncachedInputTokens === b.uncachedInputTokens
    && a.outputTokens === b.outputTokens
    && a.cacheReadTokens === b.cacheReadTokens
    && a.cacheWriteTokens === b.cacheWriteTokens;
}

const totalOf = (b) => b.uncachedInputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens;

/** 流式输出字数 → token 估算（只用于生成中的实时显示，结算后以提供方上报的真实用量为准） */
export function estimateStreamTokens(text) {
  if (!text) return 0;
  const cjk = (text.match(CJK_RE) || []).length;
  const other = text.length - cjk;
  return Math.round(cjk * CJK_TOKENS_PER_CHAR + other * OTHER_TOKENS_PER_CHAR);
}

/** 与 @deepseek-ai/dsh-token-meter 的 tokenUsage 折叠语义一致：取一次 assistant 结算里最后一个 usage 样本 */
function lastUsageSample(event) {
  const data = event.data || {};
  if (event.type === 'assistant/message' && data.usage !== undefined && data.usage !== null) return data.usage;
  const stream = data.stream;
  if (!Array.isArray(stream)) return undefined;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (record && record.type === 'chunk' && record.chunk && record.chunk.type === 'usage') return record.chunk.usage;
  }
  return undefined;
}

/**
 * 从事件序列折叠用量（与 token-meter 的 tokenUsage 单元同语义）。
 * `inheritedCount` 之前的事件属于 fork 继承前缀：只用于维护「同一步内替换样本」的状态，不计入总量。
 */
export function foldUsage(events, inheritedCount) {
  const cut = typeof inheritedCount === 'number' && Number.isFinite(inheritedCount) ? inheritedCount : 0;
  const totals = zero();
  let last = null;
  for (const event of events) {
    if (!event || typeof event.seq !== 'number') continue;
    const own = event.seq > cut;
    if (event.type === 'llm/retry-started') {
      if (last && last.turn === event.data.turn && last.step === event.data.step) last = null;
      continue;
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') continue;
    const sample = lastUsageSample(event);
    if (!sample) continue;
    const buckets = fromUsage(sample);
    const { turn, step } = event.data;
    const previous = last && last.turn === turn && last.step === step ? last : null;
    if (previous && sameBuckets(previous.buckets, buckets)) continue;
    if (previous && previous.counted) subFrom(totals, previous.buckets);
    if (own) addInto(totals, buckets);
    last = { turn, step, buckets, counted: own };
  }
  return totals;
}

/**
 * 最近一轮（一问一答）的已结算用量：取日志里最后一个 turn/start 的轮次，只折叠该轮的事件。
 * 没有任何一轮时返回 null。
 */
export function turnUsageOf(events, inheritedCount) {
  const cut = typeof inheritedCount === 'number' && Number.isFinite(inheritedCount) ? inheritedCount : 0;
  let turn = -1;
  for (const event of events) {
    if (!event || typeof event.seq !== 'number' || event.seq <= cut) continue;
    if (event.type === 'turn/start' && event.data && typeof event.data.turn === 'number' && event.data.turn > turn) {
      turn = event.data.turn;
    }
  }
  if (turn < 0) return null;
  const buckets = foldUsage(events.filter((event) => event && event.data && event.data.turn === turn), cut);
  return { turn, tokens: totalOf(buckets), buckets };
}

export function apply(ctx) {
  const logger = ctx.logger || console;
  /** 正在生成的会话：sessionId → { attemptId, text }（流式估算，结算或放弃后清除） */
  const live = new Map();
  /** 各会话最近一轮的已结算用量：sessionId → { turn, tokens, buckets } */
  const turns = new Map();
  const subscribers = new Set();
  const streams = new Set();
  let revision = 0;
  let publishTimer = null;

  const warn = (what, error) => {
    logger.warn(`token-flap: ${what}: ${String(error && error.message ? error.message : error)}`);
  };

  const snapshotOf = (sessionId) => {
    const entry = sessionId ? live.get(sessionId) : undefined;
    const turn = sessionId ? turns.get(sessionId) || null : null;
    return {
      ok: true,
      revision,
      turn,
      live: entry ? estimateStreamTokens(entry.text) : 0,
      updatedAt: Date.now(),
    };
  };

  const emit = () => {
    if (publishTimer) {
      clearTimeout(publishTimer);
      publishTimer = null;
    }
    revision += 1;
    for (const listener of Array.from(subscribers)) {
      try {
        listener(revision);
      } catch (error) {
        warn('listener failed', error);
      }
    }
  };

  const publishSoon = () => {
    if (publishTimer) return;
    publishTimer = setTimeout(emit, PUBLISH_MIN_INTERVAL_MS);
  };

  /** 在线会话：直接从内存日志折叠最近一轮 */
  const refreshTurn = (session) => {
    try {
      const inherited = typeof session.inheritedEventCount === 'number' ? session.inheritedEventCount : 0;
      const usage = turnUsageOf(session.snapshotEvents(), inherited);
      if (usage) turns.set(session.id, usage);
    } catch (error) {
      warn(`turn fold failed for ${session.id}`, error);
    }
  };

  /** 冷会话（刚被打开、尚未进入 store）：打开一次日志折叠后缓存 */
  const ensureTurn = async (sessionId, signal) => {
    const running = ctx.get('sessions');
    const active = running && typeof running.get === 'function' ? running.get(sessionId) : undefined;
    if (active) {
      refreshTurn(active);
      return;
    }
    if (turns.has(sessionId)) return;
    const observation = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal });
    try {
      const inherited = typeof observation.inheritedEventCount === 'number' ? observation.inheritedEventCount : 0;
      const usage = turnUsageOf(observation.events, inherited);
      if (usage) turns.set(sessionId, usage);
    } finally {
      if (observation && typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]();
    }
  };

  // 已结算用量变化（每步落盘）或轮次边界变化（新一轮开始归零）时重算最近一轮
  ctx.effect(
    () => ctx.sessionProjections.onChanged((session, key) => {
      if (!session || (key !== KEY && key !== 'turnBoundary')) return;
      refreshTurn(session);
      publishSoon();
    }),
    'token-flap:onChanged',
  );

  ctx.on('session/created', (session) => {
    if (!session) return;
    refreshTurn(session);
    publishSoon();
  });

  // 正在生成的回复：按流式 chunk 累积文本并实时估算 token；start 重置、end（结算或放弃）清除
  ctx.on('agent/assistant-stream', (payload) => {
    const agent = payload && payload.agent;
    const frame = payload && payload.frame;
    if (!agent || !frame) return;
    const id = agent.id;
    if (frame.type === 'start') {
      live.set(id, { attemptId: frame.attemptId, text: '' });
      publishSoon();
      return;
    }
    if (frame.type === 'end') {
      if (live.delete(id)) publishSoon();
      return;
    }
    if (frame.type !== 'chunk') return;
    let entry = live.get(id);
    if (!entry || entry.attemptId !== frame.attemptId) {
      // 插件在生成中途加载时没收到 start：从当前 chunk 起算
      entry = { attemptId: frame.attemptId, text: '' };
      live.set(id, entry);
    }
    const chunk = frame.chunk;
    if (!chunk) return;
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      if (typeof chunk.text === 'string' && chunk.text) entry.text += chunk.text;
    } else if (chunk.type === 'tool-call-delta') {
      if (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta) entry.text += chunk.argumentsDelta;
    } else {
      return;
    }
    publishSoon();
  });

  ctx.effect(
    () => () => {
      if (publishTimer) {
        clearTimeout(publishTimer);
        publishTimer = null;
      }
    },
    'token-flap:timers',
  );

  const subscribe = (listener) => {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  };

  const jsonHeaders = () => ({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });

  const serve = (req, res) => {
    const sessionId = (() => {
      try {
        return new URL(req.url, 'http://localhost').searchParams.get('session') || undefined;
      } catch (error) {
        return undefined;
      }
    })();
    if (req.method === 'HEAD') {
      res.writeHead(200, jsonHeaders());
      res.end();
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { ...jsonHeaders(), Allow: 'GET, HEAD' });
      res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
      return;
    }
    const accept = String(req.headers.accept || '');
    if (!accept.includes('text/event-stream')) {
      res.writeHead(200, jsonHeaders());
      res.end(JSON.stringify(snapshotOf(sessionId)));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let open = true;
    let resync = null;
    let unsubscribe = () => {};
    const cleanup = () => {
      if (!open) return;
      open = false;
      if (resync) clearInterval(resync);
      unsubscribe();
      streams.delete(res);
      // 结束响应而不是只停止写入：浏览器 EventSource 看到 EOF 才会重连（插件重载后接到新实例）
      try {
        res.end();
      } catch {
        /* 连接已断 */
      }
    };
    const write = (chunk) => {
      if (!open) return;
      try {
        res.write(chunk);
      } catch {
        cleanup();
      }
    };
    const frame = () => write(`data: ${JSON.stringify(snapshotOf(sessionId))}\n\n`);
    streams.add(res);
    write('retry: 3000\n\n');
    res.on('close', cleanup);
    res.on('error', cleanup);
    req.on('error', cleanup);
    ctx.effect(() => cleanup, 'token-flap:stream');
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    Promise.resolve()
      .then(() => (sessionId ? ensureTurn(sessionId, abort.signal) : undefined))
      .catch((error) => {
        if (!abort.signal.aborted) warn(`turn read failed for ${sessionId}`, error);
      })
      .then(() => {
        if (!open) return;
        frame();
        unsubscribe = subscribe(() => frame());
        // 定期整帧重同步：既做保活，也让漏掉变更通知的页面在 RESYNC_MS 内自愈
        resync = setInterval(frame, RESYNC_MS);
      });
  };

  const endStreams = () => {
    for (const res of Array.from(streams)) {
      try {
        res.end();
      } catch {
        /* 已断开 */
      }
    }
    streams.clear();
  };

  // webServer 为可选依赖：用 inject 等它就绪再注册路由，缺失时卡片保持未连接
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => {
        const dispose = webCtx.webServer.register({ kind: 'exact', path: ROUTE, handler: serve });
        return () => {
          dispose();
          endStreams();
        };
      }, 'token-flap:route');
    });
  } else {
    const web = ctx.get('webServer');
    if (web && typeof web.register === 'function') {
      ctx.effect(() => {
        const dispose = web.register({ kind: 'exact', path: ROUTE, handler: serve });
        return () => {
          dispose();
          endStreams();
        };
      }, 'token-flap:route');
    } else {
      logger.warn('token-flap: webServer unavailable; the cards will stay offline');
    }
  }
}
