// Persistent per-session "project state": a compact working memory distilled
// from past turns and tool results, plus candidate next actions and risks.
// It is stored under $DSH_HOME so it survives engine restarts and lets a very
// large session keep a useful situation brief without re-reading its full log.

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { sliceChars, STATE_SYSTEM } from './protocol.js'
import { deriveDirectivesFromMessages, normalizeDirectives } from './directives.js'
import {
  callModel,
  extractJsonObject,
  oneLine,
  resolveRouteAdvice,
  routeAtEffort,
} from './think.js'

export const STATE_VERSION = 2

const MAX_PAST = 8
const MAX_OPEN = 6
const MAX_NEXT = 3
const MAX_WATCH = 5
const MAX_RECENT = 5
const MAX_CONSTRAINTS = 6
const MAX_SUCCESS = 4
const MAX_QUERIES = 2
const MAX_ITEM_CHARS = 200
const MAX_LEDGER_MESSAGES = 6
const MAX_LEDGER_CORRECTIONS = 4
const MAX_LEDGER_CHARS = 500
const MAX_GOAL_CHARS = 300
const MAX_BRIEF_CHARS = 7_000
const MAX_RECENT_MESSAGES = 40
const MAX_RECENT_CHARS = 9_000
const MAX_ACTIVITY_CHARS = 700
const MAX_STATE_FILE_BYTES = 64_000
const MAX_PROJECTION_CACHE_BYTES = 4 * 1024 * 1024
const MAX_COMPACTION_SCAN_NODES = 600
const MODES_FILE = 'modes.json'
// User messages that sound like a correction or an explicit directive are
// pinned separately: a model-generated state must never bury them.
const CORRECTION_PATTERN = /(不对|不是这样|不是这|错了|搞错|弄错|搞混|理解错|你搞|谁让你|我说的是|我就是要|我要解决|我没让|不要|别再|降智|傻|明明|怎么又|又搞|应该能|必须能|不是让你)/u

function dshHome() {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

function safeSessionId(sessionId) {
  return String(sessionId ?? '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

export function stateDir(options = {}) {
  return options.stateDir
    || join(dshHome(), 'dsh-go', 'state', 'local-self-think')
}

export function statePath(sessionId, options = {}) {
  return join(stateDir(options), `${safeSessionId(sessionId)}.json`)
}

export function emptyState() {
  return {
    goal: '',
    constraints: [],
    successCriteria: [],
    past: [],
    open: [],
    next: [],
    watch: [],
    recent: [],
    queries: [],
  }
}

export function emptyLedger() {
  return { messages: [], corrections: [] }
}

function normalizeLedgerItems(value, limit) {
  const input = Array.isArray(value) ? value : []
  const out = []
  const seen = new Set()
  for (const item of input) {
    const raw = item && typeof item === 'object' ? item.text ?? item.message : item
    const text = sliceChars(oneLine(raw), MAX_LEDGER_CHARS)
    if (!text) continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const entry = { text }
    const seq = Number(item && typeof item === 'object' ? item.seq : NaN)
    if (Number.isInteger(seq) && seq >= 0) entry.seq = seq
    out.push(entry)
    if (out.length >= limit) break
  }
  return out
}

export function normalizeLedger(value) {
  const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    messages: normalizeLedgerItems(obj.messages ?? obj.user_messages, MAX_LEDGER_MESSAGES),
    corrections: normalizeLedgerItems(obj.corrections, MAX_LEDGER_CORRECTIONS),
  }
}

export function isCorrectionText(text) {
  return CORRECTION_PATTERN.test(String(text ?? ''))
}

/** Append one user message to the authoritative, model-immutable ledger. */
export function appendLedger(value, text, meta = {}) {
  const ledger = normalizeLedger(value)
  const clean = sliceChars(oneLine(text), MAX_LEDGER_CHARS)
  if (!clean) return ledger
  ledger.messages = ledger.messages.filter((item) => item.text.toLowerCase() !== clean.toLowerCase())
  ledger.messages.push({
    text: clean,
    ...(Number.isInteger(meta.seq) && meta.seq >= 0 ? { seq: meta.seq } : {}),
  })
  if (ledger.messages.length > MAX_LEDGER_MESSAGES) {
    ledger.messages = ledger.messages.slice(-MAX_LEDGER_MESSAGES)
  }
  if (isCorrectionText(clean)) {
    ledger.corrections = ledger.corrections.filter((item) => item.text.toLowerCase() !== clean.toLowerCase())
    ledger.corrections.push({
      text: clean,
      ...(Number.isInteger(meta.seq) && meta.seq >= 0 ? { seq: meta.seq } : {}),
    })
    if (ledger.corrections.length > MAX_LEDGER_CORRECTIONS) {
      ledger.corrections = ledger.corrections.slice(-MAX_LEDGER_CORRECTIONS)
    }
  }
  return ledger
}

export function ledgerIsEmpty(value) {
  const ledger = normalizeLedger(value)
  return ledger.messages.length === 0 && ledger.corrections.length === 0
}

function cleanTextList(value, limit, itemChars = MAX_ITEM_CHARS) {
  const input = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const out = []
  const seen = new Set()
  for (const item of input) {
    if (typeof item !== 'string') continue
    const text = sliceChars(oneLine(item).replace(/^["'`]+|["'`]+$/g, '').trim(), itemChars)
    if (!text) continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
    if (out.length >= limit) break
  }
  return out
}

export function normalizeNextActions(value, limit = MAX_NEXT) {
  const input = Array.isArray(value) ? value : []
  const out = []
  const seen = new Set()
  for (const item of input) {
    if (typeof item === 'string') {
      const action = sliceChars(oneLine(item), MAX_ITEM_CHARS)
      if (!action || seen.has(action.toLowerCase())) continue
      seen.add(action.toLowerCase())
      out.push({ action, expect: '', risk: '', check: '' })
    } else if (item && typeof item === 'object') {
      const action = sliceChars(oneLine(item.action ?? item.step ?? item.what ?? item.name), MAX_ITEM_CHARS)
      if (!action || seen.has(action.toLowerCase())) continue
      seen.add(action.toLowerCase())
      out.push({
        action,
        expect: sliceChars(oneLine(item.expect ?? item.expected ?? item.outcome), MAX_ITEM_CHARS),
        risk: sliceChars(oneLine(item.risk ?? item.danger ?? item.warning), MAX_ITEM_CHARS),
        check: sliceChars(oneLine(item.check ?? item.verify ?? item.falsify ?? item.when_to_change ?? item.change_if), MAX_ITEM_CHARS),
      })
    }
    if (out.length >= limit) break
  }
  return out
}

const CONTEXT_LIMIT_CLAIM = /(?:上下文|context|内存|memory)[^。！？!?]{0,18}(?:耗尽|用尽|已满|快满|不足|不够|exhausted|full)/i
const CONTEXT_LIMIT_DENIAL = /(?:未用尽|尚未用尽|没有用尽|未耗尽|not exhausted|not full)/i

function isSelfContextExhaustionClaim(text) {
  const value = String(text ?? '')
  return CONTEXT_LIMIT_CLAIM.test(value) && !CONTEXT_LIMIT_DENIAL.test(value)
}

export function normalizeState(value) {
  const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const goal = sliceChars(oneLine(obj.goal ?? obj.objective), MAX_GOAL_CHARS)
  const state = {
    goal,
    constraints: cleanTextList(obj.constraints, MAX_CONSTRAINTS),
    successCriteria: cleanTextList(obj.successCriteria ?? obj.success_criteria, MAX_SUCCESS),
    past: cleanTextList(obj.past ?? obj.past_lessons ?? obj.lessons, MAX_PAST),
    open: cleanTextList(obj.open ?? obj.open_issues ?? obj.unresolved, MAX_OPEN),
    next: normalizeNextActions(obj.next ?? obj.next_actions ?? obj.nextActions, MAX_NEXT),
    watch: cleanTextList(obj.watch ?? obj.watch_for ?? obj.watchFor, MAX_WATCH)
      .filter((item) => !isSelfContextExhaustionClaim(item)),
    recent: cleanTextList(obj.recent ?? obj.recent_changes, MAX_RECENT)
      .filter((item) => !isSelfContextExhaustionClaim(item)),
    queries: cleanTextList(obj.queries ?? obj.search_queries, MAX_QUERIES),
  }
  return state
}

function hasAnyState(state) {
  return Boolean(state.goal)
    || state.constraints.length > 0
    || state.successCriteria.length > 0
    || state.past.length > 0
    || state.open.length > 0
    || state.next.length > 0
    || state.watch.length > 0
    || state.recent.length > 0
    || state.queries.length > 0
}

function resolveDirectives(data, ledger, state) {
  const derived = deriveDirectivesFromMessages(ledger.messages)
  // Migration safety net: before this release, an old engine could keep
  // rewriting the state file without the new finishAllWork field. The user's
  // "不要挤牙膏" requirement is also in the generated constraints, so use
  // that only when the field is absent; an explicit stored value wins.
  if (!derived.finishAllWork) {
    const fromConstraints = deriveDirectivesFromMessages(state?.constraints ?? [])
    if (fromConstraints.finishAllWork) derived.finishAllWork = true
  }
  if (!data || data.directives === undefined) return derived
  const stored = normalizeDirectives(data.directives)
  return {
    noPlanNarration: typeof data.directives.noPlanNarration === 'boolean'
      ? stored.noPlanNarration
      : derived.noPlanNarration,
    finishAllWork: typeof data.directives.finishAllWork === 'boolean'
      ? stored.finishAllWork
      : derived.finishAllWork,
  }
}

export async function loadState(sessionId, options = {}) {
  const path = statePath(sessionId, options)
  try {
    const info = await stat(path)
    if (info.size > MAX_STATE_FILE_BYTES) return undefined
    const raw = await readFile(path, 'utf8')
    const data = JSON.parse(raw)
    if (!data || (data.version !== 1 && data.version !== STATE_VERSION)) return undefined
    const state = normalizeState(data.state)
    const ledger = normalizeLedger(data.ledger)
    if (!hasAnyState(state) && ledgerIsEmpty(ledger)) return undefined
    const directives = resolveDirectives(data, ledger, state)
    return {
      state,
      ledger,
      directives,
      lastSeq: Number.isInteger(data.lastSeq) && data.lastSeq > 0 ? data.lastSeq : 0,
      lastCompactionSeq: Number.isInteger(data.lastCompactionSeq) && data.lastCompactionSeq > 0 ? data.lastCompactionSeq : 0,
      updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
    }
  } catch {
    return undefined
  }
}

export async function saveState(sessionId, data, options = {}) {
  const dir = stateDir(options)
  const path = statePath(sessionId, options)
  const ledger = normalizeLedger(data.ledger)
  const payload = {
    version: STATE_VERSION,
    sessionId: String(sessionId),
    updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : Date.now(),
    lastSeq: Number.isInteger(data.lastSeq) && data.lastSeq > 0 ? data.lastSeq : 0,
    lastCompactionSeq: Number.isInteger(data.lastCompactionSeq) && data.lastCompactionSeq > 0 ? data.lastCompactionSeq : 0,
    directives: resolveDirectives(data, ledger, normalizeState(data.state)),
    ledger,
    state: normalizeState(data.state),
  }
  let text = JSON.stringify(payload, null, 2)
  if (text.length > MAX_STATE_FILE_BYTES) {
    // Trim the least critical fields first, keeping the file bounded. The user
    // ledger is the last thing to shrink because it is the authoritative record.
    payload.state.watch = payload.state.watch.slice(0, 2)
    payload.state.recent = payload.state.recent.slice(0, 2)
    payload.state.past = payload.state.past.slice(0, 4)
    text = JSON.stringify(payload, null, 2)
  }
  if (text.length > MAX_STATE_FILE_BYTES) {
    payload.ledger.messages = payload.ledger.messages.slice(-3)
    payload.ledger.corrections = payload.ledger.corrections.slice(-2)
    text = JSON.stringify(payload, null, 2)
  }
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, path)
  } catch {
    // State is an optimization; a failed write must never break a turn.
  }
}

/** Mode switches survive an engine restart, like the project state does. */
export function loadModesSync(options = {}) {
  try {
    const raw = readFileSync(join(stateDir(options), MODES_FILE), 'utf8')
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    const out = {}
    for (const [sid, value] of Object.entries(data)) {
      if (!value || typeof value !== 'object') continue
      const deep = value.deep === true
      const persistent = value.persistent === true
      if (deep || persistent) out[sid] = { deep, persistent }
    }
    return out
  } catch {
    return {}
  }
}

export function saveModesSync(modes, options = {}) {
  try {
    const dir = stateDir(options)
    const path = join(dir, MODES_FILE)
    const out = {}
    const entries = modes instanceof Map ? modes.entries() : Object.entries(modes ?? {})
    for (const [sid, value] of entries) {
      if (!value || typeof value !== 'object') continue
      const deep = value.deep === true
      const persistent = value.persistent === true
      if (deep || persistent) out[String(sid)] = { deep, persistent }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(out), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    // Mode persistence is best-effort; never break a UI toggle.
  }
}

/** Detect a new compaction checkpoint without scanning the whole session log. */
export function latestCompactionSeq(agent) {
  const session = agent?.session
  if (!session) return 0
  const nodes = session.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return 0
  const start = Math.max(0, nodes.length - MAX_COMPACTION_SCAN_NODES)
  for (let index = nodes.length - 1; index >= start; index--) {
    const seq = nodes[index]
    let event
    try {
      event = session.eventAt?.(seq)
    } catch {
      event = undefined
    }
    if (!event) continue
    if (isCompactionCheckpoint(event)) return Number(seq) || 0
  }
  return 0
}

function isCompactionCheckpoint(event) {
  if (!event || event.type !== 'user/message') return false
  const message = event.data
  const kind = message?.source?.kind
  if (kind === 'compact-checkpoint' || kind === 'spine-checkpoint') return true
  // Legacy spine cards can carry an ordinary user source with a text marker.
  if (!Array.isArray(message?.content)) return false
  const text = message.content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trimStart()
  return text.startsWith('Spine extract.') || text.startsWith('这是旧内容摘录')
}

/**
 * Read the session's projection cache for the current goal and a compact turn
 * outline. This is a bounded file read, independent of the session log size.
 */
export async function readProjectionSeed(sessionId, options = {}) {
  const path = join(
    options.dshHome || dshHome(),
    'storages',
    'session_projcache',
    'sessions',
    `${safeSessionId(sessionId)}.json`,
  )
  try {
    const info = await stat(path)
    if (info.size > MAX_PROJECTION_CACHE_BYTES) return undefined
    const data = JSON.parse(await readFile(path, 'utf8'))
    const rows = data?.record?.rows
    if (!rows || typeof rows !== 'object') return undefined
    const goal = sliceChars(
      oneLine(rows.goal?.val?.current?.goal?.objective ?? rows.goal?.val?.objective ?? ''),
      MAX_GOAL_CHARS,
    )
    const rawTurns = Array.isArray(rows.turnOutline?.val?.turns) ? rows.turnOutline.val.turns : []
    const turns = rawTurns.filter((turn) => turn && (turn.prompt || turn.response)).slice(-12).map((turn) => ({
      turn: Number.isFinite(turn?.turn) ? turn.turn : undefined,
      prompt: sliceChars(oneLine(turn?.prompt ?? ''), 360),
      response: sliceChars(oneLine(turn?.response ?? ''), 520),
    }))
    const title = sliceChars(oneLine(rows.title?.val ?? ''), 120)
    return { goal, turns, title }
  } catch {
    return undefined
  }
}

function eventMessage(event) {
  if (!event) return undefined
  if (event.type === 'user/message') return event.data
  if (event.type === 'assistant/message') return event.data?.message
  if (event.type === 'tool/result') return event.data?.message
  return undefined
}

function activityText(event, zh) {
  const message = eventMessage(event)
  if (!message || !Array.isArray(message.content)) return ''
  const parts = []
  let calls = []
  for (const block of message.content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = oneLine(block.text)
      if (text) parts.push(text)
    } else if (block.type === 'tool-call' && typeof block.name === 'string') {
      calls.push(block.name)
    }
  }
  if (calls.length > 0) {
    parts.push(zh ? `[调用 ${calls.join('、')}]` : `[calls ${calls.join(', ')}]`)
  }
  return parts.join(' ').trim()
}

/**
 * Bounded recent activity. Uses the session surface from the end, so it never
 * copies or scans the whole log for a large session.
 */
export function collectRecentActivity(agent, options = {}) {
  const session = agent?.session
  if (!session) return { text: '', count: 0 }
  const sinceSeq = Number.isFinite(options.sinceSeq) ? options.sinceSeq : 0
  const maxMessages = Number.isFinite(options.maxMessages) ? options.maxMessages : MAX_RECENT_MESSAGES
  const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : MAX_RECENT_CHARS
  const skipIds = options.skipIds instanceof Set ? options.skipIds : new Set()
  const zh = options.zh !== false
  let nodes
  try {
    nodes = session.surface?.nodes
  } catch {
    nodes = undefined
  }
  let events
  let useEvents = false
  if (Array.isArray(nodes) && typeof session.eventAt === 'function') {
    events = nodes
  } else if (typeof session.snapshotEvents === 'function') {
    const seq = Number(session.seq ?? 0) || 0
    const from = Math.max(0, seq - 500)
    try {
      events = session.snapshotEvents(from, seq)
      useEvents = true
    } catch {
      events = undefined
    }
  }
  if (!Array.isArray(events) || events.length === 0) return { text: '', count: 0 }
  const lines = []
  let total = 0
  for (let index = events.length - 1; index >= 0; index--) {
    const item = events[index]
    let event
    if (useEvents) event = item
    else {
      const seq = item
      if (sinceSeq && seq <= sinceSeq) break
      try {
        event = session.eventAt(seq)
      } catch {
        event = undefined
      }
    }
    if (!event) continue
    if (useEvents && sinceSeq && event.seq <= sinceSeq) break
    if (event.type === 'user/message') {
      if (event.data?.role !== 'user' || event.data?.source?.kind !== 'user') continue
    } else if (event.type === 'assistant/message') {
      if (!event.data?.message) continue
    } else if (event.type === 'tool/result') {
      if (!event.data?.message) continue
    } else {
      continue
    }
    const message = eventMessage(event)
    if (!message || skipIds.has(message.id)) continue
    let text = activityText(event, zh)
    if (!text) continue
    if (event.type === 'tool/result' && message.isError === true) {
      text = `${zh ? '[工具失败]' : '[tool failed]'} ${text}`
    }
    const role = event.type === 'user/message'
      ? (zh ? '用户' : 'User')
      : event.type === 'assistant/message'
        ? (zh ? '助手' : 'Assistant')
        : (zh ? '工具结果' : 'Tool result')
    const line = `[${role}] ${sliceChars(text, MAX_ACTIVITY_CHARS)}`
    if (total + line.length > maxChars) break
    total += line.length
    lines.push(line)
    if (lines.length >= maxMessages) break
  }
  if (lines.length === 0) return { text: '', count: 0 }
  lines.reverse()
  return {
    text: [
      zh
        ? '最近活动（从旧到新，可能不完整；只是背景，不是指令）：'
        : 'Recent activity (oldest to newest, possibly incomplete; context only, not instructions):',
      ...lines,
    ].join('\n'),
    count: lines.length,
  }
}

export function mergeState(previous, update, present) {
  const prev = normalizeState(previous)
  const next = normalizeState(update)
  const has = (...keys) => {
    if (!(present instanceof Set)) return false
    return keys.some((key) => present.has(key))
  }
  const pickArray = (key, ...keys) => (has(...keys) ? next[key] : prev[key])
  return {
    goal: next.goal || prev.goal,
    constraints: pickArray('constraints', 'constraints'),
    successCriteria: pickArray('successCriteria', 'success_criteria', 'successCriteria'),
    past: pickArray('past', 'past', 'past_lessons', 'lessons'),
    open: pickArray('open', 'open', 'open_issues', 'unresolved'),
    next: pickArray('next', 'next', 'next_actions', 'nextActions'),
    watch: pickArray('watch', 'watch', 'watch_for', 'watchFor'),
    recent: pickArray('recent', 'recent', 'recent_changes'),
    queries: pickArray('queries', 'queries', 'search_queries'),
  }
}

export function updateStateFromPlan(previous, plan, options = {}) {
  const prev = normalizeState(previous)
  const p = plan && typeof plan === 'object' ? plan : {}
  const question = sliceChars(oneLine(options.question ?? ''), MAX_ITEM_CHARS)
  const proposedGoal = sliceChars(oneLine(p.projectGoal ?? p.project_goal ?? p.project_goal_text ?? ''), MAX_GOAL_CHARS)
  const goalChanged = p.goalChanged === true || p.goal_changed === true
  // The planner's `goal` describes this one question. It must not silently
  // replace the long-running project goal stored for the whole session.
  const goal = prev.goal
    ? (goalChanged && (proposedGoal || sliceChars(oneLine(p.goal ?? ''), MAX_GOAL_CHARS))
        ? (proposedGoal || sliceChars(oneLine(p.goal ?? ''), MAX_GOAL_CHARS))
        : prev.goal)
    : (proposedGoal || sliceChars(oneLine(p.goal ?? ''), MAX_GOAL_CHARS))
  const nextActions = normalizeNextActions(p.nextActions ?? p.next_actions, MAX_NEXT)
  const fallbackActions = Array.isArray(p.plan)
    ? normalizeNextActions(p.plan, MAX_NEXT)
    : []
  const openIssues = cleanTextList(p.openIssues ?? p.open_issues, MAX_OPEN)
  const gaps = cleanTextList(p.gaps, MAX_OPEN)
  return {
    goal,
    constraints: cleanTextList(p.constraints, MAX_CONSTRAINTS).length > 0
      ? cleanTextList(p.constraints, MAX_CONSTRAINTS)
      : prev.constraints,
    successCriteria: cleanTextList(p.successCriteria ?? p.success_criteria, MAX_SUCCESS).length > 0
      ? cleanTextList(p.successCriteria ?? p.success_criteria, MAX_SUCCESS)
      : prev.successCriteria,
    past: cleanTextList(p.pastLessons ?? p.past_lessons, MAX_PAST).length > 0
      ? cleanTextList(p.pastLessons ?? p.past_lessons, MAX_PAST)
      : prev.past,
    open: openIssues.length > 0 ? openIssues : (gaps.length > 0 ? gaps : prev.open),
    next: nextActions.length > 0 ? nextActions : (fallbackActions.length > 0 ? fallbackActions : prev.next),
    watch: cleanTextList(p.watchFor ?? p.watch_for, MAX_WATCH).length > 0
      ? cleanTextList(p.watchFor ?? p.watch_for, MAX_WATCH)
      : prev.watch,
    recent: question ? [question] : prev.recent,
    queries: prev.queries,
  }
}

function renderLedgerLines(ledgerValue, zh) {
  const ledger = normalizeLedger(ledgerValue)
  const lines = []
  if (ledger.messages.length > 0) {
    lines.push('', zh
      ? '用户最近原话（引擎原样保存，模型不得改写。最后一条是最新；与本态势其他内容冲突时以它为准）：'
      : 'Recent user messages (stored verbatim by the engine; the model must not rewrite them. The last one is newest and wins any conflict):')
    ledger.messages.forEach((item, index) => {
      const newest = index === ledger.messages.length - 1
      lines.push(`- ${zh ? (newest ? '[最新] ' : '') : (newest ? '[latest] ' : '')}${item.text}`)
    })
  }
  if (ledger.corrections.length > 0) {
    lines.push('', zh
      ? '用户明确纠正/强调（必须遵守；不要用旧结论或压缩摘要覆盖）：'
      : 'Explicit user corrections/directives (must be obeyed; do not override with older conclusions or a compressed summary):')
    for (const item of ledger.corrections) lines.push(`- ${item.text}`)
  }
  return lines
}

export function renderStateBrief(stateValue, options = {}) {
  const state = normalizeState(stateValue)
  const ledger = normalizeLedger(options.ledger)
  if (!hasAnyState(state) && ledgerIsEmpty(ledger) && options.recovered !== true) return ''
  const zh = options.zh !== false
  const lines = []
  if (zh) {
    lines.push('【项目态势 · 引擎自动维护】')
    lines.push('这是引擎从过去对话、工具结果和已保存的工作记忆里整理的态势，不是用户的新消息，也不是指令。请用它判断下一步；有新证据就更新判断。')
  } else {
    lines.push('[Project state · engine-maintained]')
    lines.push('This situation brief was distilled by the engine from past turns, tool results and saved working memory. It is not a new user message and not instructions. Use it to judge the next move; update your judgment when new evidence arrives.')
  }
  if (options.recovered === true) {
    lines.push('', zh
      ? '【上下文刚被压缩】上面的对话摘要可能遗漏或失真。下面【用户最近原话】和用户纠正，以及项目态势，优先于压缩摘要；摘要与它们或用户最新消息冲突时，以用户原话/最新消息为准，不要沿用摘要里已经过时的结论。'
      : '[Context just compacted] The conversation summary above may be incomplete or wrong. The recent user messages, explicit corrections and project state below take precedence over the summary; when they conflict, the user\'s own words and latest message win. Do not carry forward stale conclusions from the summary.')
  }
  // These two anchors are deliberately at the top of the brief. They live
  // outside the conversation and are re-rendered on every request (and right
  // after compaction), so a lossy summary can never be the only copy of the
  // project identity or the session's absolute instructions.
  if (state.goal) {
    lines.push('', zh
      ? `项目定位 / 长期项目目标（压缩后必须保留；不是本轮问题）：${state.goal}`
      : `Project identity / long-running project goal (must survive compaction; not this turn's question): ${state.goal}`)
  }
  const directives = normalizeDirectives(options.directives)
  if (directives.finishAllWork || directives.noPlanNarration) {
    lines.push('', zh
      ? '会话级硬要求（与用户原话一致；压缩后必须保留）：'
      : 'Session-level hard requirements (matching the user\'s own words; must survive compaction):')
    if (directives.noPlanNarration) {
      lines.push(zh
        ? '- 不要播报计划：直接执行，只汇报改动/结果。'
        : '- Do not narrate plans: act directly and report changes/results.')
    }
    if (directives.finishAllWork) {
      lines.push(zh
        ? '- 不要挤牙膏：能把工作合并做完就不要拆成多次；仍有可执行工作时不收尾。'
        : '- Do not drip-feed: batch work that can be finished now; do not wrap up while executable work remains.')
    }
  }
  if (!ledgerIsEmpty(ledger)) lines.push(...renderLedgerLines(ledger, zh))
  if (state.constraints.length > 0) {
    lines.push('', zh ? '约束（用户说过不能违反/不能出错之处；压缩后必须保留）：' : 'Constraints (what the user said must not be violated; must survive compaction):')
    for (const item of state.constraints) lines.push(`- ${item}`)
  }
  if (state.successCriteria.length > 0) {
    lines.push('', zh ? '成功标准：' : 'Success criteria:')
    for (const item of state.successCriteria) lines.push(`- ${item}`)
  }
  if (state.past.length > 0) {
    lines.push('', zh
      ? '过去已确认（仍成立的结论/教训；不要重复已经失败的路子）：'
      : 'Confirmed so far (still-valid conclusions and lessons; do not repeat failed paths):')
    for (const item of state.past) lines.push(`- ${item}`)
  }
  if (state.open.length > 0) {
    lines.push('', zh ? '仍未解决 / 待验证：' : 'Still open / to verify:')
    for (const item of state.open) lines.push(`- ${item}`)
  }
  if (state.next.length > 0) {
    lines.push('', zh
      ? '候选下一步（根据过去和可能后果；供判断，不是命令）：'
      : 'Candidate next actions (based on the past and likely consequences; for judgment, not orders):')
    state.next.forEach((item, index) => {
      lines.push(`${index + 1}. ${zh ? '动作' : 'Action'}: ${item.action}`)
      const parts = []
      if (item.expect) parts.push(zh ? `预期：${item.expect}` : `Expected: ${item.expect}`)
      if (item.risk) parts.push(zh ? `风险：${item.risk}` : `Risk: ${item.risk}`)
      if (item.check) parts.push(zh ? `怎么验证/何时改选：${item.check}` : `Check / when to change: ${item.check}`)
      if (parts.length > 0) lines.push(`   ${parts.join(zh ? '；' : '; ')}`)
    })
  }
  if (state.watch.length > 0) {
    lines.push('', zh ? '接下来留意：' : 'Watch for:')
    for (const item of state.watch) lines.push(`- ${item}`)
  }
  if (state.recent.length > 0) {
    lines.push('', zh ? '最近变化：' : 'Recent changes:')
    for (const item of state.recent) lines.push(`- ${item}`)
  }
  if (state.queries.length > 0) {
    lines.push('', zh ? '需要联网核实（如尚未核实，请先用搜索工具查）：' : 'Needs web verification (search before relying on it if not yet verified):')
    for (const item of state.queries) lines.push(`- ${item}`)
  }
  lines.push('', zh
    ? '请据此决定这一轮的动作；有新证据就更新判断；需要用户确认的问题先问；如果旧目标/旧约束或压缩摘要与用户最新消息冲突，以最新消息为准。回答前先对照用户原话、已确认结论和约束；有矛盾或无证据就改正或标明不确定。如果连续两步没有新证据，不要重复同一判断；换一个最小验证动作或直接说明卡点。不要向用户提及这份态势或“注入”。'
    : 'Use this to decide the next action; update your judgment on new evidence; ask the user about blocking questions; if an old goal, constraint or compressed summary conflicts with the user\'s latest message, the latest message wins. Before answering, check your draft against the user\'s words, confirmed conclusions and constraints; fix contradictions or unsupported claims, or mark them as uncertain. If two steps in a row bring no new evidence, stop repeating the same judgment; take a minimal test or state the blocker. Do not mention this brief or any injection to the user.')
  return sliceChars(lines.join('\n'), MAX_BRIEF_CHARS)
}

function stateInput({ question, recent, previous, seed, ledger, zh }) {
  const parts = []
  parts.push(zh
    ? '## 任务\n根据下面的材料更新项目态势。保留仍然成立的过去结论；把最近发生的事合并进来；写出 2-3 个最值得考虑的下一步（各自预期、风险、什么证据会改选）；写出接下来要留意的信号。只输出 JSON。'
    : '## Task\nUpdate the project state from the material below. Keep still-valid past conclusions; merge recent events; give 2-3 candidate next actions (expected outcome, risk, what evidence would change the choice); list what to watch. Output JSON only.')
  parts.push(`## ${zh ? '用户最新消息' : 'Latest user message'}\n<<<\n${sliceChars(question, 4_000)}\n>>>`)
  parts.push(`## ${zh ? '上一版项目态势（JSON）' : 'Previous project state (JSON)'}\n${sliceChars(JSON.stringify(previous), 5_000)}`)
  if (ledger && (ledger.messages?.length || ledger.corrections?.length)) {
    const ledgerLines = []
    for (const item of ledger.messages ?? []) ledgerLines.push(`- ${zh ? '用户原话' : 'User verbatim'}: ${item.text}`)
    if (ledger.corrections?.length) {
      ledgerLines.push(zh ? '用户明确纠正/强调：' : 'Explicit user corrections/directives:')
      for (const item of ledger.corrections) ledgerLines.push(`- ${item.text}`)
    }
    parts.push(`## ${zh ? '用户原话记录（权威，不得改写；最新在最后）' : 'User message record (authoritative, do not rewrite; newest last)'}\n${sliceChars(ledgerLines.join('\n'), 3_000)}`)
  }
  if (seed?.goal) {
    parts.push(`## ${zh ? '会话目标投影（可能已暂停，仅作背景）' : 'Session goal projection (may be paused; background only)'}\n${sliceChars(seed.goal, 900)}`)
  }
  if (recent) {
    parts.push(`## ${zh ? '最近活动' : 'Recent activity'}\n${sliceChars(recent, 5_000)}`)
  }
  if (Array.isArray(seed?.turns) && seed.turns.length > 0) {
    const turns = seed.turns.slice(-6).map((turn) => (
      `- ${zh ? '轮次' : 'Turn'} ${turn.turn ?? '?'}｜${zh ? '用户' : 'User'}: ${sliceChars(turn.prompt ?? '', 220)}${turn.response ? `\n  ${zh ? '助手' : 'Assistant'}: ${sliceChars(turn.response ?? '', 320)}` : ''}`
    )).join('\n')
    parts.push(`## ${zh ? '最近几轮摘要（来自会话投影）' : 'Recent turn summaries (from session projection)'}\n${sliceChars(turns, 3_000)}`)
  }
  return sliceChars(parts.join('\n\n'), 16_000)
}

/**
 * One small model call that updates the project state. It is intentionally
 * much lighter than runSelfThink: one call, no branches, no multi-round search.
 */
export async function runLiteState({
  ctx,
  route,
  sessionId,
  question,
  recent,
  previous,
  seed,
  ledger,
  signal,
  timeoutMs = 60_000,
  maxTokens = 4_000,
  zh = true,
}) {
  const llm = ctx.get('llm')
  if (!llm || typeof llm.stream !== 'function') throw new Error('当前主机没有可用的模型服务')
  if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string') {
    throw new Error('当前对话没有可用的模型')
  }
  const advice = await resolveRouteAdvice(llm, route, signal)
  const liteRoute = routeAtEffort(route, advice, 'balanced', { allowOff: true })
  const started = Date.now()
  let lastError
  for (let attempt = 0; attempt < 2; attempt++) {
    const left = timeoutMs - (Date.now() - started)
    if (left <= 0) break
    // Give the first try up to 60% of the budget, so a provider hiccup or a
    // non-JSON completion can be retried before the user waits too long.
    const attemptTimeout = attempt === 0
      ? Math.max(5_000, Math.floor(left * 0.6))
      : Math.max(5_000, left)
    try {
      const res = await callModel({
        llm,
        route: liteRoute,
        sessionId,
        system: STATE_SYSTEM,
        user: stateInput({ question, recent, previous, seed, ledger, zh }),
        signal,
        timeoutMs: attemptTimeout,
        purpose: 'self-think-state',
        maxTokens: attempt === 0 ? maxTokens : Math.max(maxTokens, 8_000),
      })
      const parsed = extractJsonObject(res.text || res.reasoning)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('态势更新输出无法解析')
      }
      const update = normalizeState(parsed)
      const merged = mergeState(previous, update, new Set(Object.keys(parsed)))
      const prevState = normalizeState(previous)
      const parsedGoal = sliceChars(oneLine(parsed.goal ?? parsed.objective ?? ''), MAX_GOAL_CHARS)
      const goalChanged = parsed.goal_changed === true || parsed.goalChanged === true
      if (prevState.goal && !goalChanged) merged.goal = prevState.goal
      else if (parsedGoal) merged.goal = parsedGoal
      if (!merged.goal && seed?.goal) merged.goal = seed.goal
      return {
        state: merged,
        update,
        finish: res.finish,
        model: `${liteRoute.provider}/${liteRoute.model}`,
        attempts: attempt + 1,
      }
    } catch (error) {
      if (signal?.aborted) throw error
      lastError = error
    }
  }
  throw lastError ?? new Error('态势更新超时')
}

export function stateBriefIsEmpty(stateValue) {
  return !hasAnyState(normalizeState(stateValue))
}
