// Coach brain P2 on the server (coach-brain.md §3 steps 1, 2 and 4 without the
// AI; §5.1 timing; §13.2): the rules-only brain.
//
// - doseFor: today's dose for one session, from the athlete model and its
//   uncertainty, under the readiness ceiling (lib/brain/doses.ts). Stored on
//   the session (sessions.dose_json) and read back by every start route and
//   preview, so what Today shows is what starts. One computation for every
//   kind of session; no multiplying factors.
// - runBrainNight: the NIGHTLY re-plan, the only one. Skipped when nothing
//   was logged and the app wasn't opened in the last 2 days. It makes sure
//   the week's sessions exist (one creation path, coachData.generateDaySessions),
//   solves the rest of the week (lib/brain/outline.ts: at most 2 changes, each
//   a change row with its rune and UNDO), then writes the doses.
// - capToday: the morning check-in can only CAP today's dose (AMBER or RED,
//   rules only, never another day). A cap that changes what he sees is a
//   change row with UNDO; UNDO holds the session for the week.
// His own changes (add, replace, skip, move) apply at once; this night's pass
// absorbs them.

import { and, desc, eq, gte, inArray, isNull, lt, lte } from 'drizzle-orm'
import { bodyAlerts, coachDecisions, combos, dailyLogs, exercises, runSessions, sessions, settings, trainingMaxes, userProfile, weekAdjustments, type sessions as SessionsTable } from '../db/schema'
import type { createDB } from '../db/client'
import { buildAthleteModel, modelSummary, usualStartOf } from '../lib/brain/athleteModel'
import { activeMove, blockReadinessFor } from './readiness'
import { inLighter, lighterBag, lighterRun, lighterStrength } from '../lib/brain/blockMove'
import { TRIGGERED_BAG_WHY, TRIGGERED_RUN_WHY, TRIGGERED_WHY, triggeredLighter } from '../lib/brain/lighterWeek'
import { candidateClassDays, classLadder, classLean, classSlotChoices, learnedClassSlots } from '../lib/brain/classPicker'
import { classDaySlots } from '../lib/classSlots'
import { LONG_CAP_MIN, SESSION_CAP_MIN, bagDose, capRunDose, ceilingFor, runDose, strengthDose, tweakBag, tweakRun, tweakStrength, CEILING, LEVELS, levelAbove, minLevel, type BagDose, type DoseCtx, type Level, type RunDose, type StrengthDose, type TbIn, type Tweak } from '../lib/brain/doses'
import { strengthDayFor } from '../lib/blockZero/weekPlan'
import { TB_PRESS_ID, pressPickFrom, tbMaxKg, tbPlanFor, type TbDay, type TbPress } from '../lib/brain/tbWave'
import { hoursAfter, score as outlineScore, solveOutline, violations as outlineViolations, type OutlineChange, type OutlineIn, type OutlineSession } from '../lib/brain/outline'
import { athleteSignals, goalSignals } from '../lib/brain/signals'
import { currentComboTier } from '../lib/comboTiers'
import { pushRoom, rangeFor, tweakedWords, type PushRoom } from '../lib/brain/candidates'
import { arbitrate, DAILY_CALL_CAP, DAY_KEYS, doseWords, MAX_WEEK_ACTIONS, packetFacts, rulesDecision, type AiWeekAction, type Candidate, type DecisionPacket, type FinalDecision, type SolverChange, type WeekScorer, type WeekSession } from '../lib/brain/decision'
import { callDecision, existingDecision, inputHash, loadRecentNotes, loadStalled, overCap, spendToday, storeDecision, type CallOutcome, type DecisionRecord } from './coachDecision'
import { applyNotebookOps, loadEvidenceIndex, rebuildNotebook } from './notebook'
import { evidenceLines, notebookLines } from '../lib/brain/notebook'
import { lowerState, nightRead, readinessState, STATE_RANK, type NightRead, type ReadinessState } from '../lib/brain/readiness'
import { activeState, tempStates, type TempState } from '../lib/brain/tempStates'
import type { AthleteModel, ModelCheckIn, ModelEvents } from '../lib/brain/types'
import { landmineHistory, landmineSessions } from '../lib/landmine'
import { repsLastFrom } from '../lib/brain/progression'
import { KEY_TYPES } from '../lib/keyTypes'
import { getRunWalkWeek, isBlockZeroModelRun, weeklyRunCap, type WeeklyRunContext } from '../lib/blockZero'
import { isHardRun, isHeavyLegs } from '../lib/coach/sessions'
import { applyContext, coachEaseFrom, injuryActionFor, isoOf, mondayOf, runAllowanceBaseSec, slotStart, withMergedLifts, type InjuryFlag } from '../lib/coach'
import { getStrengthTemplate, getWaveLoadingSetsReps, getWeekPercentage } from '../lib/strengthTemplates'
import { bodyweightOk, loadEquipment, type AccessorySetLog, type LoadEquipment } from '../lib/strengthLoads'
import { getActiveBlock } from './blockZeroData'
import { runWarmupSec } from '../lib/foundation'
import { blockKind, blockStartDay, bodyPlanMark, dayHasPlan, generateDaySessions, insertDayEntries, loadInjuryFlag, loadTemplateExtras, resolveWeekPlan, storedShape, storedWeekPlan, trainingWeekFor, weekStamps } from './coachData'
import { FIXED_KEY, classSetting, isHardRow, planOf, reshapeWeek, runsReady } from './onePlan'
import { STEP_SHAPE, dayEntries } from '../lib/brain/weekBuilder'
import { loadHistorySeed, loadModelEvents, modelFromDay } from './athleteModel'
import { CONTINUOUS_FROM_SEC, firstStrengthPick, type HistorySeed } from '../lib/brain/history'
import { emptyState, loadHeld, loadWeekChanges, pmStart, recordChanges, snap, type NewChange } from './changes'
import { GOAL_5K_SEC, HARD_NOTES, HARD_START_LABEL, hardKindOf, nudgesSince, hardLabel, hardPlan, hardRunDose, hardWeek, isHardLabel, latestTest, planWeekRuns, speedsFrom, estimateFiveKSec, testReady, type RecentHard, type WeekRun, type WeekRunKind } from '../lib/brain/hardRuns'
import { fiveKTests } from './fiveK'

type DB = ReturnType<typeof createDB>
type SessionRow = typeof SessionsTable.$inferSelect

export const DOSE_VERSION = 1

/** What dose_json holds. */
export interface StoredDose {
  v: number
  sessionId: string
  day: number
  type: string
  /** The inputs the dose depends on beyond the model: recomputed when any changes. */
  stamp: string
  state: ReadinessState
  stateWhy: string | null
  level: Level
  strength?: StrengthDose
  run?: RunDose
  bag?: BagDose
  /** The model as the rules read it (the replay and P3 read this). */
  facts: { u: number | null; modelState: string | null }
  /** What blocks a push above the rules' default (item 12): a back flag, an injury, raven or body plan. */
  flags?: { back: boolean; injury: boolean }
  why: string[]
  at: number
  /** The night's decision for this day (coach brain P3): its level, tweak and why. */
  decision?: DoseDecision
}

/** What the nightly decision chose for a session today (coach_decisions row id). */
export interface DoseDecision {
  id: string | null
  day: number
  level: Level
  tweak: Tweak
  why: string | null
  from: 'ai' | 'rules'
  /** Above the rules' default with numeric evidence (item 12): dosed with this level as a floor, under the ceiling. */
  above?: boolean
}

/** A morning cap on a session (context_json.brainCap): the check-in's state. UNDO removes it. */
export interface BrainCap { state: ReadinessState; why: string | null; at: number }

export function brainCapFrom(contextJson: string | null | undefined): BrainCap | null {
  if (!contextJson) return null
  try {
    const c = (JSON.parse(contextJson) as { brainCap?: BrainCap }).brainCap
    return c && typeof c.state === 'string' ? c : null
  } catch { return null }
}

export function parseDose(json: string | null | undefined): StoredDose | null {
  if (!json) return null
  try {
    const d = JSON.parse(json) as StoredDose
    return d && d.v === DOSE_VERSION ? d : null
  } catch { return null }
}

// ─── Inputs (step 1: the facts) ──────────────────────────────

export interface BrainInputs {
  today: number
  model: AthleteModel
  events: ModelEvents
  checkIns: ModelCheckIn[]
  notesByDay: Map<number, string>
  sickDays: Set<number>
  backByDay: Map<number, number | null>
  openPlans: Array<{ region: string }>
  tmKg: Record<string, number>
  /** Training maxes set inside the active block. Block Zero reads only these: older ones are placeholders. */
  tmInBlockKg: Record<string, number>
  equipment: Record<string, LoadEquipment>
  /** Exercises he can do at bodyweight (no weight prescribed, none needed to log). */
  bodyweightIds: string[]
  /** Short states from his notes and sick skips (sick, away, busy), each with its own end. */
  temp: TempState[]
  /** The move to the next block in force (coach-brain §8): its lighter days are dosed lighter. */
  move: { lighterFrom: number; monday: number } | null
  /** The block's first day: a lighter week his body triggers never comes in its first 3 weeks. */
  planStart?: number
  /** His history before the block, the model's starting point (lib/brain/history.ts). */
  seed?: HistorySeed | null
}

export async function loadBrainInputs(db: DB, today: number): Promise<BrainInputs> {
  const fromDay = await modelFromDay(db, today)
  const events = await loadModelEvents(db, Math.min(fromDay, today), today)
  const seed = await loadHistorySeed(db, Math.min(fromDay, today), today)
  const model = buildAthleteModel(events, today, { fromDay: Math.min(fromDay, today), seed })
  // Check-ins for readiness: the 40 days before, whatever the block (the baseline is his).
  const logs = await db.select().from(dailyLogs).where(and(gte(dailyLogs.logDate, today - 40), lte(dailyLogs.logDate, today + 7)))
  const checkIns: ModelCheckIn[] = logs.map(l => ({ day: l.logDate, sleepHours: l.sleepHours, sleepQuality: l.sleepQuality, energy: l.energy, soreness: l.soreness, stress: l.stress, mood: l.mood, backToday: l.backToday }))
  const sick = await db.select({ day: sessions.scheduledDate, reason: sessions.skipReason }).from(sessions)
    .where(and(eq(sessions.status, 'skipped'), gte(sessions.scheduledDate, today - 14), lte(sessions.scheduledDate, today + 7)))
  const alerts = await db.select({ region: bodyAlerts.region, appliedOn: bodyAlerts.appliedOn }).from(bodyAlerts).where(isNull(bodyAlerts.clearedAt))
  const tms = await db.select().from(trainingMaxes)
  const exRows = await db.select({ id: exercises.id, equipment: exercises.equipment }).from(exercises)
  return {
    today,
    model,
    events,
    checkIns,
    notesByDay: new Map(logs.filter(l => l.notes).map(l => [l.logDate, l.notes as string])),
    sickDays: new Set(sick.filter(s => s.day != null && s.day >= today - 2 && (s.reason === 'sick' || s.reason === 'illness')).map(s => s.day as number)),
    temp: tempStates([
      ...events.notes.filter(n => n.day >= today - 21),
      ...sick.filter(s => s.day != null && s.day <= today && (s.reason === 'sick' || s.reason === 'illness')).map(s => ({ day: s.day as number, text: 'Skipped: sick' })),
    ], today),
    backByDay: new Map(logs.map(l => [l.logDate, l.backToday])),
    openPlans: alerts.filter(a => a.appliedOn != null).map(a => ({ region: a.region })),
    tmKg: Object.fromEntries(tms.map(t => [t.exerciseId, t.weightKg])),
    tmInBlockKg: Object.fromEntries(events.trainingMaxes.filter(t => t.day >= Math.min(fromDay, today)).map(t => [t.exerciseId, t.weightKg])),
    equipment: Object.fromEntries(exRows.map(e => [e.id, loadEquipment(e.equipment)])),
    bodyweightIds: exRows.filter(e => bodyweightOk(e.equipment)).map(e => e.id),
    move: await activeMove(db),
    planStart: fromDay,
    seed,
  }
}

/**
 * The night's ceiling for `day`: yesterday's state (FRESH may push; AMBER or
 * RED yesterday is AMBER today until the morning says otherwise). Days ahead
 * are GREEN.
 */
export function nightState(inp: BrainInputs, day: number): NightRead {
  return nightRead({ checkIns: inp.checkIns, today: inp.today, sickDays: inp.sickDays, notesByDay: inp.notesByDay, temp: inp.temp }, day)
}

/** The morning's own read for `day`, when he has checked in. */
export function morningState(inp: BrainInputs, day: number): { state: ReadinessState; why: string | null } | null {
  const r = readinessState(inp.checkIns, day, { sickSkip: inp.sickDays.has(day), notes: inp.notesByDay.get(day) ?? null })
  return r.checkedIn || inp.sickDays.has(day) ? { state: r.state, why: r.why } : null
}

// ─── One session's dose (step 2: options, limits, the rules' pick) ─

/** Main lifts as the template (plus any missed session's merged lifts) has them. */
/**
 * Accessories he has done in the block: per lift, the last finished session's
 * logged working sets with a weight, and how many working sets it planned
 * (the same double progression the exercise history reads).
 */
export function accessoryLastFrom(events: Pick<ModelEvents, 'sessions' | 'sets'>, before: number): Record<string, { sets: AccessorySetLog[]; plannedSets: number }> {
  const done = new Set(events.sessions.filter(x => x.status === 'completed' && x.day < before).map(x => x.id))
  const rows = events.sets.filter(x => (x.section === 'accessory' || x.section === 'core') && !x.isWarmup && done.has(x.sessionId))
  const lastDay = new Map<string, { day: number; sessionId: string }>()
  for (const x of rows) {
    if (!x.logged || x.weightKg == null || !(x.weightKg > 0)) continue
    const cur = lastDay.get(x.exerciseId)
    if (!cur || x.day > cur.day) lastDay.set(x.exerciseId, { day: x.day, sessionId: x.sessionId })
  }
  const out: Record<string, { sets: AccessorySetLog[]; plannedSets: number }> = {}
  for (const [id, { sessionId }] of lastDay) {
    const mine = rows.filter(x => x.exerciseId === id && x.sessionId === sessionId)
    out[id] = {
      plannedSets: mine.length,
      sets: mine.filter(x => x.logged && x.weightKg != null && x.weightKg > 0).map(x => ({ weightKg: x.weightKg as number, reps: x.reps, plannedReps: x.plannedReps, rir: x.rir })),
    }
  }
  return out
}

/** Rebuild Phases 4-5: the landmine moves' last two sessions and how many, and the reps-only moves' last session. */
export function strengthHistoryFrom(events: Pick<ModelEvents, 'sessions' | 'sets'>, before: number) {
  const done = new Set(events.sessions.filter(x => x.status === 'completed' && x.day < before).map(x => x.id))
  return { landmineLast: landmineHistory(events.sets, done, before), landmineSessions: landmineSessions(events.sets, done, before), repsLast: repsLastFrom(events.sets, done, before) }
}

function templateFor(s: Pick<SessionRow, 'scheduledDate' | 'blockWeek' | 'blockType' | 'label' | 'contextJson'>) {
  const day = s.scheduledDate ?? 0
  const kind = s.blockType === 'block_zero' ? 'block_zero' : 'fighter'
  const week = s.blockWeek ?? 1
  return withMergedLifts(getStrengthTemplate(new Date(day * 86400000).getUTCDay(), week, kind, s.label), s.contextJson, week, kind)
}

/** Run guards (R7 single run, R8 weekly), relative to a session's day; the session itself left out. */
export async function loadRunGuardInputs(db: DB, sessionId: string | null, weekPlanId: string | null, epochDay: number): Promise<{ longestLast30Sec: number; weekly: WeeklyRunContext }> {
  const monday = mondayOf(epochDay)
  const historyStart = Math.min(epochDay - 30, monday - 14)
  const done = await db
    .select({ sessionId: sessions.id, scheduledDate: sessions.scheduledDate, durationSec: runSessions.durationSec })
    .from(runSessions)
    .innerJoin(sessions, eq(runSessions.sessionId, sessions.id))
    .where(and(eq(sessions.status, 'completed'), gte(sessions.scheduledDate, historyStart), lte(sessions.scheduledDate, monday + 6)))
  const others = done.filter(r => r.sessionId !== sessionId && r.scheduledDate != null)
  const longestLast30Sec = others.filter(r => r.scheduledDate! >= epochDay - 30 && r.scheduledDate! <= epochDay).reduce((m, r) => Math.max(m, r.durationSec ?? 0), 0)
  const weekSec = (from: number) => others.filter(r => r.scheduledDate! >= from && r.scheduledDate! < from + 7).reduce((sum, r) => sum + (r.durationSec ?? 0), 0)
  const lastWeekRunSec = runAllowanceBaseSec(weekSec(monday - 7), weekSec(monday - 14))
  const thisWeekSoFarSec = others.filter(r => r.scheduledDate! >= monday && r.scheduledDate! <= monday + 6).reduce((sum, r) => sum + (r.durationSec ?? 0), 0)
  const upcoming = await db.select({ id: sessions.id, type: sessions.type, status: sessions.status, weekPlanId: sessions.weekPlanId })
    .from(sessions).where(and(gte(sessions.scheduledDate, epochDay), lte(sessions.scheduledDate, monday + 6)))
  const laterRuns = upcoming.filter(s => s.id !== sessionId && (weekPlanId == null || s.weekPlanId === weekPlanId) && (s.type === 'foundation_run' || s.type === 'running') && (s.status === 'planned' || s.status === 'in_progress'))
  return { longestLast30Sec, weekly: { lastWeekRunSec, thisWeekSoFarSec, sessionsLeftThisWeek: laterRuns.length + 1 } }
}

/** Earlier run doses: the last one's running seconds and whether a run already went up this calendar week. */
async function runDoseHistory(db: DB, s: Pick<SessionRow, 'id' | 'scheduledDate'>): Promise<{ lastRunSec: number | null; riseThisWeek: boolean }> {
  const day = s.scheduledDate ?? 0
  const rows = await db.select({ id: sessions.id, day: sessions.scheduledDate, doseJson: sessions.doseJson, status: sessions.status }).from(sessions)
    .where(and(inArray(sessions.type, ['foundation_run', 'running']), gte(sessions.scheduledDate, day - 21), lt(sessions.scheduledDate, day)))
  const doses = rows.filter(r => r.id !== s.id && (r.status === 'completed' || r.status === 'in_progress'))
    // A walk-only dose (an easy walk or bike) ran nothing: it is not the last run (audit #8).
    // A hard run has its own targets (rebuild Phase 3): it is never the easy run's "last run" or its rise.
    // Nor is the week's longer run (it grows on its own path).
    .map(r => { const run = parseDose(r.doseJson)?.run; return { day: r.day as number, sec: run && !run.walkOnly && !run.hard && !run.long && run.runTotalSec > 0 ? run.runTotalSec : null } })
    .filter((r): r is { day: number; sec: number } => r.sec != null)
    .sort((a, b) => a.day - b.day)
  const last = doses[doses.length - 1] ?? null
  const monday = mondayOf(day)
  let rise = false
  for (let i = 1; i < doses.length; i++) if (doses[i].day >= monday && doses[i].sec > doses[i - 1].sec) rise = true
  return { lastRunSec: last?.sec ?? null, riseThisWeek: rise }
}

/** Strength sessions this week (before this one) that stepped a lift up. */
async function steppedThisWeek(db: DB, s: Pick<SessionRow, 'id' | 'scheduledDate'>): Promise<string[]> {
  const day = s.scheduledDate ?? 0
  const rows = await db.select({ id: sessions.id, doseJson: sessions.doseJson, status: sessions.status }).from(sessions)
    .where(and(eq(sessions.type, 'strength'), gte(sessions.scheduledDate, mondayOf(day)), lt(sessions.scheduledDate, day)))
  return rows.filter(r => r.id !== s.id && r.status !== 'skipped' && r.status !== 'missed')
    .flatMap(r => (parseDose(r.doseJson)?.strength?.lifts ?? []).filter(l => l.change === 'increase').map(l => l.exerciseId))
}

/** The last similar session felt 2+ over its target (RPE 9+), or the next morning was sore (4+). */
async function lastFeltHard(db: DB, s: Pick<SessionRow, 'id' | 'type' | 'scheduledDate'>, inp: BrainInputs): Promise<string | null> {
  const day = s.scheduledDate ?? 0
  const rows = await db.select({ id: sessions.id, day: sessions.scheduledDate, rpe: sessions.rpe }).from(sessions)
    .where(and(eq(sessions.type, s.type), eq(sessions.status, 'completed'), gte(sessions.scheduledDate, day - 10), lt(sessions.scheduledDate, day)))
  const last = rows.filter(r => r.id !== s.id && r.day != null).sort((a, b) => (b.day as number) - (a.day as number))[0]
  if (!last) return null
  const target = s.type === 'strength' ? 7 : 5
  if (last.rpe != null && last.rpe >= target + 2) return `Last time felt like a ${last.rpe}.`
  const next = inp.checkIns.find(c => c.day === (last.day as number) + 1)
  if (next?.soreness != null && next.soreness >= 4) return `Soreness ${next.soreness} the morning after last time.`
  return null
}

function injuryFrom(s: Pick<SessionRow, 'type' | 'contextJson'>, flag: InjuryFlag | null) {
  const a = injuryActionFor(s.type, flag)
  // A raven plan's one-set ease on this session (bodyWatch writes it as coachEase, source injury).
  const raven = coachEaseFrom(s.contextJson)
  return { action: a, ravenOneSet: raven?.source === 'injury' && raven.kind === 'one_set' ? raven.reason : null }
}

/**
 * Compute a session's dose now. Null for sessions with no dose to set
 * (Foundation, Reset, a class: a class is a fixed hour the gym runs).
 */
export interface ComputeOpts {
  /** The decision to apply (null: none; omitted: the one stored on the session for its day). */
  decision?: DoseDecision | null
  /** A level cap without a decision (the candidates the rules offer). */
  levelCap?: Level | null
  /** A level above the rules' default to dose at (item 12's above candidates); the ceiling still holds. */
  levelFloor?: Level | null
}

/** The decision stored on a session for its own day, if any. */
export function storedDecision(s: Pick<SessionRow, 'doseJson' | 'scheduledDate'>): DoseDecision | null {
  const d = parseDose(s.doseJson)?.decision
  return d && d.day === s.scheduledDate ? d : null
}

export async function computeDose(db: DB, s: SessionRow, today: number, inp?: BrainInputs, opts: ComputeOpts = {}): Promise<StoredDose | null> {
  const inputs = inp ?? await loadBrainInputs(db, today)
  const dose = await computeRulesDose(db, s, today, inputs, opts)
  if (!dose) return null
  const dec = opts.decision !== undefined ? opts.decision : storedDecision(s)
  if (!dec) return dose
  // A rough morning that lowered the ceiling under the decision's level: its own why leads.
  const cap = brainCapFrom(s.contextJson)
  const capLowered = cap != null && levelAbove(dec.level, CEILING[cap.state]) && STATE_RANK[cap.state] < STATE_RANK[nightState(inputs, s.scheduledDate ?? today).state]
  return withDecision(dose, dec, inputs, capLowered)
}

/** The decision's tweak and why on a dose already capped at its level. */
function withDecision(d: StoredDose, dec: DoseDecision, inp: BrainInputs, capLowered: boolean): StoredDose {
  const out: StoredDose = { ...d, decision: dec }
  if (out.strength) out.strength = tweakStrength(out.strength, dec.tweak, inp.equipment)
  if (out.run) out.run = tweakRun(out.run, dec.tweak)
  if (out.bag) out.bag = tweakBag(out.bag, dec.tweak)
  out.level = out.strength?.level ?? out.run?.level ?? out.bag?.level ?? out.level
  if (dec.from === 'ai' && dec.why && !capLowered) out.why = [dec.why]
  return out
}

async function computeRulesDose(db: DB, s: SessionRow, today: number, inp: BrainInputs | undefined, opts: ComputeOpts): Promise<StoredDose | null> {
  if (!KEY_TYPES.has(s.type) || s.type === 'mt_class' || s.type === 'skip_rope' || s.type === 'bag_conditioning') return null
  const day = s.scheduledDate ?? today
  const inputs = inp ?? await loadBrainInputs(db, today)
  const night = nightState(inputs, day)
  const cap = brainCapFrom(s.contextJson)
  const effective = cap && STATE_RANK[cap.state] < STATE_RANK[night.state] ? { state: cap.state, why: cap.why } : night
  const dec = opts.decision !== undefined ? opts.decision : storedDecision(s)
  const levelCap = opts.levelCap ?? dec?.level ?? null
  const levelFloor = opts.levelFloor ?? (dec?.above ? dec.level : null)
  const flag = await loadInjuryFlag(db, day)
  const inj = injuryFrom(s, flag)
  const backToday = inj.action.action === 'back_swap' ? 1 : (inputs.backByDay.get(day) ?? null)
  const plan = bodyPlanMark(s.contextJson)
  const lightKind = lighterOn(inputs, day)
  const lighter = lightKind != null
  const lightWhy = lightKind === 'triggered' ? { strength: TRIGGERED_WHY, run: TRIGGERED_RUN_WHY, bag: TRIGGERED_BAG_WHY } : null
  // The morning after a class (by its real slot): heavy legs or a hard run only on a green morning, else eased (§5.2).
  let capAfterClass: Level | null = levelCap
  let afterClassWhy: string | null = null
  if ((effective.state === 'AMBER' || effective.state === 'RED') && ((s.type === 'strength' && isHeavyLegs(s, s.blockType === 'block_zero' ? 'block_zero' : 'fighter')) || isHardRun({ type: s.type, notes: s.notes, estimatedMin: null }))) {
    const cls = (await db.select({ day: sessions.scheduledDate, slot: sessions.timeSlot, status: sessions.status }).from(sessions)
      .where(and(eq(sessions.type, 'mt_class'), gte(sessions.scheduledDate, day - 1), lte(sessions.scheduledDate, day))))
      .filter(c => c.day != null && c.status !== 'skipped' && c.status !== 'missed')
    const me = { day, slot: s.timeSlot === 'pm' ? 'pm' as const : 'am' as const }
    if (cls.some(c => { const h = hoursAfter({ day: c.day as number, slot: c.slot === 'am' ? 'am' : 'pm' }, me); return h > 0 && h < 24 })) {
      capAfterClass = levelCap ? minLevel(levelCap, 'EASE') : 'EASE'
      afterClassWhy = 'A class in the last 24 hours and not a green morning: easier today.'
    }
  }
  // Away, per his note (rebuild Phase 8, audit #12): the rules read it too, not only the AI.
  const away = tempMode(inputs, day) === 'away'
  const ctx: DoseCtx = { day, state: effective.state, stateWhy: afterClassWhy && effective.why ? `${effective.why} ${afterClassWhy}` : (afterClassWhy ?? effective.why), model: inputs.model, backToday: plan?.op === 'back' ? 1 : backToday, openPlans: inputs.openPlans, levelCap: capAfterClass, levelFloor, away }
  // Page 99: a Block Zero lift day is Tactical Barbell; where it stands on the wave is part of the dose.
  const tb = s.type === 'strength' && s.blockType === 'block_zero' ? tbFor(s, inputs, day) : null
  const base = {
    v: DOSE_VERSION, sessionId: s.id, day, type: s.type, state: effective.state, stateWhy: effective.why,
    stamp: doseStamp(s, cap, ctx.backToday, lighter, await stampTest(db, s, today), tempMode(inputs, day), tb ? JSON.stringify(tb) : null), at: Math.floor(Date.now() / 1000),
    flags: {
      back: (ctx.backToday != null && ctx.backToday <= 2) || inputs.model.back.openPlans > 0 || inj.action.action === 'back_swap',
      injury: inj.action.action !== 'none' || inj.ravenOneSet != null || plan != null || inputs.openPlans.length > 0,
    },
  }

  if (s.type === 'strength') {
    const t = templateFor(s)
    const kind = s.blockType === 'block_zero' ? 'block_zero' : 'fighter'
    const main = t.exercises.filter(e => e.section === 'main').map(e => ({ exerciseId: e.exerciseId, label: e.label, reps: e.sets.find(x => !x.isWarmup && x.loadMultiplier == null)?.targetReps ?? 8, notes: e.notes ?? null }))
    let fighter: { loadKg: Record<string, number | null>; sets: number; reps: number } | null = null
    if (kind === 'fighter') {
      const pct = getWeekPercentage(s.blockWeek ?? 1, 'fighter')
      const wave = getWaveLoadingSetsReps(s.blockWeek ?? 1, 'fighter')
      fighter = { loadKg: Object.fromEntries(main.map(m => [m.exerciseId, inputs.tmKg[m.exerciseId] != null ? Math.round(inputs.tmKg[m.exerciseId] * pct * 100) / 100 : null])), sets: wave.sets, reps: wave.reps }
    }
    // An injury flag or the raven's one-set plan: one set less, never more than HOLD (a limit, not a stack).
    const limitWhy = inj.action.action === 'ease' || inj.action.action === 'back_swap' ? inj.action.note : inj.ravenOneSet
    // Accessory and core rows: their weights come from the dose too (find your weight, then double progression).
    const accessories = t.exercises.filter(e => e.section === 'accessory' || e.section === 'core').map(e => {
      const work = e.sets.filter(x => !x.isWarmup)
      return { exerciseId: e.exerciseId, label: e.label, section: e.section as 'accessory' | 'core', sets: work.length, reps: work[0]?.targetReps ?? 10 }
    })
    const dose = strengthDose(limitWhy ? { ...ctx, state: lowerState(ctx.state, 'AMBER'), stateWhy: limitWhy } : ctx, {
      kind, main, fighter, tmKg: kind === 'block_zero' ? inputs.tmInBlockKg : inputs.tmKg, equipment: inputs.equipment,
      steppedThisWeek: await steppedThisWeek(db, s), lastFeltHard: await lastFeltHard(db, s, inputs),
      accessories, bodyweightIds: inputs.bodyweightIds, accessoryLast: accessoryLastFrom(inputs.events, day),
      ...strengthHistoryFrom(inputs.events, day), tb,
    })
    const u = dose.lifts.length ? Math.round((dose.lifts.reduce((n, l) => n + l.u, 0) / dose.lifts.length) * 100) / 100 : null
    if (lighter) {
      const light = lighterStrength(dose, lightWhy?.strength, { oneEase: lightWhy != null })
      return { ...base, level: light.level, strength: light, facts: { u, modelState: light.lifts[0]?.state ?? null }, why: light.why }
    }
    return { ...base, level: dose.level, strength: dose, facts: { u, modelState: dose.lifts[0]?.state ?? null }, why: dose.why }
  }

  if (s.type === 'foundation_run' || s.type === 'running') {
    const guards = await loadRunGuardInputs(db, s.id, s.weekPlanId, day)
    // The model's line (audit #32: one HR line, the same one the model judges his runs against).
    const ceiling = { bpm: inputs.model.run.lineBpm }
    const hist = await runDoseHistory(db, s)
    // Page 76: a hard run (tempo, intervals, the 5K test) at the last test's speeds.
    // A rough (RED) morning, an injury or the raven: the easy walk or bike below, as for any run.
    // Before he runs 10 min straight: the easy run-walk ("hard runs start once you run 10 minutes straight").
    const bike = inj.action.action === 'walk_or_bike' ? { label: 'Easy bike', why: inj.action.note ?? 'Easy bike today.' } : null
    const kind = hardKindOf(s)
    const tests = kind || s.blockType === 'block_zero' ? await fiveKTests(db) : []
    const lastTest = latestTest(tests, day - 1)
    // The raven's plan on this run, or one open for his legs: the easy run its plan shapes.
    const legPlan = plan != null || inputs.openPlans.some(p => LEG_REGIONS.has(p.region))
    // Just over being sick, or away (rebuild Phase 8): an easy run in place of a hard one or the test.
    const returning = night.returning === true
    if (kind && !bike && !legPlan && !returning && !away && ceilingFor(ctx) !== 'RECOVER' && ceilingFor(ctx) !== 'REST' && inputs.model.run.rungSec >= CONTINUOUS_FROM_SEC) {
      const ease = lighter || ctx.state === 'AMBER' || (ctx.levelCap != null && !levelAbove(ctx.levelCap, 'EASE'))
      // R7 (no run over 110% of the longest in 30 days) and R8 (the week's budget, shared by the runs left):
      // fewer reps or minutes to fit. The test keeps its 5 km (only its warm-up shortens).
      const capSec = Math.min(guards.longestLast30Sec ? Math.floor(guards.longestLast30Sec * 1.1) : Infinity, weeklyRunCap(1e9, guards.weekly).capSec)
      const { plan: hp, why } = hardPlan({
        kind, weeksSince: await weeksSinceSpeeds(db, day, lastTest), fiveK: lastTest, easyPaceSecKm: inputs.model.run.easyPaceSecKm,
        maxHr: inputs.events.profile.maxHr, lineBpm: ceiling.bpm, ease, capSec: Number.isFinite(capSec) ? capSec : null,
        // Speeds nudge up between tests from his hard runs' own results (rebuild Phase 3).
        nudges: nudgesSince(inputs.model.run.hardRecent ?? [], lastTest?.day ?? null),
      })
      const level: Level = ease ? 'EASE' : 'HOLD'
      const whyAll = [...(ease && ctx.stateWhy ? [ctx.stateWhy] : []), ...(lighter ? [lightWhy ? 'Lighter week: one rep fewer.' : 'Lighter week before The Campaign: one rep fewer.'] : []), ...why]
      const dose = hardRunDose(level, hp, whyAll)
      return { ...base, level, run: dose, facts: { u: inputs.model.run.u, modelState: inputs.model.run.state }, why: whyAll }
    }
    // Block Zero's easy runs (the run-walk, and a plain easy / Zone 2 run) follow the model's rung.
    const runWalk = isBlockZeroModelRun(s) || (kind != null && s.blockType === 'block_zero')
    let plannedSec: number | null = null
    // An easy run outside the one plan (an old Fighter row): his rung, at least 10 minutes (the fixed
    // 20-minute Zone 2 run and the 12-week run plan are gone; rebuild Phase 3).
    if (!runWalk) plannedSec = Math.max(CONTINUOUS_FROM_SEC, Math.round(inputs.model.run.rungSec / 60) * 60)
    const rawRun = runDose(ctx, {
      kind: runWalk ? 'run_walk' : 'continuous', longestLast30Sec: guards.longestLast30Sec || null, weekly: guards.weekly, hrCeilingBpm: ceiling.bpm,
      maxRungSec: plan?.shapeWeek != null ? getRunWalkWeek(plan.shapeWeek).runSec : null, bike, plannedSec,
      lastRunSec: hist.lastRunSec, riseThisWeek: hist.riseThisWeek,
      // The week's longer Zone 2 Run (the week plan's long mark): its own path (rebuild Phase 3).
      ...(planOf(s.contextJson)?.long ? { long: inputs.model.run.long ? { lastSec: inputs.model.run.long.lastSec, goodInRow: inputs.model.run.long.goodInRow } : null } : {}),
    })
    // Every session 60 minutes or less, the run-walk's warm-up included (rebuild Phase 2).
    // The week's longer Zone 2 Run alone may reach about 75 minutes (2026-10-26).
    const dose = capRunDose(rawRun, s.type === 'foundation_run' ? runWarmupSec() : 0, rawRun.long ? LONG_CAP_MIN : SESSION_CAP_MIN)
    // Page 76: every piece has a treadmill speed; an easy run's comes from the last test (or his easy pace).
    const easyKmh = dose.walkOnly ? null : speedsFrom(lastTest?.sec ?? estimateFiveKSec(inputs.model.run.easyPaceSecKm), inputs.model.run.easyPaceSecKm ? 3600 / inputs.model.run.easyPaceSecKm : null).easy
    const withSpeed: RunDose = easyKmh != null ? { ...dose, easyKmh } : dose
    const whyNotYet = kind && !dose.walkOnly && inputs.model.run.rungSec < CONTINUOUS_FROM_SEC ? ['Hard runs start once you run 10 minutes straight.']
      : kind && away ? ['Away, per your note: an easy run, the hard one waits until you are back.']
        : kind && returning ? ['Just over being sick: an easy run, the hard one waits a few days.'] : []
    if (lighter) {
      const light = lighterRun(withSpeed, lightWhy?.run)
      return { ...base, level: light.level, run: light, facts: { u: inputs.model.run.u, modelState: inputs.model.run.state }, why: [...whyNotYet, ...light.why] }
    }
    return { ...base, level: dose.level, run: { ...withSpeed, why: [...whyNotYet, ...withSpeed.why] }, facts: { u: inputs.model.run.u, modelState: inputs.model.run.state }, why: [...whyNotYet, ...dose.why] }
  }

  if (s.type === 'bag_work') {
    const early = s.blockType === 'block_zero'
    const raw = bagDose(ctx, { maxRounds: early ? 6 : 8, injuryWhy: inj.action.action === 'technical' ? inj.action.note : null })
    const dose = lighter ? lighterBag(raw, lightWhy?.bag) : raw
    return { ...base, level: dose.level, bag: dose, facts: { u: inputs.model.bag.u, modelState: inputs.model.bag.state }, why: dose.why }
  }
  return null
}

/**
 * The lighter days in force on `day`: the move's, before The Campaign, or a
 * lighter week his mornings and sessions triggered (lighterWeek.ts).
 */
export function lighterOn(inp: BrainInputs, day: number): 'move' | 'triggered' | null {
  if (inLighter(day, inp.move)) return 'move'
  if (inp.move != null || inp.planStart == null) return null
  return triggeredLighter({ checkIns: inp.checkIns, sessions: inp.events.sessions, model: inp.model, planStart: inp.planStart }, day) ? 'triggered' : null
}

/** Away, or just over being sick (rebuild Phase 8): either one changes the dose, so it is in the stamp. */
function tempMode(inp: BrainInputs, day: number): 'away' | 'returning' | null {
  if (activeState(inp.temp, 'away', day)) return 'away'
  return nightState(inp, day).returning ? 'returning' : null
}

function doseStamp(s: Pick<SessionRow, 'type' | 'label' | 'scheduledDate' | 'contextJson'> & { notes?: string | null }, cap: BrainCap | null, backToday: number | null, lighter = false, fiveKSec: number | null = null, temp: string | null = null, tb: string | null = null): string {
  const plan = bodyPlanMark(s.contextJson)
  const ease = coachEaseFrom(s.contextJson)
  // 'fyw': strength doses written before every lift started light (2026-10-23) are written again.
  // 'neg': and those planned with band chin-ups (2026-10-29: slow lowering, never a band).
  // A hard run (page 76): its kind and the 5K its speeds come from.
  const hard = s.type === 'running' && hardKindOf({ type: s.type, notes: s.notes ?? null }) ? [`hard:${s.notes}`, fiveKSec] : []
  // Review T6: lifts merged in from a missed day are part of the dose (found from light too), so a merge re-doses.
  const merged = s.type === 'strength' ? mergedKey(s.contextJson) : null
  return JSON.stringify([s.type, s.label, s.scheduledDate, cap?.state ?? null, backToday, plan?.op ?? null, plan?.shapeWeek ?? null, ease?.source === 'injury' ? ease.kind : null, ...(lighter ? ['lighter'] : []), ...(s.type === 'strength' ? ['fyw', 'neg'] : []), ...hard, ...(merged ? [`merged:${merged}`] : []), ...(temp ? [temp] : []), ...(tb ? [`tb:${tb}`] : [])])
}

/**
 * Page 99: a TB day's place on the wave from his logged sets (lib/brain/tbWave.ts):
 * the lead-in or the wave week, B's hinge, the press he picked (the landmine in
 * the lead-in), and each wave lift's max x the week's %.
 */
function tbFor(s: Pick<SessionRow, 'scheduledDate' | 'label' | 'contextJson'>, inputs: BrainInputs, day: number): TbIn {
  const letter: TbDay = strengthDayFor(new Date(day * 86400000).getUTCDay(), s.label) === 'A' ? 'A' : 'B'
  const done = new Set(inputs.events.sessions.filter(x => x.status === 'completed' && x.day < day).map(x => x.id))
  const plan = tbPlanFor(letter, inputs.events.sets, done, day)
  const press: TbPress = plan.leadIn ? 'landmine' : pressPickFrom(s.contextJson)
  const swap = { 'ex-rdl': plan.hinge, 'ex-landmine-press': { exerciseId: TB_PRESS_ID[press], label: press === 'overhead' ? 'Overhead Press' : 'Landmine Press' } }
  const ids = letter === 'A' ? ['ex-front-squat', 'ex-bench-press', 'ex-bent-over-row'] : [plan.hinge.exerciseId, TB_PRESS_ID.landmine, TB_PRESS_ID.overhead]
  const loadKg: Record<string, number | null> = Object.fromEntries(ids.map(id => {
    const tm = plan.pct == null ? null : tbMaxKg(letter, id, inputs.events.sets, done, day)
    return [id, tm == null || plan.pct == null ? null : Math.round(tm * plan.pct * 100) / 100]
  }))
  // B on the wave: the press is his pick on the day, each with its own max.
  const pressOut = letter === 'B' && !plan.leadIn ? { pick: press, kg: { landmine: loadKg[TB_PRESS_ID.landmine] ?? null, overhead: loadKg[TB_PRESS_ID.overhead] ?? null } } : null
  return { leadIn: plan.leadIn, waveWeek: plan.waveWeek, pct: plan.pct, loadKg, sets: plan.sets, reps: plan.reps, swap, press: pressOut }
}

/** The merged lifts on a session (context_json.mergedLifts), as a stable key, or null. */
function mergedKey(contextJson: string | null | undefined): string | null {
  if (!contextJson) return null
  try {
    const m = (JSON.parse(contextJson) as { mergedLifts?: unknown }).mergedLifts
    return m == null ? null : JSON.stringify(m)
  } catch {
    return null
  }
}

/** The 5K a hard run's speeds come from (its stamp), or null. */
async function stampTest(db: DB, s: Pick<SessionRow, 'type' | 'notes' | 'scheduledDate'>, today: number): Promise<number | null> {
  if (!hardKindOf(s)) return null
  return latestTest(await fiveKTests(db), (s.scheduledDate ?? today) - 1)?.sec ?? null
}

/**
 * The first hard run on the plan (the day hard runs began), or null. Only
 * this block's planned hard runs he did count (review T5): an old or ad-hoc
 * tempo run doesn't make months of hard runs.
 */
async function hardStartDay(db: DB, block?: { startedAt: number | null; createdAt: number } | null): Promise<number | null> {
  const b = block ?? await getActiveBlock(db)
  const from = b ? blockStartDay(b) : 0
  const rows = await db.select({ day: sessions.scheduledDate, source: sessions.source }).from(sessions)
    .where(and(eq(sessions.type, 'running'), inArray(sessions.notes, ['tempo', 'intervals', '5k_test']), eq(sessions.status, 'completed'), gte(sessions.scheduledDate, from)))
  const days = rows.filter(r => r.source !== 'ad_hoc').map(r => r.day).filter((d): d is number => d != null)
  return days.length ? Math.min(...days) : null
}

/** Weeks since the speeds were set: the last test, else the first hard run (reps and minutes grow with it). */
async function weeksSinceSpeeds(db: DB, day: number, lastTest: { day: number } | null): Promise<number> {
  const from = lastTest?.day ?? await hardStartDay(db)
  return from == null ? 0 : Math.max(0, Math.floor((day - from) / 7))
}

/** His last hard runs done before `today` (not tests), with their heart top and highest heart rate. */
async function recentHardRuns(db: DB, today: number): Promise<RecentHard[]> {
  const rows = await db.select({ day: sessions.scheduledDate, status: sessions.status, doseJson: sessions.doseJson, maxHr: runSessions.maxHr, ratio: runSessions.completionRatio })
    .from(sessions).leftJoin(runSessions, eq(runSessions.sessionId, sessions.id))
    .where(and(eq(sessions.type, 'running'), inArray(sessions.notes, ['tempo', 'intervals']), lt(sessions.scheduledDate, today), gte(sessions.scheduledDate, today - 21)))
  return rows.filter(r => r.day != null && (r.status === 'completed' || r.status === 'skipped' || r.status === 'missed')).sort((a, b) => (a.day as number) - (b.day as number)).map(r => ({
    day: r.day as number,
    completed: r.status === 'completed' && (r.ratio ?? 1) >= 0.9,
    maxHr: r.maxHr ?? null,
    top: parseDose(r.doseJson)?.run?.hard?.heart.top ?? 999,
  }))
}

/**
 * The session's dose: the stored one when its inputs still match, else
 * computed now and stored. Every start route and preview reads this.
 */
export async function doseFor(db: DB, s: SessionRow, today: number): Promise<StoredDose | null> {
  if (!KEY_TYPES.has(s.type) || s.type === 'mt_class' || s.type === 'skip_rope' || s.type === 'bag_conditioning') return null
  const stored = parseDose(s.doseJson)
  if (stored && s.status !== 'planned') return stored
  if (stored) {
    const inp = await loadBrainInputs(db, today)
    const day = s.scheduledDate ?? today
    const cap = brainCapFrom(s.contextJson)
    const flag = await loadInjuryFlag(db, day)
    const backToday = injuryActionFor(s.type, flag).action === 'back_swap' ? 1 : (inp.backByDay.get(day) ?? null)
    const back = bodyPlanMark(s.contextJson)?.op === 'back' ? 1 : backToday
    if (stored.stamp === doseStamp(s, cap, back, lighterOn(inp, day) != null, await stampTest(db, s, today), tempMode(inp, day)) && stored.day === day) return stored
    const fresh = await computeDose(db, s, today, inp)
    return fresh ? storeDose(db, s, fresh) : fresh
  }
  const fresh = await computeDose(db, s, today)
  return fresh ? storeDose(db, s, fresh) : fresh
}

/** Write doses for every planned key session in [from, to]. */
export async function refreshDoses(db: DB, from: number, to: number, today: number, inp?: BrainInputs): Promise<number> {
  const rows = await db.select().from(sessions).where(and(gte(sessions.scheduledDate, from), lte(sessions.scheduledDate, to), eq(sessions.status, 'planned')))
  const inputs = inp ?? await loadBrainInputs(db, today)
  let n = 0
  for (const s of rows) {
    const d = await computeDose(db, s, today, inputs)
    if (!d) continue
    await storeDose(db, s, d)
    n++
  }
  return n
}

// ─── The morning cap (rules only, today only) ─────────────────

const SHOW: Record<string, string> = { strength: 'STRENGTH', foundation_run: 'RUN-WALK', running: 'RUN', bag_work: 'BAG WORK' }

function capShow(d: StoredDose): string {
  if (d.run?.walkOnly) return 'EASY WALK'
  if (d.level === 'RECOVER') return 'RECOVER'
  if (d.strength) return 'ONE SET LESS'
  if (d.run) return 'ONE ROUND LESS'
  return 'EASIER'
}

/**
 * The check-in for `day` is in: today's planned sessions get their doses
 * again (a back day swaps lifts), and a morning read lower than the night's
 * ceiling caps them. Never another day, never an AI call, never a push.
 * Returns the change rows written.
 */
export async function capToday(db: DB, day: number, nowSec: number): Promise<number> {
  const inp = await loadBrainInputs(db, day)
  const night = nightState(inp, day)
  const morning = morningState(inp, day)
  const capped = morning != null && STATE_RANK[morning.state] < STATE_RANK[night.state] ? morning : null
  const rows = (await db.select().from(sessions).where(and(eq(sessions.scheduledDate, day), eq(sessions.status, 'planned')))).filter(s => KEY_TYPES.has(s.type))
  const held = await loadHeld(db, day)
  const pm = await pmStart(db)
  const records: NewChange[] = []
  for (const s of rows) {
    const before = parseDose(s.doseJson)
    let ctxJson = s.contextJson
    if (capped && !held.has(s.id) && s.type !== 'mt_class') ctxJson = applyContext(s.contextJson, { brainCap: { state: capped.state, why: capped.why, at: nowSec } satisfies BrainCap })
    // Review T1: the check-in fixed (energy 1 was a mis-tap): a cap the morning no longer reads lifts, and its rune goes quietly.
    else if (!capped && brainCapFrom(s.contextJson) != null && !held.has(s.id)) {
      ctxJson = applyContext(s.contextJson, { brainCap: null })
      await db.update(weekAdjustments).set({ undoneAt: nowSec })
        .where(and(eq(weekAdjustments.targetSessionId, s.id), eq(weekAdjustments.actor, 'check_in'), isNull(weekAdjustments.undoneAt)))
    }
    const next = { ...s, contextJson: ctxJson }
    const dose = await computeDose(db, next, day, inp)
    await db.update(sessions).set({ contextJson: ctxJson }).where(eq(sessions.id, s.id))
    // A walk-only morning reads EASY WALK OR BIKE on its row too (audit #8): the dose names the run.
    if (dose) await storeDose(db, next, dose)
    // A rune when the cap changed what he sees (AMBER or RED); a FRESH → GREEN cap only takes the push off, quietly.
    if (capped && ctxJson !== s.contextJson && dose && (capped.state === 'AMBER' || capped.state === 'RED') && changedFrom(before, dose)) {
      const setId = crypto.randomUUID()
      records.push({
        setId, actor: 'check_in', kind: 'ease', targetSessionId: s.id, sessionType: s.type,
        before: { show: 'AS PLANNED', day, sessions: [snap(s, [], ['brainCap'])] },
        after: { show: capShow(dose), day, sessions: [snap(next, [], ['brainCap'])], put: { line: `${SHOW[s.type] ?? s.type} is back as planned.`, dim: 'The coach leaves it as you set it today.' } },
        why: capped.why ?? 'A rough morning. Easier today.', detail: dose.why.filter(w => w !== capped.why)[0] ?? null,
        undoUntil: slotStart(day, s.timeSlot, pm), extraSource: { rule: 'morning_cap', state: capped.state },
      })
    }
  }
  return (await recordChanges(db, records, nowSec)).length
}

function changedFrom(a: StoredDose | null, b: StoredDose): boolean {
  if (!a) return true
  if (a.strength && b.strength) return a.strength.sets !== b.strength.sets || a.strength.lifts.some((l, i) => l.weightKg !== b.strength!.lifts[i]?.weightKg || l.exerciseId !== b.strength!.lifts[i]?.exerciseId)
  if (a.run && b.run) return a.run.runTotalSec !== b.run.runTotalSec || a.run.walkOnly !== b.run.walkOnly
  if (a.bag && b.bag) return a.bag.rounds !== b.bag.rounds
  return a.level !== b.level
}

// ─── The nightly pass ────────────────────────────────────────

/** The last day with anything from him: a check-in, a session started or done, a skip, an app open. */
export async function lastActiveDay(db: DB): Promise<number | null> {
  const [log] = await db.select({ d: dailyLogs.logDate }).from(dailyLogs).orderBy(desc(dailyLogs.logDate)).limit(1)
  // A rest day the coach set is not something he did.
  const acts = (await db.select({ day: sessions.scheduledDate, status: sessions.status, skipReason: sessions.skipReason }).from(sessions)
    .where(inArray(sessions.status, ['completed', 'in_progress', 'skipped']))).filter(a => a.skipReason !== 'coach_rest')
  const [st] = await db.select({ seen: settings.coachSeenAt }).from(settings)
  const days = [log?.d ?? null, ...acts.map(a => a.day), st?.seen != null ? Math.floor(st.seen / 86400) : null].filter((d): d is number => d != null)
  return days.length ? Math.max(...days) : null
}

export interface NightResult {
  ran: boolean
  reason?: string
  changes: number
  doses: number
  summary?: string[]
  /** Where the night's decision came from (agree / ai / rules / fallback / offline / capped / quiet). */
  decision?: string
}

/** His usual class start per slot (from the classes he did), or null: the slot's own start. */
export interface ClassTimes { am: string | null; pm: string | null }

const minutesOf = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return (h || 0) * 60 + (m || 0) }

async function classStartTimes(_db: DB, inp: BrainInputs): Promise<ClassTimes> {
  const starts = inp.events.sessions.filter(s => s.type === 'mt_class' && s.status === 'completed' && s.startMin != null).map(s => s.startMin as number)
  const pick = (list: number[]) => {
    const u = usualStartOf(list)
    return u && u.inCluster >= 2 ? `${Math.floor(u.minute / 60)}:${String(u.minute % 60).padStart(2, '0')}` : null
  }
  return { am: pick(starts.filter(m => m < 720)), pm: pick(starts.filter(m => m >= 720)) }
}

/** Session rows of a week as the outline reads them. */
function outlineRows(rows: SessionRow[], today: number, held: Set<string>, mine: Set<string>): OutlineSession[] {
  return rows.filter(r => r.scheduledDate != null).map(r => ({
    id: r.id, type: r.type, label: r.label, notes: r.notes, day: r.scheduledDate as number, slot: r.timeSlot === 'pm' ? 'pm' : 'am', status: r.status, source: r.source, rpe: r.rpe, planHard: planOf(r.contextJson)?.hard ?? null,
    locked: r.status !== 'planned' || (r.scheduledDate as number) < today || held.has(r.id) || mine.has(r.id) || r.source === 'ad_hoc' || r.source === 'replace',
  }))
}

/** Sessions he moved or added himself this week: the coach leaves them where he put them. */
async function hisSessions(db: DB, monday: number): Promise<Set<string>> {
  const list = await loadWeekChanges(db, monday)
  const out = new Set<string>()
  for (const { change } of list) {
    if (change.actor !== 'you' || change.undoneAt != null) continue
    if (change.targetSessionId) out.add(change.targetSessionId)
    for (const id of change.after.created ?? []) out.add(id)
  }
  return out
}

const DAY3 = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const NAME: Record<string, string> = { strength: 'Strength', foundation_run: 'Run-Walk', running: 'Run', bag_work: 'Bag Work', mt_class: 'MT Class', skip_rope: 'Skip Rope', bag_conditioning: 'Bag Conditioning' }

/** Apply the outline's changes: each a coach change row with its rune and UNDO. */
async function applyOutline(db: DB, changes: OutlineChange[], rows: SessionRow[], blockId: string, nowSec: number, classTimes: ClassTimes = { am: null, pm: null }): Promise<number> {
  if (changes.length === 0) return 0
  const pm = await pmStart(db)
  const setId = crypto.randomUUID()
  const records: NewChange[] = []
  for (const c of changes) {
    if (c.kind === 'add' && c.type === 'strength') {
      // The week's first strength session (one creation path's shape: the template row the day would carry).
      const block = await getActiveBlock(db)
      if (!block || block.id !== blockId) continue
      const tw = await trainingWeekFor(db, block, c.day, Math.floor(nowSec / 86400))
      const stamps = weekStamps(block, tw)
      const weekPlanId = await resolveWeekPlan(db, block.id, stamps.weekNumber, mondayOf(c.day), nowSec)
      const id = crypto.randomUUID()
      await db.insert(sessions).values({ id, type: 'strength', label: c.label, weekPlanId, scheduledDate: c.day, timeSlot: 'am', blockWeek: stamps.strengthWeek, blockType: block.blockType, status: 'planned', notes: null, source: 'coach', createdAt: nowSec })
      records.push({
        setId, actor: 'coach', kind: 'add', targetSessionId: id, sessionType: 'strength', weekPlanId,
        before: emptyState(c.day), after: { ...emptyState(c.day, `+ ${c.label.toUpperCase()}`), created: [id], put: { line: `${c.label} is off the week.`, dim: 'The coach leaves this week as it is.' } },
        why: c.why, detail: null, undoUntil: slotStart(c.day, 'am', pm), extraSource: { rule: 'strength_start' },
      })
      continue
    }
    if (c.kind === 'add') {
      const block = await getActiveBlock(db)
      if (!block || block.id !== blockId) continue
      const tw = await trainingWeekFor(db, block, c.day, Math.floor(nowSec / 86400))
      const weekPlanId = await resolveWeekPlan(db, block.id, weekStamps(block, tw).weekNumber, mondayOf(c.day), nowSec)
      const id = crypto.randomUUID()
      const time = classTimes[c.slot]
      await db.insert(sessions).values({ id, type: 'mt_class', label: 'MT Class', weekPlanId, scheduledDate: c.day, timeSlot: c.slot, blockWeek: null, blockType: block.blockType, status: 'planned', notes: null, source: 'coach', contextJson: JSON.stringify({ suggested: { at: nowSec, time } }), createdAt: nowSec })
      records.push({
        setId, actor: 'coach', kind: 'add', targetSessionId: id, sessionType: 'mt_class', weekPlanId,
        before: emptyState(c.day), after: { ...emptyState(c.day, '+ MT CLASS'), created: [id], put: { line: 'The class is off the week.', dim: 'The coach leaves this week as it is.' } },
        why: c.why, detail: 'A class is an hour of hard work; what is taught is the gym\'s call. Skip or replace it like anything else.', undoUntil: time ? c.day * 86400 + minutesOf(time) * 60 : slotStart(c.day, c.slot, pm), extraSource: { rule: 'class_day', slot: c.slot, time },
      })
    } else if (c.kind === 'move') {
      const s = rows.find(r => r.id === c.sessionId)
      if (!s || s.status !== 'planned' || s.scheduledDate == null) continue
      const before = snap(s, ['scheduledDate', 'timeSlot'], ['movedFrom'])
      const contextJson = applyContext(s.contextJson, { movedFrom: { epochDay: s.scheduledDate, timeSlot: s.timeSlot } })
      await db.update(sessions).set({ scheduledDate: c.day, timeSlot: c.slot, contextJson }).where(eq(sessions.id, s.id))
      const next = { ...s, scheduledDate: c.day, timeSlot: c.slot, contextJson }
      records.push({
        setId, actor: 'coach', kind: 'move', targetSessionId: s.id, sessionType: s.type,
        before: { show: `${DAY3[new Date(s.scheduledDate * 86400000).getUTCDay()]} ${(s.timeSlot ?? 'am').toUpperCase()}`, day: s.scheduledDate, sessions: [before] },
        after: { show: `${DAY3[new Date(c.day * 86400000).getUTCDay()]} ${c.slot.toUpperCase()}`, day: c.day, sessions: [snap(next, ['scheduledDate', 'timeSlot'], ['movedFrom'])], put: { line: `${s.label ?? NAME[s.type] ?? s.type} is back where it was.`, dim: 'The coach leaves it as you set it this week.' } },
        why: c.why, undoUntil: slotStart(Math.min(c.day, s.scheduledDate), c.slot, pm), extraSource: { rule: 'outline' },
      })
    } else if (c.kind === 'rest') {
      const s = rows.find(r => r.id === c.sessionId)
      if (!s || s.status !== 'planned' || s.scheduledDate == null) continue
      const before = snap(s, ['status', 'skipReason'])
      await db.update(sessions).set({ status: 'skipped', skipReason: 'coach_rest' }).where(eq(sessions.id, s.id))
      records.push({
        setId, actor: 'coach', kind: 'skip', targetSessionId: s.id, sessionType: s.type,
        before: { show: (s.label ?? NAME[s.type] ?? s.type).toUpperCase(), day: s.scheduledDate, sessions: [before] },
        after: { show: s.type === 'mt_class' ? 'OFF' : 'REST', day: s.scheduledDate, sessions: [{ id: s.id, f: { status: 'skipped', skipReason: 'coach_rest' } }], put: { line: `${s.label ?? NAME[s.type] ?? s.type} is back on.`, dim: 'The coach leaves it as you set it this week.' } },
        why: c.why, detail: s.type === 'mt_class' ? 'UNDO if you want both.' : 'Nothing is made up later.', undoUntil: slotStart(s.scheduledDate, s.timeSlot, pm), extraSource: { rule: s.type === 'mt_class' ? 'class_off' : 'rest_day' },
      })
    }
  }
  return (await recordChanges(db, records, nowSec)).length
}

/** A second rest day is due: RED, soreness 4+ two mornings running, or 5+ training days running with energy falling. */
export async function restDueFor(db: DB, inp: BrainInputs, today: number): Promise<string | null> {
  const y = readinessState(inp.checkIns, today - 1)
  if (y.state === 'RED') return y.why ?? 'Two rough mornings running. A rest day.'
  const s1 = inp.checkIns.find(c => c.day === today - 1)?.soreness
  const s2 = inp.checkIns.find(c => c.day === today - 2)?.soreness
  if (s1 != null && s2 != null && s1 >= 4 && s2 >= 4) return `Soreness ${s2} then ${s1}. A rest day.`
  const done = await db.select({ day: sessions.scheduledDate }).from(sessions)
    .where(and(eq(sessions.status, 'completed'), inArray(sessions.type, [...KEY_TYPES]), gte(sessions.scheduledDate, today - 6), lt(sessions.scheduledDate, today)))
  const trained = new Set(done.map(d => d.day))
  let run = 0
  for (let d = today - 1; d >= today - 6 && trained.has(d); d--) run++
  const e = [today - 3, today - 2, today - 1].map(d => inp.checkIns.find(c => c.day === d)?.energy)
  if (run >= 5 && e.every(x => x != null) && (e[0] as number) > (e[1] as number) && (e[1] as number) > (e[2] as number)) return `${run} training days running and energy falling. A rest day.`
  return null
}

interface WeekContext {
  classDays: number[]; classDaysSet: boolean; classSlots: OutlineIn['classSlots']; classLean: OutlineIn['classLean']
  classCap: number | null; classTimes: ClassTimes; restDue: string | null
}

/** What every week's outline reads beyond its sessions: class days and slots, the class cap and times, a rest day due. */
async function weekContext(db: DB, inp: BrainInputs, today: number): Promise<WeekContext> {
  const [profile] = await db.select({ cap: userProfile.mtCapPerWeek }).from(userProfile).where(eq(userProfile.id, 'default'))
  // Class days (§9): only the days he picked in Settings; none picked, no classes.
  // The slot per day is learned from the classes he did, else weekday evenings and weekend mornings.
  const [st] = await db.select({ mt: settings.mtClassDays, slots: settings.mtClassSlots }).from(settings).limit(1)
  const setDays = (st?.mt ?? '').split(',').filter(Boolean).map(Number).filter(d => d >= 0 && d <= 6)
  // His Settings slot per lit day wins (page 70); the learned slot only leans an ANY day.
  const learnedSlots = learnedClassSlots(inp.events.sessions, today)
  return {
    classDays: candidateClassDays(setDays),
    classDaysSet: setDays.length > 0,
    classSlots: classSlotChoices(inp.events.sessions, today, classDaySlots(setDays, st?.slots)),
    classLean: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, classLean(d, learnedSlots)])),
    classCap: profile?.cap ?? null,
    classTimes: await classStartTimes(db, inp),
    restDue: await restDueFor(db, inp, today),
  }
}

type ActiveBlock = NonNullable<Awaited<ReturnType<typeof getActiveBlock>>>

/** One week's sessions and the outline solver's input. */
async function weekOutline(db: DB, block: ActiveBlock, w: number, today: number, inp: BrainInputs, ctx: WeekContext, opts: { restDue: string | null; firstAddDay?: number }) {
  const kind = blockKind(block.blockType)
  const rows = await db.select().from(sessions).where(and(gte(sessions.scheduledDate, w - 1), lte(sessions.scheduledDate, w + 7)))
  const held = await loadHeld(db, w)
  const mine = await hisSessions(db, w)
  const weekChanges = await loadWeekChanges(db, w)
  // The ladder (1 → 2 → 3), learned from every class so far (§9).
  const ladder = classLadder(inp.events.sessions, inp.checkIns, today, w)
  const classHeld = weekChanges.some(({ change }) => change.actor !== 'you' && change.kind === 'add' && change.sessionType === 'mt_class' && change.undoneAt != null)
  // Strength this week (Bowgull, 2026-10-21): a Block Zero week with no strength session gets its first one.
  // One he took off with UNDO is not offered again that week.
  const strengthHeld = weekChanges.some(({ change }) => change.actor !== 'you' && change.kind === 'add' && change.sessionType === 'strength' && change.undoneAt != null)
  const tw = await trainingWeekFor(db, block, Math.max(w, today), today)
  let strengthStart: OutlineIn['strengthStart'] = null
  if (!strengthHeld) strengthStart = firstStrengthPick(inp.model, weekStamps(block, tw).strengthWeek)
  // The one plan's week (rebuild Phase 2): its hard-day cap and the classes it holds.
  const shape = await storedShape(db, block.id, weekStamps(block, tw).weekNumber, w)
  const outlineIn: OutlineIn = {
    today, monday: w, blockType: kind, blockStart: blockStartDay(block), sessions: outlineRows(rows, today, held, mine),
    classDays: ctx.classDays, classDaysSet: ctx.classDaysSet, classSlots: ctx.classSlots, classLean: ctx.classLean,
    classCap: ctx.classCap, classHeld, ladder, model: inp.model, state: nightState(inp, today).state, restDue: opts.restDue,
    strengthStart, ...(opts.firstAddDay != null ? { firstAddDay: opts.firstAddDay } : {}),
    ...(shape && shape.classKey !== FIXED_KEY ? { hardCap: shape.cap, classTarget: shape.entries.filter(e => e.type === 'mt_class').length } : {}),
  }
  return { rows, held, mine, weekChanges, outlineIn }
}

/**
 * A Block Zero run's label follows its dose: "Zone 2 Run" when it is one
 * continuous easy run, "Run-Walk" when it has walk breaks. Other labels stay.
 */
export function runLabelFor(s: Pick<SessionRow, 'type' | 'blockType' | 'label' | 'notes'>, dose: StoredDose | null): string | null {
  // Page 76: a hard run is named by its dose (Tempo, Intervals, 5K Test); one not ready for it yet by its easy shape.
  if (hardKindOf(s) && dose?.run && (s.label == null || isHardLabel(s.label) || RUN_SHAPE_LABELS.has(s.label))) return dose.run.hard ? hardLabel(dose.run.hard) : runShapeLabel(dose.run)
  if (!isBlockZeroModelRun(s) || !dose?.run) return s.label
  if (s.label != null && !RUN_SHAPE_LABELS.has(s.label)) return s.label
  return runShapeLabel(dose.run)
}

/** The labels the dose's shape owns (a run he named himself keeps its name). */
const RUN_SHAPE_LABELS = new Set(['Run-Walk', 'Easy Run', 'Easy Walk or Bike', 'Zone 2 Run'])

/** A run dose's one name (audit #14): walk only, one continuous easy run, or a run-walk. */
export function runShapeLabel(r: Pick<RunDose, 'walkOnly' | 'rounds' | 'walkSec' | 'runSec'>): string {
  if (r.walkOnly) return 'Easy Walk or Bike'
  return r.rounds === 1 && r.walkSec === 0 && r.runSec >= CONTINUOUS_FROM_SEC ? 'Zone 2 Run' : 'Run-Walk'
}

/** The dose's stamp with the session's new label in it (the label is one of its inputs), so a relabel never re-doses. */
function restamp(d: StoredDose, label: string | null): StoredDose {
  try {
    const parts = JSON.parse(d.stamp) as unknown[]
    if (Array.isArray(parts) && parts.length > 1) parts[1] = label
    return { ...d, stamp: JSON.stringify(parts) }
  } catch {
    return d
  }
}

/** Store a dose on its session, with the run's label from its shape (audit #14). */
async function storeDose(db: DB, s: SessionRow, d: StoredDose): Promise<StoredDose> {
  const label = runLabelFor(s, d)
  const dose = label !== s.label ? restamp(d, label) : d
  await db.update(sessions).set({ doseJson: JSON.stringify(dose), ...(label !== s.label ? { label } : {}) }).where(eq(sessions.id, s.id))
  return dose
}

// ─── Hard runs (page 76) ─────────────────────────────────────

/** The session fields a run of this kind has (an easy run is the template's run-walk; its dose names it). */
function runFields(kind: WeekRunKind): { type: string; notes: string | null; label: string } {
  return kind === 'easy' ? { type: 'foundation_run', notes: null, label: 'Run-Walk' } : { type: 'running', notes: HARD_NOTES[kind], label: HARD_START_LABEL[kind] }
}

/** Two rough mornings running, or a rest day due: a tired week. */
function tiredWeek(inp: BrainInputs, today: number, restDue: string | null): boolean {
  const rough = (d: number) => { const st = readinessState(inp.checkIns, d).state; return st === 'AMBER' || st === 'RED' }
  return restDue != null || (rough(today) && rough(today - 1))
}

/**
 * The week's hard runs (page 76): which planned runs are hard and which kind
 * (lib/brain/hardRuns.ts planWeekRuns), for every block (rebuild Phase 2: the
 * one plan). The week builder sets how many fit (its stored week: the step and
 * the hard-day cap) and the runs never land in the 48 h after a lift or on
 * back-to-back days. Where the plan alone says so (week 4 on, the test week, a
 * skipped hard run taken by another run) the run quietly becomes what the plan
 * has. Where the coach eases the week (a heavy week of classes and hard bag
 * work, a tired week), each change is a change row with its rune, KEEP and
 * UNDO; an UNDO holds that run for the week.
 *
 * Review T2: an ease toward an easy run is a safety call, so it goes in even
 * when the night's 2 visible changes are used, and his UNDO on one run no
 * longer blocks the coach easing another.
 */
export async function balanceHardRuns(db: DB, block: ActiveBlock, w: number, today: number, inp: BrainInputs, nowSec: number, opts: { budget: number; restDue: string | null }): Promise<number> {
  const stamps = weekStamps(block, await trainingWeekFor(db, block, Math.max(w, today), today))
  const week = stamps.weekNumber
  const rows = await db.select().from(sessions).where(and(gte(sessions.scheduledDate, w), lte(sessions.scheduledDate, w + 6)))
  const runRows = rows.filter(r => (r.type === 'foundation_run' || r.type === 'running') && r.scheduledDate != null)
  if (runRows.length === 0 || (!hardWeek(week) && !runRows.some(r => hardKindOf(r)))) return 0
  const shape = await storedShape(db, block.id, week, w)
  const held = await loadHeld(db, w)
  const mine = await hisSessions(db, w)
  const live = (r: SessionRow) => r.status !== 'skipped' && r.status !== 'missed'
  const runs: WeekRun[] = runRows.map(r => ({
    id: r.id, day: r.scheduledDate as number, kind: hardKindOf(r) ?? 'easy',
    status: r.status === 'completed' || r.status === 'in_progress' ? 'done' : live(r) ? 'planned' : 'gone',
    // A 5K test already placed stays put (it counts as the week's hard run; no quiet flip back and a second rune).
    fixed: r.status !== 'planned' || (r.scheduledDate as number) < today || held.has(r.id) || mine.has(r.id) || r.source === 'ad_hoc' || r.source === 'replace' || (r.notes != null && r.type === 'running' && !hardKindOf(r)) || hardKindOf(r) === 'test',
    ...(planOf(r.contextJson)?.long ? { long: true } : {}),
  }))
  const day = (t: string) => rows.filter(r => r.type === t && live(r) && r.scheduledDate != null).map(r => r.scheduledDate as number)
  // Only hard combat makes a heavy week: Bag Work planned as technique and a steady Bag Conditioning don't.
  const hardBag = rows.filter(r => (r.type === 'bag_work' || r.type === 'bag_conditioning') && live(r) && r.scheduledDate != null && isHardRow(r)).map(r => r.scheduledDate as number)
  const liftAt = rows.filter(r => r.type === 'strength' && live(r) && r.scheduledDate != null).map(r => ({ day: r.scheduledDate as number, slot: r.timeSlot === 'pm' ? 'pm' as const : 'am' as const }))
  // Last week's lifts on Saturday and Sunday reach into this week's 48 h.
  const before = await db.select().from(sessions).where(and(eq(sessions.type, 'strength'), gte(sessions.scheduledDate, w - 2), lt(sessions.scheduledDate, w)))
  for (const r of before.filter(live)) liftAt.push({ day: r.scheduledDate as number, slot: r.timeSlot === 'pm' ? 'pm' : 'am' })
  // The raven's plan for a knee, ankle, shin, hip or leg is open: the week's runs stay easy until it settles.
  const legs = inp.openPlans.find(p => LEG_REGIONS.has(p.region))
  const hold = legs ? `${legs.region.charAt(0).toUpperCase()}${legs.region.slice(1)}: hard runs wait until it settles.` : null
  // The 5K test when he is ready and the week allows (not a fixed slot): see testReady.
  const tired = tiredWeek(inp, today, opts.restDue)
  const lastTest = latestTest(await fiveKTests(db), today)
  const since = lastTest?.day ?? await hardStartDay(db, block)
  // A test still to come in an earlier week (next week is planned before this week's test is run):
  // that test sets the speeds first, so none is placed here (no tests in back-to-back weeks).
  const testAhead = (await db.select({ id: sessions.id }).from(sessions).where(and(eq(sessions.type, 'running'), eq(sessions.notes, '5k_test'), inArray(sessions.status, ['planned', 'in_progress']), gte(sessions.scheduledDate, today), lt(sessions.scheduledDate, w)))).length > 0
  // A run he held with UNDO this week: no test is placed this week (he said no to the week's change).
  const ready = testAhead || runs.some(r => r.kind === 'test') || runRows.some(r => held.has(r.id)) ? { ready: false, why: '' } : testReady({ week, today, sinceDay: since, recent: await recentHardRuns(db, today), rough: tired || legs != null || nightState(inp, today).state === 'RED' })
  // The week builder's room: the hard runs it placed (eased ones are easy), counting the days already past.
  const maxHard = shape && shape.classKey !== FIXED_KEY ? shape.entries.filter(e => e.role === 'hard_run').length : null
  const plan = planWeekRuns({
    week, runs, classDays: day('mt_class'), bagDays: hardBag, tired, hold, test: ready.ready ? { why: ready.why } : null,
    weeksSince: since == null ? 0 : Math.max(0, Math.floor((today - since) / 7)), maxHard, liftAt,
    // A morning lift keeps the test off its day; a lift that evening after the run is a doubled morning (fine).
    busyDays: liftAt.filter(l => l.slot === 'am').map(l => l.day),
  })
  const pm = await pmStart(db)
  const setId = crypto.randomUUID()
  const records: NewChange[] = []
  let shown = 0
  for (const r of runRows) {
    const run = runs.find(x => x.id === r.id)
    if (!run || run.fixed || run.status !== 'planned') continue
    const want = plan.kinds[r.id]
    if (want === (hardKindOf(r) ?? 'easy')) continue
    const f = runFields(want)
    // The coach's own call (a rune): the test placed, a hard run gone easy, or an easy run made hard.
    // A swap between hard kinds around the test is part of it and stays quiet.
    const was = plan.baseline[r.id]
    const eased = was !== want && (want === 'test' || want === 'easy' || was === 'easy')
    // A safety ease (a hard run going easy) always goes in; a test or a run made hard waits for the budget.
    if (eased && want !== 'easy' && shown >= opts.budget) continue
    const next = { ...r, ...f }
    await db.update(sessions).set(f).where(eq(sessions.id, r.id))
    if (!eased) continue
    shown++
    const d = r.scheduledDate as number
    const stays = runRows.find(x => x.id !== r.id && plan.kinds[x.id] !== 'easy' && live(x))
    const what = want === 'easy' ? `${DAY_NAMES_LONG[dow(d)]}'s hard run goes easy` : `${DAY_NAMES_LONG[dow(d)]} is the hard run`
    const keep = stays && want === 'easy' ? ` ${DAY_NAMES_LONG[dow(stays.scheduledDate as number)]}'s hard run stays.` : ''
    const line = want === 'test' ? `${DAY_NAMES_LONG[dow(d)]} is a 5K test. ${ready.why}` : `${what}: ${(plan.why ?? '').replace(/\.$/, '').toLowerCase()}.${keep}`
    records.push({
      setId, actor: 'coach', kind: 'ease', targetSessionId: r.id, sessionType: f.type,
      before: { show: (r.label ?? NAME[r.type] ?? 'RUN').toUpperCase(), day: d, sessions: [snap(r, ['type', 'notes', 'label'])] },
      after: { show: f.label.toUpperCase(), day: d, sessions: [snap(next, ['type', 'notes', 'label'])], put: { line: `${DAY_NAMES_LONG[dow(d)]}'s run is back as planned.`, dim: 'The coach leaves it as you set it this week.' } },
      why: line, detail: null,
      undoUntil: slotStart(d, r.timeSlot === 'pm' ? 'pm' : 'am', pm), extraSource: { rule: want === 'test' ? 'five_k_test' : 'hard_runs', heavy: plan.heavy },
    })
  }
  return (await recordChanges(db, records, nowSec)).length
}

/**
 * Ready for a 5K test today (the coach picks put it first then; the night places one in the week).
 * His own test counts like the coach's: it resets the spacing.
 */
export async function fiveKReady(db: DB, inp: BrainInputs, today: number): Promise<{ ready: boolean; why: string }> {
  const block = await getActiveBlock(db)
  if (!block) return { ready: false, why: '' }
  const week = weekStamps(block, await trainingWeekFor(db, block, today, today)).weekNumber
  const since = latestTest(await fiveKTests(db), today)?.day ?? await hardStartDay(db, block)
  const legs = inp.openPlans.some(p => LEG_REGIONS.has(p.region))
  return testReady({ week, today, sinceDay: since, recent: await recentHardRuns(db, today), rough: legs || tiredWeek(inp, today, null) || nightState(inp, today).state === 'RED' })
}

const LEG_REGIONS = new Set(['knee', 'ankle', 'shin', 'hip', 'leg'])

/**
 * Class days changed in Settings since a week was built (page 93: "Change your
 * class days and the week re-shapes that night with no screen and no marks,
 * because you made the change"): the rest of this week (from today) and next
 * week are built again around what stays: done and started sessions, his own
 * adds and moves, anything a change row holds. Quiet: no change rows. Next
 * week is built again the same way when he first ran 10 minutes straight after
 * it was built (its hard runs start with it). Returns the weeks re-shaped.
 */
export async function reshapeForClassDays(db: DB, block: ActiveBlock, today: number, nowSec: number): Promise<number> {
  const cls = await classSetting(db)
  const monday = mondayOf(today)
  const extras = (await loadTemplateExtras(db, block.id)).map(e => ({ dayOfWeek: e.dayOfWeek, timeSlot: e.timeSlot, type: e.type, label: e.label, notes: e.notes }))
  let n = 0
  for (const w of [monday, monday + 7]) {
    const stamps = weekStamps(block, await trainingWeekFor(db, block, Math.max(w, today), today))
    const stored = await storedWeekPlan(db, block.id, w)
    if (!stored || stored.shape.classKey === FIXED_KEY) continue
    // He ran 10 minutes straight after next week was built (rebuild Phase 3): its hard runs start
    // with it, not a week later. Quiet as well: the plan's own rule. A week under way stays as it is.
    const hardsOpen = w > today && stored.shape.runsReady === false && hardWeek(stored.shape.week) && STEP_SHAPE[stored.shape.step].hardRuns > 0 && await runsReady(db)
    if (stored.shape.classKey === cls.key && !hardsOpen) continue
    const planId = stored.id
    const week = stored.shape.week
    // Every session a live change row names (its target, what it changed, what it made) stays for its UNDO.
    const holds = new Set((await loadWeekChanges(db, w)).filter(c => c.change.undoneAt == null)
      .flatMap(c => [c.change.targetSessionId, ...c.change.after.sessions.map(x => x.id), ...(c.change.after.created ?? [])])
      .filter((id): id is string => id != null))
    const from = Math.max(w, today)
    const made = new Set((await db.select({ day: sessions.scheduledDate }).from(sessions).where(and(gte(sessions.scheduledDate, from), lte(sessions.scheduledDate, w + 6)))).map(r => r.day))
    const { shape: next } = await reshapeWeek(db, { blockId: block.id, blockStart: blockStartDay(block), monday: w, week, planId, nowSec, extras }, from, holds)
    // Days already made get their new sessions now (Foundation stays as it was); later days are made from the new week as usual.
    for (let d = from; d <= w + 6; d++) {
      if (!made.has(d)) continue
      const have = await db.select({ type: sessions.type }).from(sessions).where(eq(sessions.scheduledDate, d))
      const entries = dayEntries(next, dow(d)).filter(e => e.type !== 'mobility' || !have.some(h => h.type === 'mobility'))
      if (entries.length) await insertDayEntries(db, block, d, entries, { weekPlanId: planId, strengthWeek: stamps.strengthWeek, nowSec })
    }
    n++
  }
  return n
}

/**
 * Coach changes a night already wrote for `today` (review T9): a retried
 * night counts them against its 2, so it never stacks more on the week.
 */
async function changesAlreadyTonight(db: DB, today: number): Promise<number> {
  const [first] = await db.select({ at: coachDecisions.decidedAt }).from(coachDecisions).where(eq(coachDecisions.day, today)).orderBy(coachDecisions.decidedAt).limit(1)
  if (!first) return 0
  const rows = await db.select({ id: weekAdjustments.id }).from(weekAdjustments)
    .where(and(eq(weekAdjustments.actor, 'coach'), gte(weekAdjustments.createdAt, first.at), inArray(weekAdjustments.kind, ['move', 'add', 'skip', 'ease'])))
  return rows.length
}
const DAY_NAMES_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const dow = (d: number) => new Date(d * 86400000).getUTCDay()

export interface ReplanResult { ran: boolean; reason?: string; changes: number; doses: number; summary: string[] }

/**
 * Re-plan the rest of this week now, rules only (no AI call): the same outline
 * solver and change rows (runes and UNDO) as the night, then every planned
 * session's dose and run label for 7 days. Nothing he did is touched; today's
 * sessions stay where they are (an add lands tomorrow at the earliest).
 * Safe to run twice: the second run finds nothing to add.
 */
export async function replanWeek(db: DB, today: number, nowSec: number): Promise<ReplanResult> {
  const block = await getActiveBlock(db)
  if (!block) return { ran: false, reason: 'no active block', changes: 0, doses: 0, summary: [] }
  const monday = mondayOf(today)
  for (let d = Math.max(today, blockStartDay(block)); d <= monday + 6; d++) {
    if (await dayHasPlan(db, block.id, d)) continue
    await generateDaySessions(db, d, today, nowSec)
  }
  const inp = await loadBrainInputs(db, today)
  const ctx = await weekContext(db, inp, today)
  const { rows, outlineIn } = await weekOutline(db, block, monday, today + 1, inp, ctx, { restDue: null, firstAddDay: today + 1 })
  const result = solveOutline(outlineIn)
  let changes = await applyOutline(db, result.changes.slice(0, MAX_WEEK_ACTIONS), rows, block.id, nowSec, ctx.classTimes)
  // Page 76: the week's hard runs, after the classes the outline placed.
  changes += await balanceHardRuns(db, block, monday, today + 1, inp, nowSec, { budget: Math.max(0, MAX_WEEK_ACTIONS - changes), restDue: null })
  const fresh = await loadBrainInputs(db, today)
  const doses = await refreshDoses(db, today, today + 6, today, fresh)
  console.log(`[brain] re-plan ${isoOf(today)}: changes=${changes} doses=${doses}`)
  return { ran: true, changes, doses, summary: modelSummary(fresh.model) }
}

/**
 * The nightly re-plan for `today` (the athlete's local day). Skipped when
 * nothing was logged and the app wasn't opened in the last 2 days.
 *
 * This week: the solver proposes the week's changes, the rules work out each
 * of today's sessions' candidates, and the AI makes the call inside them
 * (decideNight). Next week (from Saturday): the solver alone.
 */
export async function runBrainNight(db: DB, today: number, nowSec: number, opts: { used?: number; apiKey?: string } = {}): Promise<NightResult> {
  const block = await getActiveBlock(db)
  if (!block) return { ran: false, reason: 'no active block', changes: 0, doses: 0 }
  const last = await lastActiveDay(db)
  const start = blockStartDay(block)
  if (start < today - 2 && (last == null || last < today - 2)) return { ran: false, reason: 'inactive', changes: 0, doses: 0 }

  // The week's sessions exist (one path), and next week's from Saturday.
  const monday = mondayOf(today)
  const weeks = [monday, ...(today >= monday + 5 ? [monday + 7] : [])]
  for (const w of weeks) for (let d = w; d <= w + 6; d++) {
    if (d < today && w === monday) continue
    if (await dayHasPlan(db, block.id, d)) continue
    await generateDaySessions(db, d, today, nowSec)
  }

  // Class days changed: the rest of this week and next re-shape quietly first (rebuild Phase 2).
  await reshapeForClassDays(db, block, today, nowSec)

  const inp = await loadBrainInputs(db, today)
  const ctx = await weekContext(db, inp, today)
  // At most 2 visible coach changes a night, missed-session records written tonight included,
  // and whatever an earlier run of this same night already wrote (review T9).
  let budget = Math.max(0, MAX_WEEK_ACTIONS - (opts.used ?? 0) - await changesAlreadyTonight(db, today))
  let changes = 0
  let decision: NightDecision | null = null
  for (const w of weeks) {
    const { rows, held, mine, weekChanges, outlineIn } = await weekOutline(db, block, w, today, inp, ctx, { restDue: w === monday ? ctx.restDue : null })
    const result = solveOutline(outlineIn)
    let chosen = result.changes.slice(0, budget)
    if (w === monday) {
      decision = await decideNight(db, { today, nowSec, inp, rows, held, mine, outlineIn, solver: result, solverChanges: chosen, budget, apiKey: opts.apiKey ?? '', lastActive: last, weekChanges })
      chosen = decision.outline
    }
    chosen = chosen.slice(0, budget)
    const n = await applyOutline(db, chosen, rows, block.id, nowSec, ctx.classTimes)
    budget -= chosen.length
    changes += n
    // Page 76: the week's hard runs, after the classes the outline placed (heavy and tired weeks: a rune each).
    const h = await balanceHardRuns(db, block, w, today, inp, nowSec, { budget, restDue: w === monday ? ctx.restDue : null })
    budget -= h
    changes += h
  }
  // Today's sessions get the decision's pick (when still planned and still today), then every dose for the week.
  if (decision) {
    const todayRows = await db.select().from(sessions).where(and(eq(sessions.scheduledDate, today), eq(sessions.status, 'planned')))
    const fresh = await loadBrainInputs(db, today)
    for (const pick of decision.final.today) {
      const s = todayRows.find(r => r.id === pick.sessionId)
      if (!s) continue
      const dec: DoseDecision = { id: decision.id, day: today, level: pick.level, tweak: pick.tweak, why: pick.why, from: pick.from, ...(pick.above ? { above: true } : {}) }
      const dose = await computeDose(db, s, today, fresh, { decision: dec })
      if (dose) await storeDose(db, s, dose)
    }
  }
  const doses = await refreshDoses(db, today, today + 6, today, await loadBrainInputs(db, today))
  console.log(`[brain] night ${isoOf(today)}: changes=${changes} doses=${doses} decision=${decision?.final.source ?? 'none'} run=${inp.model.run.state} u=${inp.model.run.u}`)
  return { ran: true, changes, doses, summary: modelSummary(inp.model), decision: decision?.final.source }
}

// ─── The decision (coach brain P3: §5.3 the call, §5.4 check and arbitrate) ─

export interface NightDecision {
  id: string
  final: FinalDecision
  /** The week changes to apply tonight, with their why lines. */
  outline: OutlineChange[]
  packet: DecisionPacket
  call: CallOutcome | null
}

interface DecideIn {
  today: number
  nowSec: number
  inp: BrainInputs
  rows: SessionRow[]
  held: Set<string>
  mine: Set<string>
  outlineIn: OutlineIn
  solver: ReturnType<typeof solveOutline>
  solverChanges: OutlineChange[]
  budget: number
  apiKey: string
  lastActive: number | null
  weekChanges: Awaited<ReturnType<typeof loadWeekChanges>>
}

const DOSED = new Set(['strength', 'foundation_run', 'running', 'bag_work'])
const DAY_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/**
 * Today's candidates for one session: every level from RECOVER up to the rules'
 * own pick (§5.2), then (item 12) the levels above it up to the safe ceiling
 * when lib/brain/candidates.ts finds numbers that support a push. Those carry
 * their evidence ids; the AI must cite one.
 */
async function candidatesFor(db: DB, s: SessionRow, n: number, today: number, inp: BrainInputs, night: NightRead): Promise<{ rules: StoredDose; list: Candidate[]; room: PushRoom } | null> {
  const rules = await computeDose(db, s, today, inp, { decision: null })
  if (!rules) return null
  const list: Candidate[] = []
  const seen = new Set<string>()
  const push = (d: StoredDose, isRules: boolean, above?: { evidenceIds: string[] }) => {
    const words = doseWords(d)
    const id = `c${n}.${d.level.toLowerCase()}`
    if (isRules === false && above && list.some(c => c.id === id)) return
    // The same dose under another level name is not another option.
    const body = words.slice(words.indexOf(':') + 1)
    if (seen.has(body) || list.some(c => c.id === id)) return
    seen.add(body)
    const range = rangeFor(d, inp.equipment)
    list.push({ id, sessionId: s.id, sessionType: s.type, level: d.level, rules: isRules, dose: words, range, tweaked: tweakedWords(d, range, inp.equipment), ...(above ? { above: true, evidenceIds: above.evidenceIds } : {}) })
  }
  push(rules, true)
  for (const level of [...LEVELS].reverse()) {
    if (level === 'REST' || !levelAbove(rules.level, level)) continue
    const d = await computeDose(db, s, today, inp, { decision: null, levelCap: level })
    if (d && levelAbove(rules.level, d.level)) push(d, false)
  }
  const room = pushRoom({
    sessionType: s.type, rulesDose: rules, state: rules.state, confidence: night.confidence, model: inp.model, checkIns: inp.checkIns, today,
    backFlag: rules.flags?.back ?? false, injuryFlag: rules.flags?.injury ?? false,
  })
  for (const level of room.levels) {
    const d = await computeDose(db, s, today, inp, { decision: null, levelCap: level, levelFloor: level })
    if (!d) continue
    // A strength session is above when any lift steps over its rules' level (the others stay as they were).
    const higher = d.strength && rules.strength ? d.strength.lifts.some((l, i) => levelAbove(l.level, rules.strength!.lifts[i]?.level ?? 'HOLD')) : levelAbove(d.level, rules.level)
    if (higher) push({ ...d, level }, false, { evidenceIds: room.evidenceIds })
  }
  list.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level))
  return { rules, list, room }
}

const slotRank = (s: Pick<SessionRow, 'timeSlot'>) => (s.timeSlot === 'pm' ? 1 : 0)
const dayKey = (d: number) => DAY_KEYS[new Date(d * 86400000).getUTCDay()]

/**
 * The night's decision: candidates and the week from the rules, the AI's
 * call (only when something is new since yesterday, under the daily spend
 * cap), verify, arbitrate, one coach_decisions row. A retried night reuses
 * the night's decision and makes no second set of changes.
 */
export async function decideNight(db: DB, x: DecideIn): Promise<NightDecision> {
  const { today, inp } = x
  const monday = mondayOf(today)
  const sunday = monday + 6
  const todays = x.rows.filter(r => r.scheduledDate === today && r.status === 'planned' && DOSED.has(r.type)).sort((a, b) => slotRank(a) - slotRank(b) || a.id.localeCompare(b.id))
  const candidates: Candidate[] = []
  const rulesWhy: string[] = []
  const night = nightState(inp, today)
  for (let i = 0; i < todays.length; i++) {
    const c = await candidatesFor(db, todays[i], i + 1, today, inp, night)
    if (!c) continue
    candidates.push(...c.list)
    for (const w of c.rules.why) if (!rulesWhy.includes(w)) rulesWhy.push(w)
  }
  const weekRows = x.rows.filter(r => r.scheduledDate != null && r.scheduledDate >= monday && r.scheduledDate <= sunday && KEY_TYPES.has(r.type))
    .sort((a, b) => (a.scheduledDate as number) - (b.scheduledDate as number) || slotRank(a) - slotRank(b) || a.id.localeCompare(b.id))
  const free = (r: SessionRow) => r.status === 'planned' && (r.scheduledDate as number) >= today && !x.held.has(r.id) && !x.mine.has(r.id) && r.source !== 'ad_hoc' && r.source !== 'replace'
  const weekSessions: WeekSession[] = weekRows.map((r, i) => ({
    ref: `s${i + 1}`, sessionId: r.id, type: r.type, name: r.label ?? NAME[r.type] ?? r.type, day: dayKey(r.scheduledDate as number), epochDay: r.scheduledDate as number,
    slot: r.timeSlot === 'pm' ? 'pm' : 'am', status: r.status, movable: free(r) && r.type !== 'mt_class', restable: free(r),
  }))
  const refOf = (id: string) => weekSessions.find(w => w.sessionId === id)?.ref ?? null
  const solver: SolverChange[] = x.solverChanges.map((c, i) => ({
    ref: `w${i + 1}`, kind: c.kind, session: c.kind === 'add' ? null : refOf(c.sessionId),
    to: c.kind === 'add' ? { day: dayKey(c.day), slot: c.slot } : c.kind === 'move' ? { day: dayKey(c.day), slot: c.slot } : null, why: c.why,
  }))
  const facts = packetFacts(athleteSignals(inp.model, inp.events, today).filter(f => !f.id.startsWith('f.note.')))
  facts.unshift({ id: 'f.state', value: night.state })
  // His three goals (rebuild Phase 8): the 5K gap, the lift trend, the combo level.
  const tierRows = await db.select({ tier: combos.tier, unlocked: combos.unlocked, source: combos.source }).from(combos).catch(() => [])
  facts.push(...packetFacts(goalSignals(inp.model, { fiveKTests: await fiveKTests(db), comboTier: tierRows.length ? currentComboTier(tierRows) : null }, today, GOAL_5K_SEC)))
  // Block readiness (§8): how many parts are in, and after week 10 the part that lags (the week leans on it).
  const ready = await blockReadinessFor(db, today).catch(() => null)
  if (ready) {
    facts.push({ id: 'f.readiness.in', value: ready.inCount })
    if (ready.lagging) facts.push({ id: 'f.readiness.lagging', value: ready.lagging })
    if (ready.move) facts.push({ id: 'f.readiness.lighterWeek', value: inLighter(today, ready.move) })
  }
  // A lighter week his body triggered: the doses are already lighter; never push.
  if (lighterOn(inp, today) === 'triggered') facts.push({ id: 'f.lighterWeek', value: true })
  const notes = await loadRecentNotes(db, today, inp.temp)
  // The notebook (item 1), rebuilt from its evidence before the AI reads it.
  const index = await loadEvidenceIndex(db, today)
  const lessons = await rebuildNotebook(db, today, x.nowSec, index)
  const book = notebookLines(lessons)
  const packet: DecisionPacket = {
    v: 1,
    today: { iso: isoOf(today), day: dayKey(today) },
    state: { state: night.state, why: night.why, confidence: night.confidence },
    notebook: book.lines,
    temp: inp.temp.filter(t => t.untilDay >= today - 7).map(t => ({ kind: t.kind, from: isoOf(t.fromDay), until: isoOf(t.untilDay), active: t.fromDay <= today && today <= t.untilDay })),
    facts, notes, candidates,
    week: { sessions: weekSessions, days: Array.from({ length: sunday - today + 1 }, (_, i) => dayKey(today + i)), solver, budget: x.budget },
    rulesWhy,
    recentChanges: x.weekChanges.slice(-8).map(({ change }) => ({ day: isoOf(change.after.day), actor: change.actor, kind: change.kind, session: NAME[change.sessionType] ?? change.sessionType, why: change.why, undone: change.undoneAt != null })),
    evidence: evidenceLines(index, today),
  }
  const hash = await inputHash(packet)

  // A retried night: the same picks for today, no second set of week changes.
  const prior = await existingDecision(db, today)
  if (prior) return { id: prior.id, final: { ...prior.final, week: { from: 'solver', actions: [], solverRefs: [], why: {} } }, outline: [], packet, call: null }

  const rules = rulesDecision(packet, 'rules')
  let final: FinalDecision
  let call: CallOutcome | null = null
  // The AI only when there is something new from him since the last night (§15 item 3).
  const newInfo = x.lastActive != null && x.lastActive >= today - 1
  const spent = await spendToday(db, x.nowSec)
  if (!newInfo) final = rulesDecision(packet, 'quiet')
  else if (overCap(spent)) final = rulesDecision(packet, 'capped')
  else {
    call = await callDecision(x.apiKey, packet, Math.max(0, DAILY_CALL_CAP - spent.calls))
    if (call.verified?.decision) final = arbitrate(packet, call.verified.decision, weekScorer(x, weekSessions), { stalled: await loadStalled(db, today) })
    else final = rulesDecision(packet, call.offline && call.errors.length === 0 ? 'offline' : 'fallback')
  }
  const id = crypto.randomUUID()
  // Notebook proposals from a verified answer only; code checks every id and rule (item 1).
  let notebook: DecisionRecord['notebook'] = null
  const proposed = call?.verified?.decision?.notebook
  if (proposed && (proposed.add?.length || proposed.support?.length || proposed.retire?.length)) {
    const r = await applyNotebookOps(db, proposed, { today, nowSec: x.nowSec, decisionId: id, index, refs: book.refs })
    notebook = { proposed, accepted: r.accepted.map(a => ({ ...a, evidence: a.evidence.map(e => e.id) })), refused: r.refused }
  }
  await storeDecision(db, { id, day: today, nowSec: x.nowSec, inputHash: hash, packet, rules, final, call, notebook })
  return { id, final, outline: outlineFrom(final, x, weekSessions), packet, call }
}

/** The AI's week actions as outline changes (its why, else a plain line with no numbers). */
function actionChanges(actions: AiWeekAction[], why: Record<string, string>, x: DecideIn, weekSessions: WeekSession[]): OutlineChange[] {
  const out: OutlineChange[] = []
  for (const a of actions) {
    const w = weekSessions.find(s => s.ref === a.ref)
    const r = w ? x.rows.find(q => q.id === w.sessionId) : undefined
    if (!w || !r || r.scheduledDate == null) continue
    const name = r.label ?? NAME[r.type] ?? r.type
    if (a.action === 'rest') {
      out.push({ kind: 'rest', sessionId: r.id, type: r.type, label: r.label, day: r.scheduledDate, why: why[a.ref] || `${name} comes off this week.` })
    } else if (a.toDay && a.toSlot) {
      const day = x.today + ((DAY_KEYS.indexOf(a.toDay) - new Date(x.today * 86400000).getUTCDay() + 7) % 7)
      out.push({ kind: 'move', sessionId: r.id, type: r.type, label: r.label, fromDay: r.scheduledDate, fromSlot: r.timeSlot === 'pm' ? 'pm' : 'am', day, slot: a.toSlot, why: why[a.ref] || `${name} moves to ${DAY_FULL[DAY_KEYS.indexOf(a.toDay)]}.` })
    }
  }
  return out
}

function outlineFrom(final: FinalDecision, x: DecideIn, weekSessions: WeekSession[]): OutlineChange[] {
  if (final.week.from === 'ai') return actionChanges(final.week.actions, final.week.why, x, weekSessions)
  return x.solverChanges.map((c, i) => ({ ...c, why: final.week.why[`w${i + 1}`] || c.why }))
}

/** Scores the AI's week plan with the solver's own score and limits. */
function weekScorer(x: DecideIn, weekSessions: WeekSession[]): WeekScorer {
  const inp = x.outlineIn
  return {
    best: x.solver.after,
    base: x.solver.before,
    baseViolations: x.solver.violationsBefore.length,
    scoreOf(actions) {
      const changes = actionChanges(actions, {}, x, weekSessions)
      const after = inp.sessions.map(s => {
        const c = changes.find(q => 'sessionId' in q && q.sessionId === s.id)
        if (c?.kind === 'rest') return { ...s, status: 'skipped' }
        if (c?.kind === 'move') return { ...s, day: c.day, slot: c.slot }
        return s
      })
      return { score: outlineScore({ sessions: after, changes }, inp), violations: outlineViolations(after, inp.blockType, inp.monday).length }
    },
  }
}

/** The ceiling as a level, for screens and the replay. */
export function ceilingOf(state: ReadinessState): Level {
  return CEILING[state]
}

