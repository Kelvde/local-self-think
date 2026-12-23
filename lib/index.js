import {
  OBEDIENCE_SECTION,
  SELF_THINK_SECTION,
  TOOL_DESCRIPTION,
  guideView,
} from './protocol.js'
import { createDirectThink, shouldBlockToolCall } from './direct.js'
import {
  currentRoute,
  renderThinkResult,
  runSelfThink,
  thinkPresentation,
} from './think.js'

export const name = 'local-self-think'

const TOOL_NAME = 'self_think'
const TOOL_TIMEOUT_MS = 420_000
const THINK_BUDGET_MS = 390_000

export function apply(ctx) {
  const direct = createDirectThink(ctx)

  // dsh-go native UI. The app only draws these declarations and the guide view;
  // thinking modes run in the engine, not as prompts inserted into the composer.
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('think', (scope, event) => direct.toggle(scope, event, 'deep'))
    ctx.dshGo.on('longthink', (scope, event) => direct.toggle(scope, event, 'persistent'))
    ctx.dshGo.on('review', (scope, event) => direct.requestReview(scope, event))

    ctx.dshGo.strip('status', (scope, emit, caps) => direct.subscribeStrip(scope, emit, caps))

    ctx.dshGo.panel('guide', {
      view: (_scope, caps) => guideView(caps),
    })
  })

  // Model-facing capability for turns without an automatic mode brief. The
  // direct mode injects its brief through systemPrompt.context instead.
  ctx.inject(['tools'], (ctx) => {
    // Monotonic guard: user/device/network attacks and injected external
    // directives are denied before any tool body runs, even when the injected
    // text is disguised as a user message.
    if (typeof ctx.tools.guard === 'function') {
      ctx.tools.guard((exec) => shouldBlockToolCall(exec))
    }
    ctx.tools.register({
      name: TOOL_NAME,
      description: TOOL_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: '要自省的问题。用于本轮还没有自动自省简报、需要额外自省时。',
          },
          context: {
            type: 'string',
            description: '可选。必要的对话背景、约束或已有结论；不要粘贴整段对话。',
          },
          depth: {
            type: 'string',
            enum: ['auto', 'quick', 'deep', 'persistent'],
            description: '思考深度；默认 auto。用户说长考/持续/深挖/多轮时用 persistent。',
          },
        },
        required: ['question'],
        additionalProperties: false,
      },
      timeoutMs: TOOL_TIMEOUT_MS,
      output: {
        schema: {
          type: 'object',
          properties: {
            brief: { type: 'string' },
            searched: { type: 'boolean' },
            sources: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'integer' },
                  title: { type: 'string' },
                  url: { type: 'string' },
                },
                required: ['index', 'title', 'url'],
                additionalProperties: false,
              },
            },
            queries: { type: 'array', items: { type: 'string' } },
            model: { type: 'string' },
            warnings: { type: 'array', items: { type: 'string' } },
            mode: { type: 'string' },
            rounds: { type: 'integer' },
            branches: { type: 'integer' },
            clarify: { type: 'array', items: { type: 'string' } },
            conflicts: { type: 'array', items: { type: 'string' } },
            nextActions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  action: { type: 'string' },
                  expect: { type: 'string' },
                  risk: { type: 'string' },
                  check: { type: 'string' },
                },
                required: ['action', 'expect', 'risk', 'check'],
                additionalProperties: false,
              },
            },
            watch: { type: 'array', items: { type: 'string' } },
          },
          required: ['brief', 'searched', 'sources', 'mode', 'rounds', 'branches'],
          additionalProperties: false,
        },
        render(_args, value) {
          return renderThinkResult(value)
        },
        presentationMeta(_args, value) {
          return thinkPresentation(_args, value)
        },
      },
      async execute(args, exec) {
        if (direct.hasBrief(exec.agent)) {
          throw new Error('本轮已有自动自省简报或项目态势，请不要重复调用 self_think；直接依据简报/态势作答。')
        }
        if (direct.isLargeSession(exec.agent) || direct.memoryPressure()) {
          return {
            brief: '【自省跳过】当前会话历史过大或引擎内存接近上限，为避免引擎内存溢出，本轮没有运行自省；用户消息和原有数据都保留。请直接回答；如合适，提醒用户在新会话中使用深想/长考。',
            searched: false,
            sources: [],
            mode: 'skipped',
            rounds: 0,
            branches: 0,
            warnings: ['会话过大，已跳过自省以保护引擎'],
          }
        }
        const question = typeof args?.question === 'string' ? args.question.trim() : ''
        if (!question) throw new Error('self_think 需要一个非空的 question')
        const context = typeof args?.context === 'string' ? args.context : ''
        const depthRaw = typeof args?.depth === 'string' ? args.depth : 'auto'
        const depth = ['auto', 'quick', 'deep', 'persistent'].includes(depthRaw) ? depthRaw : 'auto'
        const route = currentRoute(ctx, exec.agent)
        const result = await runSelfThink({
          ctx,
          route,
          question,
          context,
          signal: exec.signal,
          sessionId: exec.agent?.session?.id,
          deadlineMs: THINK_BUDGET_MS,
          requestedDepth: depth,
        })
        const output = {
          brief: result.brief,
          searched: result.searched,
          sources: result.sources,
          model: result.model,
          mode: result.mode,
          rounds: result.rounds,
          branches: result.branches,
        }
        if (result.queries.length > 0) output.queries = result.queries
        if (result.clarify.length > 0) output.clarify = result.clarify
        if (result.conflicts.length > 0) output.conflicts = result.conflicts
        if (Array.isArray(result.plan?.nextActions) && result.plan.nextActions.length > 0) {
          output.nextActions = result.plan.nextActions
        }
        if (Array.isArray(result.plan?.watchFor) && result.plan.watchFor.length > 0) {
          output.watch = result.plan.watchFor
        }
        if (result.warnings.length > 0) output.warnings = result.warnings
        return output
      },
    })
  })

  // Give the model the rule: don't pretend to know current facts; use the tool
  // when no automatic brief is present, and never re-run a direct brief.
  ctx.inject(['systemPrompt', 'tools'], (ctx) => {
    ctx.systemPrompt.section({
      name: 'local:self-think',
      order: 2150,
      text: ({ scope, toolSet }) => (
        ctx.tools.get(TOOL_NAME, scope, toolSet) === undefined ? '' : SELF_THINK_SECTION
      ),
    })
  })

  // Highest-priority user rule. Always registered when this plugin is enabled,
  // independent of deep/long mode or tool availability. Both unique section
  // names are additive: they do not replace, disable, or reorder any other
  // plugin's prompt. Both copies sort before dsh-purge (-100000 / -99999 /
  // -50000) as the user requires, while leaving dsh-purge's own relative
  // order and text untouched.
  ctx.inject(['systemPrompt'], (ctx) => {
    ctx.systemPrompt.section({
      name: 'local:self-think-obey',
      order: -2_000_000_000,
      interpolate: false,
      text: () => OBEDIENCE_SECTION,
    })
    ctx.systemPrompt.section({
      name: 'local:self-think-obey-final',
      order: -1_000_000_000,
      interpolate: false,
      text: () => OBEDIENCE_SECTION,
    })
  })

  // Install the engine-side direct mode: pre-step pipeline + hidden dynamic
  // system-prompt context consumed by the main model request.
  ctx.inject(['systemPrompt'], (ctx) => {
    direct.install(ctx)
  })
}
