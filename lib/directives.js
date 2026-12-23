// Per-session, engine-enforced user directives. These are not model
// suggestions: a directive detected here becomes a high-priority prompt
// section and a final-text filter for that session.

export const DIRECTIVE_TEXT_ZH = '【当前用户的硬性输出要求】不要向用户播报你接下来会做什么，不要写“下一步我会/我接下来会/我打算/我准备”这类计划句；直接执行工具或给结果。只有结果、错误或确实需要用户决定时才说明。用户已经明确说过“不用告诉我你要做什么”。最终回复里如果还残留这类计划句，引擎会把它过滤掉。'
export const DIRECTIVE_TEXT_EN = `[Hard output requirement from this user] Do not announce what you are about to do. Do not write plan narration such as "I will next…", "Next I'll…", "I'm going to…", or "I plan to…". Directly call tools or give results. Speak only when reporting results, errors, or a decision that genuinely needs the user. The user explicitly said "do not tell me what you are going to do." Any such plan sentence left in the final response will be filtered by the engine.`

export const BATCH_TEXT_ZH = '【当前用户的硬性执行要求】用户已明确反对“挤牙膏”：这一轮必须把用户要求且现在能做的多个步骤一次做完并验证，不能只改一项、只出一个局部修复就收尾。先看项目态势里的未解决项与候选下一步，在同一批修改、同一个包里一起处理；只有必须等用户提供信息、做决定或实际安装验证时才停。不要向用户播报计划。'
export const BATCH_TEXT_EN = '[Hard execution requirement from this user] The user has explicitly rejected drip-feeding. In this turn, do all the requested steps that can be done now and verify them together; do not stop after a single fix or a partial package. Check the open issues and candidate next actions in the project state and combine them into the same batch and build. Stop only when the user truly has to provide information, make a decision, or install for validation. Do not narrate plans.'

export function emptyDirectives() {
  return { noPlanNarration: false, finishAllWork: false }
}

export function normalizeDirectives(value) {
  const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return { noPlanNarration: obj.noPlanNarration === true, finishAllWork: obj.finishAllWork === true }
}

// The user is quoting/describing what they told another model, not telling this
// model. Do not let such a quote set a directive for this conversation.
const META_QUOTE = /(?:给|跟|和|对|向)(?:他|她|它|别的|另一个|AI|模型|助手|DSH)[^。！？!?]{0,10}(?:说|讲|告诉|发|命令|要求)/i

function isNoPlanNarration(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  if (META_QUOTE.test(s)) return false
  if (/(?:不用|不要|别|别再|不想听|停止|少)\s*(?:再)?\s*(?:(?:跟|和|给|向|对)\s*(?:我|我们|咱们)?\s*)?(?:说|讲|告诉|汇报|解释|提)\s*(?:一下)?\s*(?:我)?\s*[^。！？!?]{0,32}?(?:下一步|接下来|你要|你打算|你的计划|计划|打算|准备|要(?:干|做)|干什么|干啥|做什么|怎么做|怎么干|思路)/u.test(s)) return true
  if (/(?:不想听|别跟我提|别再说|别再提)[^。！？!?]{0,24}(?:下一步|接下来|计划|打算|准备|你要干啥|你要干什么)/u.test(s)) return true
  if (/(?:直接|赶紧|立刻)\s*(?:去)?\s*(?:干|做|改|修|执行|开始)\s*(?:就行|就好|吧)/u.test(s)) return true
  if (/(?:别|少)\s*废话/u.test(s)) return true
  if (/\b(?:don'?t|do not|stop|no need to)\b[^.!?]{0,30}\b(?:tell|say|explain|announce|narrate|report)\b[^.!?]{0,40}\b(?:what you|next|plan|you(?:'re| are) going to|you(?:'ll| will))/i.test(s)) return true
  if (/\b(?:don'?t|do not|stop)\s+(?:telling|saying|explaining|announcing|narrating|reporting)\b[^.!?]{0,30}\b(?:next|plan|what you)/i.test(s)) return true
  if (/\bjust do it\b[,.!;\s]{0,8}\b(?:don'?t|do not|no need to)\s+(?:tell|say|explain|announce)/i.test(s)) return true
  return false
}

function isPlanRequest(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  if (/(?:告诉|说说|说说看|讲一下|说一下|发我|给我看|展示|汇报|说明)\s*(?:一下)?\s*(?:我)?\s*(?:你的|你)?\s*(?:下一步|接下来|计划|打算|准备|要做什么|要干什么|怎么做|思路)/u.test(s)) return true
  if (/\b(?:tell|show|explain|share|give)\s+me\b[^.!?]{0,24}\b(?:your\s+plan|next steps?|what you(?:'ll| will)? do|what you plan)\b/i.test(s)) return true
  return false
}

function isFinishAllRequest(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  if (/(?:不要|别|别再|不要给我|别给我|别他妈)\s*(?:挤牙膏|一次只(?:解决|做|修|改|处理)一个|(?:做完|做|改|修|干)(?:一步|一部分|一项|一半|一半就)?就?停(?:止|下)?)/u.test(s)) return true
  if (/(?:不要|别|别再)[^。！？!?]{0,12}?(?:停(?:止|下|手)?)[^。！？!?]{0,18}(?:做|改|修|干|继续)/u.test(s)) return true
  if (/为什么[^。！？!?]{0,8}一次只(?:解决|做|修|改|处理)一个/u.test(s)) return true
  if (/(?:不要|别|别再)(?:再)?(?:只)?(?:做|改|修|解决|处理)(?:一步|一部分|一项|一个)/u.test(s)) return true
  if (/(?:一次|一次性|一口气)[^。！？!?]{0,10}(?:全部|全都|全)?[^。！？!?]{0,4}(?:做完|解决|处理完|改完|修完)/u.test(s)) return true
  if (/\b(?:don'?t|do not|stop|no)\s+(?:drip[- ]?feed(?:ing)?|doing one at a time|solving one at a time)\b/i.test(s)) return true
  if (/\b(?:don'?t|do not|stop)\s+(?:stop(?:ping)?|pause(?:ing)?|ending|finishing)\b/i.test(s)) return true
  if (/\b(?:one|single)\s+(?:build|package|version)\s+(?:only|at a time)\b/i.test(s)) return true
  return false
}

function isFinishAllCancel(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  return /(?:先|暂时)?只(?:做|改|修|解决|处理)(?:这一项|这一个|这个|这一点|这里)|(?:先|暂时)到这里|够了|可以了(?:吧)?|(?:先|暂时)只改这个|这次只/u.test(s)
}

export function updateDirectives(previous, userText) {
  let current = normalizeDirectives(previous)
  const text = String(userText ?? '')
  if (!text.trim()) return current
  if (isNoPlanNarration(text)) current = { ...current, noPlanNarration: true }
  else if (isPlanRequest(text)) current = { ...current, noPlanNarration: false }
  if (isFinishAllRequest(text)) current = { ...current, finishAllWork: true }
  else if (isFinishAllCancel(text)) current = { ...current, finishAllWork: false }
  return current
}

export function deriveDirectivesFromMessages(messages) {
  let directives = emptyDirectives()
  const list = Array.isArray(messages) ? messages : []
  for (const item of list) {
    const text = typeof item === 'string' ? item : item?.text
    if (typeof text === 'string') directives = updateDirectives(directives, text)
  }
  return directives
}

const PLAN_STARTS = [
  /^(?:我|我们|咱们)\s*(?:接下来|下一步|下面|随后|之后|先|再|会|将|打算|准备|要去|去)/u,
  /^(?:接下来|下一步|下面|随后|然后|之后)(?:我|我们|咱们)?\s*(?:会|将|要|打算|准备|去|先|再)/u,
  /^(?:接下来|下一步)\s*(?:是|为|：|:)/u,
  /^(?:我|我们|咱们)\s*(?:会|将|打算|准备)/u,
  /^(?:I|we)\s*(?:'ll|will|am going to|'m going to|plan to|intend to|need to|should)\b/i,
  /^(?:next|then|after that)\s*,?\s*(?:I|we)\s*(?:'ll|will|am going to|'m going to|plan to|intend to)\b/i,
  /^(?:next steps?|next step|plan)\s*[:\-]/i,
]

function stripListMarker(value) {
  let s = String(value ?? '').trimStart()
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(/^(?:[-*+•]\s+|\d+[.)、]\s+|#{1,6}\s+|>\s+)/u, '')
      .trimStart()
    if (next === s) break
    s = next
  }
  return s
}

export function isPlanNarrationSegment(value) {
  const s = stripListMarker(value)
  if (!s) return false
  return PLAN_STARTS.some((pattern) => pattern.test(s))
}

function filterPlanLine(line) {
  const trimmedStart = line.trimStart()
  if (!trimmedStart) return line
  const indent = line.slice(0, line.length - trimmedStart.length)
  const segments = trimmedStart.match(/[^。！？!?]+[。！？!?]*|[。！？!?]+/gu) ?? [trimmedStart]
  let kept = ''
  let dropped = false
  for (const segment of segments) {
    if (isPlanNarrationSegment(segment)) {
      dropped = true
      continue
    }
    kept += segment
  }
  if (!dropped) return line
  const cleaned = (indent + kept).trimEnd()
  return cleaned.trim() ? cleaned : null
}

/**
 * Remove sentences that announce what the assistant is about to do. The filter
 * is deliberately limited to first-person future/plan narration and skips
 * fenced code blocks; factual results and past-tense reports are preserved.
 */
export function stripPlanNarration(text) {
  const raw = String(text ?? '')
  if (!raw.trim()) return raw
  const lines = raw.split('\n')
  const out = []
  let inFence = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      out.push(line)
      continue
    }
    if (inFence) {
      out.push(line)
      continue
    }
    if (!trimmed) {
      out.push(line)
      continue
    }
    const filtered = filterPlanLine(line)
    if (filtered !== null) out.push(filtered)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
}
