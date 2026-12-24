/**
 * Token 翻页卡片 — DeepSeek Harness 插件 · Client 半边
 *
 * 在会话页头右侧（conversation.session.header.utilities 槽位）并排显示两张机械翻页卡片：
 *  - 「本次对话」= 一问一答：当前这一轮（turn/start 起）所有模型调用的用量，由 Host 按会话日志折叠，
 *    加上按流式输出实时估算的 token —— 模型一边生成，数字一边滚动；新一轮提问自动归零
 *  - 「全部对话」= 这一页对话：整段会话的累计用量，直接读宿主的 tokenUsage 投影（与输入框下方的用量胶囊同源），同样加上实时估算
 * 数字按中文计量单位显示：不足 1 万显示整数，之后「xxxx.xx万」，到 1 亿切「x.xx亿」，到 1 万亿切「x.xx万亿」；
 * 不使用 K / M / B。翻页片相距 4 格以内逐格连翻，更远一次翻到位；悬停可看精确数值与输入 / 缓存 / 输出明细。
 *
 * 可调开关见 OPTIONS；界面文案见 TEXT（经 Client locale 服务注册到命名空间 token-flap）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-token-flap',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const PKG = 'dsh-token-flap';
    const NS = 'token-flap';
    const ROUTE = '/dsh-local-token-flap/usage';
    /** 与 Host 半边的整帧重同步周期保持一致（index.js 的 RESYNC_MS） */
    const RESYNC_MS = 20000;

    /** 可调开关 */
    const OPTIONS = {
      decimals: 2, // 万 / 亿 模式下保留的小数位
      flipMs: 160, // 单片翻页时长（整次翻页 = 2 × flipMs）
      showLabels: true, // 卡片左侧的「本次对话 / 全部对话」标签
      statusDot: true, // 标签旁的同步状态点
      liveEstimate: true, // 生成中按流式字数实时估算并滚动显示（false 则只在每步结算后更新）
    };

    const INT_TILES = 4;
    const TILE = { digitWidth: 13, unitWidth: 24, height: 24 };
    const SPIN_MS = 100; // 逐格连翻（如 3→4→5→6）时的单片时长
    const MAX_SPIN = 4; // 相距不超过 4 格就逐格翻，更远一次翻到位

    const FONT_MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, "JetBrains Mono", "Courier New", monospace';
    const FONT_UI = '-apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

    const TEXT = {
      zh: {
        'card.turn': '本次对话',
        'card.turn.short': '本',
        'card.session': '全部对话',
        'card.session.short': '全',
        'tip.turn': '本轮问答（一问一答）共消耗 {total} 个 token（精确 {exact} · 输入 {input} · 缓存读 {cacheRead} · 缓存写 {cacheWrite} · 输出 {output}）',
        'tip.session': '本页对话全部轮次共消耗 {total} 个 token（精确 {exact} · 输入 {input} · 缓存读 {cacheRead} · 缓存写 {cacheWrite} · 输出 {output}）',
        'tip.live': '；另有正在生成的约 {live} 个 token（实时估算）',
        'tip.noTurn': '还没有开始问答，发出第一条消息后开始计数',
        'label.turn': '本轮问答 {amount} token',
        'label.session': '本页对话 {amount} token',
        'status.waiting': '等待用量数据',
        'status.live': '实时同步',
        'status.generating': '正在生成，实时估算中',
        'status.stale': '连接中断，正在重连',
        'status.offline': '暂无数据',
      },
      en: {
        'card.turn': 'This turn',
        'card.turn.short': 'T',
        'card.session': 'This chat',
        'card.session.short': 'All',
        'tip.turn': 'This question-and-answer turn used {total} tokens (exact {exact} · input {input} · cache read {cacheRead} · cache write {cacheWrite} · output {output})',
        'tip.session': 'Every turn on this page used {total} tokens (exact {exact} · input {input} · cache read {cacheRead} · cache write {cacheWrite} · output {output})',
        'tip.live': '; plus about {live} tokens still being generated (live estimate)',
        'tip.noTurn': 'No turn yet; counting starts with your first message',
        'label.turn': 'This turn {amount} tokens',
        'label.session': 'This chat {amount} tokens',
        'status.waiting': 'Waiting for usage',
        'status.live': 'Live',
        'status.generating': 'Generating, estimating live',
        'status.stale': 'Reconnecting',
        'status.offline': 'No data yet',
      },
    };

    /** 计量单位表：中文按 万 / 亿 / 万亿；其它语言回退 K / M / B / T */
    const UNITS = {
      zh: [
        { base: 1, label: '' },
        { base: 1e4, label: '万' },
        { base: 1e8, label: '亿' },
        { base: 1e12, label: '万亿' },
      ],
      en: [
        { base: 1, label: '' },
        { base: 1e3, label: 'K' },
        { base: 1e6, label: 'M' },
        { base: 1e9, label: 'B' },
        { base: 1e12, label: 'T' },
      ],
    };

    const CSS = `
@keyframes tf-flip-top { from { transform: rotateX(0deg); } to { transform: rotateX(-90deg); } }
@keyframes tf-flip-bottom { from { transform: rotateX(90deg); } to { transform: rotateX(0deg); } }
@keyframes tf-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.tf-root { display: flex; align-items: center; gap: 8px; }
.tf-card { display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 8px; border-radius: 8px; box-sizing: border-box; flex: none; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); outline: none; }
.tf-card:focus-visible { box-shadow: 0 0 0 2px var(--dsw-alias-brand-primary); }
.tf-card[data-state="stale"] .tf-row, .tf-card[data-state="offline"] .tf-row { opacity: 0.6; }
.tf-label { font-size: 11px; line-height: 1; font-weight: 600; letter-spacing: 0.02em; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.tf-label-short { display: none; }
.tf-status { width: 6px; height: 6px; border-radius: 50%; flex: none; }
.tf-card[data-state="scanning"] .tf-status, .tf-card[data-flowing="1"] .tf-status { animation: tf-pulse 1.2s ease-in-out infinite; }
.tf-card[data-flowing="1"] { border-color: var(--dsw-alias-brand-primary); }
.tf-row { display: flex; align-items: center; gap: 2px; transition: opacity 200ms ease; }
.tf-dot { width: 3px; height: 3px; border-radius: 50%; background: var(--dsw-alias-label-secondary); margin: 0 1px 5px; flex: none; }
.tf-flap { position: relative; display: block; flex: none; overflow: hidden; perspective: 120px; border-radius: 3px; }
.tf-half { position: absolute; left: 0; width: 100%; height: 50%; overflow: hidden; display: block; }
.tf-half-top { top: 0; border-radius: 3px 3px 0 0; }
.tf-half-bottom { bottom: 0; border-radius: 0 0 3px 3px; }
.tf-glyph { position: absolute; left: 0; width: 100%; height: 200%; display: flex; align-items: center; justify-content: center; line-height: 1; }
.tf-half-top > .tf-glyph { top: 0; }
.tf-half-bottom > .tf-glyph { bottom: 0; }
.tf-static-top { z-index: 1; }
.tf-static-bottom { z-index: 0; }
.tf-anim-top { z-index: 3; transform-origin: 50% 100%; backface-visibility: hidden; animation: tf-flip-top var(--tf-flip-ms, 150ms) ease-in forwards; }
.tf-anim-bottom { z-index: 3; transform-origin: 50% 0; backface-visibility: hidden; transform: rotateX(90deg); animation: tf-flip-bottom var(--tf-flip-ms, 150ms) ease-out var(--tf-flip-ms, 150ms) forwards; }
.tf-seam { position: absolute; left: 0; right: 0; top: 50%; height: 1px; margin-top: -0.5px; background: rgba(0, 0, 0, 0.6); z-index: 4; pointer-events: none; }
.tf-seam::after { content: ''; position: absolute; left: 0; right: 0; top: 1px; height: 1px; background: rgba(255, 255, 255, 0.06); }
.tf-flap[data-kind="digit"] .tf-half-top { background: #333943; }
.tf-flap[data-kind="digit"] .tf-half-bottom { background: #242830; }
.tf-flap[data-kind="digit"] .tf-glyph { color: #f4efe4; padding-bottom: 1px; }
.tf-root[data-scheme="light"] .tf-flap[data-kind="digit"] .tf-half-top { background: #3b424d; }
.tf-root[data-scheme="light"] .tf-flap[data-kind="digit"] .tf-half-bottom { background: #2b303a; }
.tf-flap[data-kind="unit"] .tf-half-top { background: var(--dsw-alias-brand-primary); }
.tf-flap[data-kind="unit"] .tf-half-bottom { background: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 76%, #000); }
.tf-flap[data-kind="unit"] .tf-glyph { color: #fff; }
@media (prefers-reduced-motion: reduce) { .tf-anim-top, .tf-anim-bottom { animation: none; } .tf-card[data-state="scanning"] .tf-status, .tf-card[data-flowing="1"] .tf-status { animation: none; } }
@container (max-width: 720px) { .tf-label-full { display: none; } .tf-label-short { display: inline; } .tf-status { display: none; } .tf-card { padding: 0 6px; gap: 4px; } }
`;

    const TONE = {
      ok: 'var(--dsw-alias-state-success-primary)',
      busy: 'var(--dsw-alias-state-warn-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    };

    const zero = () => ({ uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

    function fromView(view) {
      if (!view) return zero();
      return {
        uncachedInputTokens: num(view.uncachedInputTokens),
        outputTokens: num(view.outputTokens),
        cacheReadTokens: num(view.cacheReadTokens),
        cacheWriteTokens: num(view.cacheWriteTokens),
      };
    }

    /** 与宿主用量胶囊同口径：输入 + 缓存读 + 缓存写 + 输出 */
    const totalOf = (b) => b.uncachedInputTokens + b.cacheReadTokens + b.cacheWriteTokens + b.outputTokens;
    const exact = (value) => Math.round(value).toLocaleString('en-US');

    function dictFor(active) {
      if (active && TEXT[active]) return TEXT[active];
      return String(active || '').toLowerCase().startsWith('zh') ? TEXT.zh : TEXT.en;
    }

    function format(template, params) {
      if (!params) return template;
      return template.replace(/\{(\w+)\}/g, (match, name) => (Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match));
    }

    function unitsFor(active) {
      return String(active || '').toLowerCase().startsWith('zh') ? UNITS.zh : UNITS.en;
    }

    function padLeft(digits, width) {
      if (digits.length >= width) return digits.slice();
      const out = digits.slice();
      while (out.length < width) out.unshift('');
      return out;
    }

    /**
     * 把 token 数拆成翻页片：
     *  - 不足第一个单位（中文 1 万）：6 片整数，右对齐，无小数点，单位片留空
     *  - 之后：4 片整数 + 小数点 + N 片小数 + 单位片；四舍五入跨单位时自动进位（9999.99万 → 1.00亿）
     */
    function splitNumber(tokens, decimals, units) {
      const value = Math.max(0, Math.floor(Number(tokens) || 0));
      const factor = 10 ** decimals;
      let index = 0;
      for (let i = 1; i < units.length; i += 1) if (value >= units[i].base) index = i;
      while (index + 1 < units.length) {
        const scaled = Math.round((value / units[index].base) * factor) / factor;
        if (scaled >= units[index + 1].base / units[index].base) index += 1;
        else break;
      }
      if (index === 0) {
        const digits = String(value).split('');
        return { unit: '', tiles: padLeft(digits, INT_TILES + decimals), dotAfter: -1, text: String(value) };
      }
      const scaled = Math.round((value / units[index].base) * factor) / factor;
      const fixed = scaled.toFixed(decimals);
      const [intPart, decPart] = fixed.split('.');
      const intDigits = intPart.split('');
      const decDigits = (decPart || '').split('');
      const intTiles = padLeft(intDigits, INT_TILES);
      return {
        unit: units[index].label,
        tiles: intTiles.concat(decDigits),
        // 整数位超过 4 片（如 万亿 级）时小数点跟着后移，避免位数错位
        dotAfter: intTiles.length,
        text: fixed + units[index].label,
      };
    }

    /** 悬停文案里的数量：与翻页片同一口径（3255.61万 / 8520 / 1.29亿） */
    const amountText = (value, units, decimals) => splitNumber(value, decimals, units).text;

    // ---------- hooks ----------
    function useColorScheme(props, fallback) {
      const useTheme = props && props.useTheme;
      const scheme = typeof useTheme === 'function'
        ? useTheme((s) => (s && s.active && s.active.colorScheme) || 'dark')
        : fallback
          ? fallback()
          : 'dark';
      return scheme === 'light' ? 'light' : 'dark';
    }

    function useReducedMotion() {
      const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const [reduced, setReduced] = React.useState(read);
      React.useEffect(() => {
        if (typeof window.matchMedia !== 'function') return undefined;
        const query = window.matchMedia('(prefers-reduced-motion: reduce)');
        const onChange = (event) => setReduced(event.matches);
        if (typeof query.addEventListener === 'function') query.addEventListener('change', onChange);
        return () => {
          if (typeof query.removeEventListener === 'function') query.removeEventListener('change', onChange);
        };
      }, []);
      return reduced;
    }

    /** 订阅 Host 半边的 SSE（按会话：?session=<id>）；短暂断线由 EventSource 自动重连，致命错误（路由暂不可用等）每 5 秒自建重连 */
    function useUsageStream(sessionId) {
      const [state, setState] = React.useState({ kind: 'loading', frame: null, sessionId });
      React.useEffect(() => {
        setState({ kind: 'loading', frame: null, sessionId });
        if (typeof EventSource !== 'function' || !sessionId) {
          setState({ kind: 'offline', frame: null, sessionId });
          return undefined;
        }
        const url = ROUTE + '?session=' + encodeURIComponent(sessionId);
        let source = null;
        let retryTimer = null;
        const connect = () => {
          if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
          }
          if (source) {
            try {
              if (source.__watchdog) clearInterval(source.__watchdog);
              source.close();
            } catch (error) {
              /* ignore */
            }
            source = null;
          }
          let created;
          try {
            created = new EventSource(url);
          } catch (error) {
            console.warn(PKG, 'EventSource failed:', error && error.message);
            setState({ kind: 'offline', frame: null, sessionId });
            retryTimer = setTimeout(connect, 10000);
            return;
          }
          source = created;
          let lastFrameAt = Date.now();
          created.onopen = () => setState((prev) => ({ ...prev, kind: 'live' }));
          created.onmessage = (event) => {
            lastFrameAt = Date.now();
            try {
              const frame = JSON.parse(event.data);
              if (frame && frame.ok) setState((prev) => ({ ...prev, kind: 'live', frame }));
            } catch (error) {
              /* 忽略坏帧 */
            }
          };
          // 看门狗：Host 每 RESYNC_MS 都推一帧整快照；页面可见却超过 2.5 个周期没有帧，说明连接已悄悄失效，重建它
          const watchdog = setInterval(() => {
            if (document.hidden || created.readyState !== 1 || Date.now() - lastFrameAt < RESYNC_MS * 2.5) return;
            if (!retryTimer) retryTimer = setTimeout(connect, 0);
          }, 5000);
          created.onerror = () => {
            setState((prev) => ({ ...prev, kind: prev.frame ? 'stale' : 'offline' }));
            // readyState 2 = 浏览器已放弃自动重连
            if (created.readyState === 2 && !retryTimer) retryTimer = setTimeout(connect, 5000);
          };
          source.__watchdog = watchdog;
        };
        connect();
        return () => {
          if (retryTimer) clearTimeout(retryTimer);
          if (source) {
            if (source.__watchdog) clearInterval(source.__watchdog);
            source.close();
          }
        };
      }, [sessionId]);
      return state;
    }

    // ---------- 翻页片 ----------
    function Half({ pos, char, extra, font, size, isUnit }) {
      return h(
        'span',
        { className: 'tf-half tf-half-' + pos + (extra ? ' ' + extra : '') },
        char === '' ? null : h('span', {
          className: 'tf-glyph',
          style: { fontFamily: font, fontSize: size, fontWeight: 700, paddingBottom: isUnit ? 0 : undefined },
        }, char),
      );
    }

    const isDigitChar = (c) => c.length === 1 && c >= '0' && c <= '9';

    /**
     * 机械翻页片：数字相距不超过 MAX_SPIN 格时逐格翻转（3→4→5…→7），否则一次翻到目标；
     * 翻页途中来了新目标不打断当前这一格，完成后继续朝最新目标翻，因此连续流入的实时估算会一直滚动。
     */
    function Flap({ char, kind, animate, reduced }) {
      const isUnit = kind === 'unit';
      const target = char || '';
      const [view, setView] = React.useState({ shown: target, from: target, to: target, flipping: false, flipId: 0, fast: false });
      const viewRef = React.useRef(view);
      const targetRef = React.useRef(target);
      const timerRef = React.useRef(null);
      React.useEffect(() => () => clearTimeout(timerRef.current), []);
      const commit = (next) => {
        viewRef.current = next;
        setView(next);
      };
      const stepToward = (goal) => {
        const shown = viewRef.current.shown;
        if (!isDigitChar(shown) || !isDigitChar(goal)) return goal;
        const distance = (Number(goal) - Number(shown) + 10) % 10;
        return distance >= 1 && distance <= MAX_SPIN ? String((Number(shown) + 1) % 10) : goal;
      };
      const startFlip = () => {
        clearTimeout(timerRef.current);
        const next = stepToward(targetRef.current);
        const current = viewRef.current;
        if (next === current.shown) {
          if (current.flipping) commit({ ...current, flipping: false });
          return;
        }
        const fast = next !== targetRef.current;
        commit({ ...current, from: current.shown, to: next, flipping: true, flipId: current.flipId + 1, fast });
        const half = fast ? SPIN_MS : OPTIONS.flipMs;
        timerRef.current = setTimeout(() => {
          const done = viewRef.current;
          if (!done.flipping) return;
          commit({ ...done, shown: done.to, flipping: false });
          if (targetRef.current !== done.to) {
            if (!animate || reduced) {
              commit({ ...viewRef.current, shown: targetRef.current });
              return;
            }
            startFlip();
          }
        }, half * 2 + 40);
      };
      React.useEffect(() => {
        targetRef.current = target;
        const current = viewRef.current;
        if (current.flipping) return undefined;
        if (target === current.shown) return undefined;
        if (!animate || reduced) {
          commit({ ...current, shown: target, from: target, to: target, flipping: false });
          return undefined;
        }
        startFlip();
        return undefined;
      }, [target, animate, reduced]);
      const font = isUnit ? FONT_UI : FONT_MONO;
      const size = isUnit ? 12 : 13;
      // 单位片宽度随字数变化（万 / 亿 1 字，万亿 2 字）
      const width = isUnit ? TILE.unitWidth + Math.max(0, target.length - 1) * 12 : TILE.digitWidth;
      const halfProps = { font, size, isUnit };
      const staticTop = view.flipping ? view.to : view.shown;
      const dimBlank = view.shown === '' && !view.flipping;
      return h(
        'span',
        {
          className: 'tf-flap',
          'data-kind': kind,
          'aria-hidden': true,
          style: {
            width,
            height: TILE.height,
            opacity: dimBlank ? 0.45 : 1,
            '--tf-flip-ms': (view.fast ? SPIN_MS : OPTIONS.flipMs) + 'ms',
          },
        },
        h(Half, { ...halfProps, pos: 'bottom', char: view.shown, extra: 'tf-static-bottom' }),
        h(Half, { ...halfProps, pos: 'top', char: staticTop, extra: 'tf-static-top' }),
        view.flipping
          ? [
            h(Half, { ...halfProps, key: 'a' + view.flipId, pos: 'top', char: view.from, extra: 'tf-anim-top' }),
            h(Half, { ...halfProps, key: 'b' + view.flipId, pos: 'bottom', char: view.to, extra: 'tf-anim-bottom' }),
          ]
          : null,
        h('span', { className: 'tf-seam' }),
      );
    }

    function FlapRow({ parts, known, animate, reduced, decimals }) {
      const tiles = known && parts ? parts.tiles : new Array(INT_TILES + decimals).fill('');
      const dotAfter = known && parts ? parts.dotAfter : -1;
      const unit = known && parts ? parts.unit : '';
      const children = [];
      tiles.forEach((digit, index) => {
        children.push(h(Flap, { key: 'd' + index, char: digit, kind: 'digit', animate, reduced }));
        if (index === dotAfter - 1) children.push(h('span', { key: 'dot', className: 'tf-dot' }));
      });
      children.push(h(Flap, { key: 'u', char: unit, kind: 'unit', animate, reduced }));
      return h('div', { className: 'tf-row' }, children);
    }

    function FlapCard({ label, shortLabel, state, tone, statusText, tip, ariaLabel, parts, known, flowing, animate, reduced, decimals }) {
      return h(
        'div',
        {
          className: 'tf-card',
          'data-state': state,
          'data-flowing': flowing ? '1' : undefined,
          role: 'group',
          'aria-label': ariaLabel || tip,
          title: tip,
          tabIndex: 0,
          style: { '--tf-flip-ms': OPTIONS.flipMs + 'ms' },
        },
        OPTIONS.showLabels && label
          ? h(
            'span',
            { className: 'tf-label', 'aria-hidden': true },
            h('span', { className: 'tf-label-full' }, label),
            h('span', { className: 'tf-label-short' }, shortLabel || label.slice(0, 1)),
          )
          : null,
        OPTIONS.statusDot && tone
          ? h('span', { className: 'tf-status', role: 'img', title: statusText, 'aria-label': statusText, style: { background: TONE[tone] } })
          : null,
        h(FlapRow, { parts, known, animate, reduced, decimals }),
      );
    }

    function TokenFlap(props) {
      const usage = props.useProjection('tokenUsage');
      const stream = useUsageStream(props.sessionId);
      const reduced = useReducedMotion();
      return h(TokenFlapBody, { ...props, usage, stream, reduced });
    }

    function TokenFlapBody(props) {
      const { usage, stream, reduced, locale } = props;
      const scheme = useColorScheme(props, props.fallbackScheme);
      const units = unitsFor(locale);
      const frame = stream && stream.sessionId === props.sessionId ? stream.frame : null;
      const amount = (value) => amountText(value, units, OPTIONS.decimals);
      const live = OPTIONS.liveEstimate && frame ? num(frame.live) : 0;
      const liveNote = live > 0 ? props.text('tip.live', { live: exact(live) }) : '';

      // 「本次对话」= 一问一答：当前这一轮所有模型调用的用量（Host 按会话日志折叠）+ 正在生成的实时估算
      const turn = frame && frame.turn ? frame.turn : null;
      const turnBuckets = turn ? fromView(turn.buckets) : zero();
      const turnSettled = turn ? num(turn.tokens) : 0;
      const turnTotal = turnSettled + live;
      const turnKnown = !!turn || live > 0;
      const turnTip = turn
        ? props.text('tip.turn', {
          total: amount(turnSettled),
          exact: exact(turnSettled),
          input: amount(turnBuckets.uncachedInputTokens),
          cacheRead: amount(turnBuckets.cacheReadTokens),
          cacheWrite: amount(turnBuckets.cacheWriteTokens),
          output: amount(turnBuckets.outputTokens),
        }) + liveNote
        : props.text('tip.noTurn') + liveNote;

      // 「全部对话」= 这一页对话：整段会话的累计用量（宿主 tokenUsage 投影，与输入框下方的用量胶囊同源）+ 正在生成的实时估算
      const sessionBuckets = fromView(usage);
      const sessionSettled = totalOf(sessionBuckets);
      const sessionTotal = sessionSettled + live;
      const sessionKnown = !!usage || live > 0;
      const sessionTip = sessionKnown
        ? props.text('tip.session', {
          total: amount(sessionSettled),
          exact: exact(sessionSettled),
          input: amount(sessionBuckets.uncachedInputTokens),
          cacheRead: amount(sessionBuckets.cacheReadTokens),
          cacheWrite: amount(sessionBuckets.cacheWriteTokens),
          output: amount(sessionBuckets.outputTokens),
        }) + liveNote
        : props.text('status.waiting');

      // 连接状态来自 Host 的 SSE：本轮数字完全依赖它；本页累计的已结算部分不依赖
      const kind = stream ? stream.kind : 'offline';
      const turnState = turnKnown ? 'ok' : kind === 'loading' ? 'waiting' : kind === 'live' ? 'waiting' : kind;
      const sessionState = sessionKnown ? 'ok' : kind === 'loading' ? 'waiting' : 'waiting';

      return h(
        'div',
        { className: 'tf-root', 'data-scheme': scheme, 'data-token-flap': PKG, style: { '--tf-flip-ms': OPTIONS.flipMs + 'ms' } },
        h('style', null, CSS),
        h(FlapCard, {
          label: props.text('card.turn'),
          shortLabel: props.text('card.turn.short'),
          state: turnState,
          flowing: live > 0,
          tone: live > 0 ? 'busy' : turnState === 'ok' ? 'ok' : 'idle',
          statusText: props.text(live > 0 ? 'status.generating' : turnState === 'ok' ? 'status.live' : turnState === 'stale' ? 'status.stale' : turnState === 'offline' ? 'status.offline' : 'status.waiting'),
          tip: turnTip,
          ariaLabel: props.text('label.turn', { amount: turnKnown ? amount(turnTotal) : '—' }),
          parts: splitNumber(turnTotal, OPTIONS.decimals, units),
          known: turnKnown,
          animate: true,
          reduced,
          decimals: OPTIONS.decimals,
        }),
        h(FlapCard, {
          label: props.text('card.session'),
          shortLabel: props.text('card.session.short'),
          state: sessionState,
          flowing: live > 0,
          tone: live > 0 ? 'busy' : kind === 'live' ? 'ok' : 'idle',
          statusText: props.text(live > 0 ? 'status.generating' : kind === 'live' ? 'status.live' : kind === 'stale' ? 'status.stale' : kind === 'offline' ? 'status.offline' : 'status.waiting'),
          tip: sessionTip,
          ariaLabel: props.text('label.session', { amount: sessionKnown ? amount(sessionTotal) : '—' }),
          parts: splitNumber(sessionTotal, OPTIONS.decimals, units),
          known: sessionKnown,
          animate: true,
          reduced,
          decimals: OPTIONS.decimals,
        }),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const warn = (what, error) => console.warn(PKG, what + ' failed:', error && error.message);
        const locale = ctx.locale;

        if (locale && typeof locale.register === 'function') {
          ctx.effect(() => {
            const disposers = [];
            try {
              disposers.push(locale.register(NS, 'zh', TEXT.zh), locale.register(NS, 'en', TEXT.en));
            } catch (error) {
              warn('locale register', error);
            }
            return () => {
              for (let i = disposers.length - 1; i >= 0; i -= 1) disposers[i]();
            };
          }, 'token-flap:locale');
        }

        const activeLocale = () => {
          try {
            return (locale && locale.getLocale && locale.getLocale().active) || 'zh';
          } catch (error) {
            return 'zh';
          }
        };
        const fallbackScheme = () => {
          try {
            const snap = ctx.theme.getTheme();
            return (snap && snap.active && snap.active.colorScheme) || 'dark';
          } catch (error) {
            return 'dark';
          }
        };
        const textOf = (t, key, params) => {
          let value;
          try {
            value = typeof t === 'function' ? t(key, params) : undefined;
          } catch (error) {
            value = undefined;
          }
          if (typeof value !== 'string' || value === key) value = dictFor(activeLocale())[key] || TEXT.zh[key] || key;
          return /\{\w+\}/.test(value) ? format(value, params) : value;
        };

        const View = (props) =>
          h(TokenFlap, {
            ...props,
            locale: activeLocale(),
            fallbackScheme,
            text: (key, params) => textOf(props.t, key, params),
          });

        try {
          ctx.slots.inject('conversation.session.header.utilities', () =>
            ctx.slots.register({ name: 'conversation.session.header.utilities', id: 'token-flap', order: 10, locale: NS }, View));
        } catch (error) {
          warn('slot inject', error);
        }
      },
    };
  },
});
