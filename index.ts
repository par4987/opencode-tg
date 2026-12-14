/**
 * opencode-tg — a Telegram bridge that lives *inside* the OpenCode server.
 *
 * Why a plugin and not a separate bot process: the previous bridge spoke ACP
 * over stdio, which only ever sees sessions it creates itself — so it needed a
 * SQLite mirror, a 15-minute activity heuristic and a file tail just to
 * approximate what the PC shows. Running in-process means `ctx.event` delivers
 * the very same events the TUI renders, for every session, as they happen.
 *
 * Runtime dependencies: none. `@opencode/plugin` is imported type-only, so it
 * is erased at compile time and this folder needs no node_modules.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { configProviders } from "./src/config-models.js";
import { projectConfigFile, withDefaultModel } from "./src/config-edit.js";
import { fmtSize, LS_HIDDEN, safeResolve } from "./src/lsbrowse.js";
import { decodeText, DOC_MAX_CHARS, isTextLike, saveBinary } from "./src/ingest.js";
import { describeReplyTarget, extractFilePaths, isForumEcho, qualifyingImage, selectImages, withReplyContext, MAX_IMAGES } from "./src/media-out.js";
import { sttAvailable, transcribeFile } from "./src/stt.js";
import { clearDraft, fmtDateTime, formatSchedule, newTaskId, nextRunOf, parseScheduleDetail, readDraft, readTasks, updateTaskPrompt, writeDraft, writeTasks, type Task, type TaskDraft, type TaskSchedule } from "./src/tasks.js";
import { desktopVisibleModels } from "./src/desktop-models.js";
import { AcpClient, type PermissionOutcome, type RequestPermissionParams } from "./src/acp.js";
import { loadConfig, type Config, type Mode } from "./src/config.js";
import { BotRegistry, bootstrapTokenOffsets, buildSpecs, claimsFilePath, CLAIM_TRIGGERS, tokenFingerprint, tokenLockPath, type BotSpec } from "./src/bots.js";
import { acquireLock, ensureLockDir, heartbeat, lockHeldBy, releaseLock, LOCK_INTERVAL } from "./src/leader.js";
import { log, safe } from "./src/log.js";
import { DryRunTelegram, Telegram, type Update } from "./src/telegram.js";
import { TurnRenderer } from "./src/stream.js";
import { RebuildSession, TopicResolver, TopicStore, rebuildCandidates, sweepTopics } from "./src/topics.js";
import { escapeHtml } from "./src/render.js";
import { readSessionMeta } from "./src/session-meta.js";
import { MessageCards } from "./src/message-cards.js";
import { NATIVE_NAMES, availableLocales, locale, setLocale, t } from "./src/locale.js";
import { dangerousCommand, explainCommand } from "./src/dangerous.js";
import { setRedactionSecrets } from "./src/redact.js";
import { clearReloadNotice, readFreshReloadNotice, writeReloadNotice } from "./src/reload-notice.js";
import {
  readDashboardState,
  writeDashboardState,
  setDashboardEntry,
  removeDashboardEntry,
  type DashboardEntry,
} from "./src/dashboard-state.js";
import { parseSseData, generateTextOf, titleOptionsFrom } from "./src/extra.js";
import { serverLogTail, lastSessionError, classifyFailure } from "./src/provider-health.js";
import { fetchRuns, formatRuns, type CiRun } from "./src/ci.js";
import {
  archivedCandidates,
  type ArchivedCandidate,
  defaultProviderOf,
  normalizeProjectName,
  normalizeTitle,
  projectChoices,
  resolveSessionPrefix,
  safeSlice,
  type ProjectChoice,
} from "./src/new-session.js";
import { commandSections } from "./src/help.js";
import { readHistory, jsonlPath, entriesFromExport, type HistoryEntry } from "./src/history.js";
import { readRecent, addRecent, type RecentPrompt } from "./src/recent.js";
import { readMacros, saveMacro, deleteMacro, findMacro, type Macro } from "./src/macros.js";
import {
  readLostSessions,
  addLostSession,
  removeLostSession,
  type LostSession,
} from "./src/lost-sessions.js";
import { FormClient, choicesOf, answerFor, answerFree, parseFreeCommand, pickOption, formatAnswer, mergeAnswer, formComplete, formatFullAnswer, servicePassword, type FormInfo, type FormOption, type FormChoice } from "./src/forms.js";
import type { Plugin } from "@opencode/plugin";

type Context = Plugin.Context;


interface TrackedSession {
  id: string;
  title: string;
  directory: string;
  /** Set for subagent (task) sessions: the parent session's id. */
  parentID?: string;
  lastSeen: number;
  /** Cleared on every event, set by `session.idle`: the turn finished. */
  idle: boolean;
}

/** A form open in a session, together with the Telegram message showing it. */
interface OpenForm {
  formID: string;
  sessionID: string;
  title: string;
  choices: FormChoice[];
  messageId?: number;
  threadId?: number;
  /** The message as posted, so the receipt can replace it verbatim. */
  body: string;
  /** Set once somebody answered, so a late tap is not sent twice. */
  settled: boolean;
  /** Armed by the "Otra respuesta" button: the next message answers freely. */
  freeText?: boolean;
  /**
   * Multi-question forms accumulate here, one key per field; the reply only
   * goes out when every option-bearing field has an answer.
   */
  answers: Record<string, string | string[]>;
}

/**
 * Events whose payload shape is verified against the real server when
 * `debugEvents` is on. Deliberately excludes `*.delta` — those arrive per token.
 */
const DEBUG_EVENTS = new Set([
  "session.created",
  "session.renamed",
  "session.metadata.updated",
  "session.text.started",
  "session.text.ended",
  "session.reasoning.started",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.status",
  "session.idle",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.failed",
  "session.retry.scheduled",
  "session.compaction.failed",
  "permission.asked",
]);

interface ToolPayload {
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  content?: unknown;
  metadata?: Record<string, unknown>;
  error?: { message?: string };
  status?: string;
}

function dataOf(event: { data?: unknown }): Record<string, unknown> {
  const value = event.data;
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Tool results are blocks; only text blocks are worth showing. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { text: string } => !!block && typeof block === "object" && str((block as Record<string, unknown>).type) === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function textKey(data: Record<string, unknown>): string {
  const messageID = str(data.assistantMessageID ?? data.messageID) || "msg";
  const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
  return `${messageID}#${ordinal}`;
}

/** 40622318 → "40.6M"; 356583 → "357k"; 912 → "912". */
function fmtTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

/** 0.004213 → "$0.0042"; 0 → "$0". */
function fmtCost(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

/** Timestamp → "hace un momento" / "hace 3 min" / "hace 2 h" / "hace 5 d". */
function fmtAgo(ts: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (seconds < 60) return t("ago_now");
  if (seconds < 3600) return t("ago_min", { n: Math.floor(seconds / 60) });
  if (seconds < 86_400) return t("ago_hour", { n: Math.floor(seconds / 3600) });
  return t("ago_day", { n: Math.floor(seconds / 86_400) });
}

/**
 * OpenCode local API shapes, trimmed to the fields the bridge reads. Full
 * contracts live in `@opencode/client`'s generated types; these are the subsets
 * verified against the running server.
 */
interface ApiSession {
  id: string;
  agent?: string;
  projectID?: string;
  model?: { id?: string; providerID?: string; variant?: string };
  cost?: number;
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
  time?: { created?: number; updated?: number; idle?: number };
  title?: string;
  location?: { directory?: string };
}
interface ApiMcpServer {
  name: string;
  status?: { status?: string };
}
interface ApiModel {
  id: string;
  modelID?: string;
  providerID: string;
  /** Display name — what the desktop selector shows. */
  name?: string;
  /** The catalogue also carries disabled/deprecated entries; they stay out. */
  enabled?: boolean;
  status?: string;
  /** Reasoning-effort levels the model supports, e.g. low/medium/high. */
  variants?: string[];
}
interface ApiAgent {
  id: string;
  name?: string;
}


// ── one bridge per process ───────────────────────────────────────────────────
/**
 * OpenCode does not call `setup()` once. It calls it per plugin instance, and
 * it churns them constantly — a CLI invocation, a TUI reconnect, a project
 * change each build a fresh instance and tear the old one down (the log shows
 * bursts of four setups with a cleanup milliseconds before each).
 *
 * Letting every instance subscribe on its own mirrors the same turn N times,
 * and in live mode two long polls on one token collide with Telegram's HTTP
 * 409. So instances in this process share a single leader: the first one to
 * join starts the bridge, the rest idle, and if the leader is torn down while
 * others remain, the next one takes over.
 *
 * `Symbol.for` (not a module symbol) because OpenCode may evaluate this module
 * once per instance; the key must survive that.
 */
interface BridgeInstance {
  start: () => Promise<void>;
  stop: () => Promise<void>;
  /** False once the event stream closed on its own, i.e. OpenCode tore this
   *  instance down. A leader in that state is a corpse: it holds the lock and
   *  the registry slot but pumps nothing. */
  alive?: () => boolean;
  /**
   * Leadership changed. Lets one setup reconcile resources that must exist
   * only while it serves the seat (the pump-refresh timer) instead of
   * trusting every start/stop path to stay paired: measured 2026-12-14,
   * 22 refresh timers were alive at once in one process, re-aborting the
   * shared event round every 5 minutes each.
   */
  reconcile?: (leading: boolean) => void;
}

interface BridgeRegistry {
  leader?: BridgeInstance;
  /** Mode the sitting leader was built for — a config flip leaves it stale. */
  leaderMode?: Mode;
  /**
   * The leader whose plugin instance OpenCode disposed while no other member
   * could inherit the seat. It keeps serving on purpose — `cleanup` refuses to
   * stop a bridge nobody else can take over, because doing so left the mirror
   * dark until the next `setup` (measured 2026-11-11: 21:51 → 22:48, and
   * 13 h on 2026-11-09). Held as a reference, not a flag, so it invalidates
   * itself the moment the seat changes hands.
   */
  orphan?: BridgeInstance;
  members: Set<BridgeInstance>;
  /** The mode each member was created for, so a hand-over reinstates the right one. */
  memberModes: WeakMap<BridgeInstance, Mode>;
  /** Each member's guarded wrapper, so a hand-over installs the same object the
   *  registry compares leaders against (`reg.leader === guarded`). */
  wrappers: WeakMap<BridgeInstance, BridgeInstance>;
}

/** joinBridge's per-instance seat: the watchdog tick plus the teardown. */
export interface BridgeSeat {
  /** One watchdog round — the caller's timer fires this every LOCK_INTERVAL. */
  tick: () => Promise<void>;
  /**
   * Removes the member; a leader hands the seat over on its way out.
   *
   * `true` means the bridge was KEPT: it leads, OpenCode disposed its location
   * and there was nobody to inherit the seat, so the caller must keep its
   * watchdog timer armed and let the bridge serve on. `false` means everything
   * this instance owned was stopped and the timer can be cleared.
   *
   * `keepOrphan: false` restores the unconditional stop — for a caller that
   * really wants the bridge down (a test drain, an explicit hard unload).
   */
  cleanup: (options?: { keepOrphan?: boolean }) => Promise<boolean>;
}

/**
 * One Telegram bot of the bridge. The orchestrator (setup) builds one per
 * spec and routes each event to the runtime owning its session; everything
 * inside a runtime is the classic single-bot bridge.
 */
interface BotRuntime {
  spec: BotSpec;
  chatId: number | undefined;
  route: (event: { type: string; data?: unknown }) => void;
  /** The ACP permission card rendered in THIS bot's chat. */
  permissionCard: (params: RequestPermissionParams) => Promise<PermissionOutcome>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  /** The transport's poll is turning (dry answers true — nothing polls). */
  alive: () => boolean;
  /** Pull the freshest persisted cursor — leadership hand-over bootstrap. */
  resyncOffset: () => void;
  /** Send into this bot's chat, optionally into a session's thread. */
  send: (text: string, session?: string) => Promise<void>;
}

/**
 * State every bot in this process shares: the session map (one source of
 * truth for ownership), the subagent ignore list, the write-side clients,
 * and the routing registry that decides who mirrors what.
 */
interface SharedState {
  config: Config;
  specs: BotSpec[];
  sessions: Map<string, TrackedSession>;
  ignoredSubagents: Set<string>;
  acp: AcpClient;
  forms: FormClient;
  registry: BotRegistry;
  /**
   * Pump-side bookkeeping before routing: keeps the shared session map
   * fresh (title, directory, parent) so ownership can decide on data the
   * owning runtime has not even seen yet. Idempotent — the runtime's own
   * track() refines on top.
   */
  observe: (sessionID: string, type: string, data: Record<string, unknown>) => void;
}

/**
 * A leader is exempt from `alive()` scrutiny for this long after its start
 * begins. `start()` awaits Telegram (setMyCommands x3) and the poll only
 * becomes observable once longPoll's first iteration stamps `lastPollAt` —
 * inside that window `alive()` legitimately answers false, and the first
 * watchdog to see it deposed the fresh leader and took the seat itself
 * (measured: five "toma el liderazgo" in one second, then five polls
 * fighting over one token, 2026-10-08). The grace must outlive a
 * pathological start — three hanging setMyCommands are 45s of timeout —
 * while staying in the same order as WEDGED_MS so a wedged start cannot
 * hold the seat much longer than a wedged holder. Tests shrink it through
 * TG_STARTUP_GRACE_MS.
 */
const STARTUP_GRACE_MS = Number(process.env.TG_STARTUP_GRACE_MS ?? 60_000);

/**
 * How often the leader re-subscribes the server's event stream. A subscription
 * replays the server's running sessions when it starts — and only then: a
 * session born later, whether another client of this server created it or
 * this bridge did via REST (scheduled tasks), never appears on the stream
 * until a fresh subscription replays it. Measured 2026-10-16: three hours
 * under one stable leader mirrored none of six sessions started mid-run,
 * while their events flooded the server; coverage only returned when a
 * leader hand-over re-subscribed. The refresh replays the snapshot on a slow
 * cadence without touching the Telegram transport — no 409 conflicts, no
 * aborted sends, no hand-over — and `firstSighting` drops the events a
 * previous round already rendered, so nothing is delivered twice.
 * `TG_PUMP_REFRESH_MS=0` opts out and keeps one subscription, as before.
 */
const PUMP_REFRESH_MS = Number(process.env.TG_PUMP_REFRESH_MS ?? 300_000);

/**
 * Pure decision for the coverage self-heal: is the mirror blind? A leader that
 * has delivered nothing for `minIdleMs` while the server holds active sessions
 * it never tracked is blind — the event stream silently stopped fanning out
 * foreign sessions (measured 2026-10-18: eight sessions worked through the
 * afternoon, only one left a trace). The hand-over that follows is the only
 * recovery that has worked in three days of production.
 */
export function blindCoverage(activeIds: readonly string[], trackedIds: ReadonlySet<string>, lastDeliveryMs: number, now: number, fastIdleMs = 120_000, slowIdleMs = 600_000): boolean {
  if (activeIds.length === 0) return false;
  const idle = now - lastDeliveryMs;
  // Prolonged silence with anything running: the stream went quiet even for
  // sessions it used to deliver (the 2026-10-18 failure — a session tracked
  // during the catch-up stayed silent for 84 minutes while the watchdog
  // never fired, because "tracked" was sticky).
  if (idle >= slowIdleMs) return true;
  // A session the mirror never tracked at all: fire as soon as the grace
  // window passes — the seat changed underneath us mid-run.
  if (idle >= fastIdleMs) return activeIds.some((id) => !trackedIds.has(id));
  return false;
}

const REGISTRY_KEY = Symbol.for("opencode-tg.registry");
const SEEN_KEY = Symbol.for("opencode-tg.seen");

interface SeenEvents {
  ids: Set<string>;
  order: string[];
  /** Event types the server already repeated, logged once each. */
  dupes: Set<string>;
}

function registry(): BridgeRegistry {
  const holder = globalThis as unknown as Record<PropertyKey, unknown>;
  let reg = holder[REGISTRY_KEY] as BridgeRegistry | undefined;
  if (!reg) {
    reg = { members: new Set(), memberModes: new WeakMap(), wrappers: new WeakMap() };
    holder[REGISTRY_KEY] = reg;
  }
  return reg;
}

function seenEvents(): SeenEvents {
  const holder = globalThis as unknown as Record<PropertyKey, unknown>;
  let seen = holder[SEEN_KEY] as SeenEvents | undefined;
  if (!seen) {
    seen = { ids: new Set(), order: [], dupes: new Set() };
    holder[SEEN_KEY] = seen;
  }
  return seen;
}

/**
 * Belt and braces for the leader: if the server itself repeats an event, or a
 * hand-over overlaps two leaders for a beat, the second copy is dropped
 * instead of being mirrored twice. Bounded — the oldest ids fall off.
 */
function firstSighting(event: { id?: unknown; type?: unknown }): boolean {
  const id = typeof event.id === "string" ? event.id : "";
  if (!id) return true;
  const seen = seenEvents();
  if (seen.ids.has(id)) {
    const type = str(event.type);
    if (type && !seen.dupes.has(type)) {
      seen.dupes.add(type);
      log("WARN", `evento duplicado del servidor: ${type} — ignorado`);
    }
    return false;
  }
  seen.ids.add(id);
  seen.order.push(id);
  if (seen.order.length > 5000) {
    for (const dropped of seen.order.splice(0, 1000)) seen.ids.delete(dropped);
  }
  return true;
}

export async function joinBridge(instance: BridgeInstance, mode: Mode, lockFile?: string): Promise<BridgeSeat> {
  const reg = registry();
  reg.members.add(instance);
  reg.memberModes.set(instance, mode);

  // The wrapper owns the start/stop lifecycle, because two registry races
  // lived in the old `started` flag (both measured in the 2026-10-08 storm):
  //
  // 1. A freshly installed leader answered alive() === false until start()
  //    resolved — it awaits setMyCommands — so any watchdog ticking in those
  //    seconds deposed it and took the seat, each waiter in turn: five
  //    "toma el liderazgo" in one second, then five polls on one token.
  //    "starting" now counts as alive within STARTUP_GRACE_MS.
  // 2. stop() during "starting" still aborts the transport: the abort fails
  //    the in-flight start, and the phase guard keeps that failure from
  //    marking a stopped instance "running".
  // Cleanup keeps its guarantee — stop what was started, even if ousted
  // since — because stop() proceeds from "starting" and "running" alike.
  type Phase = "idle" | "starting" | "running" | "stopped";
  let phase: Phase = "idle";
  let startedAt = 0;
  const guarded: BridgeInstance = {
    start: async () => {
      if (phase === "starting" || phase === "running") return;
      phase = "starting";
      startedAt = Date.now();
      try {
        await instance.start();
        if (phase === "starting") phase = "running";
      } catch (error) {
        if (phase === "starting") phase = "idle";
        throw error;
      }
    },
    stop: async () => {
      if (phase === "idle" || phase === "stopped") return;
      phase = "stopped";
      await instance.stop();
    },
    alive: () => {
      if (phase !== "starting" && phase !== "running") return false;
      // Within the grace a starting/running leader is presumed healthy: the
      // poll's first heartbeat only lands after start()'s awaits resolve.
      if (Date.now() - startedAt < STARTUP_GRACE_MS) return true;
      return phase === "running" && (instance.alive ? instance.alive() : true);
    },
  };
  // A hand-over must install the same object the registry compares leaders
  // against (`reg.leader === guarded`), so keep raw -> wrapper mapped.
  reg.wrappers.set(instance, guarded);

  // Live mode needs one bridge *across processes*, not just within this one:
  // the file lock is what keeps a second OpenCode from polling the same token.
  // `lockFile` is token-keyed by the caller — same token, same election, even
  // from a different checkout (the 2026-10-09 silent-thief incident).
  const needsLock = mode === "live";
  if (needsLock) ensureLockDir();

  // An orphaned leader kept the seat because its location was disposed with
  // nobody to inherit it (see `cleanup`). A fresh setup carries the config read
  // at this moment, so it takes the seat instead of idling behind a leader
  // whose owner is gone — that is what a `/reload` needs to take effect. Only
  // an orphan is adopted here: a leader with a live owner is left alone, as
  // before, and a waiter must never depose it.
  if (reg.leader && reg.orphan === reg.leader) {
    log("INFO", "relevo del puente hu\u00e9rfano: la instancia nueva toma el asiento");
    const previous = reg.leader;
    reg.leader = undefined;
    reg.leaderMode = undefined;
    reg.orphan = undefined;
    await previous.stop().catch((error) => log("ERROR", "stop del puente hu\u00e9rfano", safe(error)));
  }

  // The leader was chosen by the FIRST instance to join, which read whatever
  // mode config.json had at that moment. If the file has been flipped since
  // (dry -> live after stopping the old bot), the sitting leader is driving
  // the wrong transport — a DryRunTelegram that can never reach Telegram, or
  // a live one that should stop touching the token. A newer instance with a
  // different mode takes over instead of idling behind the stale leader.
  if (reg.leader && reg.leaderMode !== undefined && reg.leaderMode !== mode) {
    log("INFO", `cambio de modo ${reg.leaderMode} -> ${mode}: relevando al líder`);
    const previous = reg.leader;
    reg.leader = undefined;
    reg.leaderMode = undefined;
    await previous.stop().catch((error) => log("ERROR", "stop del líder relevado", safe(error)));
  }

  // Only the leader may hold the cross-process lock — a waiting instance that
  // grabbed it would block the real leader in another process.
  const isLeading = !reg.leader && (!needsLock || acquireLock(lockFile));
  if (isLeading) {
    reg.leader = guarded;
    reg.leaderMode = mode;
    try {
      await guarded.start();
    } catch (error) {
      reg.leader = undefined;
      reg.leaderMode = undefined;
      if (needsLock) releaseLock(lockFile);
      throw error;
    }
  } else {
    log("INFO", `instancia en espera (${reg.leader ? "líder en este proceso" : "líder en otro proceso"}; ${reg.members.size} en el proceso)`);
  }

  /**
   * The watchdog EVERY instance runs, leader or waiter. Before this, only a
   * joining leader ever got a monitor: a leader installed by hand-off never
   * did, and when its poll hung mid-handler the lock heartbeat froze with
   * it — no waiting instance ever re-contested (they only tried once, at
   * join), and an "alive but silent" holder could not be replaced. The
   * bridge went silent for every process until a manual restart. One tick
   * per instance closes all three gaps: it watches WHOEVER holds the
   * registry seat (hand-off leaders included), replaces one whose poll
   * heartbeat froze, and re-contests a leaderless seat the lock says is
   * contestable. The tick is a returned closure rather than a wired timer
   * so tests can drive the exact interleavings that once produced the
   * storm without waiting on real clocks.
   */
  const tickOnce = async (): Promise<void> => {
    const leader = reg.leader;
    if (leader === guarded) {
      // We lead: the file is the arbiter, not our own belief that we won,
      // and a frozen pollAlive means the loop is stuck inside one call or
      // one handler — make room rather than hold the seat while polling
      // nothing.
      const holder = lockHeldBy(lockFile);
      if (needsLock && holder !== process.pid) {
        log("WARN", `lock perdido (lo tiene #${holder ?? "?"}) — este proceso deja de sondear`);
        reg.leader = undefined;
        reg.leaderMode = undefined;
        void guarded.stop().catch((error) => log("ERROR", "stop tras perder lock", safe(error)));
        return;
      }
      const alive = guarded.alive ? guarded.alive() : true;
      if (!alive) {
        log("WARN", "l\u00edder muerto: el stream o el poll se congel\u00f3; cediendo el asiento");
        reg.leader = undefined;
        reg.leaderMode = undefined;
        // Await the stop: the old leader's getUpdates socket takes a beat to
        // close after abort, and a replacement starting inside that window
        // collides with it at Telegram (HTTP 409 forever, measured).
        await guarded.stop().catch((error) => log("ERROR", "stop del l\u00edder muerto", safe(error)));
        // Hand the seat to a *different* live member: picking ourselves would
        // restart the same dead instance and loop forever. If there is none,
        // the seat stays open for any other process to contest below — and
        // this process's own waiters will keep watching. But only if it is
        // STILL empty: every waiter in this process watches the same dead
        // leader and contests the seat the moment it empties, so one of them
        // will already have taken it while the stop above was awaited.
        // Overwriting that winner here is how several instances each
        // believed they led (measured: five "toma el liderazgo" in one
        // second, then five polls fighting over one token).
        if (reg.leader !== undefined) return;
        const next = [...reg.members].find((member) => member !== instance);
        const wrapper = next ? reg.wrappers.get(next) : undefined;
        if (next && wrapper) {
          reg.leader = wrapper;
          reg.leaderMode = reg.memberModes.get(next);
          log("INFO", "traspaso de liderazgo a otra instancia");
          await wrapper.start().catch((error) => {
            if (reg.leader === wrapper) {
              reg.leader = undefined;
              reg.leaderMode = undefined;
            }
            log("ERROR", "traspaso", safe(error));
          });
          // The lock stays with this pid: the promoted member refreshes its
          // heartbeat on its own next tick. Releasing here would open a
          // window where another process grabs the lock mid-hand-off while
          // our own replacement is already starting to poll.
        } else if (needsLock) {
          releaseLock(lockFile);
        }
        return;
      }
      if (needsLock) heartbeat(lockFile);
      return;
    }
    if (leader) {
      // Another member of THIS process holds the seat. Its own watchdog may
      // be the piece that died — watch it: a leader nobody watches is how
      // the bridge went dark for good.
      const holder = lockHeldBy(lockFile);
      if (needsLock && holder !== process.pid) {
        log("WARN", `lock en manos de #${holder ?? "?"} — el líder local cede el asiento`);
        reg.leader = undefined;
        reg.leaderMode = undefined;
        await leader.stop().catch((error) => log("ERROR", "stop del líder con lock ajeno", safe(error)));
      } else {
        const alive = leader.alive ? leader.alive() : true;
        if (alive) return;
        log("WARN", "líder local muerto — el asiento queda libre");
        reg.leader = undefined;
        reg.leaderMode = undefined;
        // Await the stop before the re-contest below: the old poll's socket
        // outlives its abort by a beat, and starting a replacement in the
        // same tick puts two getUpdates on one token — Telegram answers both
        // with HTTP 409 and the hand-over never converges (measured live).
        await leader.stop().catch((error) => log("ERROR", "stop del líder muerto", safe(error)));
      }
    }
    // The seat is empty and we are alive: contest it. Waiting instances
    // never re-tried before — a leaderless bridge stayed leaderless until a
    // restart. The lock decides: a fresh foreign holder keeps it, a dead or
    // wedged one does not (see leader.ts for the wedge margin). The seat is
    // re-checked HERE, at contest time: the read at the top of this tick is
    // stale by now — deposing a dead leader awaits its stop, and every
    // waiter that walked the same path resumes after that await believing
    // the seat is empty. Each one used to install itself right below, and
    // the file lock could not say no: it is per PID, so every instance of
    // THIS process "wins" it (measured 2026-10-08). This block is
    // synchronous, so check-and-set is atomic within the process — exactly
    // one waiter wins.
    if (!reg.leader && (!needsLock || acquireLock(lockFile))) {
      reg.leader = guarded;
      reg.leaderMode = mode;
      log("INFO", `toma el liderazgo (pid ${process.pid})`);
      guarded.start().catch((error) => {
        if (reg.leader === guarded) {
          reg.leader = undefined;
          reg.leaderMode = undefined;
        }
        if (needsLock) releaseLock(lockFile);
        log("ERROR", "toma de liderazgo", safe(error));
      });
    }
  };

  /**
   * One watchdog round plus the leadership reconciliation: whatever path the
   * round took (early returns included), the setup is told whether it holds
   * the seat, so per-setup resources converge to "only the leader's".
   */
  const tick = async (): Promise<void> => {
    try {
      await tickOnce();
    } finally {
      instance.reconcile?.(reg.leader === guarded);
    }
  };

  const cleanup = async (options?: { keepOrphan?: boolean }): Promise<boolean> => {
    const keepOrphan = options?.keepOrphan ?? true;
    const leading = reg.leader === guarded;
    reg.members.delete(instance);
    if (leading && reg.members.size === 0 && keepOrphan) {
      // OpenCode scopes the plugin per location: it evaluates `setup` once per
      // project and calls this cleanup when that location goes away. The bridge
      // is not a per-project thing — it polls one token for the whole machine —
      // so stopping here, with no member left to inherit the seat, is how the
      // mirror went silent for 57 minutes on 2026-11-11 and for 13 hours on
      // 2026-11-09: the transports were aborted, the lock released, and nothing
      // called `setup` again until the next app restart.
      //
      // Keep leading. A later `setup` adopts the seat (joinBridge stops this
      // one first, so a config reload still takes effect), and the watchdog
      // tick below keeps watching the poll it now owns alone.
      reg.orphan = guarded;
      log("WARN", "instancia descargada sin heredero: el puente sigue sirviendo en este proceso");
      return true;
    }
    if (leading) {
      reg.leader = undefined;
      reg.leaderMode = undefined;
      await guarded.stop();
      // A waiter may have won the seat while the stop above was awaited —
      // handing over on top of it installs a second leader. Act only if
      // the seat is still empty.
      if (reg.leader !== undefined) return false;
      const next = [...reg.members].find((member) => member !== instance);
      const wrapper = next ? reg.wrappers.get(next) : undefined;
      if (next && wrapper) {
        reg.leader = wrapper;
        reg.leaderMode = reg.memberModes.get(next);
        log("INFO", "traspaso de liderazgo a otra instancia");
        try {
          await wrapper.start();
        } catch (error) {
          reg.leader = undefined;
          reg.leaderMode = undefined;
          // The failed heir holds nothing; give the lock back so another
          // process does not have to wait out the wedge margin for it.
          if (needsLock) releaseLock(lockFile);
          log("ERROR", "traspaso", safe(error));
        }
        // The lock stays with this pid: the promoted member refreshes its
        // heartbeat on its own next tick. The old cleanup released it here,
        // opening a window where another process grabbed the lock
        // mid-hand-off while the promoted member was already polling.
      } else if (needsLock) {
        releaseLock(lockFile);
      }
    } else {
      // Not the leader, but we may have started as one before being ousted —
      // shut our transport down rather than leaving a stray poller.
      await guarded.stop().catch((error) => log("ERROR", "stop de instancia relevada", safe(error)));
    }
    return false;
  };

  return { tick, cleanup };
}

// Named, not anonymous: OpenCode (Bun) invokes `setup` DETACHED from the
// export object — `this` is undefined there — so the orchestrator must reach
// the runtime factory through the module-level name, never through `this`.
const pluginExport = {
  id: "opencode-tg",

  /**
   * The orchestrator: builds the shared state, one runtime per bot, and the
   * single event pump that routes every event to the bot owning its session.
   * Leadership is unchanged — one bridge per process, one poller per token;
   * the leader simply runs every bot at once.
   */
  async setup(ctx: Context) {
    const config = loadConfig();
    const specs = buildSpecs(config);
    log(
      "INFO",
      `setup mode=${config.mode} mirror=${config.mirror} allowed=${config.allowedUsers.length} debug=${config.debugEvents} topology=${config.bots.topology} bots=${specs.length}`,
    );
    // Diagnostics for /models: the picker mirrors the desktop's own toggles,
    // and that state lives in a per-OS path. A zero here means the database
    // was not found (or the runtime has no SQLite binding) and the picker
    // will fall back to the config, then to the whole published catalogue.
    void desktopVisibleModels()
      .then((toggles) =>
        log("INFO", `models: ${toggles.length} toggles del desktop (${toggles.filter((t) => t.visible).length} visibles)`),
      )
      .catch(() => undefined);

    if (config.mode === "off") return;
    if (!config.token) {
      log("ERROR", "no TELEGRAM_BOT_TOKEN \u2014 plugin disabled");
      return;
    }
    if (config.allowedUsers[0] === undefined && config.mode === "live") {
      log("ERROR", "ALLOWED_USERS is empty \u2014 nowhere to send");
      return;
    }
    if (config.bots.topology !== "single" && specs.length < 2) {
      log("WARN", `topologia ${config.bots.topology} sin bots extra \u2014 declara TELEGRAM_BOT_TOKEN_<NOMBRE> en ~/.opencode/tg/.env; corriendo como single`);
    }

    // ── token-keyed cross-process state ──────────────────────────────────────
    // One token, one poller — ANYWHERE: the lock file is derived from the
    // token's fingerprint, so a test rig in another checkout with the same
    // token contends this same election instead of silently stealing every
    // batch (measured 2026-10-09: a `--profile tg-test` CLI with its own
    // state dir consumed every message for two hours while production's
    // queue looked empty). The offset cursor follows the same keying so a
    // hand-over between differently-located instances never replays.
    const fp = tokenFingerprint(config.token);
    const lockFile = tokenLockPath(fp);
    bootstrapTokenOffsets(specs);
    log("INFO", `token ${fp} — eleccion por huella (${lockFile})`);

    // ── shared state: one per leading process ────────────────────────────────
    const sharedSessions = new Map<string, TrackedSession>();
    const registry = new BotRegistry(specs, config.bots.topology, config.bots.assign, claimsFilePath(), {
      session: (id) => sharedSessions.get(id),
    });
    const shared: SharedState = {
      config,
      specs,
      sessions: sharedSessions,
      ignoredSubagents: new Set<string>(),
      acp: new AcpClient(),
      forms: new FormClient(),
      registry,
      observe: (sessionID, type, data): void => {
        let session = sharedSessions.get(sessionID);
        if (!session) {
          const meta = readSessionMeta(sessionID);
          session = {
            id: sessionID,
            title: meta?.title || t("no_title"),
            directory: meta?.directory ?? "",
            lastSeen: 0,
            idle: false,
          };
          sharedSessions.set(sessionID, session);
        }
        if (type === "session.created") {
          const bornParent = str(data.parentID);
          if (bornParent) session.parentID = bornParent;
          const loc = data.location;
          if (loc && typeof loc === "object") {
            const dir = str((loc as Record<string, unknown>).directory);
            if (dir) session.directory = dir;
          }
          const fresh = str(data.title);
          if (fresh) session.title = fresh;
        }
        session.lastSeen = Date.now();
        session.idle = false;
      },
    };

    // ── one runtime per bot ──────────────────────────────────────────────────
    const runtimes: BotRuntime[] = [];
    for (const spec of specs) {
      try {
        runtimes.push(await pluginExport.runtime(ctx, config, spec, shared));
      } catch (error) {
        log("ERROR", `bot ${spec.name} no arranco`, safe(error));
        if (spec.primary) throw error;
      }
    }
    if (runtimes.length === 0) {
      log("ERROR", "ningun bot operativo \u2014 plugin desactivado");
      return;
    }
    const primary = runtimes[0];

    // Permission prompts reach the OWNING bot's chat, not always the primary's.
    shared.acp.permissionHandler = (params: RequestPermissionParams): Promise<PermissionOutcome> => {
      const owner = runtimes.find((r) => r.spec.name === shared.registry.of(params.sessionId).name) ?? primary;
      return owner.permissionCard(params);
    };

    // ── the event pumps: route each event to its owning bot ───────────────────
    const subscription = new AbortController();
    let pump: Promise<void> | undefined;
    let ssePump: Promise<void> | undefined;
    let streamClosed = false;
    // One controller per subscription round. `stop()` kills the whole pump
    // through `subscription`; the refresh timer ends only the current round so
    // the loop subscribes again. Held at closure scope because the timer must
    // abort the round the pump is actually parked in.
    let round: AbortController | undefined;
    let sseRound: AbortController | undefined;
    const poolNotified = new Set<string>();
    const trackedSessions = new Set<string>();
    let lastDeliveryAt = Date.now();
    let lastRecoveryAt = 0;
    let recoveryBackoff = 300_000;
    /**
     * The shared delivery path both pumps feed. `firstSighting` dedupes by
     * event id, so a session the SDK stream and the REST stream both carry
     * renders exactly once.
     */
    const routeEvent = (event: { id?: unknown; type: string; data?: unknown }): void => {
      if (!firstSighting(event as { id?: unknown; type?: unknown })) return;
      // Deltas fire once per token; logging those would bury the shapes we
      // actually want to verify, so only the structural events are dumped.
      if (config.debugEvents && DEBUG_EVENTS.has(event.type)) {
        log("INFO", `event ${event.type}`, safe(event.data, 300));
      }
      const data = dataOf(event as { data?: unknown });
      const formSession = event.type.startsWith("form.")
        ? str((data.form as { sessionID?: unknown } | undefined)?.sessionID)
        : "";
      const sessionID = formSession || str(data.sessionID ?? data.sessionId);
      if (!sessionID) return;
      shared.observe(sessionID, event.type, data);
      // A pool bot is only claimed when a turn is really happening: dormant
      // sessions the server replays at startup must not drain the pool before
      // anything live gets a chance.
      const mayClaim = CLAIM_TRIGGERS.has(event.type);
      if (config.bots.topology === "per-session" && mayClaim && shared.registry.exhausted(sessionID)) {
        if (!poolNotified.has(sessionID)) {
          poolNotified.add(sessionID);
          void primary
            .send(t("bots_pool_empty", { ses: escapeHtml(sessionID.slice(0, 18)) }))
            .catch((error) => log("WARN", "aviso de pool", safe(error)));
        }
      }
      const ownerSpec = shared.registry.of(sessionID, mayClaim);
      const owner = runtimes.find((r) => r.spec.name === ownerSpec.name) ?? primary;
      owner.route(event as { type: string; data?: unknown });
      // Track that THIS session has reached the mirror: the blind-coverage
      // watchdog (below) compares this against the server's active list.
      trackedSessions.add(sessionID);
      lastDeliveryAt = Date.now();
    };
    const startPump = (): void => {
      if (pump) return;
      pump = (async () => {
        while (!subscription.signal.aborted) {
          try {
            round = new AbortController();
            const signal =
              typeof AbortSignal.any === "function"
                ? AbortSignal.any([subscription.signal, round.signal])
                : subscription.signal;
            for await (const event of ctx.event.subscribe({ signal })) {
              routeEvent(event as { id?: unknown; type: string; data?: unknown });
            }
            // Reaching the end of the async iterator without an abort means the
            // server closed the subscription underneath us — OpenCode dismantled
            // this instance. Flag it so the bridge can hand leadership to a
            // survivor instead of leaving a corpse holding the token.
            if (!signal.aborted) {
              streamClosed = true;
              log("WARN", "event stream cerrado por el servidor");
              return;
            }
          } catch (error) {
            // An abort — a refresh ending the round, or stop() ending the pump —
            // is silent. Anything else is an unexpected stream failure and ends
            // the pump, as it did before rounds existed.
            if (!subscription.signal.aborted && !round?.signal.aborted) {
              log("ERROR", "event stream", safe(error));
              return;
            }
          }
          // The round ended on the refresh: subscribe again and let the new
          // subscription replay the server's current sessions.
        }
      })();
    };
    /**
     * The REST pump: `/event` carries every session on this server, whatever
     * client owns it. The SDK stream scopes its events to this instance's
     * client — sessions created by other clients of the same server never
     * appear on it, and no re-subscription replays them (measured 2026-10-17:
     * a whole batch relaunched from the desktop app stayed invisible for
     * hours). The REST stream sees them all, so the leader routes it through
     * the same delivery path; `firstSighting` drops the events both streams
     * delivered, so a session visible on both renders exactly once.
     */
    const startSsePump = (): void => {
      if (ssePump) return;
      ssePump = (async () => {
        while (!subscription.signal.aborted) {
          try {
            // A round controller, same trick as the SDK pump: an /event
            // connection that stays open slowly stops receiving foreign
            // sessions (measured 2026-10-18: connected 19:53, silent by
            // 21:39), while a FRESH connection re-arms the fan-out. The
            // refresh timer aborts this round so the loop opens a new one.
            sseRound = new AbortController();
            const signal =
              typeof AbortSignal.any === "function"
                ? AbortSignal.any([subscription.signal, sseRound.signal])
                : subscription.signal;
            for await (const event of shared.forms.events(signal)) {
              routeEvent(event as { id?: unknown; type: string; data?: unknown });
            }
          } catch (error) {
            if (!subscription.signal.aborted && !sseRound?.signal.aborted) log("ERROR", "pump REST", safe(error));
          }
          // `forms.events` reconnects on its own and only ends on abort — a
          // fall-through here means the connection just closed; breathe and
          // let a fresh `events()` take over.
          if (!subscription.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      })();
    };
    /**
     * The slow refresh: end the pump's current round so `startPump`'s loop
     * subscribes again. See PUMP_REFRESH_MS for the session-coverage gap this
     * closes. Never touches the Telegram transport, so it carries none of a
     * hand-over's costs (409 conflicts, aborted sends, seat churn).
     */
    let refreshTimer: ReturnType<typeof setInterval> | undefined;
    const startRefresh = (): void => {
      if (refreshTimer || PUMP_REFRESH_MS <= 0) return;
      refreshTimer = setInterval(() => {
        if (!pump) return;
        log("INFO", "event stream renovada (refresh)");
        // The loops see the abort, exit their for-await and subscribe again —
        // the SDK stream and the /event connection alike. Aborting a
        // controller twice is a no-op, so a timer firing mid-restart hurts
        // nothing.
        round?.abort();
        sseRound?.abort();
      }, PUMP_REFRESH_MS);
    };
    const stopRefresh = (): void => {
      if (refreshTimer) clearInterval(refreshTimer);
      refreshTimer = undefined;
    };

    /**
     * Coverage self-heal: a leader that has delivered nothing for a while
     * while the server holds sessions it never tracked is blind — the event
     * stream silently stopped fanning out foreign sessions (measured
     * 2026-10-18: eight sessions worked through the afternoon, only one left
     * a trace). Releasing the lock lets the leader's tick hand the seat to
     * a fresh instance, whose first subscription replays the snapshot — the
     * only recovery that has worked in three days. The cooldown keeps it
     * from thrashing during a genuine outage.
     */
    const BLIND_CHECK_MS = Number(process.env.TG_BLIND_CHECK_MS ?? 60_000);
    let blindTimer: ReturnType<typeof setInterval> | undefined;
    const startBlindWatch = (): void => {
      if (blindTimer || BLIND_CHECK_MS <= 0) return;
      blindTimer = setInterval(async () => {
        if (Date.now() - lastDeliveryAt < 120_000) return;
        if (!shared.forms.ready) return;
        let activeIds: string[] = [];
        try {
          const r = await shared.forms.request<{ data?: Record<string, unknown> }>("GET", "/session/active");
          activeIds = Object.keys(r?.data ?? {});
        } catch {
          return;
        }
        if (!blindCoverage(activeIds, trackedSessions, lastDeliveryAt, Date.now())) return;
        if (Date.now() - lastRecoveryAt < recoveryBackoff) return;
        // Nothing delivered since the previous recovery? Back off, so a
        // "running" session that produces no events can't thrash the seat.
        recoveryBackoff =
          lastRecoveryAt > 0 && lastDeliveryAt <= lastRecoveryAt
            ? Math.min(recoveryBackoff * 2, 2_400_000)
            : 300_000;
        lastRecoveryAt = Date.now();
        log("WARN", `cobertura: ${activeIds.filter((id) => !trackedSessions.has(id)).length} sesión(es) activa(s) sin entregar — relevando el liderazgo`);
        if (config.mode === "live") {
          try {
            releaseLock(lockFile);
          } catch {
            /* best effort */
          }
        }
      }, BLIND_CHECK_MS);
    };
    const stopBlindWatch = (): void => {
      if (blindTimer) clearInterval(blindTimer);
      blindTimer = undefined;
    };

    async function start(): Promise<void> {
      // A hand-over is starting a fresh leader: pull the freshest persisted
      // cursor (the bootstrap may have just migrated a legacy file) into
      // every transport BEFORE anything polls, or the first getUpdates
      // would replay acknowledged messages as new prompts.
      bootstrapTokenOffsets(specs);
      for (const runtime of runtimes) {
        runtime.resyncOffset();
        await runtime.start();
      }
      startPump();
      startSsePump();
      startRefresh();
      startBlindWatch();
      // "ready (dry)" stays byte-identical for the single-bot case — tests
      // and log greps key on it; the count only appears when it matters.
      log("INFO", `ready (${config.mode}${runtimes.length > 1 ? `, ${runtimes.length} bots` : ""})`);
    }

    async function stop(): Promise<void> {
      log("INFO", "cleanup");
      stopRefresh();
      stopBlindWatch();
      subscription.abort();
      // Await the transports first: their poll sockets outlive the abort
      // signal by a beat, and a replacement leader starting inside that
      // window collides at Telegram with HTTP 409.
      await Promise.all(runtimes.map((runtime) => runtime.stop()));
      await shared.acp.stop();
      await pump;
      pump = undefined;
      await ssePump?.catch(() => undefined);
      ssePump = undefined;
    }

    const seat = await joinBridge(
      {
        start,
        stop,
        alive: () => !streamClosed && runtimes.some((runtime) => runtime.alive()),
        // Only the setup serving the seat keeps a refresh timer. Every setup
        // that led once used to keep its own forever (22 alive at once,
        // measured 2026-12-14), each re-aborting the shared event round every
        // 5 minutes: 1286 renewals in 5 hours instead of ~60.
        reconcile: (leading: boolean): void => {
          if (leading) startRefresh();
          else stopRefresh();
        },
      },
      config.mode,
      lockFile,
    );
    // The watchdog timer lives here, outside joinBridge, so the tick is a
    // plain function tests can drive through the exact interleavings that
    // once put five leaders on one token.
    const timer = setInterval(
      () => void seat.tick().catch((error) => log("ERROR", "watchdog", safe(error))),
      LOCK_INTERVAL,
    );
    // The watchdog must not be the handle that keeps a one-shot CLI alive once
    // OpenCode disposes the plugin; inside the server the loop is held by its
    // own sockets anyway.
    (timer as unknown as { unref?: () => void }).unref?.();
    return async () => {
      // `true` = the bridge was kept: it leads with no heir, so its tick must
      // keep running. Clearing it here is exactly the silence this guards.
      const kept = await seat.cleanup().catch((error) => {
        log("ERROR", "cleanup", safe(error));
        return true;
      });
      if (!kept) clearInterval(timer);
    };
  },

  /**
   * One Telegram bot of the bridge: its own transport (token + offset
   * file), its own chat and forum, its own watched/foreground state. The
   * orchestrator's pump decides which runtime an event belongs to; inside,
   * this is the classic single-bot bridge, unchanged.
   */
  async runtime(ctx: Context, config: Config, spec: BotSpec, shared: SharedState): Promise<BotRuntime> {
    const { sessions, ignoredSubagents, acp, forms, registry } = shared;
    const topology = config.bots.topology;
    const dry = config.mode === "dry";
    const chatId = spec.chatId ?? config.allowedUsers[0];

    // Secrets this process holds verbatim: any of them appearing in a reply
    // is a leak, whether the agent printed it or an error body echoed it.
    // Registered before the transport exists so the first message is covered.
    {
      const service = servicePassword();
      setRedactionSecrets([
        spec.token,
        config.token,
        config.ci.token,
        service,
        service ? Buffer.from(`opencode:${service}`, "utf8").toString("base64") : undefined,
        ...shared.specs.map((s) => s.token),
      ]);
    }

    // ── transport ────────────────────────────────────────────────────────────
    const telegram: Telegram = dry
      ? new DryRunTelegram(
          (kind, text) =>
            log("INFO", `${shared.specs.length > 1 ? `[${spec.name}] ` : ""}${kind.toUpperCase()} ${text}`),
        )
      : new Telegram({
          token: spec.token,
          // The last acknowledged update id lives next to the log so a
          // restart cannot replay anything. Without it, a `/sh` that kills
          // this process re-delivered forever (measured, 2026-10-07). One
          // file per bot: each token acknowledges its own updates.
          offsetPath: spec.offsetPath,
        });

    // ── write side: prompts and permission answers ───────────────────────────
    // Mirroring is read-only by design; the ACP client (shared across bots)
    // is what lets the chat push a prompt back into a session and approve or
    // deny a tool call. The card below renders in THIS bot's chat — the
    // orchestrator dispatches by session ownership.
    const pendingPermissions = new Map<string, { messageId?: number; options: RequestPermissionParams["options"] }>();
    /**
     * Armed confirmations for shell commands the guard flagged. `/sh` never
     * runs one directly: it stores the text here and sends a confirm card,
     * so a restart/stop only happens when the person taps the button — and
     * the persisted offset means even that tap cannot be re-delivered into a
     * loop if the command takes the server down.
     */
    const pendingSh = new Map<string, { command: string; target: string }>();

    /** The ACP permission card in THIS bot's chat. */
    const permissionCard = async (params: RequestPermissionParams): Promise<PermissionOutcome> => {
      if (chatId === undefined) return { outcome: { outcome: "cancelled" } };
      const reqId = String(pendingPermissions.size + 1) + ":" + Date.now();
      const opts = params.options ?? [];
      const keyboard: Record<string, unknown> = {
        inline_keyboard: [opts.map((o, i) => ({ text: o.name, callback_data: `perm:${reqId}:${i}` }))],
      };
      const tool = params.toolCall?.title ?? "tool";
      const text = `\u{1F510} <b>${escapeHtml(tool)}</b>\n${escapeHtml(params.toolCall?.kind ?? "")}`.trimEnd();
      let messageId: number | undefined;
      try {
        // The handler is only installed when chatId is set; assert it here for
        // the type checker, which cannot see the guard through the closure.
        if (chatId === undefined) return { outcome: { outcome: "cancelled" } };
        const sent = await telegram.sendMessage(chatId, text, { parseMode: "HTML", replyMarkup: keyboard });
        messageId = sent ?? undefined;
      } catch (error) {
        log("ERROR", "acp: no se pudo pedir permiso", safe(error));
        return { outcome: { outcome: "cancelled" } };
      }
      pendingPermissions.set(reqId, { messageId, options: opts });
      // Resolve when a button tap lands; until then leave the request open.
      return new Promise<PermissionOutcome>((resolve) => {
        permissionResolvers.set(reqId, resolve);
      });
    };
    const permissionResolvers = new Map<string, (outcome: PermissionOutcome) => void>();

    // ── session bookkeeping ──────────────────────────────────────────────────
    // `sessions` is the shared map: ownership, listings and every runtime
    // read the same source of truth.
    /**
     * Sessions with a `question` tool still open. A question is not a normal
     * turn: the agent is blocked waiting for the answer. Knowing it is open is
     * what lets the bridge say so instead of silently queueing a message that
     * will not be read until the question is gone.
     */
    const openQuestions = new Set<string>();
    /**
     * Tool-call ids behind the open questions. The renderer skips its own
     * pending card for them (the form card replaces it), so a nameless
     * progress tick must not upsert a phantom "tool" record either.
     */
    const questionToolIds = new Set<string>();
    /**
     * The /models picker's whole state — providers first, then the chosen
     * provider's models with their display names, mirroring the desktop
     * selector. The state rides on the message carrying its keyboard: a
     * callback only ever addresses the card it lives in, so two threads
     * can hold two pickers without one acting on the other's session
     * ("queue mezcla chats" was this class).
     */
    interface ModelPicker {
      target: string;
      /** The filtered catalogue; `mpk:` indexes are stable against it. */
      items: ApiModel[];
      providers: Array<{ id: string; name: string }>;
      /** Why the picker offers fewer models than the desktop switched on;
       *  drawn under the hint so a short list never looks like a bug. */
      hidden?: ModelsHidden;
      /** The provider whose models are showing; undefined in the provider list. */
      chosen?: string;
      search: string;
      /** Wizard mode: picking sets the task's model instead of POSTing. */
      taskMode?: boolean;
      /** /new mode: a line above the picker — the session was just created in
       *  this thread, so the card announces it and offers the model choice. */
      announce?: string;
      /** The title the header shows; /new knows it before the meta file lands. */
      label?: string;
      /** The project's default model, drawn ✅ on its button. */
      currentModelID?: string;
      /** When set, the picker shows that model's reasoning-effort levels and
       *  the next tap applies model+variant. */
      pendingVariant?: ApiModel;
      /** Current session variant, echoed on the reasoning step. */
      currentVariant?: string;
    }
    /** One card per message, for every index-addressed picker. */
    const modelCards = new MessageCards<ModelPicker>();
    const agentCards = new MessageCards<{ target: string; items: ApiAgent[] }>();
    /** Projects behind a /projects or wizard card, freshest first. */
    const projectCards = new MessageCards<Array<{ directory: string; name: string; updated?: number }>>();
    /** A /unarchive recovery card: the rows it drew, page by page. */
    interface ArchivePicker {
      rows: ArchivedCandidate[];
      page: number;
    }
    const archiveCards = new MessageCards<ArchivePicker>();
    /** A /queue card: its session and its items — a button addresses only
     *  the list it was drawn from, never another thread's inbox. */
    const inboxCards = new MessageCards<{ session: string; items: Array<{ id: string; text: string }> }>();
    /** /rename suggestions, bound to the message that offers them. */
    const suggestCards = new MessageCards<{ session: string; options: string[] }>();
    /** The /new project picker: the pending title plus the rows behind its buttons. */
    const newProjectCards = new MessageCards<{ title: string; items: ProjectChoice[] }>();
    /** Destination folder for /subir uploads, keyed by "chatId:threadId". */
    const uploadDestino = new Map<string, string>();
    /** Folder picker state, keyed by message id. */
    interface UploadPicker {
      cwd: string;
      items: Array<{ name: string; isDir: boolean }>;
    }
    const uploadCards = new MessageCards<UploadPicker>();
    /** uploadKeys maps a short key → absolute folder path (like lsKeys). */
    const uploadKeys = new Map<string, string>();
    let uploadKeySeq = 0;
    /** Message id of the current /subir picker, so we can edit it in place
     *  instead of spawning a new message on every navigation. */
    let uploadCurrentMessageId: number | undefined;
    /**
     * Sessions opened by scheduled tasks: sessionID → task id. A task's
     * `lastStatus` used to be set to "ok" the moment its prompt was POSTed,
     * which hid every failure that happened later (measured 2026-10-29: the
     * default model hit end-of-life, the turn exploded, and the task still
     * reported "ok" for a week). Now the turn's real outcome lands here.
     */
    const taskSessions = new Map<string, string>();
    /** Armed by the edit button: the next message replaces that inbox item. */
    let inboxEdit: { id: string; text: string; session: string } | undefined;
    /**
     * The /queue card: one row per pending message with up/down reorder,
     * steer, cancel and replace — plus the "send in this order" button that
     * replays the arranged sequence into the running turn.
     */
    const renderInboxList = (
      card: { session: string; items: Array<{ id: string; text: string }> },
    ): { text: string; keyboard: Array<Array<{ text: string; callback_data: string }>> } => {
      const label = sessions.get(card.session)?.title ?? card.session.slice(0, 18);
      const lines = card.items.map((item, i) => `${i + 1}. ${escapeHtml(item.text.slice(0, 120))}`);
      const keyboard = card.items.map((_, i) => [
        ...(i > 0 ? [{ text: "\u2191", callback_data: `ib:up:${i}` }] : []),
        ...(i < card.items.length - 1 ? [{ text: "\u2193", callback_data: `ib:down:${i}` }] : []),
        { text: "\u25B6", callback_data: `ib:steer:${i}` },
        { text: "\u2716", callback_data: `ib:cancel:${i}` },
        { text: "\u270F\uFE0F", callback_data: `ib:edit:${i}` },
      ]);
      keyboard.push([{ text: t("btn_send_order"), callback_data: "ib:order:all" }]);
      return {
        text:
          `\u{1F4E5} <b>${escapeHtml(label)}</b> \u2014 ${card.items.length} en el inbox.\n` +
          `\u2191\u2193 reordena, \u25B6 adelanta, \u2716 cancela, \u270F\uFE0F reemplaza.\n${lines.join("\n")}`,
        keyboard,
      };
    };



    /**
     * The forms behind those questions, keyed by form id — the same object the
     * desktop client answers, so either side can settle it and `form.replied`
     * tells the loser what happened.
     */
    const openForms = new Map<string, OpenForm>();
    /** The /newtask wizard, one at a time; steps consume thread text.
     * TaskDraft (from the tasks module) doubles as its persisted mirror. */
    let taskWizard: TaskDraft | undefined;
    /** Skills behind the last /skills listing, for the invocation buttons. */
    let skillItems: Array<{ id: string; name: string }> = [];
    const turnImages = new Map<string, { since: number; paths: Set<string> }>();
    /** Grace timers: deliver captured images without waiting for the turn. */
    const turnImageTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /**
     * Send whatever accumulated for a session and forget it. Shared by the
     * grace timer and `session.idle` — the idle-only send died with the
     * process every time the server was restarted mid-turn, which is how the
     * first generated-PNG test was lost.
     */
    const flushTurnImages = (sessionID: string): void => {
      const entry = turnImages.get(sessionID);
      turnImages.delete(sessionID);
      const timer = turnImageTimers.get(sessionID);
      if (timer) {
        clearTimeout(timer);
        turnImageTimers.delete(sessionID);
      }
      if (!entry || entry.paths.size === 0 || chatId === undefined || !isWatched(sessionID)) return;
      const chat = chatId;
      const found = selectImages([...entry.paths], entry.since);
      const threadId = threadOf(sessionID);
      void (async () => {
        let sent = 0;
        for (const img of found) {
          try {
            if (img.as === "photo") {
              await telegram.sendPhoto(chat, img.path, { messageThreadId: threadId });
              sent++;
            } else if (img.as === "text") {
              // Readable text (markdown, notes): read it so it can be read
              // in the chat itself — opening an attachment on the phone is
              // the worse path for a file the agent just wrote. Files under
              // TEXT_INLINE_LIMIT arrive complete, split on line boundaries
              // into numbered parts; bigger ones already ride as documents.
              const fs = await import("node:fs");
              const name = img.path.split(/[\\/]/).pop() ?? t("fallback_file_name");
              const content = fs.readFileSync(img.path, "utf8");
              const parts: string[] = [];
              let current = "";
              for (const line of content.split("\n")) {
                if (current.length + line.length + 1 > 3400) {
                  parts.push(current);
                  current = line;
                } else {
                  current = current.length === 0 ? line : current + "\n" + line;
                }
              }
              if (current.length > 0) parts.push(current);
              for (const [index, part] of parts.entries()) {
                await send(
                  `\u{1F4C4} <b>${escapeHtml(name)}</b>${parts.length > 1 ? ` (${index + 1}/${parts.length})` : ""}\n<pre>${escapeHtml(part)}</pre>`,
                  sessionID,
                );
              }
              sent++;
            } else {
              await telegram.sendDocument(chat, img.path, { messageThreadId: threadId });
              sent++;
            }
          } catch (error) {
            log("WARN", "send generated image", safe(error));
          }
        }
        if (sent > 0) log("INFO", sent + " archivo(s) generado(s) enviados");
      })();
    };
    /**
     * Accumulate a file path the agent produced. The first capture of a
     * turn also arms the grace timer: deliver without waiting for the turn
     * to end, because "at idle" alone loses everything when the server is
     * restarted mid-turn.
     */
    const noteTurnImage = (sessionID: string, path: string): void => {
      let entry = turnImages.get(sessionID);
      if (!entry) {
        entry = { since: Date.now() - 60_000, paths: new Set() };
        turnImages.set(sessionID, entry);
        if (!turnImageTimers.has(sessionID)) {
          turnImageTimers.set(
            sessionID,
            setTimeout(() => {
              turnImageTimers.delete(sessionID);
              flushTurnImages(sessionID);
            }, 30_000),
          );
        }
      }
      entry.paths.add(path);
    };
    interface Coalesced { parts: string[]; timer: ReturnType<typeof setTimeout> | undefined }
    const coalescing = new Map<string, Coalesced>();
    const COALESCE_MS = config.coalesceMs;
    /** Burst window while busy: merges rapid follow-ups, still reaches /queue fast. */
    const COALESCE_BUSY_MS = config.coalesceBusyMs;
    /** Pending permission.asked requests, keyed by the server's real requestID. */
    const permissionRequests = new Map<string, { sessionID: string }>();
    /** Armed by a /skills tap: the next text becomes that skill's prompt. */
    interface SkillChoice {
      id: string;
      name: string;
    }
    interface SkillPick {
      chosen: Map<number, SkillChoice>;
      armedAt: number;
      threadId?: number;
    }
    /** Open skill pickers, keyed by their Telegram message id (like modelCards). */
    const skillPicks = new Map<number, SkillPick>();
    /** Armed by a confirmed /skills selection: the next text in that thread becomes the prompt for those skills. */
    let skillPick: SkillPick | undefined;
    /** Render a skill picker card: toggle buttons, then confirm/cancel. */
    const skillRenderer = (state: SkillPick): { text: string; keyboard: Array<Array<{ text: string; callback_data: string }>> } => {
      const rows = skillItems.map((s, i) => [
        {
          text: (state.chosen.has(i) ? "✓ " : "▢ ") + s.name.slice(0, 60),
          callback_data: "skl:" + i,
        },
      ]);
      rows.push([
        { text: t("skills_confirm_btn"), callback_data: "skc:ok" },
        { text: t("skills_cancel_btn"), callback_data: "skc:cancel" },
      ]);
      const picked = [...state.chosen.values()].map((c) => c.name);
      const summary = picked.length > 0 ? ` (${picked.join(", ")})` : "";
      return {
        text: t("skills_header", { n: skillItems.length }) + "\n" + t("skills_pick") + summary,
        keyboard: rows,
      };
    };
    /** Armed by a /tasks "✏️ Prompt" tap: the next text in that thread becomes that task's new prompt. */
    let taskPromptEdit: { id: string; name: string; threadId: number | undefined; armedAt: number } | undefined;
    /** Armed by /new without a title: the next text in that thread names the session. */
    let titleAsk: { directory: string; threadId: number | undefined; armedAt: number } | undefined;
    /** Armed by the picker's "new project" tap: the next text names the folder to create. */
    let projectAsk: { title: string; parent: string; threadId: number | undefined; armedAt: number } | undefined;
    const watched = new Set<string>();
    /**
     * Subagent sessions under `"subagents": "off"` — ignored from the first
     * `session.created` (which carries the parentID) until the run ends.
     * Shared across bots: the setting is bridge-wide.
     */
    const mirrorAll = config.mirror === "all";
    // One Telegram thread per session. The resolver is a no-op (returns
    // undefined) until the store has a mapping, and schedules the topic
    // creation on first sight so it is ready by the next event.
    const topicStore = dry || chatId === undefined ? null : new TopicStore(chatId);
    const topicResolver =
      topicStore && chatId !== undefined
        ? new TopicResolver(
            topicStore,
            chatId,
            telegram,
            async (id: string) => {
              const tracked = sessions.get(id);
              // The live title first: the server knows the CURRENT name
              // (the desktop shows it); the tracked map and the disk json
              // are fallbacks for sessions this server does not hold.
              const live = await forms
                .request<ApiSession>("GET", "/session/" + encodeURIComponent(id))
                .then((info) => info?.title?.trim() ?? "")
                .catch(() => "");
              const base = live || tracked?.title || readSessionMeta(id)?.title || "";
              // A subagent's topic is born badged: the forum reads "child of
              // something" at a glance, exactly like the desktop's task view.
              return tracked?.parentID ? `\u{1F916} ${base}` : base;
            },
            () => {
              // Topics are unavailable for this bot: stop trying and keep the
              // chat as a single stream for the rest of the run.
              log("WARN", "topics: modo hilo no disponible — usando chat unico");
            },
          )
        : null;
    if (telegram instanceof Telegram && topicStore) {
      // A topic deleted on the phone (Telegram's own "delete thread") leaves
      // a stale mapping behind: the resolver would keep sending into a
      // grave forever. When the transport hits "message thread not found"
      // it calls this — the mapping goes, the archived flag survives (a
      // deleted window on an archived session must not resurrect it), and
      // the next event builds the fresh topic.
      telegram.onDeadThread = (_chatId, tid) => {
        const sid = topicStore.sessionOf(tid);
        if (sid === undefined) return;
        const wasArchived = topicStore.isArchived(sid);
        topicStore.remove(sid);
        if (wasArchived) topicStore.setArchived(sid, true);
        log("INFO", `hilo ${tid} borrado desde el teléfono — mapeo soltado, se recrea con el próximo evento (${sid.slice(0, 18)})`);
      };
    }
    /**
     * The live title beats every cached copy — this is the rename safety
     * net. `session.renamed` is the primary sync, but it only reaches the
     * pump of the process hosting the session WHILE the plugin watches: a
     * rename landing during a restart, a hung turn, or before the
     * subscription took is missed forever, and the topic wears its birth
     * name (measured: the desktop said "Bot Telegram" while the thread
     * still carried its September name). Throttled from track() — the hot
     * path stays cheap, and any active session heals within minutes.
     */
    const titleSyncAt = new Map<string, number>();
    const syncSessionTitle = async (sessionID: string): Promise<void> => {
      if (topicStore?.isArchived(sessionID) === true) return;
      try {
        const info = await forms.request<ApiSession>("GET", "/session/" + encodeURIComponent(sessionID));
        const fresh = info?.title?.trim();
        const session = sessions.get(sessionID);
        if (!fresh || !session || fresh === session.title) return;
        const old = session.title;
        session.title = fresh;
        const tid = topicStore?.get(sessionID);
        if (tid !== undefined && chatId !== undefined) {
          const name = session.parentID ? `\u{1F916} ${fresh}` : fresh;
          await telegram.editForumTopic(chatId, tid, name.slice(0, 128)).catch(() => undefined);
        }
        log("INFO", `t\u00edtulo sincronizado ("${old.slice(0, 24)}" \u2192 "${fresh.slice(0, 24)}"): ${sessionID.slice(0, 18)}`);
      } catch {
        /* not in this server (or the API is down): the event path and the
           next throttle window carry it */
      }
    };
    const track = (id: string): TrackedSession => {
      // A closed thread whose session woke up: reopen it and pick the
      // mirroring back up where it left off.
      if (topicStore?.isArchived(id) === true) {
        topicStore.setArchived(id, false);
        const tid = topicStore.get(id);
        if (chatId !== undefined && tid !== undefined) {
          void telegram
            .reopenForumTopic(chatId, tid)
            .then(() => log("INFO", "sesi\u00f3n revivida \u2014 hilo reabierto: " + id.slice(0, 18)))
            .catch((error) => {
              if (!/not a supergroup/i.test(String((error as Error)?.message ?? ""))) {
                log("WARN", "reopen", safe(error));
                return;
              }
              // Private chat: the archive DELETED the topic, so there is
              // nothing to reopen. Drop the mapping and let the resolver
              // build the window fresh on the next event — one straggler
              // in the root, then business as usual in the new thread.
              topicStore.remove(id);
              log("INFO", "sesi\u00f3n revivida \u2014 hilo se recrea con el pr\u00f3ximo evento: " + id.slice(0, 18));
            });
        }
      }
      let session = sessions.get(id);
      if (!session) {
        // Sessions that were already running when the server (re)started never
        // emit `session.created`/`session.renamed`, so their title is only on
        // disk. Read it once, at first sight; events still win afterwards.
        const meta = readSessionMeta(id);
        session = {
          id,
          title: meta?.title || t("no_title"),
          directory: meta?.directory ?? "",
          lastSeen: 0,
          idle: false,
        };
        sessions.set(id, session);
      }
      session.lastSeen = Date.now();
      session.idle = false;
      // Rename drift check, throttled: one API probe per session per 5 min.
      if (!dry && (titleSyncAt.get(id) ?? 0) < Date.now() - 5 * 60_000) {
        titleSyncAt.set(id, Date.now());
        void syncSessionTitle(id);
      }
      // El dashboard fijado se mantiene al día con los eventos de la sesión.
      const tid = topicStore?.get(id);
      if (tid !== undefined && dashboardState.has(tid) && chatId !== undefined) {
        void scheduleDashboardRefresh(id);
      }
      return session;
    };
    /**
     * `mirror: "all"` means every session, full stop. Letting an empty
     * `watched` set override it made `/watch <id>` silently kill mirroring for
     * every *other* session, and `/watch off` look broken when it restored
     * `all` instead of nothing.
     *
     * In per-session mode the extras ignore the watch list: whatever the
     * registry routes here is theirs by definition (the owned session and
     * its subagents). The primary keeps the classic semantics as the hub.
     */
    const isWatched = (id: string): boolean =>
      topology === "per-session" && !spec.primary
        ? registry.isMine(spec, id) && topicStore?.isArchived(id) !== true
        : (mirrorAll ? watched.size === 0 || watched.has(id) : watched.has(id)) &&
          topicStore?.isArchived(id) !== true;
    const threadOf = (id: string | undefined): number | undefined => {
      if (!id) return undefined;
      // per-session: the owned session IS this chat — its conversation lives
      // at the root, and the threads belong to the subagents.
      if (topology === "per-session" && registry.ownedSession(spec) === id) return undefined;
      return isWatched(id) ? topicResolver?.get(id) : undefined;
    };
    /**
     * Multi-bot scoping for listings (/sessions, /running, /rebuild): each
     * chat shows only the sessions its own bot mirrors. Single mode has one
     * runtime, so everything is its business.
     */
    const mine = (session: { id: string; directory?: string }): boolean =>
      topology === "single" ? true : registry.isMine(spec, session.id, session.directory);

    /**
     * Archive a thread the way THIS chat can. In a supergroup forum that is
     * Telegram's own `close` (visible, read-only, reopenable). A private
     * chat cannot close topics (verified live: "the chat is not a
     * supergroup") but CAN delete them — so there, archive means what the
     * phone expects: the thread leaves the chat and the session stays
     * silent until /unarchive (or a revival) rebuilds the window.
     */
    const archiveThread = (tid: number): void => {
      if (chatId === undefined) return;
      void telegram.closeForumTopic(chatId, tid).catch((error) => {
        if (!/not a supergroup/i.test(String((error as Error)?.message ?? ""))) {
          log("WARN", "archive", safe(error));
          return;
        }
        telegram
          .deleteForumTopic(chatId, tid)
          .catch((delError) => log("WARN", "archive delete", safe(delError)));
      });
    };

    const renderer = new TurnRenderer(
      telegram, chatId ?? 0, config.render, isWatched,
      (error) => log("ERROR", "render", safe(error)),
      (id: string) => sessions.get(id)?.title ?? "",
      threadOf,
    );

    // ── commands ─────────────────────────────────────────────────────────────
    const send = async (text: string, session?: string): Promise<void> => {
      if (chatId === undefined) return;
      await telegram.sendMessage(chatId, text, {
        parseMode: "HTML",
        ...(session ? { messageThreadId: threadOf(session) } : {}),
      });
    };

    // ── dashboard fijado por hilo ────────────────────────────────────────────
    // Un mensaje anclado en el hilo de una sesión que resume su estado y se
    // mantiene al día con cada evento. Se activa a petición con /dashboard.
    const dashboardState = readDashboardState();
    /** Último texto renderizado por hilo: evita re-pinear cuando no cambió. */
    const dashboardLast = new Map<string, string>();
    const dashboardPending = new Map<string, ReturnType<typeof setTimeout>>();

    const scheduleDashboardRefresh = (sessionID: string): void => {
      const prev = dashboardPending.get(sessionID);
      if (prev) clearTimeout(prev);
      dashboardPending.set(
        sessionID,
        setTimeout(() => {
          dashboardPending.delete(sessionID);
          void refreshDashboard(sessionID);
        }, 1_500),
      );
    };

    /** Contenido del dashboard: huella de la sesión (título, modelo, tokens, coste, estado). */
    const buildDashboardText = async (sessionID: string): Promise<string> => {
      let info: ApiSession | undefined;
      try {
        info = await forms
          .request<ApiSession>("GET", "/session/" + encodeURIComponent(sessionID))
          .catch(() => undefined);
      } catch {
        info = undefined;
      }
      if (!info) return t("dashboard_no_session", { id: escapeHtml(sessionID.slice(0, 18)) });
      const identity = (await sessionIdentityOf(sessionID, info)) ?? { model: info.model, agent: info.agent };
      const tracked = sessions.get(sessionID);
      const lines = [
        t("dashboard_title", { title: escapeHtml(tracked?.title ?? info.title ?? "?") }),
        t("dashboard_model", {
          model: `${escapeHtml(identity.model?.providerID ?? "?")}/${escapeHtml(identity.model?.id ?? "?")}`,
        }),
      ];
      const toks = info.tokens;
      if (toks) {
        lines.push(
          t("dashboard_tokens", {
            input: fmtTokens((toks.input ?? 0) + (toks.reasoning ?? 0) + (toks.cache?.read ?? 0)),
            output: fmtTokens(toks.output ?? 0),
          }),
        );
      }
      if (info.cost !== undefined) lines.push(t("dashboard_cost", { cost: fmtCost(info.cost) }));
      lines.push(tracked?.idle ? t("dashboard_idle") : t("dashboard_active"));
      return lines.join("\n");
    };

    /** (Re)ancla el dashboard del hilo de una sesión, solo si el contenido cambió. */
    const refreshDashboard = async (sessionID: string): Promise<void> => {
      if (chatId === undefined) return;
      const session = sessions.get(sessionID);
      const tid = session ? topicStore?.get(sessionID) : undefined;
      if (tid === undefined) return;
      const entry = dashboardState.get(tid);
      if (entry === undefined) return;
      const text = await buildDashboardText(sessionID);
      const key = `${tid}:${sessionID}`;
      if (dashboardLast.get(key) === text) return;
      dashboardLast.set(key, text);
      let msgId = entry.messageId;
      let edited = false;
      if (msgId) {
        edited = await telegram
          .editMessageText(chatId, msgId, text, { parseMode: "HTML", messageThreadId: tid })
          .catch(() => false);
      }
      if (!edited) {
        const msg = await telegram.sendMessage(chatId, text, {
          parseMode: "HTML",
          messageThreadId: tid,
        });
        if (msg === null) return;
        msgId = msg;
        await telegram.pinChatMessage(chatId, msgId).catch(() => undefined);
      }
      setDashboardEntry(dashboardState, tid, { chatId, messageId: msgId, sessionID });
    };

    // ── typing indicator: the thread's "typing…" while a turn runs ───────────
    /**
     * A session grinding through a long turn shows nothing else in its thread
     * — the answer only lands when the turn ends. The indicator is the only
     * "I heard you and I'm on it" the phone gets in the meantime; without it,
     * every prompt sent mid-turn looked stuck ("queda colgado").
     */
    const TURN_START_EVENTS = new Set([
      "session.execution.started",
      "session.text.started",
      "session.reasoning.started",
      "session.tool.input.started",
      "session.tool.called",
    ]);
    const typingTimers = new Map<string, ReturnType<typeof setInterval>>();
    const startTyping = (sessionID: string): void => {
      if (typingTimers.has(sessionID) || dry || chatId === undefined) return;
      const chat = chatId;
      const threadId = threadOf(sessionID);
      if (threadId === undefined) return;
      // Telegram auto-expires the lamp after ~5s, so renew it on a shorter beat.
      const tick = (): void => {
        void telegram
          .call("sendChatAction", { chat_id: chat, action: "typing", message_thread_id: threadId })
          .catch(() => undefined);
      };
      tick();
      typingTimers.set(sessionID, setInterval(tick, 4000));
    };
    const stopTyping = (sessionID: string): void => {
      const timer = typingTimers.get(sessionID);
      if (timer) {
        clearInterval(timer);
        typingTimers.delete(sessionID);
      }
    };

    // ── the dead-conversation watchdog ─────────────────────────────────────
    /**
     * A prompt still in `pendingPrompts` past `deadPromptMs` never started
     * its turn. `deliver()` stamps the time; the first TURN_START event
     * clears it; `session.idle` restarts the window (a prompt queued behind a
     * busy turn can only drain once that turn ends). Whatever is still here
     * when the window passes never got a turn at all — and a provider that
     * dies before the turn starts (credits used up, rate limit, a model that
     * is no longer there) is exactly that: the server fails the inbox drain,
     * logs it, and emits nothing (measured 2026-10-09). `tickDeadPrompts`
     * then reads the log for the real cause and says it in the thread.
     */
    const pendingPrompts = new Map<string, { sentAt: number; warned: boolean }>();
    /** Step failures and execution failures arrive as a pair — one card. */
    const lastFailCardAt = new Map<string, number>();
    /** A provider under fire schedules retries back-to-back — one per burst. */
    const lastRetryNoticeAt = new Map<string, number>();

    // ── forms: answering the agent's `question` from either side ─────────────
    /**
     * `question` opens a *form* and blocks the turn until somebody answers it;
     * the answer normally belongs to the desktop client, which is why a message
     * arriving during one used to be queued with "answer it on the PC". This
     * puts the same form in its session's Telegram thread as real buttons and
     * settles it over OpenCode's local API — so the PC and Telegram race for it
     * and `form.replied` tells the loser which side won.
     */
    // `forms` is the shared local-API client, destructured above: every bot
    // talks to the same server through it.

    /**
     * A session's project directory, restart-proof.
     *
     * The server only serves sessions it holds in memory: after a restart
     * every id-addressed endpoint 404s (verified live — GET info, prompt,
     * inbox, fork and context all answer SessionNotFound on an idle
     * session, and all go 200 the moment it is opened on the PC). The
     * plugin's own records survive restarts — the tracked map and the
     * session's <id>.json on disk — so directory questions never depend
     * on the server's mood.
     */
    const directoryOf = async (sessionID: string | undefined): Promise<string | undefined> => {
      if (!sessionID) return undefined;
      const info = await forms
        .request<ApiSession>("GET", "/session/" + encodeURIComponent(sessionID))
        .catch(() => undefined);
      return (
        info?.location?.directory ?? sessions.get(sessionID)?.directory ?? readSessionMeta(sessionID)?.directory
      );
    };

    /** True when the server answered "session not found" — after a restart
     *  that is every session not re-opened on the PC. */
    const isSessionNotFound = (error: unknown): boolean =>
      String((error as Error)?.message ?? "").includes("SessionNotFound");

    /** The one honest answer for id-addressed calls on an unloaded session. */
    const SESSION_UNLOADED = t("session_not_found_restart");

    /**
     * A session's model and agent, even when the server's payload forgets
     * them. Measured (the CJ31 ALV report): a session with 106K input
     * tokens answered GET /session with `model: undefined` and
     * `agent: undefined` — the fields are simply not tracked for some
     * sessions. The transcript always knows: the LAST assistant message
     * carries the model that produced it. Read-only and cheap when the
     * payload is healthy — the export is only fetched on the miss.
     */
    const sessionIdentityOf = async (
      sessionID: string,
      info: ApiSession | undefined,
    ): Promise<{ model?: { id?: string; providerID?: string }; agent?: string } | undefined> => {
      if (info?.model?.id) return { model: info.model, agent: info.agent };
      const exported = await forms
        .request<{ messages?: Array<{ type?: string; model?: { id?: string; providerID?: string }; agent?: string }> }>(
          "GET",
          "/api/experimental/session/" + encodeURIComponent(sessionID) + "/export",
        )
        .catch(() => undefined);
      const messages = Array.isArray(exported?.messages) ? exported.messages : [];
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.type === "assistant" && m.model?.id) {
          return { model: m.model, agent: info?.agent ?? m.agent };
        }
      }
      return info ? { model: info.model, agent: info.agent } : undefined;
    };

    /**
     * Rename a session everywhere at once: server title, tracked title,
     * forum topic. Returns an error message, or undefined on success —
     * shared by /rename and the suggestion picker so both paths behave
     * identically.
     */
    const applyRename = async (target: string, clean: string): Promise<string | undefined> => {
      const tracked = sessions.get(target);
      try {
        await forms.request("PATCH", "/session/" + encodeURIComponent(target), { title: clean });
        if (tracked) tracked.title = clean;
        const tid = topicStore?.get(target);
        if (tid !== undefined && chatId !== undefined) {
          const name = tracked?.parentID ? `\u{1F916} ${clean}` : clean;
          await telegram.editForumTopic(chatId, tid, name).catch(() => undefined);
        }
        return undefined;
      } catch (error) {
        log("WARN", "rename", safe(error));
        if (isSessionNotFound(error)) return SESSION_UNLOADED + t("rename_needs_active");
        return t("rename_failed") + escapeHtml(String((error as Error).message).slice(0, 200));
      }
    };

    /** The form waiting on this session, if any. */
    const openFormFor = (sessionID: string): OpenForm | undefined => {
      for (const form of openForms.values()) {
        if (form.sessionID === sessionID && !form.settled) return form;
      }
      return undefined;
    };

    /**
     * /ls — one directory of the session's project as a tappable listing.
     * Directories navigate, files download, 📎 arms a file as the next
     * prompt's attachment. The rel key rides the callback after the
     * prefix, so a ':' inside a filename shifts the parse — the callbacks
     * split on the FIRST ':' only and paths with ':' are rare enough.
     */
    const pendingAttach = new Map<string, { uri: string; name: string }>();
    /**
     * /ls keyboard keys. Telegram's callback_data caps at 64 bytes — a deep
     * path ("lsfile:project/src/components/Navbar.tsx") blows the limit and
     * Telegram rejects the WHOLE message with BUTTON_DATA_INVALID, which is
     * why subfolders never appeared. Keys are cheap: the path lives here,
     * the button only carries a short base-36 index. Old listings beyond
     * the cap answer "re-abre /ls" — a keyboard is cheap to redraw.
     */
    const lsKeys = new Map<string, string>();
    let lsKeySeq = 0;
    const lsKeyOf = (rel: string): string => {
      const key = (++lsKeySeq).toString(36);
      lsKeys.set(key, rel);
      if (lsKeys.size > 500) {
        for (const k of [...lsKeys.keys()].slice(0, 250)) lsKeys.delete(k);
      }
      return key;
    };
    const browseDirectory = async (sessionID: string, directory: string, rel: string): Promise<void> => {
      if (chatId === undefined) return;
      const full = safeResolve(directory, rel);
      if (!full) {
        await send(t("bad_path"), sessionID);
        return;
      }
      const fs = await import("node:fs");
      let entries: Array<{ name: string; dir: boolean; size: number }>;
      try {
        entries = fs
          .readdirSync(full, { withFileTypes: true })
          .filter((e) => !LS_HIDDEN.has(e.name))
          .map((e) => ({ name: e.name, dir: e.isDirectory(), size: e.isFile() ? fs.statSync(join(full, e.name)).size : 0 }))
          .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
      } catch {
        await send(t("ls_dir_read_fail"), sessionID);
        return;
      }
      const shown = entries.slice(0, 30);
      const label = rel ? rel.replace(/\\/g, "/") : (directory.split(/[\\/]/).filter(Boolean).pop() ?? t("ls_project_fallback"));
      const lines = [
        t("ls_dir_header", { label: escapeHtml(label), n: entries.length }) + (entries.length > 30 ? t("ls_first30") : ""),
        t("ls_footer"),
      ];
      const cleanRel = rel.replace(/\\/g, "/");
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      if (cleanRel) rows.push([{ text: t("btn_up"), callback_data: `lsg:${lsKeyOf(cleanRel.split("/").slice(0, -1).join("/"))}` }]);
      for (const entry of shown) {
        const child = cleanRel ? `${cleanRel}/${entry.name}` : entry.name;
        if (entry.dir) {
          rows.push([{ text: `\u{1F4C1} ${entry.name.slice(0, 50)}`, callback_data: `lsg:${lsKeyOf(child)}` }]);
        } else {
          rows.push([
            { text: `\u{1F4C4} ${entry.name.slice(0, 50)} (${fmtSize(entry.size)})`, callback_data: `lsd:${lsKeyOf(child)}` },
            { text: "\u{1F4CE}", callback_data: `lsa:${lsKeyOf(child)}` },
          ]);
        }
      }
      if (rows.length === 0) rows.push([{ text: t("btn_empty_folder"), callback_data: `lsg:${lsKeyOf(cleanRel)}` }]);
      await telegram
        .sendMessage(chatId, lines.join("\n"), {
          parseMode: "HTML",
          messageThreadId: threadOf(sessionID),
          replyMarkup: { inline_keyboard: rows },
        })
        .catch((error) => log("WARN", "ls send", safe(error)));
    };

    /** /subir folder picker: draw the current directory with toggle buttons.
     *  Edits the existing picker message in place when messageId is given,
     *  so navigation never spawns a new message and the user never loses
     *  the seat. */
    const uploadBrowse = async (cwd: string, rel: string, sessionID?: string, messageId?: number): Promise<void> => {
      if (chatId === undefined) return;
      const full = safeResolve(cwd, rel);
      if (!full) {
        await send(t("upload_not_selected"), sessionID);
        return;
      }
      const fs = await import("node:fs");
      let entries: Array<{ name: string; isDir: boolean }>;
      try {
        entries = fs
          .readdirSync(full, { withFileTypes: true })
          .filter((e) => !LS_HIDDEN.has(e.name) && e.isDirectory())
          .map((e) => ({ name: e.name, isDir: true }))
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        await send(t("ls_dir_read_fail"), sessionID);
        return;
      }
      const cleanRel = rel.replace(/\\/g, "/");
      const key = (++uploadKeySeq).toString(36);
      uploadKeys.set(key, full);
      const parentKey = cleanRel ? (++uploadKeySeq).toString(36) : "";
      if (parentKey) uploadKeys.set(parentKey, full.split(/[\\/]/).slice(0, -1).join("/"));
      const picker: UploadPicker = { cwd: full, items: entries };

      const text = t("upload_title") + "\n" + t("upload_pick_folder") + "\n\n" + t("upload_folder_selected", { path: escapeHtml(full) });
      const keyboard = {
        inline_keyboard: [
          ...entries.map((e) => [{ text: t("upload_btn_cd", { name: e.name.slice(0, 50)}), callback_data: `up:cd:${key}:${e.name}` }]),
          cleanRel ? [{ text: t("upload_btn_up"), callback_data: `up:cd:${parentKey}:..` }] : [],
          [{ text: t("upload_btn_select"), callback_data: `up:sel:${key}` }],
          [{ text: t("upload_btn_cancel"), callback_data: "up:cancel" }],
        ].filter((row) => row.length > 0),
      };

      let msg;
      if (messageId !== undefined) {
        try {
          msg = await telegram.editMessageText(chatId, messageId, text, { parseMode: "HTML", replyMarkup: keyboard });
        } catch {
          // Edit failed (message too old, deleted, etc.): fall back to send.
          msg = await telegram.sendMessage(chatId, text, { parseMode: "HTML", messageThreadId: threadOf(sessionID) ?? undefined, replyMarkup: keyboard });
        }
      } else {
        msg = await telegram.sendMessage(chatId, text, { parseMode: "HTML", messageThreadId: threadOf(sessionID) ?? undefined, replyMarkup: keyboard });
      }

      if (typeof msg === "number") {
        uploadCards.set(msg, picker);
        uploadCurrentMessageId = msg;
      }
    };

    /** Replace the form's message with a receipt, and forget it. */
    const closeForm = async (entry: OpenForm, receipt: string): Promise<void> => {
      // A late `form.replied` can race the tap's own close; a second close
      // would double-edit the card — or worse, double-send the fallback.
      if (entry.settled) return;
      entry.settled = true;
      openForms.delete(entry.formID);
      if (chatId === undefined) return;
      const text = `${entry.body}\n${receipt}`;
      if (entry.messageId !== undefined) {
        // message_id alone identifies the message; the thread rides along for
        // nothing, so it stays out of the edit call.
        const edited = await telegram
          .editMessageText(chatId, entry.messageId, text, { parseMode: "HTML" })
          .catch((error) => {
            log("WARN", "form edit", safe(error));
            return false;
          });
        if (edited) return;
        log("WARN", `form edit falló para msg ${entry.messageId} — recibo como mensaje nuevo`);
      } else {
        log("WARN", `form ${entry.formID} sin messageId — recibo como mensaje nuevo`);
      }
      // A receipt the user never sees is a silent lie; a duplicate one is
      // just noise. Prefer noise.
      await telegram
        .sendMessage(chatId, text, { parseMode: "HTML", messageThreadId: entry.threadId })
        .catch((error) => log("WARN", "form receipt", safe(error)));
    };

    /** Hand the answer to OpenCode and turn the message into a receipt.
     * Returns what happened, so a callback tap can tell the user. */
    const settleForm = async (
      entry: OpenForm,
      answer: Record<string, string | string[]>,
      chosen: string,
    ): Promise<"ok" | "already" | "error" | "dry"> => {
      if (entry.settled) return "already";
      // Dry mode is read-only by contract: show what would happen, touch nothing.
      if (dry) {
        await closeForm(entry, t("form_dry_answer", { chosen: escapeHtml(chosen) }));
        return "dry";
      }
      let outcome: "ok" | "already";
      try {
        outcome = await forms.reply(entry.sessionID, entry.formID, answer);
        log("INFO", `form reply ${entry.formID} → ${outcome} ("${chosen.slice(0, 60)}")`);
      } catch (error) {
        // Leave it open: the PC can still answer it, so a failed reply is not
        // the end of the question — it is a reason to say so plainly.
        log("ERROR", "form reply", safe(error));
        await send(t("form_reply_failed", { detail: escapeHtml(String((error as Error).message).slice(0, 240)) }));
        return "error";
      }
      await closeForm(
        entry,
        outcome === "already"
          ? t("form_already_answered_pc")
          : t("form_answered", { chosen: escapeHtml(chosen) }),
      );
      return outcome;
    };

    /** Body + keyboard for a form: progress, answered picks, prefixes per question. */
    const renderFormBody = (entry: OpenForm): { body: string; rows: Array<Array<{ text: string; callback_data: string }>> } => {
      const multi = entry.choices.length > 1;
      const answered = entry.choices.filter((choice) => entry.answers[choice.fieldKey] !== undefined).length;
      const lines = [
        `\u2753 <b>${escapeHtml(entry.title)}</b>${multi ? ` (${answered}/${entry.choices.length})` : ""}`,
      ];
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      entry.choices.forEach((choice, position) => {
        // Several questions in one form: each needs its own heading, otherwise
        // the first question's title would vanish behind the header.
        if (multi) {
          lines.push(""); // blank separator between questions
          lines.push(`<b>${escapeHtml(choice.title || t("form_question_n", { n: position + 1 }))}</b>`);
        } else if (choice.title) {
          lines.push(escapeHtml(choice.title));
        }
        const chosenValue = entry.answers[choice.fieldKey];
        choice.options.forEach((option, index) => {
          const picked =
            chosenValue === option.value ||
            (Array.isArray(chosenValue) && chosenValue.includes(option.value));
          const detail = option.description ? ` \u2014 ${escapeHtml(option.description)}` : "";
          lines.push(`${index + 1}. ${picked ? "\u2713 " : ""}${escapeHtml(option.label)}${detail}`);
        });
        // The running answer rides under its question so the re-render (each
        // tap edits this very message) reads as progress, not noise.
        if (chosenValue !== undefined) {
          const shown = Array.isArray(chosenValue) ? chosenValue.join(", ") : String(chosenValue);
          lines.push(t("form_your_answer", { value: escapeHtml(shown) }));
        }
        // With several questions the buttons carry the question number, so
        // options from different questions cannot read as one flat list.
        const prefix = multi ? `${position + 1}: ` : "";
        rows.push(
          choice.options.map((option, index) => ({
            // The form id goes last so a stray ':' in it cannot shift the parse.
            // Telegram rejects an empty button label outright.
            text: (prefix + (option.label || option.value || `${index + 1}`)).slice(0, 64),
            callback_data: `form:${choice.fieldIndex}:${index}:${entry.formID}`,
          })),
        );
      });
      if (entry.choices.length === 0) {
        lines.push(t("form_answer_on_pc"));
      } else if (entry.choices.length === 1) {
        lines.push(t("form_hint_single"));
        // The free-text door: one button, only for single-field questions —
        // with several fields a bare text would be a guess.
        rows.push([{ text: t("btn_other_answer"), callback_data: `formfree:${entry.formID}` }]);
      } else {
        lines.push(t("form_hint_multi"));
      }
      return { body: lines.join("\n"), rows };
    };

    /** Re-edit the form's message after each answer: progress, not a new card. */
    const rerenderForm = async (entry: OpenForm): Promise<void> => {
      const rendered = renderFormBody(entry);
      entry.body = rendered.body;
      if (chatId === undefined || entry.messageId === undefined) return;
      await telegram
        .editMessageText(chatId, entry.messageId, rendered.body, {
          parseMode: "HTML",
          ...(rendered.rows.length > 0 ? { replyMarkup: { inline_keyboard: rendered.rows } } : {}),
        })
        .catch((error) => log("WARN", "form rerender", safe(error)));
    };

    /** Post a form into its session's thread, one button per option. */
    const showForm = async (form: FormInfo): Promise<void> => {
      if (chatId === undefined) return;
      const choices = choicesOf(form);
      const entry: OpenForm = {
        formID: form.id,
        sessionID: form.sessionID,
        title: form.title || t("form_question"),
        choices,
        settled: false,
        body: "",
        answers: {},
      };
      openForms.set(form.id, entry);

      const rendered = renderFormBody(entry);
      const rows = rendered.rows;
      entry.body = rendered.body;

      try {
        const messageId = await telegram.sendMessage(chatId, entry.body, {
          parseMode: "HTML",
          messageThreadId: threadOf(form.sessionID),
          ...(rows.length > 0 ? { replyMarkup: { inline_keyboard: rows } } : {}),
        });
        entry.messageId = messageId ?? undefined;
        entry.threadId = threadOf(form.sessionID);
      } catch (error) {
        log("ERROR", "form send", safe(error));
      }
      log("INFO", `form ${form.id} en ${form.sessionID.slice(0, 18)} — ${choices.length} campo(s) con opciones, msg=${entry.messageId ?? "?"}`);
      // Background heads-up: the form lives in its session's thread, but the
      // user may be looking at any other one. One short line in General keeps
      // a question in another thread from sitting unseen.
      if (threadOf(form.sessionID) !== undefined && chatId !== undefined) {
        void telegram
          .sendMessage(chatId, t("form_pending_prompt", { title: escapeHtml(entry.title) }), {
            parseMode: "HTML",
          })
          .catch((error) => log("WARN", "form heads-up", safe(error)));
      }
    };

    /**
     * Hand one session's open form a free-text answer. False means "no
     * single-field form open here" and the caller says so in plain words.
     */
    const answerFreeForm = async (sessionID: string | undefined, text: string): Promise<boolean> => {
      const target = sessionID ?? targetSession();
      if (!target || !text.trim()) return false;
      const entry = openFormFor(target);
      // More than one field needs the buttons — a bare text would be a guess.
      if (!entry || entry.choices.length !== 1) return false;
      await settleForm(entry, answerFree(entry.choices[0], text), text.trim().slice(0, 80));
      return true;
    };

    /**
     * Interpret a typed message as the answer to this session's open form.
     * False means "not an answer" and it falls through to a normal prompt.
     */
    const answerFormFromText = async (sessionID: string | undefined, text: string): Promise<boolean> => {
      const target = sessionID ?? targetSession();
      if (!target) return false;
      const entry = openFormFor(target);
      // More than one field needs the buttons — a bare `1` would be a guess.
      if (!entry || entry.choices.length !== 1) return false;
      const choice = entry.choices[0];
      // `/txt <respuesta>` is an explicit free answer, even when the text
      // would otherwise read as a number.
      const forced = parseFreeCommand(text);
      if (forced) {
        await settleForm(entry, answerFree(choice, forced), forced.slice(0, 80));
        return true;
      }
      const picked = pickOption(choice, text);
      if (picked) {
        await settleForm(entry, answerFor(choice, picked), picked.label);
        return true;
      }
      // "Otra respuesta" was armed: the next words, whatever they are.
      if (entry.freeText) return answerFreeForm(target, text);
      return false;
    };

    /**
     * The three moments of a form. `created` opens it here; `replied` and
     * `cancelled` mean somebody — usually the desktop client — settled it
     * first, so the message becomes a receipt instead of staying clickable.
     */
    const handleFormEvent = async (type: string, data: Record<string, unknown>): Promise<void> => {
      const form = data.form as Partial<FormInfo> | undefined;
      if (type === "form.created") {
        if (!form?.id || !form.sessionID) return;
        log("INFO", `evento ${type} ${form.id}`);
        await showForm(form as FormInfo);
        return;
      }
      const formID = str(form?.id ?? data.id);
      const entry = formID ? openForms.get(formID) : undefined;
      // Already settled by a tap in this thread: the edit went out with it.
      if (!entry) return;
      if (type === "form.replied") {
        await closeForm(entry, t("form_replied_pc", { answer: escapeHtml(formatAnswer(data.answer)) }));
      } else if (type === "form.cancelled") {
        await closeForm(entry, t("form_cancelled_pc"));
      }
    };

    /**
     * The session plain messages go to. Foreground is an explicit choice
     * (`/use <id>`) that sticks — without it the bridge would send to whatever
     * happened to be most active, and the chat would have no way to tell which
     * one that was.
     */
    let foreground: string | undefined;
    const targetSession = (): string | undefined => {
      // per-session: an extra bot's chat IS its owned session — prompts at
      // the root go there, never to whatever else happens to be active.
      if (topology === "per-session" && !spec.primary) {
        const owned = registry.ownedSession(spec);
        if (owned) return owned;
      }
      if (foreground && sessions.has(foreground)) return foreground;
      const sorted = [...sessions.values()].filter(mine).sort((a, b) => b.lastSeen - a.lastSeen);
      return sorted[0]?.id;
    };
    const sending = new Set<string>();

    /**
     * The actual prompt push. The turn runs in THE server — the same one that
     * owns the session — so the desktop sees the message and the events flow
     * through the same bus the bridge mirrors. A busy session goes to the
     * server's own inbox (`delivery: "queue"`), which outlives restarts and
     * delivers itself the moment the turn ends — the previous in-memory queue
     * died with the process and leaned on an idle event that did not always
     * fire, which is why messages used to need a manual /flush.
     */
    /** Flush a session's coalescing buffer as a single prompt. */
    const flushCoalesced = (sessionID: string): void => {
      const buf = coalescing.get(sessionID);
      if (!buf) return;
      coalescing.delete(sessionID);
      if (buf.timer) clearTimeout(buf.timer);
      const merged = buf.parts.join("\n\n");
      // sendPrompt (not bare deliver) so the receipt lands in the session's
      // thread — deliver() without a thread sent them to the chat root, which
      // is why a queued prompt looked stuck: the confirmation was sitting in
      // General. It also restores the dry-mode veto and the open-question
      // pointer that direct deliver() skipped.
      if (merged.length > 0) void sendPrompt(merged, sessionID);
    };

    const deliver = async (
      text: string,
      target: string,
      files?: Array<{ uri: string; name: string }>,
      replyThread?: string,
      quiet = false,
      skills?: Array<{ id: string }>,
    ): Promise<void> => {
      if (chatId === undefined) return;
      // Subagent sessions are read-only from Telegram — the parent drives
      // their input, exactly like the desktop. A direct prompt here would
      // only pollute a task the parent owns.
      const parentCheck = sessions.get(target);
      if (parentCheck?.parentID) {
        const parent = sessions.get(parentCheck.parentID);
        await send(
          t("subagent_readonly") + (parent ? ` ${t("subagent_owner")} <b>${escapeHtml(parent.title)}</b>` : "") + " \u2014 " + t("subagent_advice"),
          replyThread,
        );
        return;
      }
      const key = `${target}:${text.slice(0, 40)}`;
      if (sending.has(key)) return;
      sending.add(key);
      const tracked = sessions.get(target);
      const label = tracked?.title ?? t("no_title");
      const queued = tracked !== undefined && !tracked.idle;
      if (!quiet) {
        await send(
          queued
            ? t("queued_notice", { label: escapeHtml(label) })
            : t("sending_prompt", { label: escapeHtml(label), id: target.slice(0, 18), text: escapeHtml(text.slice(0, 200)) }),
          replyThread,
        );
      }
      if (queued) log("INFO", "queue", `al inbox del server: ${target.slice(0, 18)}`);
      try {
        if (!(await forms.connect())) throw new Error(t("err_api_unavailable"));
        const sent = await forms.request<{ id?: string; delivery?: string }>(
          "POST",
          `/session/${encodeURIComponent(target)}/prompt`,
          {
            text,
            ...(files && files.length > 0 ? { files } : {}),
            ...(skills && skills.length > 0 ? { skills } : {}),
            delivery: queued ? "queue" : "steer",
          },
        );
        if (!sent?.id) log("WARN", `prompt a ${target.slice(0, 18)} sin message id`);
        // The watchdog starts here: this prompt now owes the session a turn.
        pendingPrompts.set(target, { sentAt: Date.now(), warned: false });
        // Record every delivered prompt so /recent can replay it.
        addRecent(target, text);
      } catch (error) {
        log("ERROR", "prompt", safe(error));
        const raw = String((error as Error).message);
        // SessionNotFound is the unloaded-session state, verified live: the
        // server only holds sessions in memory and never reloads them from
        // disk — after a restart (or once the PC closes one) every
        // id-addressed call 404s until it is opened again. Record it so
        // /lost can show "which sessions did I lose?" and offer one-tap
        // reopen instead of a dead end.
        if (raw.includes("SessionNotFound")) {
          const tracked = sessions.get(target);
          const directory = tracked?.directory ?? readSessionMeta(target)?.directory;
          addLostSession(target, tracked?.title, directory);
          await sendLostSessionNotice(target, tracked?.title ?? target.slice(0, 18), replyThread);
        } else {
          await send(t("err_send_fail", { detail: escapeHtml(raw.slice(0, 300)) }), replyThread);
        }
      } finally {
        sending.delete(key);
      }
    };

    const sendPrompt = async (
      text: string,
      sessionId?: string,
      files?: Array<{ uri: string; name: string }>,
      skills?: Array<{ id: string }>,
    ): Promise<void> => {
      if (chatId === undefined) return;
      // Dry mode is read-only by contract: it must never reach the agent, even
      // by accident.
      if (dry) {
        await send(`\u{1F4E4} (dry) a <code>${escapeHtml((sessionId ?? targetSession() ?? "?").slice(0, 18))}\u2026</code>: ${escapeHtml(text.slice(0, 200))}`);
        return;
      }
      const target = sessionId ?? targetSession();
      if (!target) {
        await send(t("send_no_target"));
        return;
      }
      const tracked = sessions.get(target);
      // A `question` tool is open: the agent is blocked on a choice, and the
      // inbox will hold this message until the turn unblocks. Point at the
      // form instead of hiding where the answer goes.
      if (openQuestions.has(target)) {
        const pending = openFormFor(target);
        const answerable = pending !== undefined && pending.choices.length > 0;
        await send(
          t("pending_question_header", { label: escapeHtml(tracked?.title ?? target.slice(0, 18)) }) +
            (answerable ? t("pending_question_answerable") : t("pending_question_desktop")) +
            t("pending_question_queued"),
          sessionId,
        );
        await deliver(text, target, files, sessionId, true, skills);
        return;
      }
      await deliver(text, target, files, sessionId, false, skills);
    };

    /**
     * SessionNotFound happened: tell the user plainly and offer one-tap
     * actions — create a new session in the same project, list all sessions,
     * or retry (re-send the prompt manually).
     */
    const sendLostSessionNotice = async (
      sessionID: string,
      label: string,
      threadSession?: string,
    ): Promise<void> => {
      if (chatId === undefined) return;
      const tracked = sessions.get(sessionID);
      const directory = tracked?.directory ?? readSessionMeta(sessionID)?.directory;
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      if (directory) {
        rows.push([{ text: t("btn_new_session_in_project"), callback_data: `lost:new:${encodeURIComponent(directory)}` }]);
      }
      rows.push([
        { text: t("btn_all_sessions"), callback_data: "lost:sessions" },
        { text: t("btn_retry"), callback_data: `lost:retry:${sessionID}` },
      ]);
      await telegram.sendMessage(
        chatId,
        t("lost_notice", { label: escapeHtml(label) }) + "\n" + t("lost_what_now"),
        {
          parseMode: "HTML",
          ...(threadSession ? { messageThreadId: threadOf(threadSession) } : {}),
          replyMarkup: { inline_keyboard: rows },
        },
      );
    };
    /**
     * A Telegram photo (or image document) as a data: URI the prompt can
     * carry — the server inlines it into the turn, the same way the desktop
     * attaches an image. Photos come in several sizes; the last is the best.
     */
    const mediaOf = async (
      message: NonNullable<Update["message"]>,
    ): Promise<{ uri: string; name: string } | undefined> => {
      const best = message.photo?.[message.photo.length - 1]?.file_id;
      const imageDoc =
        message.document && (message.document.mime_type ?? "").startsWith("image/")
          ? message.document.file_id
          : undefined;
      const fileId = best ?? imageDoc;
      if (!fileId) return undefined;
      try {
        const file = await telegram.getFile(fileId);
        if (!file.file_path) return undefined;
        const buffer = await telegram.downloadFile(file.file_path);
        if (buffer.length > 10 * 1024 * 1024) {
          await send(t("photo_too_big", { name: escapeHtml(message.document?.file_name ?? t("photo_fallback_name")), n: (buffer.length / 1024 / 1024).toFixed(1) }));
          return undefined;
        }
        const mime = best ? "image/jpeg" : (message.document?.mime_type ?? "image/jpeg");
        return {
          uri: `data:${mime};base64,${buffer.toString("base64")}`,
          name: message.document?.file_name ?? "foto.jpg",
        };
      } catch (error) {
        log("WARN", "media", safe(error));
        await send(t("media_download_fail", { name: escapeHtml(message.document?.file_name ?? t("media_fallback_photo")) }));
        return undefined;
      }
    };
    /**
     * The question for the wizard's current step, numbered and with the
     * progress so far — the same function serves a fresh step, a re-ask after
     * a bad answer, and the resume after a restart ate the live one.
     */
    const wizardAsk = async (thread?: string): Promise<void> => {
      const w = taskWizard;
      if (!w) return;
      const sofar = w.name ? "\u2705 <b>" + escapeHtml(w.name) + "</b>\n" : "";
      if (w.step === "name") {
        await send(t("wizard_step_name"), thread);
        return;
      }
      if (w.step === "prompt") {
        await send(sofar + t("wizard_step_prompt"), thread);
        return;
      }
      if (w.step === "detail") {
        const hint =
          w.scheduleType === "once" ? t("wizard_hint_once")
          : w.scheduleType === "daily" ? t("wizard_hint_daily")
          : w.scheduleType === "weekly" ? t("wizard_hint_weekly")
          : t("wizard_hint_every");
        await send(sofar + "(6/6) \u23F1 " + hint, thread);
        return;
      }
      if (w.step === "schedule") {
        if (!(await forms.connect())) {
          await send(t("wizard_api_down"), thread);
          return;
        }
        const projects = await forms.request<Array<{ canonical?: string; time?: { updated?: number } }>>("GET", "/project").catch(() => undefined);
        const projectList = (Array.isArray(projects) ? projects : [])
          .filter((p) => typeof p.canonical === "string" && existsSync(p.canonical as string))
          .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
          .slice(0, 12)
          .map((p) => ({
            directory: p.canonical as string,
            name: ((p.canonical as string).split(/[\\/]/).filter(Boolean).pop() ?? p.canonical) as string,
          }));
        if (chatId === undefined || projectList.length === 0) {
          await send(t("wizard_projects_fail"), thread);
          return;
        }
        const keyboard = projectList.map((p, i) => [{ text: p.name.slice(0, 64), callback_data: "task:proj:" + i }]);
        const sent = await telegram.sendMessage(chatId, sofar + t("wizard_ask_project"), {
          parseMode: "HTML",
          messageThreadId: threadOf(thread),
          replyMarkup: { inline_keyboard: keyboard },
        });
        if (sent !== null) projectCards.set(sent, projectList);
        return;
      }
      if (w.step === "model") {
        // The task runs unattended: the model must be one that answers, not
        // whatever the server defaults to (which may have no balance at all).
        if (chatId === undefined) return;
        if (!(await forms.connect())) {
          await send(t("wizard_api_down"), thread);
          return;
        }
        const current = thread
          ? await forms.request<ApiSession>("GET", "/session/" + encodeURIComponent(thread)).catch(() => undefined)
          : undefined;
        const cm = current?.model;
        const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
        if (cm?.id && cm.providerID) {
          // Pre-load so "inherit" is one tap.
          w.model = { id: cm.id, providerID: cm.providerID };
          writeDraft(w);
          buttons.push([{ text: t("btn_inherit_model", { model: cm.id }).slice(0, 64), callback_data: "task:model:inherit" }]);
        }
        // Resolve the actual default for the TASK's directory — not the
        // server-wide fallback — so the label never lies about what runs.
        const taskDirDefault = w.directory
          ? await forms
              .request<ApiSession>("GET", "/model/default?location%5Bdirectory%5D=" + encodeURIComponent(w.directory))
              .then((r) => (r as unknown as { model?: { id?: string; providerID?: string } }).model)
              .catch(() => undefined)
          : undefined;
        if (taskDirDefault?.id && taskDirDefault.providerID) {
          w.model = { id: taskDirDefault.id, providerID: taskDirDefault.providerID };
          writeDraft(w);
          buttons.push([{ text: t("btn_dir_default", { dir: w.directoryName ?? t("fallback_project"), model: taskDirDefault.id }).slice(0, 64), callback_data: "task:model:default" }]);
        } else {
          buttons.push([{ text: t("btn_server_default"), callback_data: "task:model:default" }]);
        }
        buttons.push([{ text: t("btn_pick_selector"), callback_data: "task:model:pick" }]);
        await telegram.sendMessage(chatId, sofar + t("wizard_ask_model"), {
          parseMode: "HTML",
          messageThreadId: threadOf(thread),
          replyMarkup: { inline_keyboard: buttons },
        });
        return;
      }
      if (w.step === "type") {
        if (chatId === undefined) return;
        await telegram.sendMessage(chatId, sofar + t("wizard_ask_schedule"), {
          parseMode: "HTML",
          messageThreadId: threadOf(thread),
          replyMarkup: { inline_keyboard: [
            [{ text: t("btn_once"), callback_data: "task:stype:once" }, { text: t("btn_daily"), callback_data: "task:stype:daily" }],
            [{ text: t("btn_weekly"), callback_data: "task:stype:weekly" }, { text: t("btn_every_n"), callback_data: "task:stype:minutes" }],
          ] },
        });
        return;
      }
      // confirm: model included, next run calculated
      if (!w.schedule || !w.directory) {
        w.step = w.directory ? "detail" : "schedule";
        writeDraft(w);
        await wizardAsk(thread);
        return;
      }
      if (chatId === undefined) return;
      const when = fmtDateTime(nextRunOf(w.schedule));
      await telegram.sendMessage(
        chatId,
        t("wizard_confirm_title") +
          "\u{1F5D3} <b>" + escapeHtml(w.name) + "</b>\n" +
          "\u{1F4CB} " + escapeHtml(w.prompt.slice(0, 300)) + "\n" +
          "\u{1F4C1} " + escapeHtml(w.directoryName ?? w.directory) + "\n" +
          "\u{1F9F1} " + escapeHtml(w.model ? w.model.id : t("wizard_model_fallback")) + "\n" +
          t("wizard_next_at", { schedule: escapeHtml(formatSchedule(w.schedule)), when: escapeHtml(when) }),
        {
          parseMode: "HTML",
          messageThreadId: threadOf(thread),
          replyMarkup: { inline_keyboard: [[{ text: t("btn_save"), callback_data: "task:save" }, { text: t("btn_cancel"), callback_data: "task:cancel" }]] },
        },
      );
    };

    /** One wizard step consuming the text the user just wrote. */
    const wizardStep = async (text: string, thread?: string): Promise<void> => {
      const w = taskWizard;
      if (!w) return;
      if (w.step === "name") {
        w.name = text.slice(0, 80);
        w.step = "prompt";
        writeDraft(w);
        await wizardAsk(thread);
        return;
      }
      if (w.step === "prompt") {
        w.prompt = text.slice(0, 4000);
        w.step = "schedule";
        writeDraft(w);
        await wizardAsk(thread);
        return;
      }
      if (w.step === "detail") {
        const schedule = parseScheduleDetail(w.scheduleType ?? "minutes", text);
        if (!schedule) {
          await wizardAsk(thread);
          return;
        }
        w.schedule = schedule;
        w.step = "confirm";
        writeDraft(w);
        await wizardAsk(thread);
        return;
      }
      await send(t("wizard_waiting"), thread);
    };

    /** Fire a task now: open its session, prompt, and let the mirror stream. */
    const runTaskNow = async (task: Task): Promise<void> => {
      if (!existsSync(task.directory)) throw new Error(t("task_dir_missing", { dir: task.directory }));
      if (!(await forms.connect())) throw new Error(t("err_api_unavailable"));
      const created = await forms.request<{ id?: string }>("POST", "/session", {
        location: { directory: task.directory },
        title: "\u23F0 " + task.name,
        ...(task.model ? { model: { id: task.model.id, providerID: task.model.providerID } } : {}),
      });
      if (!created?.id) throw new Error(t("err_no_session_id"));
      // Remember the pair so the turn's REAL outcome (idle or failure)
      // lands in this task's lastStatus, instead of "ok" on POST alone.
      taskSessions.set(created.id, task.id);
      await forms.request("POST", "/session/" + encodeURIComponent(created.id) + "/prompt", { text: task.prompt });
    };

    /** The leader's 30-second tick: anything due fires once and reschedules. */
    const tickTasks = (): void => {
      const all = readTasks();
      let dirty = false;
      for (const task of all) {
        if (!task.enabled || task.nextRun > Date.now()) continue;
        // A task pointing at a directory that no longer exists (the workspace
        // moved, a repo was deleted) would open ghost sessions in a dead cwd:
        // disable it and say so, plainly.
        if (!existsSync(task.directory)) {
          task.enabled = false;
          task.lastStatus = t("task_dir_missing", { dir: task.directory });
          dirty = true;
          log("WARN", "task deshabilitada por directorio inexistente: " + task.directory);
          continue;
        }
        task.lastRun = Date.now();
        task.nextRun = nextRunOf(task.schedule, Date.now() + 1000);
        if (task.schedule.type === "once") task.enabled = false;
        // "en curso" until the turn reports back: a POST that resolves tells
        // nothing about the turn actually working.
        task.lastStatus = "en curso";
        dirty = true;
        const id = task.id;
        runTaskNow(task)
          .catch((error) => {
            const tasks = readTasks();
            const x = tasks.find((y) => y.id === id);
            if (x) { x.lastStatus = String(error).slice(0, 200); writeTasks(tasks); }
          });
      }
      if (dirty) writeTasks(all);
    };

    /**
     * Idle sessions get their threads closed after archiveAfterDays —
     * Telegram's version of archiving: visible, read-only, and reopened by
     * the revival check in track() the moment the session wakes up.
     */
    const tickArchive = (): void => {
      const days = config.archiveAfterDays;
      if (days <= 0 || !topicStore || chatId === undefined) return;
      const cutoff = Date.now() - days * 86_400_000;
      for (const s of sessions.values()) {
        if (s.lastSeen === 0 || s.lastSeen > cutoff) continue;
        const tid = topicStore.get(s.id);
        if (tid === undefined || topicStore.isArchived(s.id)) continue;
        topicStore.setArchived(s.id, true);
        archiveThread(tid);
        log("INFO", "auto-archivada (" + days + "d sin actividad): " + s.id.slice(0, 18));
      }
    };

    /**
     * The dead-conversation watchdog.
     *
     * A prompt still in `pendingPrompts` past `deadPromptMs` never started
     * its turn. The reason the server gives for that lives in its own log,
     * not in any event: the provider fails while draining the inbox — the
     * measured cases of 2026-10-09, "Your monthly allowance is used up"
     * (apmix) and "Rate limit exceeded" — and nothing is emitted at all.
     * Telling the user so, with the provider's own words, is the difference
     * between "the conversation died, I had to open the desktop" and knowing
     * it is time to top up the credits.
     */
    const tickDeadPrompts = (): void => {
      if (config.deadPromptMs <= 0) return;
      const now = Date.now();
      for (const [id, pending] of pendingPrompts) {
        if (pending.warned || now - pending.sentAt < config.deadPromptMs) continue;
        // A session still mid-turn is not dead — its inbox has not drained
        // yet, and the window restarts on idle anyway.
        const tracked = sessions.get(id);
        if (tracked && !tracked.idle) continue;
        const label = escapeHtml(tracked?.title ?? t("no_title"));
        // The drain failure lands at the server level; look for it in the
        // tail of its log, newer than the prompt itself.
        const hit = lastSessionError(serverLogTail(), id, pending.sentAt - 15_000);
        // One card per dead prompt — the entry goes away so the next tick
        // stays quiet (and the next message, if any, starts clean).
        pendingPrompts.delete(id);
        if (hit) {
          const cls = classifyFailure(hit.message);
          void send(
            t("dead_card_cause", {
              title: label,
              cause: t("fail_" + cls),
              detail: escapeHtml(hit.message.slice(0, 400)),
              hint: t("hint_" + cls),
            }),
            id,
          );
          log("INFO", `prompt sin turno en ${id.slice(0, 18)}: ${cls}`);
        } else {
          void send(t("dead_card_silent", { title: label, mins: String(Math.max(1, Math.round((now - pending.sentAt) / 60_000))) }), id);
          log("WARN", `prompt sin turno en ${id.slice(0, 18)}: sin causa en el log del server`);
        }
      }
    };

    let taskTimer: ReturnType<typeof setInterval> | undefined;
    const startTaskTimer = (): void => {
      if (taskTimer !== undefined) return;
      taskTimer = setInterval(() => {
        // Scheduled tasks fire ONCE per bridge — with N bots running N
        // timers, every due task would fire N times. Archiving and the
        // watchdog stay per-bot: each only knows its own chat's sessions.
        if (spec.primary) tickTasks();
        tickArchive();
        tickDeadPrompts();
      }, 30_000);
    };
    const stopTaskTimer = (): void => {
      if (taskTimer === undefined) return;
      clearInterval(taskTimer);
      taskTimer = undefined;
    };

    /**
     * The arithmetic line: how many models the desktop switched on, and where
     * the rest went. Shown only when there IS a difference — a picker that
     * offers everything it can stays quiet, and a short list that explains
     * itself never looks like a bug (2026-11-14: "no me aparecen todos").
     */
    const hiddenSummary = (state: ModelPicker): string => {
      const h = state.hidden;
      if (!h || h.visible <= h.shown) return "";
      return (
        "\n" +
        t("models_hidden_summary", {
          shown: h.shown,
          visible: h.visible,
          dead: h.deadProvider,
          stale: h.stale,
          dup: h.collapsed,
          extra: h.extra,
        })
      );
    };
    /** One page of the /models picker — shared by the command and its pagination. */
    const MODEL_PAGE_SIZE = 8;
    /** The provider list the picker opens with — the desktop selector's first step. */
    const modelProviderPage = (state: ModelPicker): { text: string; keyboard: Array<Array<{ text: string; callback_data: string }>> } => {
      const tracked = sessions.get(state.target);
      const keyboard = state.providers.map((p, i) => [
        { text: `${p.name} (${p.id})`.slice(0, 64), callback_data: `mpv:${i}` },
      ]);
      return {
        text:
          (state.announce ?? "") +
          t("models_pick_header", { label: escapeHtml(state.label ?? tracked?.title ?? state.target.slice(0, 18)) }) +
          t("models_pick_provider") +
          hiddenSummary(state),
        keyboard,
      };
    };
    /** The chosen provider's models, display names first — like the selector. */
    const modelPickerPage = (
      state: ModelPicker,
      page: number,
    ): { text: string; keyboard: Array<Array<{ text: string; callback_data: string }>> } => {
      const scoped = state.items
        .map((m, idx) => ({ m, idx }))
        .filter(({ m }) => (state.chosen ? m.providerID === state.chosen : true));
      // Reasoning-effort step: a model was just tapped and it supports
      // variants — show its levels instead of the model list.
      if (state.pendingVariant) {
        const model = state.pendingVariant;
        const variants = model.variants ?? [];
        if (variants.length === 0) {
          // The model exposes no reasoning levels on the server — never invent
          // them (a fabricated low/medium/high would be a lie: the desktop
          // shows only what the provider actually supports).
          return {
            text: t("models_reasoning_none", { label: escapeHtml(model.name ?? model.id) }),
            keyboard: [[{ text: t("btn_back"), callback_data: "mpb:0" }]],
          };
        }
        const keyboard = variants.map((v) => [
          {
            text: (v === state.currentVariant ? "\u2705 " : "") + v.slice(0, 64),
            callback_data: `mpr:${v}`,
          },
        ]);
        keyboard.push([{ text: t("btn_back"), callback_data: "mpb:0" }]);
        return {
          text: t("models_reasoning_header", { label: escapeHtml(model.name ?? model.id) }),
          keyboard,
        };
      }
      const pages = Math.max(1, Math.ceil(scoped.length / MODEL_PAGE_SIZE));
      const safe = Math.min(Math.max(0, page), pages - 1);
      const slice = scoped.slice(safe * MODEL_PAGE_SIZE, safe * MODEL_PAGE_SIZE + MODEL_PAGE_SIZE);
      const keyboard = slice.map(({ m, idx }) => [
        {
          // The display name is what the desktop selector shows; the id only
          // matters to the receipt. The project's default wears the check so
          // /new's one-tap option is visible at a glance.
          text: ((m.id === state.currentModelID ? "\u2705 " : "") + (m.name ?? m.id)).slice(0, 64),
          callback_data: `mpk:${idx}`,
        },
      ]);
      const nav: Array<{ text: string; callback_data: string }> = [{ text: t("btn_providers"), callback_data: "mpb:0" }];
      if (safe > 0) nav.push({ text: "\u25C0", callback_data: `mp:${safe - 1}` });
      nav.push({ text: `${safe + 1}/${pages}`, callback_data: "mp:noop" });
      if (safe < pages - 1) nav.push({ text: "\u25B6", callback_data: `mp:${safe + 1}` });
      keyboard.push(nav);
      const tracked = sessions.get(state.target);
      const heading = state.chosen
        ? (state.providers.find((p) => p.id === state.chosen)?.name ?? state.chosen)
        : state.search
          ? t("models_search_label", { search: state.search })
          : t("models_all");
      return {
        text:
          (state.announce ?? "") +
          t("models_pick_header", { label: escapeHtml(state.label ?? tracked?.title ?? state.target.slice(0, 18)) }) +
          t("models_page_header", { heading: escapeHtml(heading), page: safe + 1, pages }) +
          t("models_pick_hint") +
          hiddenSummary(state),
        keyboard,
      };
    };

    /** The /agents picker — few enough to need no pagination. */
    const agentPickerPage = (
      card: { target: string; items: ApiAgent[] },
    ): { text: string; keyboard: Array<Array<{ text: string; callback_data: string }>> } => {
      const keyboard = card.items.map((a, i) => [
        { text: (a.name ?? a.id).slice(0, 64), callback_data: `ag:${i}` },
      ]);
      const tracked = sessions.get(card.target);
      return {
        text: t("agents_pick_header", { label: escapeHtml(tracked?.title ?? card.target.slice(0, 18)) }),
        keyboard,
      };
    };

    /**
     * The visible model catalogue for a directory — the same set the
     * desktop's own "Models" screen shows: the models the user switched on
     * there, with the config file as fallback when that state cannot be read.
     * Shared by /models and /new's model step, so the two pickers can never
     * disagree about what is on offer. The caller connects first.
     *
     * `hidden` is the arithmetic behind the difference between what the
     * desktop switched on and what the picker can honestly offer.
     */
    interface ModelsHidden {
      /** Models actually offered. */
      shown: number;
      /** Switched on in the desktop (or the config set) — the number the user
       *  compares against. Does NOT include `extra`. */
      visible: number;
      /** Enabled, but their provider is not on this server at all. */
      deadProvider: number;
      /** Enabled, provider present, model no longer published. */
      stale: number;
      /** Published by the server and unknown to the desktop's snapshot —
       *  offered anyway: nobody ever switched them off. */
      extra: number;
      /** Published twice within a provider — collapsed to one button. */
      collapsed: number;
    }
    const modelCatalog = async (
      directory: string | undefined,
    ): Promise<
      { items: ApiModel[]; providers: Array<{ id: string; name: string }>; hidden: ModelsHidden } | undefined
    > => {
      // GET /model puede devolver 503 transitorio justo tras un reinicio o
      // recarga del servidor, cuando los plugins todavía no terminan de
      // activarse (medido: "Location plugins did not finish activating").
      // Reintentamos brevemente en lugar de declarar "no hay modelos" al
      // primer fallo; al segundo intento el API suele estar listo.
      let all: ApiModel[] | undefined;
      let providers: Array<{ id?: string; activation?: string; name?: string }> | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 700));
        [all, providers] = await Promise.all([
          forms.request<ApiModel[]>("GET", "/model"),
          forms.request<Array<{ id?: string; activation?: string; name?: string }>>("GET", "/provider"),
        ]);
        if (Array.isArray(all) && all.length > 0) break;
        if (attempt === 2) log("WARN", "models: GET /model devolvió vacío o falló tras 3 intentos");
      }
      if (!Array.isArray(all) || all.length === 0) return undefined;
      const provNames = new Map(
        (Array.isArray(providers) ? providers : [])
          .filter((p) => p.id !== undefined)
          .map((p) => [p.id as string, p.name ?? (p.id as string)]),
      );
      // The curated lookup needs the directory; for an unloaded session the
      // API GET 404s — the plugin's own records know it anyway.
      const curated = configProviders(directory ? [directory] : []);
      const enabledKeys = curated
        .map((p) => [p.id, p.models.filter((m) => !m.disabled)] as const)
        .filter(([, models]) => models.length > 0);
      const curatedNames = new Map<string, string | undefined>(
        curated.flatMap((p): Array<[string, string | undefined]> =>
          p.models.map((m) => [`${p.id}\u0000${m.key}`, m.name]),
        ),
      );
      const byProviderKey = new Map(
        (Array.isArray(all) ? all : []).map((x) => [`${x.providerID}\u0000${x.modelID ?? x.id}`, x]),
      );
      // Build the visible set: desktop toggles when readable, config
      // otherwise. Both worlds speak "providerID\u0000modelID".
      const showKeys = new Set<string>();
      const toggles = await desktopVisibleModels();
      const desktopOn = toggles.filter((t) => t.visible);
      let extra = 0;
      if (toggles.length > 0) {
        const known = new Set(toggles.map((t) => `${t.providerID}\u0000${t.modelID}`));
        for (const t of desktopOn) showKeys.add(`${t.providerID}\u0000${t.modelID}`);
        // Models the server publishes that the desktop state has never heard
        // of: not switched off, absent from its snapshot (2026-11-14: all of
        // sambanova, 26 xkiro/cohere/*, opencode/iceman-free — 30 of the 138
        // published). The desktop cannot have chosen against a model it does
        // not list, so hiding them made the picker stricter than BOTH worlds
        // and left a whole provider out of the list. Only the toggles path:
        // the config fallback below already declares its own set.
        if (Array.isArray(all)) {
          for (const m of all) {
            const key = `${m.providerID}\u0000${m.modelID ?? m.id}`;
            if (known.has(key)) continue;
            showKeys.add(key);
            extra++;
          }
        }
      } else {
        for (const [pid, models] of enabledKeys) {
          for (const m of models) showKeys.add(`${pid}\u0000${m.key}`);
        }
      }
      // Last resort: neither the desktop state nor the config declares
      // anything (a machine without the desktop app, a fresh profile). Every
      // model the server publishes is enabled server-side, so offer those
      // instead of an empty picker.
      if (toggles.length === 0 && enabledKeys.length === 0 && Array.isArray(all)) {
        for (const m of all) showKeys.add(`${m.providerID}\u0000${m.modelID ?? m.id}`);
        log("INFO", "models: sin estado del desktop ni providers en config — muestro los publicados");
      }
      // Only models the server actually publishes right now. A desktop toggle
      // (or a config entry) for a model the catalogue no longer lists is
      // skipped — a variant-less stub would be a door the picker shows but
      // neither the reasoning step nor the POST can act on.
      const items: ApiModel[] = [];
      const seen = new Set<string>();
      // Why the picker offers fewer models than the desktop switched on. Every
      // enabled key lands in exactly one bucket, so the numbers add up:
      // showKeys = matched + deadProvider + stale.
      let matched = 0;
      let deadProvider = 0;
      for (const key of showKeys) {
        // Exact key match, else a provider+id lookup for the toggles whose
        // modelID carries a path the API keeps under `id` instead.
        let model = byProviderKey.get(key);
        if (!model) {
          const [pid, modelID] = key.split("\u0000");
          if (!pid || !modelID) continue;
          for (const [, candidate] of byProviderKey) {
            if (candidate.providerID === pid && (candidate.modelID === modelID || candidate.id === `${pid}/${modelID}`)) {
              model = candidate;
              break;
            }
          }
          if (!model) {
            // Not published. Either the provider is not on this server at all
            // (llmgateway with no credits, openrouter with no key — both are
            // in `disabled_providers` in opencode.jsonc) or the model left the
            // catalogue since the desktop wrote its toggle.
            if (pid && !provNames.has(pid)) deadProvider++;
            continue;
          }
        }
        matched++;
        // Dedupe WITHIN a provider — the same model reachable through two
        // keys. Keying on `model.id` alone collapsed ACROSS providers: the
        // API's `id` carries no provider prefix (`z-ai/glm-5.3-flash`), so
        // nvidia2's copies of nvidia's models were dropped and a provider you
        // enabled offered 1 of its 13 models (measured 2026-11-14).
        const seenKey = `${model.providerID} ${model.modelID ?? model.id}`;
        if (seen.has(seenKey)) continue;
        seen.add(seenKey);
        items.push(model);
      }
      const stale = Math.max(0, showKeys.size - deadProvider - matched);
      // The API returns variants as objects ({id, settings} / {id, body}),
      // but the picker and the POST only need the id string. Normalise every
      // item so ApiModel.variants is always string[] (none, minimal, low,
      // medium, high, xhigh, max, thinking, …).
      for (const m of items) {
        if (Array.isArray(m.variants)) {
          m.variants = m.variants
            .map((v) => (typeof v === "string" ? v : (v as { id?: string }).id))
            .filter((v): v is string => typeof v === "string" && v.length > 0);
        }
      }
      items.sort((a, b) => a.id.localeCompare(b.id));
      const hidden: ModelsHidden = {
        shown: items.length,
        visible: toggles.length > 0 ? desktopOn.length : showKeys.size,
        deadProvider,
        stale,
        collapsed: matched - items.length,
        extra,
      };
      log(
        "INFO",
        `models: ${items.length} publicados (${toggles.length > 0 ? `estado del desktop: ${desktopOn.length} habilitados, ${extra} publicados solo por el server, ${deadProvider} en proveedores ausentes, ${stale} ya no publicados, ${hidden.collapsed} duplicados` : "config"})`,
      );
      const provList = [...new Set(items.map((m) => m.providerID))]
        .map((pid) => ({ id: pid, name: provNames.get(pid) ?? pid }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return { items, providers: provList, hidden };
    };

    /**
     * Sesión activa, directorio y catálogo de modelos de un target — el trío
     * que `/models` y `/reasoning` necesitan para armar el picker, junto con
     * el `current` de la sesión para saber qué modelo está en uso.
     *
     * Responde al chat y devuelve `undefined` cuando el comando debe
     * abortarse (API sin responder, sesión sin cargar o catálogo vacío), así
     * cada caso no vuelve a repetir el conectar → pedir /session → calcular
     * directorio → pedir catálogo. El caller sigue decidiendo qué página del
     * picker abre o qué modelo edita.
     */
    async function sessionCatalog(target: string, say: (text: string) => Promise<void>): Promise<{
      current: ApiSession | undefined;
      directory: string | undefined;
      catalog: { items: ApiModel[]; providers: Array<{ id: string; name: string }>; hidden: ModelsHidden };
    } | undefined> {
      if (!(await forms.connect())) {
        await say(t("api_down"));
        return undefined;
      }
      const current = await forms
        .request<ApiSession>("GET", `/session/${encodeURIComponent(target)}`)
        .catch(() => undefined);
      const directory = current?.location?.directory ?? (await directoryOf(target));
      const catalog = await modelCatalog(directory);
      if (!catalog) {
        await say(t("model_none"));
        return undefined;
      }
      return { current, directory, catalog };
    }

    const commands = [
      { command: "help", description: "Show this help" },
      { command: "sessions", description: "Sessions seen by the server" },
      { command: "ls", description: "Browse project files: /ls [folder]" },
      { command: "find", description: "Search files by name: /find <text>" },
      { command: "git", description: "What the agent changed (git status + diff)" },
      { command: "revert", description: "Undo a session's last turn (confirm first)" },
      { command: "context", description: "Session tokens, cost and compactions" },
      { command: "worktree", description: "List/create git worktrees; open a session in one" },
      { command: "fork", description: "Fork a session to try ideas safely" },
      { command: "export", description: "Download a session's transcript as JSON" },
      { command: "config", description: "Project config: /config model <provider/model>" },
      { command: "reload", description: "Reload config, models, agents, MCP and skills" },
      { command: "dashboard", description: "Session dashboard: /dashboard on|off|refresh" },
      { command: "use", description: "Where prompts go: /use <id>" },
      { command: "watch", description: "Watch a session: /watch <id|all|off>" },
      { command: "send", description: "Send a prompt: /send <id> <text>" },
      { command: "txt", description: "Free-text answer to the open question" },
      { command: "subir", description: "Upload files: pick a project folder first" },
      { command: "menu", description: "Command menu with buttons" },
      { command: "running", description: "Sessions running right now" },
      { command: "usage", description: "Tokens and cost of a session" },
      { command: "mcp", description: "MCP servers status" },
      { command: "models", description: "Change a session's model (active providers only)" },
      { command: "reasoning", description: "Change a session's reasoning level (low/medium/high)" },
      { command: "taskmodel", description: "A scheduled task's model: /taskmodel <id> <provider/model>" },
      { command: "agents", description: "Change a session's agent" },
      { command: "projects", description: "Open a new session in a project" },
      { command: "tasks", description: "Scheduled tasks" },
      { command: "newtask", description: "Create a scheduled task" },
      { command: "new", description: "New session: /new <title?>" },
      { command: "skill", description: "Run a skill prompt: /skill <id> <text>" },
      { command: "archive", description: "Archive a session's thread (closes or removes it)" },
      { command: "unarchive", description: "Wake an archived session — rebuilds its thread" },
      { command: "delthread", description: "Delete a session\u0027s thread" },
      { command: "rebuild", description: "Wipe all threads & rebuild the forum clean" },
      { command: "rename", description: "Rename a session: /rename <title>" },
      { command: "sh", description: "Run a shell command inside the session" },
      { command: "note", description: "Leave a note in the transcript (agent asleep)" },
      { command: "instructions", description: "The session's persistent instructions" },
      { command: "perms", description: "Saved permissions: list, or /perms del <id>" },
      { command: "turns", description: "What the session's turns changed" },
      { command: "log", description: "A sample of the session's server log" },
      { command: "terminal", description: "Read-only look at the session's terminal" },
      { command: "detach", description: "Detach the chat root from its session" },
      { command: "move", description: "Move a session to another project" },
      { command: "commands", description: "List custom commands, or /commands run <text>" },
      { command: "compact", description: "Compact context: /compact <ses_id?>" },
      { command: "locale", description: `Switch the bot's language: /locale <${availableLocales().join("|")}>` },
      { command: "usagestats", description: "Token/cost stats: /usagestats <days?>" },
      { command: "lost", description: "Sessions lost after a restart: /lost" },
      { command: "bots", description: "This bridge's bots and what each mirrors" },
      { command: "release", description: "Give this per-session bot back to the pool" },
      { command: "macro", description: "Named prompts: /macro save <name> <text> | run | list | del" },
      { command: "recent", description: "Replay recent prompts: /recent" },

      { command: "queue", description: "Show queued messages" },
      { command: "flush", description: "Send the queue now; /flush <text> steers" },
      { command: "clearqueue", description: "Drop queued messages" },
      { command: "history", description: "Recent messages: /history <ses_id?>" },
      { command: "kill", description: "Cancel a running turn" },
      { command: "skills", description: "Installed OpenCode skills" },
      { command: "status", description: "Bridge status" },
    ];

    /**
     * `threadSession` is the session whose thread the command was typed into.
     * Commands that target a session fall back to it, so `/send hola` inside a
     * thread needs no id at all.
     */
    /**
     * Create a session in `directory` and open its thread. Returns the id and
     * the thread the announcement belongs in.
     *
     * `/new` is the one command whose whole point is to be answerable from the
     * phone the moment it answers, so the topic is opened here instead of
     * waiting for the first server event to schedule it. When topic mode is
     * unavailable (private chat, or BotFather has it off) `tid` is undefined
     * and the caller falls back to the thread the command was written in.
     */
    const bornSession = async (
      directory: string,
      title: string | undefined,
      originThread: number | undefined,
    ): Promise<{ id: string; tid: number | undefined } | undefined> => {
      if (chatId === undefined) return undefined;
      const created = await forms.request<{ id?: string }>("POST", "/session", {
        location: { directory },
        ...(title ? { title } : {}),
      });
      if (!created?.id) throw new Error(t("err_no_session_id"));
      const id = created.id;
      track(id);
      // Born watched. In `all` mode with an empty set it already is, and
      // adding would NARROW the mirror to this one session (one /watch
      // silences every other — the same trap /watch warns about). Only
      // `watched` mode needs the pin for the new session to be mirrored.
      if (!mirrorAll) watched.add(id);
      // Shares the resolver's in-flight map: a `session.created` event landing
      // before the topic exists joins this creation instead of opening a
      // second one.
      const tid = isWatched(id) ? await topicResolver?.ensure(id) : undefined;
      log("INFO", `sesi\u00f3n nueva ${id.slice(0, 18)} en ${directory}${tid !== undefined ? ` — hilo ${tid}` : " (sin hilo)"}`);
      return { id, tid };
    };

    /**
     * The model step of /new: announce the session INSIDE its fresh thread and
     * offer the model choice right there. The ✅ is the project's default —
     * one tap keeps it; the provider list is a tap away for anything else.
     * The card is a plain ModelPicker, so the existing mpk/mpv/mpb/mp
     * callbacks apply the model without knowing it came from /new.
     */
    const offerModelPicker = async (
      target: string,
      directory: string,
      title: string | undefined,
      projectName: string,
      originThread: number | undefined,
    ): Promise<void> => {
      if (chatId === undefined) return;
      const announce =
        t("new_session_done", { id: target.slice(0, 22), project: escapeHtml(projectName) }) +
        (title ? "\n" + t("new_session_titled", { title: escapeHtml(title) }) : "") +
        "\n" +
        t("new_session_here") +
        "\n\n" +
        t("new_pick_model");
      // El mismo camino de catálogo que /models: conectar al API local, leer
      // el directorio que el servidor registró para la sesión recién creada
      // y pedir el catálogo de modelos. Usar session.location.directory (el
      // path real del servidor) en lugar del directorio del picker evita que
      // una normalización de ruta deje el catálogo fuera de lo que /models
      // muestra para esa misma sesión.
      if (!(await forms.connect())) {
        await telegram
          .sendMessage(chatId, announce + "\n" + t("api_down"), {
            parseMode: "HTML",
            messageThreadId: originThread,
          })
          .catch(() => undefined);
        return;
      }
      const current = await forms
        .request<ApiSession>("GET", `/session/${encodeURIComponent(target)}`)
        .catch(() => undefined);
      const dir = current?.location?.directory ?? directory;
      const catalog = await modelCatalog(dir);
      if (!catalog || catalog.items.length === 0) {
        // No models to offer: the announcement still has to reach the thread
        // so the user knows where to write. /models picks the model up later.
        await telegram
          .sendMessage(chatId, announce + "\n" + t("model_none"), {
            parseMode: "HTML",
            messageThreadId: originThread,
          })
          .catch(() => undefined);
        return;
      }
      // The project's default model: open on its provider and mark its button
      // ✅, so the one-tap option is what the eye lands on first. A default
      // whose provider shows nothing here opens the provider list instead —
      // an empty page is a dead end.
      const def = await forms
        .request<{ id?: string; providerID?: string }>(
          "GET",
          "/model/default?location%5Bdirectory%5D=" + encodeURIComponent(directory),
        )
        .catch((error) => {
          log("WARN", "new default model", safe(error));
          return undefined;
        });
      const chosen = defaultProviderOf(catalog.items, def);
      const state: ModelPicker = {
        target,
        items: catalog.items,
        providers: catalog.providers,
        chosen,
        search: "",
        announce,
        label: title,
        currentModelID: def?.id,
        hidden: catalog.hidden,
      };
      const { text, keyboard } = chosen ? modelPickerPage(state, 0) : modelProviderPage(state);
      const sent = await telegram.sendMessage(chatId, text, {
        parseMode: "HTML",
        messageThreadId: originThread,
        replyMarkup: { inline_keyboard: keyboard },
      });
      if (sent !== null) modelCards.set(sent, state);
    };

    /**
     * The project picker `/new` shows after it has a title: the current
     * project first (the default), the rest freshest first, and a "new
     * project" button. A tap — one round trip — opens the session.
     */
    const offerProjects = async (
      title: string,
      currentDir: string,
      originThread: number | undefined,
    ): Promise<void> => {
      if (chatId === undefined) return;
      if (!(await forms.connect())) {
        await telegram.sendMessage(chatId, t("api_down"), { messageThreadId: originThread }).catch(() => undefined);
        return;
      }
      const projects = await forms
        .request<Array<{ canonical?: string; time?: { updated?: number; created?: number } }>>("GET", "/project")
        .catch((error) => {
          log("WARN", "new project list", safe(error));
          return undefined;
        });
      const known: Array<{ directory: string; name: string; updated?: number }> = (Array.isArray(projects) ? projects : [])
        .filter((p) => typeof p.canonical === "string" && existsSync(p.canonical as string))
        .map((p) => ({
          directory: p.canonical as string,
          name: ((p.canonical as string).split(/[\\/]/).filter(Boolean).pop() ?? p.canonical) as string,
          updated: p.time?.updated ?? p.time?.created,
        }));
      const items = projectChoices(currentDir, known);
      const keyboard: Array<Array<{ text: string; callback_data: string }>> = items.map((item, i) => [
        {
          text: (item.current ? "\u2705 " : "") + item.name.slice(0, 58),
          callback_data: `np:${i}`,
        },
      ]);
      keyboard.push([{ text: t("new_btn_new_project"), callback_data: "npn:" }]);
      const sent = await telegram.sendMessage(chatId, t("new_pick_project", { title: escapeHtml(title) }), {
        parseMode: "HTML",
        messageThreadId: originThread,
        replyMarkup: { inline_keyboard: keyboard },
      });
      if (sent !== null) newProjectCards.set(sent, { title, items });
    };

    /**
     * Wake one archived session: reopen its thread when THIS chat can, and
     * rebuild it fresh when the topic is gone (a forum archive reopens; a
     * private chat's archive deleted it, and a hand-deleted thread is gone
     * too). Returns the acknowledgement to post where the caller heard the
     * request — the greeting inside a rebuilt thread posts itself, so its
     * caller adds only the short confirmation.
     */
    const unarchiveSession = async (
      target: string,
    ): Promise<
      "unarchive_done" | "unarchive_revived" | "unarchive_revived_no_thread" | "unarchive_new_thread_ack" | "no_thread"
    > => {
      if (chatId === undefined || !topicStore) return "no_thread";
      const tid = topicStore.get(target);
      if (tid === undefined) {
        // Archived but already unmapped (its thread was deleted by hand): the
        // flag is the only thing still silencing it. Drop it, and the next
        // event rebuilds the window — same promise as the recreate path.
        if (topicStore.isArchived(target)) {
          topicStore.setArchived(target, false);
          return "unarchive_revived_no_thread";
        }
        return "no_thread";
      }
      try {
        await telegram.reopenForumTopic(chatId, tid);
        topicStore.setArchived(target, false);
        return "unarchive_done";
      } catch (error) {
        log("WARN", "unarchive", safe(error));
        topicStore.setArchived(target, false);
        const tracked = sessions.get(target);
        // The live title first — a woken thread must wear the name the
        // desktop shows, not the cached one.
        const live = await forms
          .request<ApiSession>("GET", "/session/" + encodeURIComponent(target))
          .then((info) => info?.title?.trim() ?? "")
          .catch(() => "");
        if (live && tracked && tracked.title !== live) tracked.title = live;
        const raw = (live || tracked?.title || target.slice(0, 18)).replace(/^📦 /, "");
        // If the old topic still lives (a forum archive, or the badge-only
        // one), dropping the badge is the whole wake-up — a rename that
        // lands proves the thread exists.
        const renamed = await telegram.editForumTopic(chatId, tid, raw.slice(0, 128)).then(() => true).catch(() => false);
        if (renamed) return "unarchive_revived";
        // The topic is gone (deleted on the phone, or our private-chat
        // archive removed it): rebuild the window fresh, rebind the mapping,
        // and greet inside — the mirror continues there.
        const fresh = await telegram.createForumTopic(chatId, raw.slice(0, 128)).catch(() => undefined);
        if (fresh !== undefined) {
          topicStore.set(target, fresh);
          await telegram
            .sendMessage(chatId, t("unarchive_new_thread"), {
              parseMode: "HTML",
              messageThreadId: fresh,
            })
            .catch(() => undefined);
          return "unarchive_new_thread_ack";
        }
        return "unarchive_revived_no_thread";
      }
    };

    /** One page of /unarchive's recovery picker. */
    const ARCHIVE_PAGE_SIZE = 8;
    const archivePage = (
      rows: ArchivedCandidate[],
      page: number,
      /** The search phrase the list was narrowed by, "" when unfiltered. */
      match = "",
    ): { text: string; keyboard: Array<Array<{ text: string; callback_data: string }>> } => {
      const pages = Math.max(1, Math.ceil(rows.length / ARCHIVE_PAGE_SIZE));
      const safe = Math.min(Math.max(0, page), pages - 1);
      const slice = rows.slice(safe * ARCHIVE_PAGE_SIZE, safe * ARCHIVE_PAGE_SIZE + ARCHIVE_PAGE_SIZE);
      const keyboard = slice.map((row, i) => {
        const idx = safe * ARCHIVE_PAGE_SIZE + i;
        // Title first, then the project folder, then when it was active —
        // the freshest conversation is the one you want one tap from the top.
        // A session neither the server nor the disk remembers anymore keeps
        // its id stub: it is the only identity left to pick it by.
        const head = row.title || `${t("no_title")} ${row.id.slice(0, 18)}`;
        const parts = [safeSlice(head, 34)];
        if (row.project) parts.push(safeSlice(row.project, 18));
        if (row.lastSeen > 0) parts.push(fmtAgo(row.lastSeen));
        return [{ text: safeSlice(parts.join(" · "), 64), callback_data: `uap:${idx}` }];
      });
      const nav: Array<{ text: string; callback_data: string }> = [];
      if (safe > 0) nav.push({ text: "\u25C0", callback_data: `uan:${safe - 1}` });
      nav.push({ text: `${safe + 1}/${pages}`, callback_data: "uan:noop" });
      if (safe < pages - 1) nav.push({ text: "\u25B6", callback_data: `uan:${safe + 1}` });
      if (nav.length > 1) keyboard.push(nav);
      return {
        text: t("unarchive_pick_header", { match }) + t("unarchive_pick_hint"),
        keyboard,
      };
    };

    /**
     * The recovery path for /unarchive: a picker of the chat's archived
     * sessions, freshest first, so the one you are after sits near the top.
     * A query narrows by title, project folder or id prefix — searching by
     * project is typing its name. Posts where the command ran.
     */
    const offerArchived = async (query: string, originSession: string | undefined): Promise<void> => {
      if (chatId === undefined || !topicStore) return;
      const q = query.trim();
      // The server is the source of truth for titles and projects of sessions
      // archived long ago: their transcripts are gone from disk (measured: 2
      // of 57 mapped ids still have a metadata file, the server lists 28 of
      // them). The on-disk metadata is the last resort when the API is down.
      const serverList = (await forms.connect())
        ? (await forms
            .request<ApiSession[]>("GET", "/session")
            .catch((error) => {
              log("WARN", "unarchive list", safe(error));
              return undefined;
            })) ?? []
        : [];
      const byId = new Map<string, ApiSession>(
        (Array.isArray(serverList) ? serverList : []).map((s) => [s.id, s]),
      );
      const directoryOfId = (id: string): string | undefined =>
        byId.get(id)?.location?.directory ?? readSessionMeta(id)?.directory;
      const known = (id: string): { title?: string; directory?: string; updated?: number } | undefined => {
        const s = byId.get(id);
        if (s) return { title: s.title, directory: s.location?.directory, updated: s.time?.updated };
        const meta = readSessionMeta(id);
        return meta === undefined ? undefined : { title: meta.title, directory: meta.directory };
      };
      const rows = archivedCandidates(
        [...sessions.values()].filter(mine),
        topicStore.archivedIds().filter((id) => mine({ id, directory: directoryOfId(id) })),
        known,
        q,
      );
      if (rows.length === 0) {
        await send(q ? t("unarchive_no_match", { query: escapeHtml(q) }) : t("unarchive_none"), originSession);
        return;
      }
      const tid = originSession !== undefined ? threadOf(originSession) : undefined;
      const match = q ? t("unarchive_pick_match", { query: escapeHtml(q) }) : "";
      const { text, keyboard } = archivePage(rows, 0, match);
      const sent = await telegram.sendMessage(chatId, text, {
        parseMode: "HTML",
        ...(tid !== undefined ? { messageThreadId: tid } : {}),
        replyMarkup: { inline_keyboard: keyboard },
      });
      if (sent !== null) archiveCards.set(sent, { rows, page: 0 });
    };

    /**
     * `/reload` — make OpenCode re-read configuration, providers, models,
     * agents, MCP, skills and plugins. `POST /location/reload` is the server's
     * own "Shut down and rebuild every loaded location" (documented in the
     * binary's OpenAPI route table; 204 measured live): pending permissions
     * and forms are cancelled, running sessions continue at the next step.
     *
     * The rebuild includes THIS plugin, so the receipt is written to a marker
     * before the POST. If the transport dies with the rebuild, the next
     * instance to boot finds the marker and finishes the announcement; if the
     * old instance survives, it answers and clears the marker. A failed POST
     * with the instance still alive reports the error and clears it, so no
     * stale "reloaded" message can appear later.
     */
    let reloading = false;
    const performReload = async (origin?: string): Promise<void> => {
      if (chatId === undefined) return;
      if (reloading) {
        await send(t("reload_started"), origin);
        return;
      }
      if (!(await forms.connect())) {
        await send(t("reload_api_down"), origin);
        return;
      }
      reloading = true;
      const at = Date.now();
      const threadId = threadOf(origin);
      try {
        await send(t("reload_started"), origin);
        writeReloadNotice({ chatId, threadId, at, stage: "pending" });
        await forms.raw("POST", "/location/reload", {}, 120_000);
        const secs = (Date.now() - at) / 1000;
        writeReloadNotice({ chatId, threadId, at, stage: "done", secs });
        await send(t("reload_ok", { secs: secs.toFixed(1) }), origin);
        clearReloadNotice();
      } catch (error) {
        log("WARN", "reload", safe(error));
        try {
          await send(
            t("reload_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
            origin,
          );
          // Alive enough to report: no boot notice is coming, drop the marker
          // so a later restart cannot claim a reload that actually failed.
          clearReloadNotice();
        } catch {
          // The transport died with the rebuild: leave the marker for the
          // next instance, which is the only one that can still reach Telegram.
        }
      } finally {
        reloading = false;
      }
    };

    const handleCommand = async (name: string, argument: string, threadSession?: string): Promise<void> => {
      // A reply belongs where the command was typed: the session's thread when
      // written there, the chat root when not. The switch talks through
      // `reply`, never bare `send`.
      const reply = (text: string): Promise<void> => send(text, threadSession);

      /** Una llamada al API local o nada: responde `api_down` y sale del
       *  comando si no hay server. `handleCommand` es el unico caller, por
       *  eso cierra sobre `reply` y `forms` de este alcance. */
      const requireApi = async (): Promise<boolean> => {
        if (!(await forms.connect())) {
          await reply(t("api_down"));
          return false;
        }
        return true;
      };

      switch (name) {
        case "start":
        case "help": {
          // /help ? the brief list PLUS a menu: tap a command and get its
          // detailed section (what it does, syntax, examples, notes) from
          // docs/COMMANDS.md, the single source of truth.
          const sections = commandSections();
          if (sections.length === 0) {
            await reply(t("help_missing"));
            return;
          }
          const brief = sections.map((s) => `• <code>/${s.name}</code> — ${escapeHtml(s.brief.slice(0, 60))}`).join("\n");
          // One button per command, grouped under its category header.
          const keyboard: Array<Array<{ text: string; callback_data: string }>> = [];
          let lastCategory = "";
          for (const s of sections) {
            if (s.category !== lastCategory) {
              keyboard.push([{ text: s.category, callback_data: "help:_" }]);
              lastCategory = s.category;
            }
            keyboard.push([{ text: "/" + s.name, callback_data: "help:" + s.name }]);
          }
          if (chatId === undefined) return;
          await telegram.sendMessage(chatId, t("help_menu_header", { brief }), {
            parseMode: "HTML",
            messageThreadId: threadOf(threadSession),
            replyMarkup: { inline_keyboard: keyboard },
          });
          return;
        }

        case "txt": {
          if (!argument) {
            await reply(t("txt_usage"));
            return;
          }
          if (!(await answerFreeForm(threadSession, argument))) {
            await reply(t("txt_no_open"));
          }
          return;
        }

        case "subir": {
          // /subir — pick a project folder as the upload destination, then the
          // next document you send lands there and the agent is told about it.
          if (chatId === undefined) return;
          const target = threadSession || targetSession();
          const root = target ? (await directoryOf(target)) ?? process.cwd() : process.cwd();
          await uploadBrowse(root, "", target);
          return;
        }

        case "menu": {
          if (chatId === undefined) return;
          const target = threadSession || targetSession();
          const tracked = target ? sessions.get(target) : undefined;
          await telegram.sendMessage(
            chatId,
            tracked ? t("menu_header_thread", { title: escapeHtml(tracked.title.slice(0, 48)) }) : t("menu_header_plain"),
            {
              parseMode: "HTML",
              ...(threadSession ? { messageThreadId: threadOf(threadSession) } : {}),
              replyMarkup: {
                inline_keyboard: [
                  [
                    { text: "\u{1F9ED} Running", callback_data: "cmd:running" },
                    { text: t("btn_sessions"), callback_data: "cmd:sessions" },
                  ],
                  [
                    { text: t("btn_usage"), callback_data: "cmd:usage" },
                    { text: "\u{1F9EA} MCP", callback_data: "cmd:mcp" },
                  ],
                  [
                    { text: t("btn_agent"), callback_data: "cmd:agents" },
                    { text: t("btn_models"), callback_data: "cmd:models" },
                  ],
                  [
                    { text: "\u{1F6E0} Skills", callback_data: "cmd:skills" },
                    { text: t("btn_status"), callback_data: "cmd:status" },
                  ],
                  [{ text: t("btn_close"), callback_data: "menu:close" }],
                ],
              },
            },
          );
          return;
        }

        case "running": {
          // The REST signal DOES exist — found in the docs after probing
          // everything else first: GET /session/active is a map of sessionID
          // -> {type:"running"} carrying exactly the in-flight turns
          // (measured live: this session mid-turn is in the map, while a
          // loaded-but-idle parent is NOT — only its two working subagents
          // are). It survives restarts, which the event-driven map does
          // not: right after a reload the tracked map is empty while turns
          // keep running server-side. Merge both — the API map is the
          // source of truth, the tracked map contributes when the API
          // cannot answer and knows which sessions are subagents.
          const now = Date.now();
          const activeIds = new Set<string>();
          const identity = new Map<string, { title?: string; model?: string; agent?: string }>();
          if (await forms.connect()) {
            const active = await forms
              .request<Record<string, { type?: string }>>("GET", "/session/active")
              .catch(() => undefined);
            for (const id of Object.keys(active ?? {})) activeIds.add(id);
            const list = await forms.request<Array<ApiSession>>("GET", "/session").catch(() => undefined);
            for (const s of Array.isArray(list) ? list : []) {
              if (!s?.id) continue;
              const short = s.model?.id ? s.model.id.split("/").pop() : undefined;
              const model = short ? `${short}${s.model?.variant ? ` (${s.model.variant})` : ""}` : undefined;
              identity.set(s.id, { title: s.title, model, agent: s.agent });
            }
          }
          const merged = new Map<string, TrackedSession>();
          for (const s of sessions.values()) {
            if (!s.idle && now - s.lastSeen < 5 * 60_000 && mine(s)) merged.set(s.id, s);
          }
          for (const id of activeIds) {
            if (!merged.has(id) && (topology === "single" || registry.isMine(spec, id))) {
              const info = identity.get(id);
              merged.set(id, {
                id,
                title: info?.title ?? "",
                directory: "",
                lastSeen: now,
                idle: false,
              });
            }
          }
          // Subagents mirror in their own threads; the parent line sums them.
          const subs = [...merged.values()].filter((s) => s.parentID).length;
          const active = [...merged.values()]
            .filter((s) => !s.parentID)
            .sort((a, b) => b.lastSeen - a.lastSeen)
            .slice(0, 12);
          if (active.length === 0) {
            await reply(t("running_none"));
            return;
          }
          const lines = active.map((s) => {
            const meta = identity.get(s.id);
            const title = (s.title || meta?.title || "").trim() || t("running_unknown");
            const model = meta?.model ? ` · ${escapeHtml(meta.model)}` : "";
            const agent = meta?.agent && meta.agent !== "build" ? ` · ${escapeHtml(meta.agent)}` : "";
            const here = s.id === threadSession ? ` — <i>${t("running_here")}</i>` : "";
            return `• <b>${escapeHtml(title.slice(0, 64))}</b>${here}${model}${agent} — ${fmtAgo(s.lastSeen)} · <code>${s.id.slice(0, 18)}…</code>`;
          });
          const suffix = subs > 0 ? `\n${t("running_subagents", { n: subs })}` : "";
          await reply(`${t("running_header", { n: active.length })}\n${lines.join("\n")}${suffix}`);
          return;
        }

        case "usage": {
          const target = argument || threadSession || targetSession();
          if (!target) {
            await reply(t("usage_needs_session"));
            return;
          }
          if (!(await forms.connect())) {
            await reply(t("err_api_numbers"));
            return;
          }
          let info: ApiSession | undefined;
          try {
            info = await forms.request<ApiSession>("GET", `/session/${encodeURIComponent(target)}`);
          } catch (error) {
            await reply(
              isSessionNotFound(error)
                ? SESSION_UNLOADED
                : t("err_read_session") + escapeHtml(String((error as Error).message).slice(0, 150)),
            );
            return;
          }
          if (!info) {
            await reply(t("usage_not_found"));
            return;
          }
          const providers = await forms
            .request<Array<{ id?: string; name?: string }>>("GET", "/provider")
            .catch(() => undefined);
          const provName = new Map(
            (Array.isArray(providers) ? providers : [])
              .filter((p) => p.id !== undefined)
              .map((p) => [p.id as string, p.name ?? (p.id as string)]),
          );
          const tokens = info.tokens ?? {};
          const identity = (await sessionIdentityOf(target, info)) ?? { model: info.model, agent: info.agent };
          const modelLine = identity.model?.id
            ? `🧪 <b>${escapeHtml(identity.model.providerID ? (provName.get(identity.model.providerID) ?? identity.model.providerID) + " · " : "")}</b><code>${escapeHtml(identity.model.id)}</code>`
            : t("status_no_turns");
          const lines = [
            `📊 <b>${escapeHtml(info.title ?? sessions.get(target)?.title ?? target.slice(0, 18))}</b>`,
            modelLine + t("status_agent", { agent: escapeHtml(identity.agent ?? "?") }),
            `🪙 ${fmtCost(info.cost ?? 0)} · 📥 ${fmtTokens(tokens.input ?? 0)} · 📤 ${fmtTokens(tokens.output ?? 0)} · 🧠 ${fmtTokens(tokens.reasoning ?? 0)} · ⚡ ${fmtTokens(tokens.cache?.read ?? 0)}`,
          ];
          if (info.time?.updated) lines.push(t("status_last_activity", { ago: fmtAgo(info.time.updated) }));
          if (Array.isArray(providers) && providers.length > 0) {
            const names = providers
              .slice(0, 8)
              .map((p) => escapeHtml(p.name ?? p.id ?? "?"))
              .join(", ");
            lines.push(`\u{1F50C} ${names}${providers.length > 8 ? " \u2026" : ""}`);
          }
          await reply(lines.join("\n"));
          return;
        }

        case "mcp": {
          if (!(await requireApi())) return;
          // /mcp connect|disconnect <server> — the ops pair of the list
          // (verified: POST /experimental/mcp/{server}/connect|disconnect
          // with no body -> 204).
          const parts = argument.trim().split(/\s+/);
          const action = (parts[0] ?? "").toLowerCase();
          if (action === "connect" || action === "disconnect") {
            const name = parts.slice(1).join(" ");
            if (!name) {
              await reply(t("err_no_mcp_server", { action }));
              return;
            }
            try {
              await forms.request("POST", `/api/experimental/mcp/${encodeURIComponent(name)}/${action}`, {});
              await reply(
                t(action === "connect" ? "mcp_connected" : "mcp_disconnected", { name: escapeHtml(name) }),
              );
            } catch (error) {
              log("WARN", "mcp " + action, safe(error));
              await reply(
                t("mcp_action_fail", { action, detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
              );
            }
            return;
          }
          const servers = await forms.request<ApiMcpServer[]>("GET", "/mcp");
          if (!Array.isArray(servers) || servers.length === 0) {
            await reply(t("mcp_none"));
            return;
          }
          const connected = servers.filter((s) => s.status?.status === "connected").length;
          const lines = servers.slice(0, 40).map(
            (s) =>
              `${s.status?.status === "connected" ? "\u{1F7E2}" : "\u{1F534}"} <b>${escapeHtml(s.name)}</b>` +
              `${s.status?.status === "connected" ? "" : ` \u2014 ${escapeHtml(s.status?.status ?? "?")}`}`,
          );
          await reply(`\u{1F9EA} MCP \u2014 ${connected}/${servers.length} conectados\n${lines.join("\n")}`);
          return;
        }

        case "models":
        case "model": {
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("model_needs_session"));
            return;
          }
          const loaded = await sessionCatalog(target, reply);
          if (!loaded) return;
          const { current, directory: currentDirectory, catalog } = loaded;
          if (catalog.items.length === 0) {
            await reply(t("models_nothing_enabled"));
            return;
          }
          const { items, providers: provList } = catalog;
          // Where the picker opens: the session's own provider by default,
          // a matching provider name when the argument is one, a model search
          // when it is not. The provider list is always one tap away.
          const home = current?.model?.providerID ?? "";
          const arg = argument.trim().toLowerCase();
          const matchedProvider = arg
            ? provList.find((p) => p.id.toLowerCase() === arg || p.name.toLowerCase().includes(arg))
            : undefined;
          const chosen = matchedProvider?.id ?? (arg ? undefined : home || undefined);
          const search = !matchedProvider && arg ? arg : "";
          const state: ModelPicker = {
            target,
            items,
            providers: provList,
            chosen,
            search,
            currentModelID: current?.model?.id,
            hidden: catalog.hidden,
          };
          if (chatId === undefined) return;
          const chosenPage = chosen || search;
          const { text, keyboard } = chosenPage ? modelPickerPage(state, 0) : modelProviderPage(state);
          const sent = await telegram.sendMessage(chatId, text, {
            parseMode: "HTML",
            messageThreadId: threadOf(threadSession),
            replyMarkup: { inline_keyboard: keyboard },
          });
          if (sent !== null) modelCards.set(sent, state);
          return;
        }

        case "reasoning": {
          // /reasoning — change only the reasoning-effort level of the
          // session's current model. Reuses the variant step of the model
          // picker (state.pendingVariant = current model).
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("reasoning_needs_session"));
            return;
          }
          const loaded = await sessionCatalog(target, reply);
          if (!loaded) return;
          const { current, directory: dir, catalog } = loaded;
          const currentModel = current?.model;
          if (!currentModel?.id) {
            await reply(t("model_needs_session"));
            return;
          }
          const model = catalog.items.find((m) => m.id === currentModel.id || (m.providerID === currentModel.providerID && m.modelID === currentModel.id));
          if (!model) {
            await reply(t("model_none"));
            return;
          }
          const state: ModelPicker = {
            target,
            items: catalog.items,
            providers: catalog.providers,
            chosen: model.providerID,
            search: "",
            pendingVariant: model,
            currentVariant: currentModel.variant,
          };
          if (chatId === undefined) return;
          const { text, keyboard } = modelPickerPage(state, 0);
          const sent = await telegram.sendMessage(chatId, text, {
            parseMode: "HTML",
            messageThreadId: threadOf(threadSession),
            replyMarkup: { inline_keyboard: keyboard },
          });
          if (sent !== null) modelCards.set(sent, state);
          return;
        }

        case "taskmodel": {
          // /taskmodel — a scheduled task's model, readable and changeable
          // from the phone. A task without its own model inherits the
          // project's default, and that default can go end-of-life without
          // anybody noticing: measured 2026-10-29, a week of "ok" over a
          // model the provider no longer serves.
          const parts = argument.trim().split(/\s+/).filter(Boolean);
          const all = readTasks();
          if (all.length === 0) {
            await reply(t("tasks_none"));
            return;
          }
          if (parts.length === 0) {
            const lines = [t("taskmodel_header")];
            for (const item of all) {
              lines.push(
                t("taskmodel_row", {
                  name: escapeHtml(item.name),
                  id: item.id,
                  model: item.model ? `${item.model.providerID}/${item.model.id}` : t("taskmodel_inherits"),
                }),
              );
            }
            lines.push(t("taskmodel_hint"));
            await reply(lines.join("\n"));
            return;
          }
          const idArg = parts[0];
          const byId = all.filter((x) => x.id === idArg || x.id.startsWith(idArg));
          const byName = all.filter((x) => x.name.toLowerCase().includes(idArg.toLowerCase()));
          const task = byId.length === 1 ? byId[0] : byName.length === 1 ? byName[0] : undefined;
          if (!task) {
            await reply(t("taskmodel_unknown_task", { wanted: escapeHtml(idArg) }));
            return;
          }
          if (parts.length < 2) {
            await reply(
              t("taskmodel_current", {
                name: escapeHtml(task.name),
                model: task.model ? `${task.model.providerID}/${task.model.id}` : t("taskmodel_inherits"),
              }) + "\n" + t("taskmodel_usage"),
            );
            return;
          }
          const wanted = parts.slice(1).join(" ").trim();
          if (!(await requireApi())) return;
          const catalog = await modelCatalog(task.directory);
          if (!catalog) {
            await reply(t("model_none"));
            return;
          }
          // Accept either the bare modelID ("stepfun-ai/step-5-preview") or
          // the full display form ("nvidia/stepfun-ai/step-5-preview") — the
          // API's `id` is inconsistent: some carry the provider prefix and
          // some don't, so both spellings must resolve.
          const model =
            catalog.items.find((m) => m.id === wanted) ??
            catalog.items.find((m) => `${m.providerID}/${m.id}` === wanted) ??
            catalog.items.find((m) => m.id === wanted.split("/").slice(1).join("/"));
          if (!model) {
            await reply(t("taskmodel_unknown", { wanted: escapeHtml(wanted) }));
            return;
          }
          // Store the model WITHOUT the provider prefix: `providerID` travels
          // on its own, and keeping both would render as nvidia/nvidia/… in
          // every listing. The API's `modelID` already is the bare tail.
          const modelID = model.modelID ?? (model.id.startsWith(`${model.providerID}/`) ? model.id.slice(model.providerID.length + 1) : model.id);
          const fresh = readTasks();
          const x = fresh.find((y) => y.id === task.id);
          if (!x) {
            await reply(t("tasks_none"));
            return;
          }
          x.model = { id: modelID, providerID: model.providerID };
          writeTasks(fresh);
          await reply(t("taskmodel_set", { name: escapeHtml(x.name), model: escapeHtml(model.id) }));
          return;
        }

        case "agents":
        case "agent": {
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("agent_needs_session"));
            return;
          }
          if (!(await requireApi())) return;
          const all = await forms.request<ApiAgent[]>("GET", "/agent");
          if (!Array.isArray(all) || all.length === 0) {
            await reply(t("agent_none"));
            return;
          }
          const card = { target, items: all.slice(0, 20) };
          if (chatId === undefined) return;
          const { text, keyboard } = agentPickerPage(card);
          const sent = await telegram.sendMessage(chatId, text, {
            parseMode: "HTML",
            messageThreadId: threadOf(threadSession),
            replyMarkup: { inline_keyboard: keyboard },
          });
          if (sent !== null) agentCards.set(sent, card);
          return;
        }

        case "status": {
          const mode: Mode = config.mode;
          await reply(
            [
              t("status_title", { mode }),
              t("status_mirror") + ` <code>${watched.size === 0 ? (mirrorAll ? "all" : "none") : [...watched].join(", ")}</code>`,
              foreground
                ? t("status_write_active", { id: foreground.slice(0, 18), title: escapeHtml(sessions.get(foreground)?.title ?? "") })
                : topicResolver && telegram.topicsEnabled()
                  ? t("status_write_thread")
                  : t("status_write_recent"),
              t("status_seen", { n: sessions.size }),
              `log: <code>~/.opencode/tg/logs/plugin.log</code>`,
            ].join("\n"),
          );
          return;
        }

        case "config": {
          // /config — the project's opencode.jsonc from the phone: read the
          // key facts, or /config model <provider/model> to change the
          // default every NEW session is born with.
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_project"));
            return;
          }
          const directory = await directoryOf(target);
          if (!directory) {
            await reply(t("project_unseen"));
            return;
          }
          const sub = (argument.split(/\s+/)[0] ?? "").toLowerCase();
          const rest = argument.slice(sub.length).trim();
          if (sub === "model") {
            if (!rest) {
              await reply(t("config_needs_model"));
              return;
            }
            // Validate against the live catalogue: a typo would silently
            // break every new session in the project.
            const catalogue = await ctx.model.list().then((res) => res.data ?? []).catch(() => []);
            const hit = catalogue.find(
              (m) => `${m.providerID}/${m.modelID}` === rest || m.modelID === rest,
            );
            if (!hit) {
              await reply(t("models_not_in_catalog", { model: escapeHtml(rest) }));
              return;
            }
            const full = `${hit.providerID}/${hit.modelID}`;
            let file = projectConfigFile(directory);
            let raw: string | undefined;
            if (file) {
              raw = (await import("node:fs")).readFileSync(file, "utf8");
            } else {
              // No project config yet: create the JSONC form.
              file = join(directory, "opencode.jsonc");
              raw = "{}";
            }
            if (!file || raw === undefined) {
              await reply(t("config_locate_fail"));
              return;
            }
            const edited = withDefaultModel(raw, full);
            if (!edited) {
              await reply(t("config_invalid"));
              return;
            }
            // Prove the edit still parses before it touches disk.
            const { stripJsonc } = await import("./src/config-models.js");
            try {
              JSON.parse(stripJsonc(edited));
            } catch {
              await reply(t("config_edit_invalid"));
              return;
            }
            const fs = await import("node:fs");
            fs.writeFileSync(file, edited, "utf8");
            // The location-reload endpoint (verified live: 204) makes the new
            // default reach new sessions right away — no server restart.
            let reloaded = false;
            try {
              await forms.request("POST", "/location/reload", {});
              reloaded = true;
            } catch (error) {
              log("WARN", "config reload", safe(error));
            }
            await reply(
              t("config_model_set", { model: escapeHtml(full) }) +
                (reloaded ? t("config_model_reloaded") : t("config_model_restart")),
            );
            return;
          }
          // Read view: the key facts of the project config.
          const file = projectConfigFile(directory);
          if (!file) {
            await reply(t("config_no_project_file"));
            return;
          }
          const { stripJsonc } = await import("./src/config-models.js");
          const parsed = (await import("node:fs")).readFileSync(file, "utf8");
          try {
            const cfg = JSON.parse(stripJsonc(parsed)) as Record<string, unknown>;
            const lines = [t("config_card_title", { dir: escapeHtml((directory.split(/[\\/]/).filter(Boolean).pop() ?? directory)) })];
            lines.push(t("config_model_default", { model: escapeHtml(typeof cfg.model === "string" ? cfg.model : t("config_none_global")) }));
            if (cfg.agents && typeof cfg.agents === "object") lines.push(`Agents custom: ${Object.keys(cfg.agents as object).length}`);
            if (cfg.mcp && typeof cfg.mcp === "object" && "servers" in (cfg.mcp as object)) {
              lines.push(`MCP servers: ${Object.keys((cfg.mcp as Record<string, unknown>).servers as object).join(", ")}`);
            }
            if (Array.isArray(cfg.permissions)) lines.push(t("config_perm_rules", { n: cfg.permissions.length }));
            lines.push(t("config_change_default"));
            await reply(lines.join("\n"));
          } catch {
            await reply(t("config_parse_fail"));
          }
          return;
        }

        case "reload": {
          // /reload — the server's own location rebuild, with a confirmation
          // when something is waiting on a human: the endpoint cancels
          // pending forms and permissions, and doing that silently would
          // strand a turn that was waiting for an answer.
          const questions = openForms.size;
          const permissions = pendingPermissions.size;
          if (argument.trim().toLowerCase() === "force" || (questions === 0 && permissions === 0)) {
            await performReload(threadSession);
            return;
          }
          if (chatId === undefined) return;
          await telegram
            .sendMessage(
              chatId,
              t("reload_card_title") +
                t("reload_card_body") +
                t("reload_card_pending", { questions, permissions }) +
                t("reload_card_foot"),
              {
                parseMode: "HTML",
                messageThreadId: threadOf(threadSession),
                replyMarkup: {
                  inline_keyboard: [
                    [
                      { text: t("btn_reload_yes"), callback_data: "rl:ok" },
                      { text: t("btn_cancel"), callback_data: "rl:no" },
                    ],
                  ],
                },
              },
            )
            .catch((error) => log("WARN", "reload ask", safe(error)));
          return;
        }

        case "dashboard": {
          // /dashboard [on|off|refresh] — ancla un resumen vivo de la sesión
          // en curso en su hilo y lo mantiene actualizado con cada evento.
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("dashboard_needs_session"));
            return;
          }
          const sub = (argument.split(/\s+/)[0] ?? "").toLowerCase();
          const tid = threadOf(target);
          if (sub === "off") {
            if (tid !== undefined) {
              const entry = dashboardState.get(tid);
              if (entry && entry.messageId) {
                await telegram.unpinChatMessage(entry.chatId, entry.messageId).catch(() => undefined);
              }
              removeDashboardEntry(dashboardState, tid);
            }
            await reply(t("dashboard_off"));
            return;
          }
          if (sub === "refresh") {
            if (tid === undefined) {
              await reply(t("dashboard_no_thread"));
              return;
            }
            await refreshDashboard(target);
            await reply(t("dashboard_refreshed"));
            return;
          }
          // on (por defecto): activar dashboard para este hilo y anclar el resumen.
          if (tid === undefined) {
            await reply(t("dashboard_no_thread"));
            return;
          }
          await refreshDashboard(target);
          await reply(t("dashboard_on"));
          return;
        }

        case "recent": {
          // /recent — replay the last prompts sent from this phone: show the
          // last few per session with a one-tap resend button.
          const recents = readRecent();
          if (recents.length === 0) {
            await reply(t("recent_none"));
            return;
          }
          const lines: string[] = [];
          const rows: Array<Array<{ text: string; callback_data: string }>> = [];
          for (const r of recents.slice(-10).reverse()) {
            const tracked = sessions.get(r.sessionID);
            const label = tracked?.title ?? r.sessionID.slice(0, 18);
            const short = r.text.replace(/\s+/g, " ").slice(0, 60);
            lines.push(`• <b>${escapeHtml(label)}</b> — ${escapeHtml(short)}`);
            if (chatId !== undefined) {
              rows.push([{ text: `↪️ ${label.slice(0, 20)}`, callback_data: `recent:${r.at}` }]);
            }
          }
          await reply(t("recent_header", { n: recents.length, body: lines.join("\n") }));
          if (rows.length > 0 && chatId !== undefined) {
            await telegram.sendMessage(chatId, t("recent_pick"), {
              parseMode: "HTML",
              messageThreadId: threadOf(threadSession),
              replyMarkup: { inline_keyboard: rows },
            });
          }
          return;
        }

        case "macro": {
          // /macro save <name> <text> | /macro run <name> | /macro list |
          // /macro del <name> — named prompts replayable into any session.
          const [sub, ...rest] = argument.trim().split(/\s+/);
          const target = threadSession || targetSession();
          if (!sub) {
            await reply(t("macro_usage"));
            return;
          }
          if (sub === "save") {
            if (!target) {
              await reply(t("err_in_thread_project"));
              return;
            }
            const name = rest.shift();
            const text = rest.join(" ");
            if (!name || !text) {
              await reply(t("macro_usage"));
              return;
            }
            const saved = saveMacro(name, text);
            if (!saved) {
              await reply(t("macro_usage"));
              return;
            }
            await reply(t("macro_saved", { name: escapeHtml(saved.name) }));
            return;
          }
          if (sub === "run") {
            const name = rest.join(" ");
            if (!name || !target) {
              await reply(t("macro_usage"));
              return;
            }
            const macro = findMacro(name);
            if (!macro) {
              await reply(t("macro_not_found", { name: escapeHtml(name) }));
              return;
            }
            await sendPrompt(macro.text, target);
            const tracked = sessions.get(target);
            const label = tracked?.title ?? target.slice(0, 18);
            await reply(t("macro_run_sent", { name: escapeHtml(macro.name), label: escapeHtml(label), text: escapeHtml(macro.text.slice(0, 200)) }));
            return;
          }
          if (sub === "list") {
            const macros = readMacros();
            if (macros.length === 0) {
              await reply(t("macro_list_none"));
              return;
            }
            const lines = macros.map((m) => `• <b>${escapeHtml(m.name)}</b> — ${escapeHtml(m.text.slice(0, 60))}`).join("\n");
            await reply(t("macro_list_header", { n: macros.length, body: lines }));
            return;
          }
          if (sub === "del") {
            const name = rest.join(" ");
            if (!name) {
              await reply(t("macro_usage"));
              return;
            }
            const ok = deleteMacro(name);
            if (!ok) {
              await reply(t("macro_not_deleted", { name: escapeHtml(name) }));
              return;
            }
            await reply(t("macro_deleted", { name: escapeHtml(name) }));
            return;
          }
          await reply(t("macro_usage"));
          return;
        }

        case "lost": {
          // /lost — sessions the user tried to reach but the server no longer
          // holds in memory (after a restart, or once the PC closed them).
          // Offers one-tap reopen: create a new session in the same project.
          const lost = readLostSessions();
          if (lost.length === 0) {
            await reply(t("lost_none"));
            return;
          }
          const lines: string[] = [];
          const rows: Array<Array<{ text: string; callback_data: string }>> = [];
          for (const s of lost.slice(-10).reverse()) {
            const ago = fmtAgo(s.at);
            const dir = s.directory ? `\n  ${escapeHtml(s.directory)}` : "";
            lines.push(`• <b>${escapeHtml(s.title ?? s.sessionID.slice(0, 18))}</b>${dir} — ${ago}`);
            if (chatId !== undefined && s.directory) {
              rows.push([{ text: `↪️ ${(s.title ?? s.sessionID.slice(0, 18))}`.slice(0, 40), callback_data: `lost:new:${encodeURIComponent(s.directory)}` }]);
            }
          }
          await reply(t("lost_header", { n: lost.length, body: lines.join("\n") }));
          if (rows.length > 0 && chatId !== undefined) {
            await telegram.sendMessage(chatId, t("lost_pick"), {
              parseMode: "HTML",
              messageThreadId: threadOf(threadSession),
              replyMarkup: { inline_keyboard: rows },
            });
          }
          return;
        }

        case "ls": {
          // /ls — browse the project from the phone: see what the agent sees,
          // download files by tapping, attach one to the next prompt.
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_project"));
            return;
          }
          const directory = await directoryOf(target);
          if (!directory) {
            await reply(t("project_unseen"));
            return;
          }
          await browseDirectory(target, directory, argument.trim());
          return;
        }

        case "git": {
          // /git — what the agent touched in the session's project: vcs status
          // with add/del lines, and the working diff one tap away.
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_project"));
            return;
          }
          const directory = await directoryOf(target);
          if (!directory) {
            await reply(t("project_unseen"));
            return;
          }
          const status = await forms.request<Array<Record<string, unknown>>>(
            "GET",
            "/vcs/status?location%5Bdirectory%5D=" + encodeURIComponent(directory),
          ).catch(() => undefined);
          const rows = Array.isArray(status) ? status : [];
          if (rows.length === 0) {
            await reply(t("vcs_clean"));
            return;
          }
          const lines = [t("git_changes_header", { n: rows.length })];
          for (const row of rows.slice(0, 25)) {
            const file = String(row.file ?? "?");
            const add = Number(row.additions ?? 0);
            const del = Number(row.deletions ?? 0);
            const mark = String(row.status ?? "") === "added" ? "+" : String(row.status ?? "") === "deleted" ? "\u2212" : "~";
            lines.push(`<code>${mark}</code> ${escapeHtml(file)} <b>+${add}</b> <i>\u2212${del}</i>`);
          }
          if (rows.length > 25) lines.push(t("and_more", { n: rows.length - 25 }));
          if (chatId !== undefined) {
            await telegram
              .sendMessage(chatId, lines.join("\n"), {
                parseMode: "HTML",
                messageThreadId: threadOf(threadSession),
                replyMarkup: { inline_keyboard: [[{ text: t("btn_view_diff"), callback_data: `gitdiff:${target}` }]] },
              })
              .catch((error) => log("WARN", "git send", safe(error)));
          }
          return;
        }

        case "revert": {
          // /revert — undo a session's last turn. The API commit is one call;
          // the inline confirmation is the plugin's, because undoing agent
          // work must never happen by accident.
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_revert"));
            return;
          }
          const tracked = sessions.get(target);
          if (chatId !== undefined) {
            await telegram
              .sendMessage(
                chatId,
                t("revert_card_title", { label: escapeHtml(tracked?.title ?? target.slice(0, 18)) }) +
                  t("revert_card_body"),
                {
                  parseMode: "HTML",
                  messageThreadId: threadOf(threadSession),
                  replyMarkup: {
                    inline_keyboard: [
                      [
                        { text: t("btn_undo"), callback_data: "revertok:" + target },
                        { text: t("btn_cancel"), callback_data: "revertno:" + target },
                      ],
                    ],
                  },
                },
              )
              .catch((error) => log("WARN", "revert send", safe(error)));
          }
          return;
        }

        case "find": {
          // /find <text> — fuzzy file search over the session's project; the
          // results are tappable and download like /ls rows.
          const query = argument.trim();
          const target = threadSession || targetSession();
          if (!query || !target) {
            await reply(t("find_needs"));
            return;
          }
          const directory = await directoryOf(target);
          if (!directory) {
            await reply(t("project_unseen"));
            return;
          }
          const found = await forms.request<Array<Record<string, unknown>>>(
            "GET",
            "/api/fs/find?location%5Bdirectory%5D=" + encodeURIComponent(directory) + "&query=" + encodeURIComponent(query),
          ).catch(() => undefined);
          const results = Array.isArray(found) ? found : [];
          if (results.length === 0) {
            await reply(t("search_nothing", { query: escapeHtml(query) }));
            return;
          }
          const rows: Array<Array<{ text: string; callback_data: string }>> = [];
          for (const item of results.slice(0, 25)) {
            const p = String(item.path ?? "");
            if (!p) continue;
            rows.push([{ text: "\u{1F4C4} " + p.slice(0, 55), callback_data: "lsd:" + lsKeyOf(p) }]);
          }
          if (results.length > 25) rows.push([{ text: t("and_more", { n: results.length - 25 }), callback_data: "find:" + query }]);
          if (chatId !== undefined) {
            await telegram
              .sendMessage(chatId, t("find_results_header", { n: results.length, query: escapeHtml(query) }), {
                parseMode: "HTML",
                messageThreadId: threadOf(threadSession),
                replyMarkup: { inline_keyboard: rows },
              })
              .catch((error) => log("WARN", "find send", safe(error)));
          }
          return;
        }

        case "context": {
          // /context — the session's footprint: tokens, cost, model limit and
          // compaction history, so the phone can answer "is it time to /compact?".
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_context"));
            return;
          }
          let info: ApiSession | undefined;
          try {
            info = await forms.request<ApiSession>("GET", "/session/" + encodeURIComponent(target));
          } catch (error) {
            await reply(isSessionNotFound(error) ? SESSION_UNLOADED : t("find_not_found"));
            return;
          }
          if (!info) {
            await reply(t("find_not_found"));
            return;
          }
          const catalogue = await ctx.model.list().then((res) => res.data ?? []).catch(() => []);
          const identity = (await sessionIdentityOf(target, info)) ?? { model: info.model, agent: info.agent };
          const modelRef = identity.model;
          const modelHit = catalogue.find(
            (m) => m.providerID === modelRef?.providerID && m.modelID === modelRef?.id,
          );
          const limit = modelHit?.limit?.context;
          const compactions = await forms.request<Array<Record<string, unknown>>>(
            "GET",
            "/session/" + encodeURIComponent(target) + "/context",
          ).catch(() => undefined);
          const comps = Array.isArray(compactions) ? compactions : [];
          const lines = [
            t("context_title"),
            t("context_model", {
              model: `${escapeHtml(modelRef?.providerID ?? "?")}/${escapeHtml(modelRef?.id ?? "?")}`,
              limit: limit !== undefined ? fmtTokens(limit) : "?",
            }),
          ];
          const toks = info.tokens;
          if (toks) {
            lines.push(
              t("context_tokens", {
                input: fmtTokens((toks.input ?? 0) + (toks.reasoning ?? 0) + (toks.cache?.read ?? 0)),
                output: fmtTokens(toks.output ?? 0),
              }),
            );
          }
          if (info.cost !== undefined) lines.push(t("context_cost", { cost: fmtCost(info.cost) }));
          lines.push(
            comps.length > 0
              ? t("context_compactions", { n: comps.length, reason: escapeHtml(String(comps[comps.length - 1]?.reason ?? "?")) })
              : t("context_no_compactions"),
          );
          if (comps.length > 0) {
            const summary = String(comps[comps.length - 1]?.summary ?? "").slice(0, 200);
            if (summary) lines.push(`\n<i>${escapeHtml(summary)}\u2026</i>`);
          }
          lines.push(`\n${limit !== undefined && toks !== undefined && (toks.input ?? 0) + (toks.cache?.read ?? 0) > limit * 0.5 ? t("context_dense") : ""}`);
          await reply(lines.filter((l) => l.length > 1).join("\n"));
          return;
        }

        case "worktree": {
          // /worktree — the project's git worktrees: switch the NEXT session
          // to one with a tap, or /worktree new <name> to carve a fresh one.
          const sub = (argument.split(/\s+/)[0] ?? "").toLowerCase();
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_project"));
            return;
          }
          const directory = await directoryOf(target);
          if (!directory) {
            await reply(t("project_unseen"));
            return;
          }
          const projects = await forms.request<Array<Record<string, unknown>>>("GET", "/api/project").catch(() => undefined);
          const list = Array.isArray(projects) ? projects : [];
          const proj = list.find((p) => String(p.canonical ?? "").replace(/\\/g, "/") === directory.replace(/\\/g, "/"));
          // /api/worktree wants the 40-char projectID from /api/project —
          // the 39-char one inside the session 404s the endpoint.
          const projectID = proj ? String(proj.id) : "";
          if (!projectID) {
            await reply(t("project_not_on_server"));
            return;
          }
          const trees = await forms.request<Array<Record<string, unknown>>>(
            "GET",
            "/api/worktree?projectID=" + encodeURIComponent(projectID),
          ).catch(() => undefined);
          const rowsTrees = Array.isArray(trees) ? trees : [];
          if (sub === "new") {
            const name = argument.slice(3).trim();
            if (!name) {
              await reply(t("worktree_needs_name"));
              return;
            }
            try {
              await forms.request("POST", "/api/worktree", { projectID, name });
              await reply(t("worktree_created", { name: escapeHtml(name) }));
            } catch (error) {
              log("WARN", "worktree create", safe(error));
              await reply(t("err_generic", { action: t("act_worktree"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }));
            }
            return;
          }
          if (rowsTrees.length === 0) {
            await reply(t("worktrees_none"));
            return;
          }
          const rows: Array<Array<{ text: string; callback_data: string }>> = [];
          for (const tree of rowsTrees.slice(0, 20)) {
            const dir = String(tree.directory ?? "");
            if (!dir) continue;
            const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
            rows.push([{ text: "\u{1F33F} " + name.slice(0, 50), callback_data: "wtnew:" + lsKeyOf(dir) }]);
          }
          if (chatId !== undefined) {
            await telegram
              .sendMessage(chatId, t("worktree_header", { n: rowsTrees.length }), {
                parseMode: "HTML",
                messageThreadId: threadOf(threadSession),
                replyMarkup: { inline_keyboard: rows },
              })
              .catch((error) => log("WARN", "worktree send", safe(error)));
          }
          return;
        }

        case "fork": {
          // /fork — a session's copy from its last message: try ideas without
          // dirtying the original.
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_fork"));
            return;
          }
          const tracked = sessions.get(target);
          try {
            const forked = await forms.request<{ id?: string }>("POST", "/session/" + encodeURIComponent(target) + "/fork", {});
            if (!forked?.id) throw new Error(t("err_no_fork_id"));
            await reply(
              t("fork_receipt", { label: escapeHtml(tracked?.title ?? target.slice(0, 18)), id: forked.id.slice(0, 22) }),
            );
          } catch (error) {
            log("WARN", "fork", safe(error));
            await reply(
              isSessionNotFound(error)
                ? SESSION_UNLOADED
                : t("fork_failed") + escapeHtml(String((error as Error).message).slice(0, 200)),
            );
          }
          return;
        }

        case "export": {
          // /export — download a session's full transcript as JSON from the
          // phone. The server wraps {info, messages}; we ship it verbatim.
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_export"));
            return;
          }
          const tracked = sessions.get(target);
          if (chatId === undefined) return;
          await reply(t("export_working"));
          try {
            const exported = await forms.request<Record<string, unknown>>(
              "GET",
              "/api/experimental/session/" + encodeURIComponent(target) + "/export",
            );
            if (!exported) throw new Error(t("err_empty_export"));
            const text = JSON.stringify(exported, null, 2);
            if (text.length > 40 * 1024 * 1024) {
              await reply(t("export_too_big"));
              return;
            }
            const fs = await import("node:fs");
            const os = await import("node:os");
            const pathMod = await import("node:path");
            const safeName = (tracked?.title ?? target.slice(0, 18)).replace(/[^\w\u00c0-\u017f-]+/g, "_").slice(0, 40) || t("fallback_session_slug");
            const tmp = pathMod.join(os.tmpdir(), `tg-export-${safeName}-${Date.now()}.json`);
            fs.writeFileSync(tmp, text, "utf8");
            try {
              const thread = threadOf(threadSession);
              await telegram.sendDocument(chatId, tmp, {
                caption: `\u{1F4C2} ${escapeHtml(tracked?.title ?? target.slice(0, 18))} \u00b7 ${(text.length / 1024 / 1024).toFixed(1)} MB`,
                messageThreadId: thread,
              });
            } finally {
              fs.rmSync(tmp, { force: true });
            }
          } catch (error) {
            log("WARN", "export", safe(error));
            // The server only exports sessions it holds in memory — after a
            // restart (or once the PC closes one) the endpoint 404s until it
            // is opened again (verified live). The transcript on disk is the
            // same history either way, so the file IS the export here.
            try {
              const fs = await import("node:fs");
              const os = await import("node:os");
              const pathMod = await import("node:path");
              const legacy = pathMod.join(os.homedir(), ".local", "share", "opencode", "sessions", target + ".jsonl");
              if (existsSync(legacy)) {
                const size = fs.statSync(legacy).size;
                if (size > 40 * 1024 * 1024) {
                  await reply(t("export_legacy_too_big"));
                  return;
                }
                if (chatId !== undefined) {
                  await telegram
                    .sendDocument(chatId, legacy, {
                      caption: `\u{1F4C2} ${escapeHtml(tracked?.title ?? target.slice(0, 18))} \u00b7 transcript de disco \u00b7 ${(size / 1024 / 1024).toFixed(1)} MB`,
                      messageThreadId: threadOf(threadSession),
                    })
                    .catch((sendError) => log("WARN", "export legacy send", safe(sendError)));
                }
                return;
              }
            } catch (legacyError) {
              log("WARN", "export legacy", safe(legacyError));
            }
            await reply(
              isSessionNotFound(error)
                ? t("export_unloaded")
                : t("err_generic", { action: t("act_export"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
            );
          }
          return;
        }

        case "projects": {
          if (!(await requireApi())) return;
          const projects = await forms.request<
            Array<{ id?: string; canonical?: string; time?: { updated?: number; created?: number } }>
          >("GET", "/project");
          if (!Array.isArray(projects) || projects.length === 0) {
            await reply(t("projects_none"));
            return;
          }
          // Most recently touched first — that is the order the desktop
          // shows, and folders nobody opens are noise in a picker.
          const projectList = projects
            .filter((p) => typeof p.canonical === "string" && existsSync(p.canonical as string))
            .sort((a, b) => (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0))
            .slice(0, 12)
            .map((p) => ({
              directory: p.canonical as string,
              name: ((p.canonical as string).split(/[\\/]/).filter(Boolean).pop() ?? p.canonical) as string,
              updated: p.time?.updated,
            }));
          if (chatId === undefined) return;
          const keyboard = projectList.map((p, i) => [
            {
              text: `${p.name}${p.updated ? ` \u00b7 ${fmtAgo(p.updated)}` : ""}`.slice(0, 64),
              callback_data: `proj:${i}`,
            },
          ]);
          const sent = await telegram.sendMessage(
            chatId,
            t("projects_pick_header"),
            { parseMode: "HTML", messageThreadId: threadOf(threadSession), replyMarkup: { inline_keyboard: keyboard } },
          );
          if (sent !== null) projectCards.set(sent, projectList);
          return;
        }
        case "sessions": {
          if (sessions.size === 0) {
            await reply(t("sessions_none_seen"));
            return;
          }
          const row = (session: TrackedSession): string => {
            const mark = foreground === session.id
              ? "\u{1F3AF}"
              : isWatched(session.id)
                ? "\u{1F4E1}"
                : session.idle
                  ? "\u{1F4A4}"
                  : "\u{1F7E2}";
            const title = session.title || t("no_title");
            const badge = session.parentID ? " \u{1F916} sub" : "";
            return `${mark} <code>${session.id.slice(0, 18)}\u2026</code> ${escapeHtml(title)}${badge}`;
          };
          const all = [...sessions.values()].filter(mine).sort((a, b) => b.lastSeen - a.lastSeen);
          const active = all.filter((session) => !session.idle).slice(0, 20).map(row);
          const dormant = all.filter((session) => session.idle).slice(0, 20).map(row);
          const parts = [t("sessions_header")];
          if (active.length > 0) parts.push(active.join("\n"));
          if (dormant.length > 0) {
            parts.push((active.length > 0 ? t("sessions_dormant_mid") : t("sessions_dormant_head")), dormant.join("\n"));
          }
          await reply(parts.join("\n"));
          return;
        }

        case "use": {
          // `/use` is the explicit counterpart to the mirror: it says where
          // prompts go, and watching the same session means the answers land
          // in the chat too.
          const arg = argument.trim().toLowerCase();
          const target = arg || threadSession || [...sessions.values()].sort((a, b) => b.lastSeen - a.lastSeen)[0]?.id || "";
          if (!target) {
            await reply(t("use_needs"));
            return;
          }
          foreground = target;
          watched.add(target);
          track(target);
          const label = sessions.get(target)?.title ?? t("no_title");
          await reply(t("use_now", { label: escapeHtml(label), id: target.slice(0, 18) }) + "\n" + t("use_watch"));
          return;
        }

        case "watch": {
          const arg = argument.trim().toLowerCase();
          if (arg === "all") {
            watched.clear();
            await reply(t("mirror_all_on"));
            return;
          }
          if (arg === "off" || arg === "none") {
            watched.clear();
            // In `all` mode an empty set means "everything", not "nothing" —
            // so say plainly that nothing is being mirrored.
            await reply(mirrorAll ? t("mirror_off_all") : t("mirror_off"));
            return;
          }
          const target = arg || [...sessions.values()].sort((a, b) => b.lastSeen - a.lastSeen)[0]?.id || "";
          if (!target) {
            await reply(t("watch_needs"));
            return;
          }
          watched.add(target);
          track(target);
          // In `all` mode one /watch silences EVERY other session — the 2026-10
          // debugging lost half a day to this being invisible. Say it plainly.
          await reply(
            mirrorAll
              ? t("watch_single_warning", { target: escapeHtml(target) })
              : t("watch_now", { target: escapeHtml(target) }),
          );
          return;
        }

        case "send": {
          const parts = argument.trim().split(/\s+/);
          const first = parts[0] ?? "";
          // `<id> <text>` when the first word looks like a session id,
          // otherwise the whole argument goes to the thread's session — or the
          // foreground one when typed at the chat root.
          const looksLikeId = /^ses_[a-z0-9]+$/i.test(first);
          const target = looksLikeId ? first : threadSession;
          const text = (looksLikeId ? parts.slice(1) : parts).join(" ").trim();
          if (!text) {
            await reply(t("send_needs"));
            return;
          }
          await sendPrompt(text, target);
          return;
        }

        case "queue": {
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("queue_needs_session"));
            return;
          }
          if (!(await requireApi())) return;
          let inbox: Array<Record<string, unknown>> | undefined;
          try {
            inbox = await forms.request<Array<Record<string, unknown>>>(
              "GET",
              `/session/${encodeURIComponent(target)}/inbox`,
            );
          } catch (error) {
            await reply(isSessionNotFound(error) ? SESSION_UNLOADED : t("inbox_read_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 150)) }));
            return;
          }
          const card = {
            session: target,
            items: (Array.isArray(inbox) ? inbox : []).map((item) => {
              const payload = item.payload as { text?: string } | undefined;
              // The inbox carries more than text now (verified in the API
              // schemas): synthetic messages, compactions and moves have
              // no text payload — label them instead of "(sin texto)".
              const itemType = String(item.type ?? "");
              const text =
                payload?.text ??
                (itemType === "synthetic"
                  ? t("item_synthetic")
                  : itemType === "compaction"
                    ? t("item_compaction")
                    : itemType === "move"
                      ? t("item_move")
                      : t("item_no_text"));
              return { id: String(item.id ?? ""), text };
            }),
          };
          if (card.items.length === 0) {
            await reply(t("inbox_empty"));
            return;
          }
          if (chatId === undefined) return;
          const { text, keyboard } = renderInboxList(card);
          // The card is BOUND to this message: its buttons address this
          // list and no other thread's, no matter what gets queued later.
          const sent = await telegram.sendMessage(chatId, text, {
            parseMode: "HTML",
            messageThreadId: threadOf(threadSession),
            replyMarkup: { inline_keyboard: keyboard },
          });
          if (sent !== null) inboxCards.set(sent, card);
          return;
        }
        case "flush": {
          const body = argument.trim();
          const session = threadSession || targetSession();
          if (!session) {
            await reply(t("flush_needs_session"));
            return;
          }
          if (!(await requireApi())) return;
          // First drain anything the busy coalescing buffer is still holding:
          // those messages never reached the server, so flushing the inbox
          // alone would miss them.
          for (const pending of [...coalescing.keys()]) flushCoalesced(pending);
          // Texto: steering directo — entra al turno en curso YA.
          if (body.length > 0) {
            // A subagent takes no direct prompts — the flush must not be the
            // back door around the deliver guard.
            const flushTarget = sessions.get(session);
            if (flushTarget?.parentID) {
              const parent = sessions.get(flushTarget.parentID);
              await reply(
                t("subagent_is") + (parent ? ` ${t("subagent_owner")} <b>${escapeHtml(parent.title)}</b>` : "") + " \u2014 " + t("subagent_no_inject_tail"),
              );
              return;
            }
            try {
              const sent = await forms.request<{ id?: string }>(
                "POST",
                `/session/${encodeURIComponent(session)}/prompt`,
                { text: body, delivery: "steer" },
              );
              if (!sent?.id) throw new Error(t("err_no_message_id"));
              await reply(t("steer_injected", { body: escapeHtml(body.slice(0, 160)) }));
            } catch (error) {
              log("WARN", "flush steer", safe(error));
              await reply(t("steer_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 200)) }));
            }
            return;
          }
          // Sin texto: adelantar todo lo que el inbox retenga.
          let inbox: Array<Record<string, unknown>> | undefined;
          try {
            inbox = await forms.request<Array<Record<string, unknown>>>(
              "GET",
              `/session/${encodeURIComponent(session)}/inbox`,
            );
          } catch (error) {
            await reply(isSessionNotFound(error) ? SESSION_UNLOADED : t("inbox_read_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 150)) }));
            return;
          }
          const items = Array.isArray(inbox) ? inbox : [];
          let moved = 0;
          for (const item of items) {
            const id = String(item.id ?? "");
            if (!id) continue;
            try {
               // Empty 204 is success for this PATCH — the item leaving the
               // inbox is the point, not the body.
               await forms.request(
                 "PATCH",
                 `/session/${encodeURIComponent(session)}/inbox/${encodeURIComponent(id)}`,
                 { delivery: "steer" },
               );
               moved += 1;
             } catch {
               // one stuck item does not stop the rest of the flush
             }
          }
          await reply(
            moved > 0
              ? t("queue_flushed_moved", { n: moved })
              : t("queue_flushed_empty"),
          );
          return;
        }
        case "clearqueue": {
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("clearqueue_needs_session"));
            return;
          }
          if (!(await requireApi())) return;
          let inbox: Array<Record<string, unknown>> | undefined;
          try {
            inbox = await forms.request<Array<Record<string, unknown>>>(
              "GET",
              `/session/${encodeURIComponent(target)}/inbox`,
            );
          } catch (error) {
            await reply(isSessionNotFound(error) ? SESSION_UNLOADED : t("inbox_read_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 150)) }));
            return;
          }
          const items = Array.isArray(inbox) ? inbox : [];
          let cancelled = 0;
          for (const item of items) {
            const id = String(item.id ?? "");
            if (!id) continue;
            await forms
              .request("DELETE", `/session/${encodeURIComponent(target)}/inbox/${encodeURIComponent(id)}`)
              .catch(() => undefined);
            cancelled += 1;
          }
          await reply(t("inbox_cancelled", { n: cancelled }));
          return;
        }
        case "history": {
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("history_needs_session"));
            return;
          }
          const label = sessions.get(target)?.title ?? target.slice(0, 18);
          // The API export first: newer sessions live only in the server's
          // memory, so the legacy .jsonl never appears for them — but while
          // the session is loaded, the export endpoint carries the whole
          // conversation (verified live).
          let entries: HistoryEntry[] = [];
          if (await forms.connect()) {
            const exported = await forms
              .request<Record<string, unknown>>(
                "GET",
                "/api/experimental/session/" + encodeURIComponent(target) + "/export",
              )
              .catch(() => undefined);
            if (exported) entries = entriesFromExport(exported, 16);
          }
          if (entries.length === 0) entries = readHistory(jsonlPath(target), 16);
          if (entries.length === 0) {
            await reply(t("history_no_access", { label: escapeHtml(label) }));
            return;
          }
          const ROLE_ICON: Record<HistoryEntry["role"], string> = {
            user: "\u{1F464}",
            assistant: "\u{1F916}",
            tool: "\u{1F527}",
          };
          const body = entries
            .map((e) => {
              const icon = e.tool ? "\u{1F527}" : ROLE_ICON[e.role];
              const text = e.text.slice(0, 180).replace(/\s+/g, " ");
              return `${icon} ${e.tool ? `<code>${escapeHtml(e.tool)}</code> ` : ""}${escapeHtml(text)}`;
            })
            .join("\n");
          await reply(t("queue_card_header", { label: escapeHtml(label), n: entries.length, body }));
          return;
        }

                case "kill": {
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("kill_needs_session"));
            return;
          }
          const label = sessions.get(target)?.title ?? target.slice(0, 18);
          if (!(await requireApi())) return;
          // Interrupting through the server is the safe stop: it cancels the
          // session's turn wherever the server is running it, without taking
          // any process down.
          try {
            const result = await forms.request<{ interrupted?: boolean }>(
              "POST",
              `/session/${encodeURIComponent(target)}/interrupt`,
              {},
            );
            await reply(
              result?.interrupted
                ? t("kill_ok", { label: escapeHtml(label) })
                : t("kill_no_turn", { label: escapeHtml(label) }),
            );
          } catch (error) {
            log("WARN", "kill", safe(error));
            await reply(
              isSessionNotFound(error)
                ? SESSION_UNLOADED + t("kill_not_active")
                : t("kill_failed", { detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
            );
          }
          return;
        }
        case "new": {
          // A new session, picked to a project: /new asks for a title (if it
          // was not given), then shows the project picker — the current one
          // first as the default. /projects remains the session picker for
          // jumping into an existing conversation.
          const target = threadSession || targetSession();
          if (!(await requireApi())) return;
          const directory = await directoryOf(target);
          if (!directory) {
            await reply(t("newtask_needs_project"));
            return;
          }
          const title = normalizeTitle(argument);
          if (!title) {
            // No title: ask for one. The next text in THIS thread within 10
            // minutes names the session; anything else still reaches the agent.
            titleAsk = { directory, threadId: threadOf(threadSession), armedAt: Date.now() };
            await reply(t("new_title_ask"));
            return;
          }
          await offerProjects(title, directory, threadOf(threadSession));
          return;
        }

        case "tasks": {
          const list = readTasks();
          if (list.length === 0) {
            await reply(t("tasks_none") + (readDraft() ? "\n" + t("tasks_draft_pending") : ""));
            return;
          }
          if (chatId === undefined) return;
          const lines = list.slice(0, 10).map((t) =>
            (t.enabled ? "\u{1F7E2}" : "\u26AA") + " <b>" + escapeHtml(t.name.slice(0, 40)) + "</b> \u2014 " + escapeHtml(formatSchedule(t.schedule)),
          );
          const keyboard = list.slice(0, 10).map((t) => [
            { text: (t.name.slice(0, 24)) + (t.enabled ? "" : " (off)"), callback_data: "task:view:" + t.id },
          ]);
          await telegram.sendMessage(chatId, t("tasks_list_header", { n: list.length }) + lines.join("\n"), {
            parseMode: "HTML",
            messageThreadId: threadOf(threadSession),
            replyMarkup: { inline_keyboard: keyboard },
          });
          return;
        }

        case "newtask": {
          // A half-built draft means a restart ate the live wizard mid-way;
          // picking up where it stood is the whole point of persisting it.
          const existing = readDraft();
          if (existing && existing.updatedAt > Date.now() - 24 * 3600_000) {
            taskWizard = existing;
            await reply(t("newtask_resume", { step: existing.step }));
            await wizardAsk(threadSession);
            return;
          }
          taskWizard = { step: "name", name: "", prompt: "", updatedAt: Date.now() };
          writeDraft(taskWizard);
          await wizardAsk(threadSession);
          return;
        }

        case "taskcancel": {
          taskWizard = undefined;
          clearDraft();
          await reply(t("newtask_cancelled"));
          return;
        }

                case "skill": {
          // /skill <id> <texto> — run a prompt with a skill explicitly
          // attached, the same way the desktop's input does when you pick one.
          const parts = argument.trim().split(/\s+/);
          const skillId = parts[0] ?? "";
          const text = parts.slice(1).join(" ");
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("skill_needs_session"));
            return;
          }
          if (!skillId || !text) {
            await reply(t("skill_usage"));
            return;
          }
          await sendPrompt(text, target, undefined, [{ id: skillId }]);
          return;
        }

        case "compact": {
          const target = argument.trim() || threadSession || targetSession();
          if (!target) { await reply(t("compact_needs_session")); return; }
          if (!(await requireApi())) return;
          try {
            await forms.request("POST", "/session/" + encodeURIComponent(target) + "/compact", {});
            await reply(t("compact_done"));
          } catch (error) {
            log("WARN", "compact", safe(error));
            await reply(
              isSessionNotFound(error)
                ? SESSION_UNLOADED
                : t("err_generic", { action: t("act_compact"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
            );
          }
          return;
        }

        case "locale": {
          // /locale — the bot's language, switched from the phone. The
          // catalog is the only source of strings; this only changes which
          // one t() reads, so every message after this moment comes in the
          // new language — no reload, and the receipt is IN that language:
          // the proof rides with the confirmation. The choice persists in
          // ~/.opencode/tg/locale.txt so a restart keeps it; TG_LOCALE in
          // .env is only the initial value now.
          const wanted = argument.trim().toLowerCase();
          const available = availableLocales();
          if (wanted) {
            if (!setLocale(wanted)) {
              await reply(t("locale_unknown", { wanted: escapeHtml(wanted), available: available.join(", ") }));
              return;
            }
            await reply(t("locale_switched", { locale: wanted }));
            return;
          }
          const current = locale();
          const keyboard = available.map((code) => [
            { text: `${NATIVE_NAMES[code] ?? code}${code === current ? " ✓" : ""}`, callback_data: "loc:" + code },
          ]);
          await telegram
            .sendMessage(chatId ?? 0, t("locale_current", { locale: current }), {
              parseMode: "HTML",
              replyMarkup: { inline_keyboard: keyboard },
            })
            .catch((error) => log("WARN", "locale card", safe(error)));
          return;
        }

        case "usagestats": {
          const days = Math.min(Math.max(Number(argument) || 7, 1), 90);
          if (!(await requireApi())) return;
          const to = Date.now();
          const from = to - days * 86_400_000;
          try {
            // Real contract (validated live against the server): the endpoint
            // is /experimental/session/stats — the old handler missed the
            // "experimental" prefix and the `data` wrapper, so every call
            // 404'd into "No pude leer las estad\u00edsticas". from/to are
            // milliseconds; tools=none keeps the payload small.
            const raw = await forms.request<Record<string, unknown>>(
              "GET",
              "/experimental/session/stats?from=" + from + "&to=" + to + "&tools=none",
            );
            // FormClient.call already unwraps the { data: ... } envelope the
            // OpenCode API wraps every payload in — the first version of this
            // unwrapped it twice and always landed on undefined, which read
            // as "(sin datos en el rango)".
            const d = raw as {
              sessions?: number;
              subagents?: number;
              prompts?: number;
              steps?: number;
              tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } };
              cost?: number;
              activeDays?: number;
              streak?: number;
            } | undefined;
            const lines = [t("stats_header", { n: days })];
            if (d) {
              lines.push(
                t("stats_line", { prompts: d.prompts ?? 0, sessions: d.sessions ?? 0, subagents: d.subagents ?? 0 }),
              );
              lines.push(t("stats_steps", { n: (d.steps ?? 0).toLocaleString("es-AR") }));
              if (d.tokens?.input !== undefined) lines.push(t("stats_input", { n: fmtTokens(d.tokens.input + (d.tokens.cache?.write ?? 0)) }));
              if (d.tokens?.output !== undefined) {
                lines.push(t("stats_output", { n: fmtTokens(d.tokens.output + (d.tokens.reasoning ?? 0)) }));
              }
              if (d.tokens?.cache?.read) lines.push(t("stats_cache", { n: fmtTokens(d.tokens.cache.read) }));
              if (d.cost !== undefined) lines.push(t("stats_cost", { n: fmtCost(d.cost) }));
              if (d.streak !== undefined) lines.push(t("stats_streak", { streak: d.streak, active: d.activeDays ?? 0, days }));
            } else lines.push(t("stats_no_data"));
            await reply(lines.join("\n"));
          } catch (error) {
            log("WARN", "usagestats", safe(error));
            await reply(t("stats_read_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 200)) }));
          }
          return;
        }

        case "archive": {
          const target = argument.trim() ? resolveSessionPrefix([...sessions.keys()], argument.trim()) : threadSession;
          if (!target || !topicStore || chatId === undefined) {
            await reply(t("archive_needs_thread"));
            return;
          }
          const tid = topicStore.get(target);
          if (tid === undefined) {
            await reply(t("no_thread"));
            return;
          }
          try {
            await telegram.closeForumTopic(chatId, tid);
            topicStore.setArchived(target, true);
            await reply(t("archived_done"));
          } catch (error) {
            log("WARN", "archive", safe(error));
            if (!/not a supergroup/i.test(String((error as Error)?.message ?? ""))) {
              await reply(t("archive_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 200)) }));
              return;
            }
            // A private chat cannot close topics (verified live: "the chat
            // is not a supergroup") but CAN delete them — so archive here is
            // what the phone expects: the thread leaves the chat, the
            // session goes silent, and /unarchive rebuilds the window.
            topicStore.setArchived(target, true);
            await telegram.deleteForumTopic(chatId, tid).catch((delError) => log("WARN", "archive delete", safe(delError)));
            // The confirmation cannot ride the thread that just died — it
            // goes to the chat root.
            await send(t("archived_privately"));
          }
          // per-session: archiving the owned session frees this bot for the
          // pool — its chat goes quiet until another session claims it.
          if (topology === "per-session" && !spec.primary && registry.ownedSession(spec) === target) {
            registry.release(spec);
            await send(t("bots_released_archived", { name: escapeHtml(spec.name) }));
          }
          return;
        }

        case "unarchive": {
          if (!topicStore || chatId === undefined) {
            await reply(t("unarchive_needs_thread"));
            return;
          }
          // A typed id resolves exactly or by unique prefix — the 18-character
          // stub /sessions shows is already enough. Anything else is a SEARCH
          // (by title, project folder or id), and no id at all is the recovery
          // picker: the archived sessions, freshest first.
          const arg = argument.trim();
          const target = arg ? resolveSessionPrefix([...sessions.keys()], arg) : threadSession;
          if (target) {
            await send(t(await unarchiveSession(target)), threadSession);
            return;
          }
          if (!arg && threadSession) {
            // Written inside a live thread: that session is not archived, so
            // there is nothing of ITS OWN to recover here.
            await reply(t("unarchive_not_archived"));
            return;
          }
          await offerArchived(arg, threadSession);
          return;
        }

        case "delthread": {
          // Destructive on purpose and only on purpose: deletes the thread
          // from Telegram. The server session is untouched — only its window
          // into the chat goes away.
          const target = argument.trim() ? resolveSessionPrefix([...sessions.keys()], argument.trim()) : threadSession;
          if (!target || !topicStore || chatId === undefined) {
            await reply(t("delthread_needs_thread"));
            return;
          }
          const tid = topicStore.get(target);
          if (tid === undefined) {
            await reply(t("no_thread"));
            return;
          }
          try {
            await telegram.deleteForumTopic(chatId, tid);
            topicStore.remove(target);
            await reply(t("delthread_done"));
          } catch (error) {
            log("WARN", "delthread", safe(error));
            await reply(t("delthread_fail"));
          }
          return;
        }

        case "rebuild": {
          // /rebuild — wipe every session thread and rebuild the forum
          // clean. The desktop's session list cannot be mirrored into
          // Telegram's order, and months of topics pile up stale; this is
          // the reset button. Every mapped thread goes, then the sessions
          // the server holds get fresh threads — oldest first so the most
          // recent ends at the top — and everything else rebuilds on its
          // next event (the resolver's whole job).
          if (!topicStore || chatId === undefined) {
            await reply(t("forum_only"));
            return;
          }
          const total = topicStore.entries().length;
          const win = config.rebuildIdleHours === 0 ? t("win_hours") : `${config.rebuildIdleHours}h`;
          await telegram
            .sendMessage(
              chatId,
              t("rebuild_card_title") +
                t("rebuild_card_body", { total, window: win }) +
                t("rebuild_card_foot"),
              {
                parseMode: "HTML",
                messageThreadId: threadOf(threadSession),
                replyMarkup: {
                  inline_keyboard: [
                    [
                      { text: t("btn_rebuild_yes"), callback_data: "rbld:ok" },
                      { text: t("btn_cancel"), callback_data: "rbld:no" },
                    ],
                  ],
                },
              },
            )
            .catch((error) => log("WARN", "rebuild ask", safe(error)));
          return;
        }

        case "rename": {
          // /rename <título> — rename a session from the phone (the
          // thread's own session, or /rename <ses_id> <título>). The
          // desktop's renames ride the same endpoint (verified live:
          // PATCH /session/{id} -> 204, the title follows), and its
          // `session.renamed` event would carry it here anyway — doing it
          // eagerly means the receipt is instant and the topic follows now.
          // Without a title, the one-shot generator reads the transcript
          // and proposes three tappables.
          const first = argument.trim().split(/\s+/)[0] ?? "";
          const looksLikeId = /^ses_[a-z0-9]+$/i.test(first);
          const target = looksLikeId ? first : threadSession || targetSession();
          const title = (looksLikeId ? argument.slice(first.length) : argument).trim();
          if (!target) {
            await reply(t("err_no_target"));
            return;
          }
          if (!(await requireApi())) return;
          // 128 is Telegram's topic-name ceiling; the server takes more,
          // but a title the thread cannot wear is half a rename.
          if (!title) {
            // Suggestions: the model must be explicit (verified: without
            // one the endpoint 400s) and cold-starts can outlast the
            // regular timeout — a raw call carries the long one.
            await reply(t("rename_suggesting"));
            try {
              const info = await forms.request<ApiSession>("GET", "/session/" + encodeURIComponent(target)).catch(() => undefined);
              const identity = await sessionIdentityOf(target, info);
              const modelRef = identity?.model;
              if (!modelRef?.id) throw new Error(t("err_no_model"));
              const exported = await forms
                .request<Record<string, unknown>>("GET", "/api/experimental/session/" + encodeURIComponent(target) + "/export")
                .catch(() => undefined);
              const recent = entriesFromExport(exported, 6)
                .map((e) => e.role + ": " + e.text.slice(0, 120))
                .join(" | ")
                .slice(0, 700);
              const raw = await forms.raw(
                "POST",
                "/api/experimental/generate",
                {
                  prompt:
                    t("title_prompt_intro", { title: info?.title ?? identity?.model?.id ?? "" }) +
                    t("title_prompt_fragments", { recent: recent || t("title_prompt_no_fragments") }) +
                    t("title_prompt_ask"),
                  model: { id: modelRef.id, providerID: modelRef.providerID },
                },
                150_000,
              );
              const options = titleOptionsFrom(generateTextOf(raw));
              if (options.length === 0) throw new Error(t("rename_no_suggestions"));
              const keyboard = options.map((o, i) => [{ text: o.slice(0, 60), callback_data: `rnme:${i}` }]);
              const sent = await telegram.sendMessage(chatId ?? 0, t("rename_pick_header"), {
                parseMode: "HTML",
                messageThreadId: threadOf(threadSession),
                replyMarkup: { inline_keyboard: keyboard },
              });
              if (sent !== null) suggestCards.set(sent, { session: target, options });
            } catch (error) {
              log("WARN", "rename suggest", safe(error));
              await reply(t("rename_suggest_fail"));
            }
            return;
          }
          const clean = title.slice(0, 128);
          const failure = await applyRename(target, clean);
          if (failure) await reply(failure);
          return;
        }

        case "sh": {
          // /sh <cmd> — run a shell command INSIDE the session (verified
          // live: POST /session/{id}/shell -> 204 async; the output lands
          // on a type:"shell" message with {command, status, exit,
          // output.output}). Background by contract — the agent is not
          // disturbed. On Windows the session's shell is PowerShell: `&&`
          // exits 1 (measured), the warning says so.
          const cmdText = argument.trim();
          const target = threadSession || targetSession();
          if (!cmdText) {
            await reply(t("err_no_cmd"));
            return;
          }
          if (!target) {
            await reply(t("err_no_sub_arg"));
            return;
          }
          // The guard: a command that can stop the OpenCode server or the
          // machine never runs on first sight. Forbidden ones never run at
          // all — no recovery from a formatted disk — and the rest wait for
          // a tap. Measured: `/sh opencode service restart` killed the host
          // mid-command, the unconfirmed update re-delivered on every
          // restart, and the bridge looped until it was disabled by hand.
          //
          // The project folder is the one place destruction is allowed
          // (`rm temp.txt` is a normal day), so it is passed in as scope.
          const projectDir = (await directoryOf(target)) ?? "";
          const danger = dangerousCommand(cmdText, projectDir);
          // One line per command it would run, alias-resolved and explained,
          // so the approval is about what the command does, not about a
          // string of text.
          const explained =
            danger.commands.length > 0
              ? t("sh_explained_header") +
                danger.commands
                  .map((c) => {
                    const shown = c.resolved ?? c.asWritten ?? c.raw;
                    const args = c.args.length ? " " + c.args.slice(0, 8).join(" ") : "";
                    return `<code>${escapeHtml((shown + args).slice(0, 200))}</code>\n${escapeHtml(explainCommand(c))}`;
                  })
                  .join("\n\n")
              : "";
          if (danger.level === "forbidden") {
            log("WARN", `sh bloqueado (prohibido): ${cmdText.slice(0, 80)}`);
            await reply(
              t("sh_blocked_title") +
                t("sh_blocked_body", { reason: escapeHtml(danger.reason) }) +
                explained +
                `\n\n<code>${escapeHtml(cmdText.slice(0, 300))}</code>\n\n` +
                t("sh_blocked_foot"),
            );
            return;
          }
          if (danger.level === "confirm") {
            const shId = "sh" + Date.now() + ":" + Math.random().toString(36).slice(2, 6);
            pendingSh.set(shId, { command: cmdText, target });
            if (chatId !== undefined) {
              const keyboard = [
                [
                  { text: t("btn_confirm_exec"), callback_data: `shok:${shId}` },
                  { text: t("btn_cancel"), callback_data: `shno:${shId}` },
                ],
              ];
              await telegram
                .sendMessage(
                  chatId,
                  t("sh_confirm_title", { reason: escapeHtml(danger.reason) }) +
                    t("sh_confirm_body") +
                    explained +
                    `\n\n<code>${escapeHtml(cmdText.slice(0, 400))}</code>`,
                  {
                    parseMode: "HTML",
                    messageThreadId: threadOf(threadSession),
                    replyMarkup: { inline_keyboard: keyboard },
                  },
                )
                .catch((error) => log("WARN", "sh confirm card", safe(error)));
            }
            return;
          }
          if (!(await requireApi())) return;
          try {
            await forms.request("POST", "/session/" + encodeURIComponent(target) + "/shell", { command: cmdText });
            await reply(
              t("sh_sent") + (cmdText.includes("&&") ? "\n\u26A0\uFE0F " + t("sh_ps_note") : ""),
            );
            const deadline = Date.now() + 45_000;
            let settled = false;
            while (Date.now() < deadline && !settled) {
              await new Promise((resolve) => setTimeout(resolve, 1500));
              const messages = await forms
                .request<Array<Record<string, unknown>>>("GET", "/session/" + encodeURIComponent(target) + "/message")
                .catch(() => undefined);
              const shells = (Array.isArray(messages) ? messages : []).filter((m) => m?.type === "shell");
              const last = shells[shells.length - 1];
              if (last && last.command === cmdText && (last.status === "exited" || last.status === "failed")) {
                settled = true;
                const output = String((last.output as { output?: unknown } | undefined)?.output ?? "");
                const exit = Number(last.exit ?? "?");
                const tail = output.length > 900 ? "\u2026" + output.slice(-900) : output || t("sh_no_output");
                await reply(`${t("sh_done", { exit })}\n<code>${escapeHtml(tail)}</code>`);
              }
            }
            if (!settled) await reply(t("sh_timeout", { secs: 45 }));
          } catch (error) {
            log("WARN", "sh", safe(error));
            await reply(
              isSessionNotFound(error)
                ? SESSION_UNLOADED
                : t("err_generic", { action: t("act_run"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
            );
          }
          return;
        }

        case "note": {
          // /note <texto> — a synthetic message in the transcript: the
          // agent reads it as part of the conversation on its next turn,
          // but nothing runs now (verified: 200, no turn started).
          const text = argument.trim();
          const target = threadSession || targetSession();
          if (!text) {
            await reply(t("err_no_note"));
            return;
          }
          if (!target) {
            await reply(t("err_no_sub_arg"));
            return;
          }
          if (!(await requireApi())) return;
          try {
            await forms.request("POST", "/session/" + encodeURIComponent(target) + "/synthetic", { text });
            await reply(t("note_added"));
          } catch (error) {
            log("WARN", "note", safe(error));
            await reply(
              isSessionNotFound(error)
                ? SESSION_UNLOADED
                : t("err_generic", { action: t("act_note"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
            );
          }
          return;
        }

        case "instructions": {
          // /instructions — the session's persistent instruction entries
          // (verified live: GET {data:[{key,value}]}, PUT {value} -> 204,
          // DELETE -> 204). The session's long-lived rules, from the phone.
          const target = threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_use"));
            return;
          }
          if (!(await requireApi())) return;
          const parts = argument.trim().split(/\s+/);
          const sub = (parts[0] ?? "").toLowerCase();
          try {
            if (sub === "del") {
              const key = parts[1] ?? "";
              if (!key) {
                await reply(t("err_no_instr_key"));
                return;
              }
              await forms.request(
                "DELETE",
                "/api/experimental/session/" + encodeURIComponent(target) + "/instructions/entries/" + encodeURIComponent(key),
              );
              await reply(t("instr_deleted", { key }));
              return;
            }
            if (sub && parts.length >= 2) {
              const key = parts[0] ?? "";
              const value = argument.trim().slice(key.length).trim();
              if (!value) {
                await reply(t("instr_needs_key_value"));
                return;
              }
              await forms.request(
                "PUT",
                "/api/experimental/session/" + encodeURIComponent(target) + "/instructions/entries/" + encodeURIComponent(key),
                { value },
              );
              await reply(t("instr_added", { key }));
              return;
            }
            const entries = await forms.request<Array<{ key?: string; value?: string }>>(
              "GET",
              "/api/experimental/session/" + encodeURIComponent(target) + "/instructions/entries",
            );
            const rows = Array.isArray(entries) ? entries : [];
            if (rows.length === 0) {
              await reply(t("instr_empty"));
              return;
            }
            const lines = rows
              .slice(0, 15)
              .map((e) => `\u2022 <code>${escapeHtml(String(e.key ?? "?"))}</code> \u2014 ${escapeHtml(String(e.value ?? "").slice(0, 120))}`);
            await reply(t("instr_header") + "\n" + lines.join("\n"));
          } catch (error) {
            log("WARN", "instructions", safe(error));
            await reply(
              isSessionNotFound(error)
                ? SESSION_UNLOADED
                : t("err_generic", { action: t("act_instructions"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
            );
          }
          return;
        }

        case "perms": {
          // /perms — the "always" answers saved in the server (verified:
          // GET /api/permission/saved -> [{id, projectID, action, ...}]).
          // The natural pair of the 🔁 button: see what accumulated,
          // take one back.
          const parts = argument.trim().split(/\s+/);
          if (!(await requireApi())) return;
          try {
            if ((parts[0] ?? "").toLowerCase() === "del") {
              const id = parts[1] ?? "";
              if (!id) {
                await reply(t("perms_needs_id"));
                return;
              }
              await forms.request("DELETE", "/api/permission/saved/" + encodeURIComponent(id));
              await reply(t("perms_deleted"));
              return;
            }
            const saved = await forms.request<Array<Record<string, unknown>>>("GET", "/api/permission/saved");
            const rows = Array.isArray(saved) ? saved : [];
            if (rows.length === 0) {
              await reply(t("perms_empty"));
              return;
            }
            const lines = rows.slice(0, 20).map(
              (p) =>
                `\u2022 <code>${escapeHtml(String(p.id ?? "?").slice(0, 24))}</code> ${escapeHtml(String(p.action ?? "?").slice(0, 60))}` +
                (p.projectID ? ` \u00b7 ${escapeHtml(String(p.projectID).slice(0, 8))}` : ""),
            );
            await reply(t("perms_header") + "\n" + lines.join("\n"));
          } catch (error) {
            log("WARN", "perms", safe(error));
            await reply(t("err_generic", { action: t("act_perms"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }));
          }
          return;
        }

        case "turns": {
          // /turns — the session's own turn diff (verified: 200 {data:[]}
          // when nothing is recorded). Finer-grained than /git: what THIS
          // session's turns changed.
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_turns"));
            return;
          }
          if (!(await requireApi())) return;
          const diff = await forms
            .request<Array<Record<string, unknown>>>("GET", "/session/" + encodeURIComponent(target) + "/diff")
            .catch(() => undefined);
          const rows = Array.isArray(diff) ? diff : [];
          if (rows.length === 0) {
            await reply(t("turns_empty"));
            return;
          }
          const lines = rows.slice(0, 20).map((d) => "\u2022 " + escapeHtml(JSON.stringify(d).slice(0, 140)));
          await reply(t("turns_header") + "\n" + lines.join("\n"));
          return;
        }

        case "log": {
          // /log — a sample of the session's server-side log (verified:
          // SSE "data: {json}" lines). The raw call reads a window and
          // cuts; the tail is what the phone sees.
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_log"));
            return;
          }
          if (!(await requireApi())) return;
          const raw = await forms
            .raw("GET", "/api/experimental/session/" + encodeURIComponent(target) + "/log", undefined, 8000, 4000)
            .catch(() => "");
          const events = parseSseData(raw).slice(-10);
          if (events.length === 0) {
            await reply(t("log_empty"));
            return;
          }
          const lines = events.map((e) => "\u2022 " + escapeHtml(e.slice(0, 130)));
          await reply(t("log_header", { n: events.length }) + "\n" + lines.join("\n"));
          return;
        }

        case "terminal": {
          // /terminal — read-only look at the session's persistent PTY
          // (verified: {data:null} when nothing is attached). Interactive
          // control stays on the PC on purpose — this is the viewport.
          const target = argument.trim() || threadSession || targetSession();
          if (!target) {
            await reply(t("err_in_thread_terminal"));
            return;
          }
          if (!(await requireApi())) return;
          const read = await forms
            .request<{ lines?: unknown } | null>("GET", "/api/experimental/session/" + encodeURIComponent(target) + "/terminal/read")
            .catch(() => undefined);
          if (!read) {
            await reply(t("term_none"));
            return;
          }
          const lines = Array.isArray(read.lines) ? (read.lines as string[]) : [JSON.stringify(read)];
          const tail = lines.slice(-15).join("\n");
          await reply(t("term_header") + "\n<code>" + escapeHtml(tail.slice(0, 1500)) + "</code>");
          return;
        }

        case "detach": {
          // /detach — the chat root stops pointing at a session: what you
          // type at the root goes nowhere until /use or a thread. The
          // competitor's detach, ours: per-thread sessions stay put.
          if (foreground === undefined) {
            await reply(t("detach_none"));
            return;
          }
          foreground = undefined;
          await reply(t("detach_done"));
          return;
        }

        case "move": {
          // /move <proyecto> — move the session to another project
          // (verified: POST /session/{id}/move with {directory}).
          const target = threadSession || targetSession();
          const directory = argument.trim();
          if (!target) {
            await reply(t("err_in_thread_move"));
            return;
          }
          if (!directory) {
            await reply(t("err_no_project"));
            return;
          }
          if (!(await requireApi())) return;
          try {
            await forms.request("POST", "/session/" + encodeURIComponent(target) + "/move", { directory });
            const tracked = sessions.get(target);
            if (tracked) tracked.directory = directory;
            await reply(t("move_done", { directory: escapeHtml(directory) }));
          } catch (error) {
            log("WARN", "move", safe(error));
            await reply(
              isSessionNotFound(error)
                ? SESSION_UNLOADED
                : t("err_generic", { action: t("act_move"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
            );
          }
          return;
        }

        case "commands": {
          // /commands — the custom commands from the config (verified:
          // GET /api/command -> {data:[{name, description}]}; running one
          // is POST /session/{id}/command with {text}).
          const parts = argument.trim().split(/\s+/);
          const sub = (parts[0] ?? "").toLowerCase();
          if (!(await requireApi())) return;
          if (sub === "run") {
            const target = threadSession || targetSession();
            const text = argument.slice(3).trim();
            if (!target || !text) {
              await reply(t("err_no_command_text"));
              return;
            }
            try {
              await forms.request("POST", "/session/" + encodeURIComponent(target) + "/command", { text });
              await reply(t("cmd_running", { cmd: escapeHtml(text.slice(0, 80)) }));
            } catch (error) {
              log("WARN", "command run", safe(error));
              await reply(t("err_generic", { action: t("act_run"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }));
            }
            return;
          }
          const list = await forms
            .request<Array<{ name?: string; description?: string }>>("GET", "/api/command")
            .catch(() => undefined);
          const rows = Array.isArray(list) ? list : [];
          if (rows.length === 0) {
            await reply(t("commands_none"));
            return;
          }
          const lines = rows
            .slice(0, 30)
            .map((c) => `\u2022 <code>${escapeHtml(String(c.name ?? "?"))}</code> \u2014 ${escapeHtml(String(c.description ?? "").slice(0, 80))}`);
          await reply(`\u2328\uFE0F Comandos custom (${rows.length}):\n${lines.join("\n")}`);
          return;
        }

        case "skills": {
          // `list` is on SkillApi but its exact input has shifted between
          // releases, so call it defensively and normalise the rows.
          const list = (ctx.skill as unknown as { list?: (...args: unknown[]) => Promise<unknown> }).list;
          if (!list) {
            await reply(t("skills_not_exposed"));
            return;
          }
          try {
            const result = (await list.call(ctx.skill)) as unknown;
            const rows = Array.isArray(result) ? result : ((result as { data?: unknown[] })?.data ?? []);
            if (rows.length === 0) {
              await reply(t("skills_none"));
              return;
            }
            const lines = rows.slice(0, 60).map((row) => {
              const item = (row ?? {}) as Record<string, unknown>;
              const id = str(item.id) || str(item.name) || "?";
              const description = str(item.description).replace(/\s+/g, " ").slice(0, 90);
              return `\u{1F3F7} <code>${escapeHtml(id)}</code>${description ? ` \u2014 ${escapeHtml(description)}` : ""}`;
            });
            skillItems = rows.slice(0, 60).map((row) => {
              const item = (row ?? {}) as Record<string, unknown>;
              return { id: str(item.id) || str(item.name) || "?", name: str(item.name) || str(item.id) || "?" };
            });
            if (chatId === undefined) return;
            const pick: SkillPick = {
              chosen: new Map(),
              armedAt: Date.now(),
              threadId: threadOf(threadSession),
            };
            const msg = await telegram.sendMessage(
              chatId,
              t("skills_header", { n: rows.length }) + "\n" + t("skills_pick"),
              { parseMode: "HTML", messageThreadId: threadOf(threadSession), replyMarkup: { inline_keyboard: skillRenderer(pick).keyboard } },
            );
            if (msg !== null) skillPicks.set(msg, pick);
          } catch (error) {
            log("WARN", "skill.list failed", safe(error));
            await reply(t("skills_list_fail", { detail: escapeHtml(String(error)) }));
          }
          return;
        }

        case "bots": {
          // The multi-bot roster: which bot mirrors what, who is free, and
          // how to grow the pool. Same answer in every bot's chat.
          const topoKey =
            topology === "per-project" ? "bots_topo_project" : topology === "per-session" ? "bots_topo_session" : "bots_topo_single";
          const claims = registry.allClaims();
          const countMine = (botSpec: BotSpec): number =>
            [...sessions.values()].filter((s) =>
              topology === "single" ? botSpec.primary : registry.isMine(botSpec, s.id, s.directory),
            ).length;
          const lines = [t("bots_card", { topo: t(topoKey) })];
          for (const botSpec of shared.specs) {
            const claim = claims[botSpec.name];
            if (botSpec.primary) {
              lines.push(
                topology === "single"
                  ? t("bots_row_single", { name: botSpec.name, n: countMine(botSpec) })
                  : t("bots_row_hub", { name: botSpec.name, n: countMine(botSpec) }),
              );
              continue;
            }
            if (claim?.kind === "project") {
              lines.push(t("bots_row_project", { name: botSpec.name, dir: escapeHtml(claim.key), n: countMine(botSpec) }));
            } else if (claim?.kind === "session") {
              const label = sessions.get(claim.key)?.title ?? claim.key.slice(0, 18);
              lines.push(
                t("bots_row_session", { name: botSpec.name, ses: escapeHtml(claim.key.slice(0, 18)), title: escapeHtml(label) }),
              );
            } else {
              lines.push(t("bots_row_free", { name: botSpec.name }));
            }
          }
          lines.push(t(shared.specs.length === 1 ? "bots_hint_single" : "bots_hint_multi"));
          await reply(lines.join("\n"));
          return;
        }

        case "release": {
          // per-session only: give THIS bot back to the pool. The session it
          // mirrored falls to the hub until some session claims a bot again.
          if (topology !== "per-session" || spec.primary) {
            await reply(t("bots_release_only"));
            return;
          }
          const released = registry.release(spec);
          await reply(released ? t("bots_released", { name: escapeHtml(spec.name) }) : t("bots_release_none"));
          return;
        }

        case "ci": {
          // The repo's own CI from the phone: which workflow ran, on which
          // commit, and green or red. An optional number caps the list; any
          // other argument filters the workflow name (e.g. "/ci deps").
          const arg = argument.trim();
          let limit = 6;
          let filter = "";
          if (/^\d+$/.test(arg)) {
            limit = Math.min(Math.max(Number(arg), 1), 20);
          } else if (arg.length > 0) {
            filter = arg.toLowerCase();
          }
          try {
            let runs = await fetchRuns(config.ci.repo, Math.max(limit, 20), config.ci.token);
            if (filter) {
              runs = runs.filter((run: CiRun) => run.name.toLowerCase().includes(filter));
              if (runs.length === 0) {
                await reply(t("ci_none", { repo: config.ci.repo }));
                return;
              }
              await reply(t("ci_filter", { q: escapeHtml(arg) }) + "\n" + formatRuns(runs.slice(0, limit), config.ci.repo));
              return;
            }
            await reply(formatRuns(runs.slice(0, limit), config.ci.repo));
          } catch (error) {
            log("WARN", "ci", safe(error));
            await reply(t("ci_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 200)) }));
          }
          return;
        }

        default:
          await reply(t("unknown_command", { name: escapeHtml(name) }));
      }
    };

    // ── lifecycle & inbound poll (this bot's token only) ─────────────────────
    // The event subscription lives in the orchestrator: one pump routes
    // each event to the bot that owns its session, so a runtime only ever
    // sees its own traffic here.
    let poll: Promise<void> | undefined;
    let started = false;

    function route(event: { type: string; data?: unknown }): void {
      const data = dataOf(event);
      // A form carries its session inside `data.form`, not at the top level, so
      // it has to be handled before the guard below would reject the event.
      if (event.type.startsWith("form.")) {
        handleFormEvent(event.type, data).catch((error) => log("ERROR", `evento ${event.type}`, safe(error)));
        return;
      }
      const sessionID = str(data.sessionID ?? data.sessionId);
      if (!sessionID) return;
      // "subagents": "off" drops parented sessions from the mirror entirely:
      // no topic, no rendering, no notifications — they live in the parent.
      if (config.subagents === "off" && str(data.parentID)) ignoredSubagents.add(sessionID);
      if (ignoredSubagents.has(sessionID)) return;
      const session = track(sessionID);
      // The first event of a running turn lights the thread's "typing…" lamp;
      // `session.idle` — and a failed execution — put it out. It also tells
      // the watchdog the prompt it is waiting for has started its turn.
      if (TURN_START_EVENTS.has(event.type)) {
        pendingPrompts.delete(sessionID);
        if (isWatched(sessionID)) startTyping(sessionID);
      }

      switch (event.type) {
        case "session.renamed":
        case "session.metadata.updated": {
          const fresh = str(data.title);
          if (!fresh || fresh === session.title) return;
          // A session gets retitled all the time (the title agent after the
          // first prompt, manual renames) — the forum topic must follow or
          // the thread keeps its birth name forever.
          session.title = fresh;
          const renameThreadId = threadOf(sessionID);
          if (chatId !== undefined && renameThreadId !== undefined) {
            const name = session.parentID ? `\u{1F916} ${fresh}` : fresh;
            void telegram
              .editForumTopic(chatId, renameThreadId, name)
              .catch((error) => log("WARN", "topic rename", safe(error)));
          }
          return;
        }
        case "session.created":
          // Subagent (task) sessions are born with their parent in the event:
          // the badge, the read-only guard and the auto-archive all key on it.
          {
            const bornParent = str(data.parentID);
            if (bornParent) {
              session.parentID = bornParent;
              log("INFO", `subagente ${sessionID.slice(0, 18)} de ${bornParent.slice(0, 18)}`);
            }
          }
          if (data.location && typeof data.location === "object") {
            session.directory = str((data.location as Record<string, unknown>).directory);
          }
          // The first `session.created` for a pre-existing session carries no
          // title; the file on disk is the only place it lives.
          if (!str(data.title)) {
            const meta = readSessionMeta(sessionID);
            if (meta?.title) session.title = meta.title;
            if (!session.directory && meta?.directory) session.directory = meta.directory;
          } else {
            session.title = str(data.title);
          }
          return;

        case "session.text.started":
          renderer.textStarted(sessionID, textKey(data));
          return;
        case "session.text.delta":
          renderer.textDelta(sessionID, textKey(data), typeof data.ordinal === "number" ? data.ordinal : 0, str(data.delta));
          return;
        case "session.text.ended":
          renderer.textEnded(sessionID, textKey(data));
          return;

        case "session.reasoning.started":
          if (config.render.showReasoning) renderer.textStarted(sessionID, textKey(data), "\u{1F4AD} ");
          return;
        case "session.reasoning.delta":
          if (config.render.showReasoning) {
            renderer.textDelta(sessionID, textKey(data), typeof data.ordinal === "number" ? data.ordinal : 0, str(data.delta));
          }
          return;
        case "session.reasoning.ended":
          if (config.render.showReasoning) renderer.textEnded(sessionID, textKey(data));
          return;

        case "session.tool.input.started": {
          const payload = data as ToolPayload;
          // No pending card for `question`: its form arrives a beat later as a
          // card with real buttons, and two "the agent asks" cards for one
          // question read as a glitch. The answer still renders on success.
          if (str(payload.name) === "question") {
            if (payload.id) questionToolIds.add(payload.id);
            return;
          }
          if (payload.id) renderer.toolEvent(sessionID, { id: payload.id, name: str(payload.name) || "tool", status: "pending" });
          return;
        }
        case "session.tool.called": {
          const payload = data as ToolPayload;
          if (payload.id) {
            // A `question` is the one tool that waits on the human. Track it so
            // an incoming message gets told where to go instead of queueing
            // behind a turn that cannot move until the desktop answers.
            // The name does not ride with this event — only the input does —
            // so the input's shape and the started-id are the witnesses.
            const isQuestion =
              str(payload.name) === "question" ||
              questionToolIds.has(payload.id) ||
              Array.isArray(payload.input?.questions);
            if (isQuestion) {
              openQuestions.add(sessionID);
              questionToolIds.add(payload.id);
              // The turn now waits on a human answer — no more "typing…" lamp.
              stopTyping(sessionID);
              return;
            }
            renderer.toolEvent(sessionID, {
              id: payload.id,
              name: str(payload.name) || "tool",
              input: (payload.input ?? {}) as Record<string, unknown>,
              status: "running",
            });
          }
          return;
        }
        case "session.tool.progress": {
          const payload = data as ToolPayload;
          // A progress tick would upsert a nameless "tool" record for a
          // question whose pending card was skipped above — stay silent.
          if (payload.id && !questionToolIds.has(payload.id)) {
            renderer.toolEvent(sessionID, { id: payload.id, status: "running" });
          }
          return;
        }
        case "session.tool.success": {
          const payload = data as ToolPayload;
          {
            const output = contentText(payload.content);
            if (output) for (const p of extractFilePaths(output)) noteTurnImage(sessionID, p);
            const inputStr = JSON.stringify(payload.input ?? {});
            for (const p of extractFilePaths(inputStr)) noteTurnImage(sessionID, p);
          }
          if (payload.id) {
            // A question renders as a form card whose receipt already shows
            // the answer; a renderer card repeating the question with no
            // buttons is the duplicate users report. Stay silent for it.
            if (str(payload.name) !== "question" && !questionToolIds.has(payload.id)) {
              renderer.toolEvent(sessionID, {
                id: payload.id,
                name: str(payload.name) || "tool",
                status: "completed",
                output: contentText(payload.content),
              });
            }
            if (str(payload.name) === "question" || questionToolIds.has(payload.id)) {
              openQuestions.delete(sessionID);
              questionToolIds.delete(payload.id);
            }
          }
          return;
        }
        case "session.tool.failed": {
          const payload = data as ToolPayload;
          if (payload.id) {
            if (str(payload.name) !== "question" && !questionToolIds.has(payload.id)) {
              renderer.toolEvent(sessionID, {
                id: payload.id,
                name: str(payload.name) || "tool",
                status: "failed",
                error: str(payload.error?.message),
                output: contentText(payload.content),
              });
            }
            if (str(payload.name) === "question" || questionToolIds.has(payload.id)) {
              openQuestions.delete(sessionID);
              questionToolIds.delete(payload.id);
            }
          }
          return;
        }

        case "session.idle": {
          // `track` already cleared the flag for this event; mark it now so
          // `/sessions` can tell a finished turn from one still streaming.
          session.idle = true;
          // A prompt queued behind the turn that just ended can only drain
          // now — restart the watchdog window so a long turn is never
          // mistaken for a dead provider.
          const pending = pendingPrompts.get(sessionID);
          if (pending) pending.sentAt = Date.now();
          stopTyping(sessionID);
          renderer.finalize(sessionID);
          flushTurnImages(sessionID);
          flushCoalesced(sessionID);
          // A scheduled task's turn: the only honest "ok" — the turn ran to
          // the end. Before, "ok" was written on POST alone and hid weeks of
          // failures (2026-10-29: an end-of-life model ran "ok" for a week).
          const taskId = taskSessions.get(sessionID);
          if (taskId) {
            taskSessions.delete(sessionID);
            const all = readTasks();
            const x = all.find((y) => y.id === taskId);
            if (x) {
              x.lastStatus = "ok";
              writeTasks(all);
              log("INFO", `tarea ${x.name} — turno completado`);
            }
          }
          // A finished subagent archives its own topic: the forum stays clean
          // and the parent keeps the spotlight. Marking the store keeps the
          // revive logic consistent (a revived subagent reopens on first sight).
          if (session.parentID && chatId !== undefined) {
            const subThreadId = threadOf(sessionID);
            if (subThreadId !== undefined) {
              topicStore?.setArchived(sessionID, true);
              archiveThread(subThreadId);
              log("INFO", `subagente ${sessionID.slice(0, 18)} termin\u00f3 \u2014 hilo archivado`);
            }
          }
          return;
        }

        case "session.retry.scheduled": {
          // The provider just failed mid-turn and the server scheduled another
          // attempt — the desktop's "retrying…" banner. Without this card the
          // thread goes quiet for exactly as long as the backoff takes, which
          // looks identical to a dead conversation from the phone.
          const err = (data.error ?? {}) as { message?: unknown };
          const detail = str(err.message) || t("fail_other");
          const attempt = typeof data.attempt === "number" ? data.attempt : 0;
          const scheduled = typeof data.at === "number" ? data.at : 0;
          const secs = Math.max(0, Math.round((scheduled - Date.now()) / 1000));
          const now = Date.now();
          // Retries arrive as a burst (1s, 2s, 4s…): the first attempt and at
          // most one card per 90s carry the story.
          if (attempt > 1 && now - (lastRetryNoticeAt.get(sessionID) ?? 0) < 90_000) return;
          lastRetryNoticeAt.set(sessionID, now);
          const cls = classifyFailure(detail);
          void send(
            t("retry_card", {
              title: escapeHtml(session.title),
              cause: t("fail_" + cls),
              attempt: String(attempt || 1),
              secs: String(secs || 1),
              detail: escapeHtml(detail.slice(0, 300)),
            }),
            sessionID,
          );
          return;
        }

        case "session.execution.failed":
        case "session.step.failed": {
          // The terminal failure. `step.failed` is the canonical one and both
          // can arrive for the same error — a single card, whichever lands.
          const err = (data.error ?? {}) as { message?: unknown };
          const detail = str(err.message) || t("fail_other");
          const now = Date.now();
          if (now - (lastFailCardAt.get(sessionID) ?? 0) < 5_000) return;
          lastFailCardAt.set(sessionID, now);
          // A scheduled task's turn that failed: the honest failure. Before
          // this, the task still read "ok" — a week of silent rot (2026-10-29).
          const taskId = taskSessions.get(sessionID);
          if (taskId) {
            taskSessions.delete(sessionID);
            const all = readTasks();
            const x = all.find((y) => y.id === taskId);
            if (x) {
              x.lastStatus = "fallo: " + detail.slice(0, 160);
              writeTasks(all);
              log("WARN", `tarea ${x.name} — turno fallido: ${detail.slice(0, 120)}`);
            }
          }
          stopTyping(sessionID);
          // No idle follows a failed turn — without this the last cards stay
          // pinned to "running" forever, which is half of the dead feeling.
          renderer.finalize(sessionID);
          const cls = classifyFailure(detail);
          void send(
            t("exec_failed_card", {
              title: escapeHtml(session.title),
              cause: t("fail_" + cls),
              detail: escapeHtml(detail.slice(0, 400)),
              hint: t("hint_" + cls),
            }),
            sessionID,
          );
          return;
        }

        case "session.execution.interrupted": {
          // A turn that never got to finish: cancelled on the PC, the server
          // shut down, superseded by a newer message, or idle too long. All
          // of them end the conversation; the thread should say which.
          const reason = str(data.reason);
          const key = ["user", "shutdown", "superseded", "inactivity"].includes(reason) ? reason : "other";
          stopTyping(sessionID);
          renderer.finalize(sessionID);
          void send(
            t("interrupted_card", { title: escapeHtml(session.title), reason: t("interrupt_reason_" + key) }),
            sessionID,
          );
          return;
        }

        case "session.compaction.failed": {
          // The context compaction failed: the turn carries on, but the
          // thread deserves a warning because the next steps run blind.
          const err = (data.error ?? {}) as { message?: unknown };
          const detail = str(err.message) || t("fail_other");
          void send(
            t("compaction_failed_card", {
              title: escapeHtml(session.title),
              detail: escapeHtml(detail.slice(0, 300)),
            }),
            sessionID,
          );
          return;
        }

        case "permission.asked": {
          // Real contract (validated against @opencode/client): the event's
          // `id` is the requestID the reply must address — a synthetic id
          // would 404. The three buttons map 1:1 to the server's decisions:
          // once / always / reject.
          const requestId = str(data.id);
          if (!requestId) return;
          const resources = Array.isArray(data.resources) ? data.resources.map(str).join(", ") : str(data.resources);
          const action = str(data.action) || "?";
          permissionRequests.set(requestId, { sessionID });
          if (chatId !== undefined && isWatched(sessionID)) {
            const keyboard = {
              inline_keyboard: [[
                { text: t("btn_approve"), callback_data: "perm2:ok:" + requestId },
                { text: t("btn_always"), callback_data: "perm2:always:" + requestId },
                { text: t("btn_reject"), callback_data: "perm2:no:" + requestId },
              ]],
            };
            void telegram
              .sendMessage(chatId, t("perm_card", { title: escapeHtml(session.title), action: escapeHtml(action), resources: escapeHtml(resources.slice(0, 300)) }), {
                parseMode: "HTML", messageThreadId: threadOf(sessionID), replyMarkup: keyboard,
              })
              .catch((error) => log("WARN", "perm send", safe(error)));
            // Background heads-up — same reasoning as the form's: the request
            // sits in its thread, this line makes sure General says so.
            if (threadOf(sessionID) !== undefined) {
              void telegram
                .sendMessage(chatId, t("perm_card_general", { title: escapeHtml(session.title) }), {
                  parseMode: "HTML",
                })
                .catch((error) => log("WARN", "perm heads-up", safe(error)));
            }
          }
          return;
        }
      }
    }

    // ── inbound messages (live mode only) ────────────────────────────────────
    /** Only the leader polls: two `getUpdates` on one token → HTTP 409. */
    function startPoll(): void {
      if (poll || dry || chatId === undefined) return;
      poll = telegram
        .longPoll(
          async (update) => {
            const message = update.message;
            if (message) {
              const from = message.from?.id;
              const authorised = config.allowedUsers.includes(message.chat.id) || (from !== undefined && config.allowedUsers.includes(from));
              if (!authorised) {
                log("WARN", `rejected message from chat ${message.chat.id}`);
                return;
              }
              const text = (message.text ?? "").trim();
              // A message written inside a session's thread is addressed to
              // that session; at the chat root it goes to the foreground one.
              const byThread = message.message_thread_id !== undefined
                ? topicStore?.sessionOf(message.message_thread_id)
                : undefined;
              // A confirmed skill selection is armed: the next text in that
              // thread becomes the prompt for the chosen skills.
              if (skillPick && text && !text.startsWith("/")) {
                const pick = skillPick;
                if (pick.threadId === undefined || message.message_thread_id === pick.threadId) {
                  skillPick = undefined;
                  await sendPrompt(
                    text,
                    byThread,
                    undefined,
                    [...pick.chosen.values()].map((c) => ({ id: c.id })),
                  );
                  return;
                }
              }
              // A task-prompt edit is armed: this text replaces that task's
              // prompt. Stale (10 min) or written in another thread, it just
              // falls through as a normal prompt — the edit forgets itself.
              if (taskPromptEdit && text && !text.startsWith("/")) {
                const edit = taskPromptEdit;
                taskPromptEdit = undefined;
                if (Date.now() - edit.armedAt < 10 * 60_000 && message.message_thread_id === edit.threadId) {
                  const updated = updateTaskPrompt(edit.id, text);
                  await send(
                    updated
                      ? `\u2705 Prompt de <b>${escapeHtml(edit.name)}</b> actualizado:\n<code>${escapeHtml(updated.prompt.slice(0, 400))}</code>`
                      : t("task_run_gone"),
                    byThread,
                  );
                  return;
                }
              }
              // The /newtask wizard consumes this text as its current step.
              if (taskWizard && text && !text.startsWith("/")) {
                await wizardStep(text, byThread);
                return;
              }
              // /new asked for a title and this text is it: the project picker
              // follows. Stale (10 min) or written in another thread it falls
              // through as a normal prompt, like the task-prompt edit above.
              if (titleAsk && text && !text.startsWith("/")) {
                const ask = titleAsk;
                titleAsk = undefined;
                if (Date.now() - ask.armedAt < 10 * 60_000 && message.message_thread_id === ask.threadId) {
                  const title = normalizeTitle(text);
                  if (!title) {
                    titleAsk = { ...ask, armedAt: Date.now() };
                    await send(t("new_title_bad"), byThread);
                    return;
                  }
                  await offerProjects(title, ask.directory, ask.threadId);
                  return;
                }
              }
              // The picker's "new project" tap asked for a name and this text
              // is it: the folder is created beside the current project and
              // the session opens inside it.
              if (projectAsk && text && !text.startsWith("/")) {
                const ask = projectAsk;
                projectAsk = undefined;
                if (Date.now() - ask.armedAt < 10 * 60_000 && message.message_thread_id === ask.threadId) {
                  const name = normalizeProjectName(text);
                  if (!name) {
                    projectAsk = { ...ask, armedAt: Date.now() };
                    await send(t("new_project_bad_name"), byThread);
                    return;
                  }
                  const dir = join(ask.parent, name);
                  if (existsSync(dir)) {
                    projectAsk = { ...ask, armedAt: Date.now() };
                    await send(t("new_project_exists", { name: escapeHtml(name) }), byThread);
                    return;
                  }
                  try {
                    mkdirSync(dir, { recursive: true });
                  } catch (error) {
                    log("WARN", "new project mkdir", safe(error));
                    await send(
                      t("new_project_mkdir_fail", { name: escapeHtml(name), detail: escapeHtml(String((error as Error).message).slice(0, 160)) }),
                      byThread,
                    );
                    return;
                  }
                  try {
                    const born = await bornSession(dir, ask.title, ask.threadId);
                    if (born) {
                      const short = (dir.split(/[\\/]/).filter(Boolean).pop() ?? dir) as string;
                      await offerModelPicker(born.id, dir, ask.title, short, born.tid ?? ask.threadId);
                    }
                  } catch (error) {
                    log("WARN", "new session", safe(error));
                    await send(
                      t("newtask_create_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
                      byThread,
                    );
                  }
                  return;
                }
              }
              // An inbox edit is armed: this message replaces that pending
              // item — cancel it and send the new text through the same inbox.
              if (inboxEdit && text && !text.startsWith("/") && (byThread ?? targetSession()) === inboxEdit.session) {
                const item = inboxEdit;
                inboxEdit = undefined;
                if (await forms.connect()) {
                  await forms
                    .request("DELETE", `/session/${encodeURIComponent(item.session)}/inbox/${encodeURIComponent(item.id)}`)
                    .catch((error) => log("WARN", "inbox edit cancel", safe(error)));
                  await forms
                    .request("POST", `/session/${encodeURIComponent(item.session)}/prompt`, { text, delivery: "queue" })
                    .catch((error) => log("WARN", "inbox edit send", safe(error)));
                  await send(t("inbox_replaced"), byThread);
                } else {
                  await send(t("inbox_edit_fail"), byThread);
                }
                return;
              }
              if (inboxEdit && text.startsWith("/")) inboxEdit = undefined;
              if (titleAsk && text.startsWith("/")) titleAsk = undefined;
              if (projectAsk && text.startsWith("/")) projectAsk = undefined;
              // Media is content for the agent, never a form answer: a photo
              // (or an image document) downloads and rides the prompt as an
              // image block, with the caption as its text.
              const media = await mediaOf(message);
              if (media) {
                const caption = ((message.caption ?? "").trim()) || `(${media.name})`;
                await sendPrompt(caption, byThread, [media]);
                return;
              }
              if (message.voice) {
                // Voice → local transcription (whisper.cpp): the OGG/Opus that
                // Telegram hands over rides the OS temp dir, and the text enters
                // the prompt as if typed. An open question takes it as the answer.
                const voiceId = message.voice.file_id;
                if (!voiceId) {
                  await send(t("voice_no_file"), byThread);
                  return;
                }
                const file = await telegram.getFile(voiceId);
                const filePath = file.file_path;
                if (!filePath) {
                  await send(t("voice_no_audio_file"), byThread);
                  return;
                }
                const buffer = await telegram.downloadFile(filePath);
                const fs = await import("node:fs");
                const os = await import("node:os");
                const path = await import("node:path");
                const oggPath = path.join(os.tmpdir(), `tg-voz-${Date.now()}.ogg`);
                fs.writeFileSync(oggPath, buffer);
                try {
                  if (!sttAvailable(config.stt)) {
                    await send(t("voice_not_configured"), byThread);
                    return;
                  }
                  await send(t("voice_transcribing_secs", { secs: message.voice.duration ?? "?" }), byThread);
                  const text = await transcribeFile(oggPath, config.stt);
                  if (text.length === 0) {
                    await send(t("voice_nothing"), byThread);
                    return;
                  }
                  await send(`\u{1F3A4} \u00ab${escapeHtml(text.slice(0, 400))}\u00bb`, byThread);
                  const target = byThread ?? targetSession();
                  if (target) {
                    // An open single-question form gets the transcription as its
                    // answer; otherwise it is a normal prompt for the session.
                    if (!(await answerFreeForm(target, text))) {
                      await sendPrompt(`\u{1F3A4} (nota de voz, transcrita)\n${text}`, target);
                    }
                  } else {
                    await send(t("msg_no_target"), byThread);
                  }
                } catch (error) {
                  log("WARN", "stt", safe(error));
                  await send(t("voice_transcribe_fail", { detail: escapeHtml(String((error as Error).message).slice(0, 600)) }), byThread);
                } finally {
                  fs.rmSync(oggPath, { force: true });
                }
                return;
              }
              if (message.document?.file_id) {
                // A document that is not an image: inline it when it is text
                // (code, config, data — the agent reads it right away), or
                // park the binary on disk and hand over the path. If the user
                // picked a destination folder with /subir, the binary lands
                // there instead of ~/.opencode/tg/downloads.
                try {
                  const doc = await telegram.getFile(message.document.file_id);
                  if (!doc.file_path) throw new Error(t("err_no_file_path"));
                  const buffer = await telegram.downloadFile(doc.file_path);
                  const name = message.document.file_name ?? t("fallback_file_name");
                  const mime = message.document.mime_type ?? "";
                  const caption = ((message.caption ?? "").trim()) || "";
                  if (buffer.length > 500 * 1024 * 1024) {
                    await send(t("upload_file_too_big", { max: 500 }), byThread);
                    return;
                  }
                  if (isTextLike(name, mime, buffer)) {
                    const content = decodeText(buffer).slice(0, DOC_MAX_CHARS);
                    const truncated = content.length >= DOC_MAX_CHARS ? t("doc_truncated") : "";
                    const body = caption
                      ? caption + t("doc_attached", { name }) + content + truncated + "\n```"
                      : t("doc_content_sent", { name }) + content + truncated + "\n```";
                    await sendPrompt(body, byThread);
                  } else {
                    const chatKey = String(chatId);
                    const uploadDir = uploadDestino.get(chatKey) || undefined;
                    const saved = saveBinary(name, buffer, uploadDir);
                    const size = (buffer.length / 1024 / 1024).toFixed(2);
                    const body = caption
                      ? caption + "\n\n" + t("doc_binary_sent", { name, mime, size, saved })
                      : t("doc_binary_sent", { name, mime, size, saved }) + t("doc_binary_hint");
                    await sendPrompt(body, byThread);
                    if (uploadDir) {
                      await send(t("upload_file_saved", { path: escapeHtml(saved) }), byThread);
                    }
                  }
                } catch (error) {
                  log("WARN", "document ingest", safe(error));
                  await send(t("doc_download_fail"), byThread);
                }
                return;
              }
              if (message.video?.file_id) {
                // Videos are always binary: save to disk, hand over the path.
                try {
                  const file = await telegram.getFile(message.video.file_id);
                  if (!file.file_path) throw new Error(t("err_no_file_path"));
                  const buffer = await telegram.downloadFile(file.file_path);
                  if (buffer.length > 20 * 1024 * 1024) {
                    await send(t("video_too_big"), byThread);
                    return;
                  }
                  const saved = saveBinary(message.video.file_name ?? "video.mp4", buffer);
                  const size = (buffer.length / 1024 / 1024).toFixed(2);
                  const body = t("video_ingest_prompt", { size: escapeHtml(size), path: escapeHtml(saved) });
                  await sendPrompt(body, byThread);
                } catch (error) {
                  log("WARN", "video ingest", safe(error));
                  await send(t("video_download_fail"), byThread);
                }
                return;
              }
              if (text.startsWith("/")) {
                const [command, ...rest] = text.slice(1).split(/\s+/);
                await handleCommand(command.split("@")[0], rest.join(" "), byThread);
              } else if (!(await answerFormFromText(byThread, text))) {
                // Not the open form's answer — a normal prompt, possibly
                // with reply context and coalescing.
                // A forum thread pins its opener at the top and Telegram echoes
                // it in reply_to_message for ordinary messages — the user
                // replied to nothing. A real reply points at another message.
                if (message.reply_to_message) {
                  log(
                    "INFO",
                    `reply: thread=${message.message_thread_id ?? "-"} to=${message.reply_to_message.message_id} echo=${isForumEcho(message)}`,
                  );
                }
                const quote = isForumEcho(message)
                  ? undefined
                  : describeReplyTarget(message.reply_to_message);
                const prompt = withReplyContext(text, quote);
                const target = byThread ?? targetSession();
                if (!target) {
                  await send(t("msg_no_target"), byThread);
                  return;
                }
                // An armed /ls attachment rides along with this text.
                const attached = pendingAttach.get(target);
                if (attached) {
                  pendingAttach.delete(target);
                  await sendPrompt(prompt, byThread, [attached]);
                  return;
                }
                // Coalesce: an idle session takes the short window; a busy one
                // takes a slightly wider burst window — rapid follow-ups
                // still merge, but the batch reaches the server's inbox (and
                // /queue) in seconds, keeping the steer control alive. A long
                // hold until idle made every message invisible to /queue.
                const trackedTarget = sessions.get(target);
                const busy = trackedTarget !== undefined && !trackedTarget.idle;
                const delay = busy ? COALESCE_BUSY_MS : COALESCE_MS;
                const existing = coalescing.get(target);
                if (existing) {
                  existing.parts.push(prompt);
                  if (existing.timer) clearTimeout(existing.timer);
                  existing.timer = setTimeout(() => flushCoalesced(target), delay);
                  log("INFO", `coalesce: +1 (${existing.parts.length} en cola) para ${target.slice(0, 18)}`);
                } else {
                  const buf: Coalesced = { parts: [prompt], timer: undefined };
                  buf.timer = setTimeout(() => flushCoalesced(target), delay);
                  coalescing.set(target, buf);
                  log("INFO", `coalesce: nuevo buffer (${delay}ms${busy ? " busy" : ""}) para ${target.slice(0, 18)}`);
                }
              }
              return;
            }
            if (update.callback_query) {
              const cq = update.callback_query;
              const payload = cq.data ?? "";
              const from = cq.from?.id;
              const authorised =
                payload.startsWith("perm:") ||
                config.allowedUsers.includes(cq.message?.chat.id ?? 0) ||
                (from !== undefined && config.allowedUsers.includes(from));
              if (!authorised) {
                log("WARN", `rejected callback from user ${String(from)}`);
                return;
              }
              // Every tap spins a loader in the client until the query is
              // answered; an ack with no words is how "nothing happened" feels.
              const ack = (text?: string) =>
                telegram.answerCallbackQuery(cq.id, text).catch((error) => log("WARN", "callback", safe(error)));

              /** Una llamada al API local o nada: responde `api_down_ack` y
               *  descarta el callback si no hay server. Cierra sobre `ack` y
               *  `forms` de este alcance (solo lo usa el manejador de
               *  callbacks, que tiene su propio `ack`). */
              const requireApiAck = async (): Promise<boolean> => {
                if (!(await forms.connect())) {
                  await ack(t("api_down_ack"));
                  return false;
                }
                return true;
              };
              const ripDeadButtons = async (formID: string): Promise<void> => {
                log("WARN", `callback form sin entrada: ${formID || "?"} (abiertas: ${openForms.size})`);
                // A button outliving its form (a restart dropped the entry, or
                // the PC already answered) would lie forever — rip it off at
                // first touch. The card text stays; only the buttons go.
                const deadChat = cq.message?.chat?.id ?? chatId;
                const deadMsg = cq.message?.message_id;
                if (deadChat !== undefined && deadMsg !== undefined) {
                  await telegram
                    .editMessageReplyMarkup(deadChat, deadMsg)
                    .catch((error) => log("WARN", "form strip", safe(error)));
                }
                await ack(t("form_inactive"));
              };
              if (payload.startsWith("shok:") || payload.startsWith("shno:")) {
                // Confirm/cancel of a guarded /sh. The command only runs
                // here — never on first sight — and it is deleted before the
                // POST so a crash mid-run cannot re-trigger it.
                const shId = payload.slice(5);
                const pending = pendingSh.get(shId);
                if (!pending) {
                  await ripDeadButtons("sh:" + shId);
                  return;
                }
                if (payload.startsWith("shno:")) {
                  pendingSh.delete(shId);
                  await ack(t("perm_cancelled"));
                  log("INFO", `sh cancelado por el usuario: ${pending.command.slice(0, 60)}`);
                  await telegram
                    .editMessageReplyMarkup(cq.message?.chat?.id ?? chatId ?? 0, cq.message?.message_id ?? 0)
                    .catch(() => undefined);
                  return;
                }
                pendingSh.delete(shId);
                await ack(t("ack_running"));
                log("INFO", `sh confirmado por el usuario: ${pending.command.slice(0, 60)}`);
                if (!(await forms.connect())) {
                  await telegram
                    .sendMessage(cq.message?.chat?.id ?? chatId ?? 0, "La API local no responde.", {
                      parseMode: "HTML",
                      ...(cq.message?.message_thread_id !== undefined
                        ? { messageThreadId: cq.message.message_thread_id }
                        : {}),
                    })
                    .catch(() => undefined);
                  return;
                }
                try {
                  await forms.request("POST", "/session/" + encodeURIComponent(pending.target) + "/shell", {
                    command: pending.command,
                  });
                  await telegram
                    .sendMessage(
                      cq.message?.chat?.id ?? chatId ?? 0,
                      t("sh_running_confirmed", { cmd: escapeHtml(pending.command.slice(0, 300)) }),
                      {
                        parseMode: "HTML",
                        ...(cq.message?.message_thread_id !== undefined
                          ? { messageThreadId: cq.message.message_thread_id }
                          : {}),
                      },
                    )
                    .catch(() => undefined);
                } catch (error) {
                  log("WARN", "sh confirmado", safe(error));
                  await telegram
                    .sendMessage(
                      cq.message?.chat?.id ?? chatId ?? 0,
                      isSessionNotFound(error)
                        ? SESSION_UNLOADED
                        : t("err_generic", { action: t("act_run"), detail: escapeHtml(String((error as Error).message).slice(0, 200)) }),
                      {
                        parseMode: "HTML",
                        ...(cq.message?.message_thread_id !== undefined
                          ? { messageThreadId: cq.message.message_thread_id }
                          : {}),
                      },
                    )
                    .catch(() => undefined);
                }
                return;
              }
              if (payload === "rl:ok" || payload === "rl:no") {
                // Confirmation of a /reload that would cancel pending forms or
                // permissions. The card knows its thread; the session is the
                // one that thread belongs to.
                const thread = cq.message?.message_thread_id;
                const origin =
                  (thread !== undefined ? topicStore?.sessionOf(thread) : undefined) ?? targetSession();
                const cardChat = cq.message?.chat?.id ?? chatId;
                const cardMsg = cq.message?.message_id;
                if (cardChat !== undefined && cardMsg !== undefined) {
                  await telegram.editMessageReplyMarkup(cardChat, cardMsg).catch(() => undefined);
                }
                if (payload === "rl:no") {
                  await ack(t("perm_cancelled"));
                  return;
                }
                await ack(t("ack_running"));
                await performReload(origin);
                return;
              }
              if (payload.startsWith("help:")) {
                // help:<command> — the detailed section of the tapped
                // command, from docs/COMMANDS.md (the source of truth).
                const name = payload.slice(5);
                if (name === "_") {
                  await ack();
                  return;
                }
                const section = commandSections().find((s) => s.name === name);
                if (!section) {
                  await ack(t("help_gone"));
                  return;
                }
                await ack();
                const chat = cq.message?.chat.id ?? chatId ?? 0;
                const thread = cq.message?.message_thread_id;
                // Long sections travel in parts — Telegram caps at 4096.
                const body = section.body;
                if (body.length > 4000) {
                  const parts = body.match(/.{1,4000}/gs) ?? [body];
                  for (const part of parts) {
                    await telegram
                      .sendMessage(chat, part, { parseMode: "HTML", ...(thread !== undefined ? { messageThreadId: thread } : {}) })
                      .catch(() => undefined);
                  }
                } else {
                  await telegram
                    .sendMessage(chat, body, { parseMode: "HTML", ...(thread !== undefined ? { messageThreadId: thread } : {}) })
                    .catch(() => undefined);
                }
                return;
              }
              if (payload.startsWith("rnme:")) {
                const card = suggestCards.get(cq.message?.message_id);
                const option = card?.options[Number(payload.slice(5))];
                if (!card || !option) {
                  await ack(t("rename_suggest_expired"));
                  return;
                }
                await ack(t("rename_working"));
                const failure = await applyRename(card.session, option.slice(0, 128));
                if (failure) {
                  await ack(failure.replace(/<[^>]+>/g, "").slice(0, 160));
                  return;
                }
                suggestCards.drop(cq.message?.message_id);
                if (cq.message) {
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, `\u{1F3F7}\uFE0F Renombrada: <b>${escapeHtml(option.slice(0, 128))}</b>`, { parseMode: "HTML" })
                    .catch(() => undefined);
                }
                return;
              }
              if (payload === "rbld:ok" || payload === "rbld:no") {
                if (payload === "rbld:no") {
                  await ack(t("rebuild_cancelled"));
                  if (cq.message) {
                    await telegram
                      .editMessageText(cq.message.chat.id, cq.message.message_id, t("rebuild_cancelled_card"), { parseMode: "HTML" })
                      .catch(() => undefined);
                  }
                  return;
                }
                if (!topicStore || !cq.message) {
                  await ack(t("rebuild_no_store"));
                  return;
                }
                await ack(t("rebuild_working"));
                const chat = cq.message.chat.id;
                try {
                  // 1) The wipe, one confirmed delete at a time: a mapping is
                  //    only forgotten when Telegram says the topic is gone.
                  //    The old fire-and-forget + clear() forgot everything up
                  //    front, so one failed delete (rate limit, restart
                  //    mid-burst, transport aborted by a hand-over — all in
                  //    one day) left a live topic nobody could name again,
                  //    and the Bot API has no way to list topics.
                  const all = topicStore.entries();
                  const { deleted, failed } = await sweepTopics(topicStore, telegram, chat, (tid) =>
                    log("WARN", `rebuild: el hilo ${tid} no se pudo borrar \u2014 queda mapeado`),
                  );
                  // 2) fresh threads for the sessions the server holds,
                  //    oldest first so the most recent lands at the top of
                  //    the topic list; the flood gate serializes the burst.
                  let created = 0;
                  if (await forms.connect()) {
                    const list = await forms.request<Array<ApiSession>>("GET", "/session").catch(() => undefined);
                    // `idle` is the last real interaction; `updated` is also
                    // bumped by the server's own housekeeping — every session
                    // gets touched at startup, so ordering by it resurrected
                    // sessions nobody had opened for days (measured: eight
                    // sessions sharing one `updated` minute, the service
                    // restart, with idle times of 10h and 2d).
                    const rows = rebuildCandidates(
                      (Array.isArray(list) ? list : []) as RebuildSession[],
                      Date.now(),
                      config.rebuildIdleHours,
                    ).filter((s) => mine({ id: s.id, directory: (s as ApiSession).location?.directory }));
                    for (const s of rows) {
                      // A session whose topic survived the sweep (failed
                      // delete) keeps it — recreating on top would orphan
                      // the old one, which is the bug this path is about.
                      if (topicStore.get(s.id) !== undefined) continue;
                      const title = (s.title?.trim() || s.id.slice(0, 24)).slice(0, 128);
                      const tid = await telegram.createForumTopic(chat, title).catch(() => undefined);
                      if (tid === undefined) continue;
                      topicStore.set(s.id, tid);
                      created += 1;
                      await telegram
                        .sendMessage(
                          chat,
                          t("rebuild_thread_done"),
                          { parseMode: "HTML", messageThreadId: tid },
                        )
                        .catch(() => undefined);
                    }
                  }
                  const windowTxt = config.rebuildIdleHours === 0 ? t("win_hours") : `${config.rebuildIdleHours}h`;
                  let summary = t("rebuild_deleted_line", { n: deleted });
                  if (failed > 0) {
                    summary += t("rebuild_failed_line", { n: failed });
                  }
                  if (created > 0) {
                    summary += t("rebuild_recreated_line", { created, window: windowTxt });
                  } else if (failed === 0) {
                    summary += t("rebuild_empty_line", { window: windowTxt });
                  }
                  log(
                    "INFO",
                    `rebuild: ${all.length} mapeados, ${deleted} borrados, ${failed} fallidos, ${created} recreados (idle<=${windowTxt})`,
                  );
                  await telegram
                    .editMessageText(chat, cq.message.message_id, summary, { parseMode: "HTML" })
                    .catch(() => undefined);
                } catch (error) {
                  log("WARN", "rebuild", safe(error));
                  await ack(t("rebuild_failed"));
                }
                return;
              }
              if (payload.startsWith("gitdiff:")) {
                // gitdiff:<sessionID> — the working diff of the session's
                // project, as a preview plus the full patch downloadable.
                const sessionID = payload.slice(8);
                await ack(t("gitdiff_loading"));
                const directory = await directoryOf(sessionID);
                if (!directory || chatId === undefined || !cq.message) {
                  await ack(t("project_unseen_ack"));
                  return;
                }
                const diff = await forms.request<Array<Record<string, unknown>>>(
                  "GET",
                  "/vcs/diff?location%5Bdirectory%5D=" + encodeURIComponent(directory) + "&mode=working",
                ).catch(() => undefined);
                const files = Array.isArray(diff) ? diff : [];
                if (files.length === 0) {
                  await ack(t("gitdiff_clean"));
                  return;
                }
                // Full patch as a downloadable .diff; short preview inline.
                const fs = await import("node:fs");
                const os = await import("node:os");
                const pathMod = await import("node:path");
                const patch = files.map((f) => String(f.patch ?? "")).join("\n");
                const tmp = pathMod.join(os.tmpdir(), `tg-diff-${Date.now()}.patch`);
                fs.writeFileSync(tmp, patch, "utf8");
                const preview = patch.length > 1500 ? patch.slice(0, 1500) + "\n\u2026 (recortado \u2014 el .patch va completo)" : patch;
                try {
                  await telegram.sendMessage(chatId, `<pre>${escapeHtml(preview)}</pre>`, {
                    parseMode: "HTML",
                    messageThreadId: cq.message.message_thread_id,
                  });
                  await telegram.sendDocument(chatId, tmp, { messageThreadId: cq.message.message_thread_id });
                } finally {
                  fs.rmSync(tmp, { force: true });
                }
                return;
              }
              if (payload.startsWith("revertok:")) {
                // revertok:<sessionID> — the confirmed undo.
                const sessionID = payload.slice(9);
                await ack(t("gitundo_working"));
                try {
                  await forms.request("POST", "/session/" + encodeURIComponent(sessionID) + "/revert/commit");
                  log("INFO", "revert confirmado desde TG: " + sessionID.slice(0, 18));
                  if (cq.message) {
                    await telegram
                      .editMessageText(cq.message.chat.id, cq.message.message_id, t("revert_done_ack"), { parseMode: "HTML" })
                      .catch(() => undefined);
                  }
                } catch (error) {
                  log("WARN", "revert commit", safe(error));
                  await ack(
                    isSessionNotFound(error)
                      ? t("revert_needs_active")
                      : t("revert_failed") + String((error as Error).message).slice(0, 120),
                  );
                }
                return;
              }
              if (payload.startsWith("revertno:")) {
                const sessionID = payload.slice(9);
                await ack(t("cancelled"));
                if (cq.message) {
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, t("revert_cancelled_card"), { parseMode: "HTML" })
                    .catch(() => undefined);
                }
                return;
              }
              if (payload.startsWith("lsg:")) {
                // lsg:<key> — navigate to the stored rel path.
                const key = payload.slice(4);
                const rel = lsKeys.get(key);
                if (rel === undefined) {
                  await ack(t("ls_stale"));
                  return;
                }
                const menuSession = cq.message?.message_thread_id !== undefined ? topicStore?.sessionOf(cq.message.message_thread_id) : undefined;
                const sessionID = menuSession ?? targetSession();
                if (!sessionID) {
                  await ack(t("ls_needs_thread"));
                  return;
                }
                const directory = await directoryOf(sessionID);
                if (!directory) {
                  await ack(t("project_unseen_ack"));
                  return;
                }
                await ack();
                await browseDirectory(sessionID, directory, rel);
                return;
              }
              if (payload.startsWith("lsd:")) {
                // lsd:<key> — download the stored file.
                const key = payload.slice(4);
                const rel = lsKeys.get(key);
                const menuSession = cq.message?.message_thread_id !== undefined ? topicStore?.sessionOf(cq.message.message_thread_id) : undefined;
                const sessionID = menuSession ?? targetSession();
                const directory = await directoryOf(sessionID);
                if (rel === undefined) {
                  await ack(t("ls_stale"));
                  return;
                }
                if (!sessionID || !directory || chatId === undefined || !cq.message) {
                  await ack(t("ls_file_missing"));
                  return;
                }
                const full = safeResolve(directory, rel);
                if (!full || !existsSync(full)) {
                  await ack(t("ls_file_gone"));
                  return;
                }
                const size = (await import("node:fs")).statSync(full).size;
                if (size > 45 * 1024 * 1024) {
                  await ack(t("ls_file_too_big"));
                  return;
                }
                await ack(t("ls_sending"));
                await telegram
                  .sendDocument(chatId, full, { messageThreadId: cq.message.message_thread_id })
                  .catch((error) => {
                    log("WARN", "ls download", safe(error));
                  });
                return;
              }
              if (payload.startsWith("lsa:")) {
                // lsa:<key> — arm the stored text file as the next attachment.
                const key = payload.slice(4);
                const rel = lsKeys.get(key);
                const menuSession = cq.message?.message_thread_id !== undefined ? topicStore?.sessionOf(cq.message.message_thread_id) : undefined;
                const sessionID = menuSession ?? targetSession();
                const directory = await directoryOf(sessionID);
                if (rel === undefined) {
                  await ack(t("ls_stale"));
                  return;
                }
                if (!sessionID || !directory) {
                  await ack(t("ls_file_missing"));
                  return;
                }
                const full = safeResolve(directory, rel);
                if (!full || !existsSync(full)) {
                  await ack(t("ls_file_gone"));
                  return;
                }
                const fs = await import("node:fs");
                const size = fs.statSync(full).size;
                const name = full.split(/[\\/]/).pop() ?? t("fallback_file_name");
                if (!isTextLike(name, "", Buffer.alloc(0))) {
                  await ack(t("ls_binary"));
                  return;
                }
                if (size > 200 * 1024) {
                  await ack(t("ls_too_big_attach"));
                  return;
                }
                const content = decodeText(fs.readFileSync(full));
                pendingAttach.set(sessionID, { uri: `data:text/plain;filename="${encodeURIComponent(name)}";base64,${Buffer.from(content, "utf8").toString("base64")}`, name });
                await ack(t("ls_attached"));
                return;
              }
              if (payload.startsWith("wtnew:")) {
                // wtnew:<key> — open a new session in that worktree.
                const dir = lsKeys.get(payload.slice(6));
                if (dir === undefined) {
                  await ack(t("worktree_stale"));
                  return;
                }
                await ack(t("worktree_opening"));
                try {
                  const created = await forms.request<{ id?: string }>("POST", "/session", { location: { directory: dir } });
                  if (!created?.id) throw new Error(t("err_no_id"));
                  const name = dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
                  if (cq.message) {
                    await telegram
                      .sendMessage(
                        cq.message.chat.id,
                        t("new_session_bare", { id: created.id.slice(0, 22), name: escapeHtml(name) }),
                        { parseMode: "HTML", messageThreadId: cq.message.message_thread_id },
                      )
                      .catch(() => undefined);
                  }
                } catch (error) {
                  log("WARN", "worktree session", safe(error));
                  await ack(t("worktree_open_fail"));
                }
                return;
              }
              if (payload.startsWith("perm2:")) {
                // Real contract (from @opencode/client): POST to
                // /session/{sid}/permission/{requestID}/reply with
                // { decision: "once" | "always" | "reject" } — and a 204
                // with an empty body IS the success, so only a throw counts.
                const [, outcome, requestId] = payload.split(":");
                const req = permissionRequests.get(requestId);
                if (!req) { await ack(t("perm_already_resolved")); return; }
                permissionRequests.delete(requestId);
                const decision = outcome === "always" ? "always" : outcome === "ok" ? "once" : "reject";
                await ack(decision === "reject" ? t("perm_rejected") : decision === "always" ? t("perm_always") : t("perm_once_ok"));
                if (cq.message) {
                  const label = decision === "reject"
                    ? t("perm_rejected_edit")
                    : decision === "always"
                      ? t("perm_always_edit")
                      : t("perm_once_edit");
                  await telegram.editMessageText(cq.message.chat.id, cq.message.message_id, label, { parseMode: "HTML" }).catch(() => undefined);
                }
                if (await forms.connect()) {
                  try {
                    await forms.request(
                      "POST",
                      "/session/" + encodeURIComponent(req.sessionID) + "/permission/" + encodeURIComponent(requestId) + "/reply",
                      { decision },
                    );
                    log("INFO", "permiso resuelto desde TG: " + decision);
                  } catch (error) { log("WARN", "perm resolve", safe(error)); }
                }
                return;
              }
              if (payload.startsWith("form:")) {
                // form:<fieldIndex>:<optionIndex>:<formID> — the id rides last so
                // a ':' inside it cannot shift the parse.
                log("INFO", `callback form de ${String(from)}: ${payload.slice(0, 80)} (msg ${String(cq.message?.message_id ?? "?")})`);
                const parts = payload.split(":");
                const fieldIndex = Number(parts[1]);
                const optionIndex = Number(parts[2]);
                const formID = parts.slice(3).join(":");
                const entry = formID ? openForms.get(formID) : undefined;
                if (!entry) {
                  await ripDeadButtons(formID);
                  return;
                }
                if (entry.settled) {
                  await ack(t("form_already_answered"));
                  return;
                }
                const choice = entry.choices.find((c) => c.fieldIndex === fieldIndex);
                const option = choice?.options[optionIndex];
                if (choice && option) {
                  // Multi-question forms accumulate one field at a time and
                  // only settle when every option-bearing field is answered —
                  // a single-question form settles immediately as it always did.
                  const partial = answerFor(choice, option);
                  if (entry.choices.length === 1) {
                    const result = await settleForm(entry, partial, option.label);
                    await ack(
                      result === "ok"
                        ? t("form_settle_ok")
                        : result === "already"
                          ? t("form_settle_already")
                          : result === "dry"
                            ? t("form_settle_dry")
                            : t("form_settle_fail"),
                    );
                  } else {
                    entry.answers = mergeAnswer(entry.answers, partial);
                    if (formComplete(entry.choices, entry.answers)) {
                      const chosen = formatFullAnswer(entry.choices, entry.answers);
                      const result = await settleForm(entry, entry.answers, chosen);
                      await ack(
                        result === "ok"
                          ? t("form_settle_ok")
                          : result === "already"
                            ? t("form_settle_already")
                            : t("form_settle_fail"),
                      );
                    } else {
                      await rerenderForm(entry);
                      const done = entry.choices.filter((c) => entry.answers[c.fieldKey] !== undefined).length;
                      await ack(t("form_progress", { done, total: entry.choices.length }));
                    }
                  }
                } else {
                  log("WARN", `callback form sin opción: field=${parts[1]} option=${parts[2]} en ${formID}`);
                  await ack(t("form_invalid_option"));
                }
                return;
              }
              if (payload.startsWith("formfree:")) {
                // "✏️ Otra respuesta": arm (or disarm) the next thread message
                // as a free-text answer.
                const formID = payload.slice("formfree:".length);
                const entry = formID ? openForms.get(formID) : undefined;
                if (!entry) {
                  await ripDeadButtons(formID);
                  return;
                }
                if (entry.settled) {
                  await ack(t("form_already_answered"));
                  return;
                }
                entry.freeText = !entry.freeText;
                await ack(
                  entry.freeText
                    ? t("form_freetext_on")
                    : t("form_freetext_off"),
                );
                return;
              }
              if (payload.startsWith("menu:")) {
                await ack();
                if (payload === "menu:close" && cq.message) {
                  await telegram.deleteMessage(cq.message.chat.id, cq.message.message_id).catch(() => undefined);
                }
                return;
              }
              if (payload.startsWith("loc:")) {
                // loc:<code> — the picker's tap. Switch and answer in the
                // language just chosen: the ack IS the proof it took.
                const code = payload.slice(4);
                if (!setLocale(code)) {
                  await ack(t("locale_unknown", { wanted: escapeHtml(code), available: availableLocales().join(", ") }));
                  return;
                }
                await ack(t("locale_switched", { locale: code }));
                if (cq.message) {
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, t("locale_switched", { locale: code }), {
                      parseMode: "HTML",
                    })
                    .catch(() => undefined);
                }
                return;
              }
              if (payload.startsWith("cmd:")) {
                const name = payload.slice(4);
                await ack();
                const thread = cq.message?.message_thread_id;
                const menuSession = thread !== undefined ? topicStore?.sessionOf(thread) : undefined;
                // The menu is ephemeral: close it and let the command answer.
                if (cq.message) {
                  await telegram.deleteMessage(cq.message.chat.id, cq.message.message_id).catch(() => undefined);
                }
                await handleCommand(name, "", menuSession);
                return;
              }
              if (payload.startsWith("mpv:")) {
                const state = modelCards.get(cq.message?.message_id);
                const prov = state?.providers[Number(payload.slice(4))];
                if (!state || !prov) {
                  await ack(t("models_stale"));
                  return;
                }
                state.chosen = prov.id;
                state.search = "";
                if (cq.message) {
                  const { text, keyboard } = modelPickerPage(state, 0);
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, text, {
                      parseMode: "HTML",
                      replyMarkup: { inline_keyboard: keyboard },
                    })
                    .catch((error) => log("WARN", "model picker", safe(error)));
                }
                await ack();
                return;
              }
              if (payload.startsWith("mpb:")) {
                const state = modelCards.get(cq.message?.message_id);
                if (!state) {
                  await ack(t("models_stale"));
                  return;
                }
                state.chosen = undefined;
                state.search = "";
                state.pendingVariant = undefined;
                if (cq.message) {
                  const { text, keyboard } = modelProviderPage(state);
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, text, {
                      parseMode: "HTML",
                      replyMarkup: { inline_keyboard: keyboard },
                    })
                    .catch((error) => log("WARN", "model picker", safe(error)));
                }
                await ack();
                return;
              }
              if (payload.startsWith("mp:")) {
                const state = modelCards.get(cq.message?.message_id);
                if (!state) {
                  await ack(t("models_stale"));
                  return;
                }
                if (payload !== "mp:noop" && cq.message) {
                  const page = Number(payload.slice(3));
                  const { text, keyboard } = modelPickerPage(state, Number.isFinite(page) ? page : 0);
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, text, {
                      parseMode: "HTML",
                      replyMarkup: { inline_keyboard: keyboard },
                    })
                    .catch((error) => log("WARN", "model picker", safe(error)));
                }
                await ack();
                return;
              }
              if (payload.startsWith("mpk:")) {
                const state = modelCards.get(cq.message?.message_id);
                const chosen = state?.items[Number(payload.slice(4))];
                const target = state?.target;
                // Wizard mode: the pick becomes the task's model, not a switch.
                if (state?.taskMode && taskWizard && chosen) {
                  const tsession = cq.message?.message_thread_id !== undefined ? topicStore?.sessionOf(cq.message.message_thread_id) : undefined;
                  // Bare modelID, no provider prefix: `providerID` already
                  // travels beside it and a double prefix would render as
                  // "nvidia/nvidia/…" everywhere the task is listed.
                  const bareID =
                    chosen.modelID ?? (chosen.id.startsWith(`${chosen.providerID}/`) ? chosen.id.slice(chosen.providerID.length + 1) : chosen.id);
                  taskWizard.model = { id: bareID, providerID: chosen.providerID };
                  taskWizard.step = "type";
                  writeDraft(taskWizard);
                  modelCards.drop(cq.message?.message_id);
                  await ack(t("models_chosen", { name: chosen.name ?? chosen.id }));
                  if (cq.message) {
                    await telegram
                      .editMessageText(cq.message.chat.id, cq.message.message_id, t("model_set_short", { id: escapeHtml(chosen.id) }), { parseMode: "HTML" })
                      .catch(() => undefined);
                  }
                  await wizardAsk(tsession);
                  return;
                }
                if (!chosen || !target) {
                  await ack(t("models_stale"));
                  return;
                }
                // If the model supports reasoning-effort levels, route to the
                // variant step first (the model is applied only after a variant
                // is tapped; a model without variants applies directly).
                if ((chosen.variants ?? []).length > 0 && cq.message) {
                  state.pendingVariant = chosen;
                  state.currentVariant = state.currentVariant;
                  const { text, keyboard } = modelPickerPage(state, 0);
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, text, {
                      parseMode: "HTML",
                      replyMarkup: { inline_keyboard: keyboard },
                    })
                    .catch((error) => log("WARN", "model reasoning picker", safe(error)));
                  await ack();
                  return;
                }
                if (!(await requireApiAck())) return;
                try {
                  await forms.request("POST", `/session/${encodeURIComponent(target)}/model`, {
                    model: { id: chosen.id, providerID: chosen.providerID },
                  });
                  if (cq.message) {
                    await telegram
                      .editMessageText(
                        cq.message.chat.id,
                        cq.message.message_id,
                        t("model_set_named", { name: escapeHtml(chosen.name ?? chosen.id), id: escapeHtml(chosen.id) }),
                        { parseMode: "HTML" },
                      )
                      .catch(() => undefined);
                  }
                  await ack(t("models_changed"));
                  // A settled pick must not be re-applied by a second tap on
                  // the same card.
                  modelCards.drop(cq.message?.message_id);
                } catch (error) {
                  log("WARN", "model set", safe(error));
                  await ack(t("models_change_fail"));
                }
                return;
              }
              if (payload.startsWith("mpr:")) {
                // mpr:<variant> — apply the pending model with its variant.
                const state = modelCards.get(cq.message?.message_id);
                const model = state?.pendingVariant;
                const target = state?.target;
                const variant = payload.slice(4);
                if (!model || !target || !variant) {
                  await ack(t("models_stale"));
                  return;
                }
                if (!(await requireApiAck())) return;
                try {
                  await forms.request("POST", `/session/${encodeURIComponent(target)}/model`, {
                    model: { id: model.id, providerID: model.providerID, variant },
                  });
                  if (cq.message) {
                    await telegram
                      .editMessageText(
                        cq.message.chat.id,
                        cq.message.message_id,
                        t("model_set_named", { name: escapeHtml(model.name ?? model.id), id: escapeHtml(model.id) + ` (${escapeHtml(variant)})` }),
                        { parseMode: "HTML" },
                      )
                      .catch(() => undefined);
                  }
                  await ack(t("models_changed"));
                  modelCards.drop(cq.message?.message_id);
                } catch (error) {
                  log("WARN", "model variant set", safe(error));
                  await ack(t("models_change_fail"));
                }
                return;
              }
              if (payload.startsWith("skl:")) {
                const index = Number(payload.slice(4));
                const item = skillItems[index];
                const state = cq.message ? skillPicks.get(cq.message.message_id) : undefined;
                if (!item || !state) {
                  await ack(t("skills_stale"));
                  return;
                }
                const wasOn = state.chosen.has(index);
                if (wasOn) state.chosen.delete(index);
                else state.chosen.set(index, item);
                state.armedAt = Date.now();
                if (cq.message && state.chosen.size <= 60) {
                  const { text, keyboard } = skillRenderer(state);
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, text, {
                      parseMode: "HTML",
                      replyMarkup: { inline_keyboard: keyboard },
                    })
                    .catch(() => undefined);
                }
                await ack(wasOn ? t("skill_toggled_off", { name: item.name }) : t("skill_toggled_on", { name: item.name }));
                return;
              }
              if (payload === "skc:ok") {
                const state = cq.message ? skillPicks.get(cq.message.message_id) : undefined;
                if (!state) {
                  await ack(t("skills_stale"));
                  return;
                }
                if (state.chosen.size === 0) {
                  await ack(t("skills_confirm_none"));
                  return;
                }
                skillPicks.delete(cq.message!.message_id);
                skillPick = { chosen: state.chosen, armedAt: Date.now(), threadId: state.threadId };
                const names = [...state.chosen.values()].map((c) => c.name).join(", ");
                if (cq.message) {
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, t("skills_confirmed", { n: state.chosen.size, names }), {
                      parseMode: "HTML",
                    })
                    .catch(() => undefined);
                }
                await ack();
                return;
              }
              if (payload === "skc:cancel") {
                if (cq.message) skillPicks.delete(cq.message.message_id);
                if (cq.message) {
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, t("skills_cancelled"), {
                      parseMode: "HTML",
                    })
                    .catch(() => undefined);
                }
                await ack();
                return;
              }
              if (payload.startsWith("up:cd:")) {
                // up:cd:<key>:<name> — enter a subfolder, or ".." to go up.
                const parts = payload.split(":");
                const key = parts[2];
                const cwd = uploadKeys.get(key);
                if (!cwd) {
                  await ack(t("upload_stale"));
                  return;
                }
                const next = parts.slice(3).join(":") === ".." ? "" : parts.slice(3).join(":");
                uploadCards.drop(cq.message!.message_id);
                await uploadBrowse(cwd, next, undefined, cq.message!.message_id);
                await ack();
                return;
              }
              if (payload === "up:cancel") {
                uploadCards.drop(cq.message!.message_id);
                if (cq.message) {
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, t("upload_cancelled"), {
                      parseMode: "HTML",
                    })
                    .catch(() => undefined);
                }
                await ack();
                return;
              }
              if (payload.startsWith("up:sel:")) {
                const parts = payload.split(":");
                const key = parts[2];
                const cwd = uploadKeys.get(key);
                if (!cwd) {
                  await ack(t("upload_stale"));
                  return;
                }
                const chatKey = String(cq.message?.chat.id);
                uploadDestino.set(chatKey, cwd);
                uploadCards.drop(cq.message!.message_id);
                if (cq.message) {
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, t("upload_folder_selected", { path: escapeHtml(cwd) }), {
                      parseMode: "HTML",
                    })
                    .catch(() => undefined);
                }
                await ack(t("upload_confirmed"));
                return;
              }
              if (payload.startsWith("task:")) {
                const [, action, arg] = payload.split(":");
                const task = arg !== undefined && arg !== "save" && arg !== "cancel" ? readTasks().find((t) => t.id === arg) : undefined;
                if (action === "proj") {
                  const chosen = projectCards.get(cq.message?.message_id)?.[Number(arg)];
                  const tsession = cq.message?.message_thread_id !== undefined ? topicStore?.sessionOf(cq.message.message_thread_id) : undefined;
                  if (taskWizard && chosen) {
                    projectCards.drop(cq.message?.message_id);
                    taskWizard.directory = chosen.directory;
                    taskWizard.directoryName = chosen.name;
                    taskWizard.step = "model";
                    writeDraft(taskWizard);
                    await ack();
                    if (cq.message) {
                      await telegram
                        .editMessageText(cq.message.chat.id, cq.message.message_id, "(3/6) \u{1F4C1} " + escapeHtml(chosen.name), { parseMode: "HTML" })
                        .catch(() => undefined);
                    }
                    await wizardAsk(tsession);
                  } else {
                    await ack(t("newtask_stale"));
                  }
                  return;
                }
                if (action === "model") {
                  const tsession = cq.message?.message_thread_id !== undefined ? topicStore?.sessionOf(cq.message.message_thread_id) : undefined;
                  if (!taskWizard) { await ack(t("newtask_stale")); return; }
                  if (arg === "default") taskWizard.model = undefined;
                  // "inherit" already pre-loaded the session's model in the ask.
                  taskWizard.step = "type";
                  writeDraft(taskWizard);
                  await ack(arg === "pick" ? t("models_pick_prompt") : t("models_picked_ack"));
                  if (arg === "pick") {
                    // Reuse the /models mirror: desktop-shown models only.
                    if (!(await requireApiAck())) return;
                    const [all, providers] = await Promise.all([
                      forms.request<Array<{ id: string; modelID?: string; providerID: string; name?: string; enabled?: boolean; status?: string }>>("GET", "/model").catch(() => undefined),
                      forms.request<Array<{ id?: string; name?: string; activation?: string }>>("GET", "/provider").catch(() => undefined),
                    ]);
                    const provNames = new Map(
                      (Array.isArray(providers) ? providers : []).filter((p) => p.id !== undefined).map((p) => [p.id as string, p.name ?? (p.id as string)]),
                    );
                    const toggles = await desktopVisibleModels();
                    const showKeys = new Set<string>();
                    if (toggles.length > 0) {
                      for (const tg of toggles) if (tg.visible) showKeys.add(tg.providerID + "\u0000" + tg.modelID);
                    } else {
                      for (const p of configProviders()) {
                        for (const m of p.models) if (!m.disabled) showKeys.add(p.id + "\u0000" + m.key);
                      }
                    }
                    // Same last resort as /models: without desktop state and
                    // without config providers, offer what the server publishes.
                    if (showKeys.size === 0 && Array.isArray(all)) {
                      for (const x of all) showKeys.add(x.providerID + "\u0000" + (x.modelID ?? x.id));
                    }
                    const byKey = new Map((Array.isArray(all) ? all : []).map((x) => [x.providerID + "\u0000" + (x.modelID ?? x.id), x]));
                    const items: Array<{ id: string; modelID?: string; providerID: string; name?: string; enabled?: boolean; status?: string }> = [];
                    for (const key of showKeys) {
                      const known = byKey.get(key);
                      if (known) items.push(known);
                      else {
                        const [pid, modelID] = key.split("\u0000");
                        if (modelID) items.push({ id: pid + "/" + modelID, modelID, providerID: pid });
                      }
                    }
                    items.sort((a, b) => a.id.localeCompare(b.id));
                    const wizardPicker: ModelPicker = {
                      target: tsession ?? "",
                      items,
                      providers: [...new Set(items.map((m) => m.providerID))].map((pid) => ({ id: pid, name: provNames.get(pid) ?? pid })).sort((a, b) => a.name.localeCompare(b.name)),
                      search: "",
                      taskMode: true,
                    };
                    if (cq.message && chatId !== undefined) {
                      const { text, keyboard } = modelProviderPage(wizardPicker);
                      modelCards.set(cq.message.message_id, wizardPicker);
                      await telegram
                        .editMessageText(cq.message.chat.id, cq.message.message_id, text, { parseMode: "HTML", replyMarkup: { inline_keyboard: keyboard } })
                        .catch(() => undefined);
                    }
                  } else {
                    await wizardAsk(tsession);
                  }
                  return;
                }
                if (action === "stype") {
                  const type = arg as TaskSchedule["type"];
                  const tsession = cq.message?.message_thread_id !== undefined ? topicStore?.sessionOf(cq.message.message_thread_id) : undefined;
                  if (!taskWizard || !type) { await ack(t("newtask_stale")); return; }
                  taskWizard.scheduleType = type;
                  taskWizard.step = "detail";
                  writeDraft(taskWizard);
                  await ack();
                  await wizardAsk(tsession);
                  return;
                }
                if (action === "save") {
                  if (!taskWizard || !taskWizard.schedule || !taskWizard.directory) { await ack(t("newtask_stale")); return; }
                  const task: Task = {
                    id: newTaskId(),
                    name: taskWizard.name,
                    prompt: taskWizard.prompt,
                    directory: taskWizard.directory,
                    ...(taskWizard.model ? { model: taskWizard.model } : {}),
                    schedule: taskWizard.schedule,
                    enabled: true,
                    createdAt: Date.now(),
                    nextRun: nextRunOf(taskWizard.schedule),
                    lastRun: 0,
                    lastStatus: "",
                  };
                  const all = readTasks();
                  all.push(task);
                  writeTasks(all);
                  taskWizard = undefined;
                  clearDraft();
                  await ack(t("newtask_created"));
                  if (cq.message) {
                    const when = fmtDateTime(task.nextRun);
                    await telegram
                      .editMessageText(cq.message.chat.id, cq.message.message_id, t("task_created_card", { name: escapeHtml(task.name), when: escapeHtml(when) }), { parseMode: "HTML" })
                      .catch(() => undefined);
                  }
                  return;
                }
                if (action === "cancel") {
                  taskWizard = undefined;
                  await ack(t("cancelled"));
                  if (cq.message) {
                    await telegram.deleteMessage(cq.message.chat.id, cq.message.message_id).catch(() => undefined);
                  }
                  return;
                }
                if (!task) { await ack(t("tasks_gone")); return; }
                if (!(await requireApiAck())) return;
                if (action === "view") {
                  await ack();
                  if (cq.message) {
                    const when = new Date(task.nextRun).toLocaleString("es-AR");
                    await telegram
                      .editMessageText(
                        cq.message.chat.id,
                        cq.message.message_id,
                        "\u23F0 <b>" + escapeHtml(task.name) + "</b> " + (task.enabled ? "\u{1F7E2}" : "\u26AA") + "\n" +
                          "\u{1F4CB} " + escapeHtml(task.prompt.slice(0, 300)) + "\n" +
                          "\u{1F4C1} " + escapeHtml(task.directory) + "\n" +
                          t("task_next_at", { schedule: escapeHtml(formatSchedule(task.schedule)), when: escapeHtml(when) }) + "\n" +
                          t("task_last_at", { status: task.lastRun > 0 ? escapeHtml(task.lastStatus || t("task_no_status")) : t("task_never") }),
                        { parseMode: "HTML",
                          replyMarkup: { inline_keyboard: [
                            [{ text: t("btn_run_now"), callback_data: "task:run:" + task.id }, { text: task.enabled ? t("btn_task_disable") : t("btn_task_enable"), callback_data: "task:toggle:" + task.id }],
                            [{ text: "\u270F\uFE0F Prompt", callback_data: "task:prompt:" + task.id }],
                            [{ text: t("btn_delete"), callback_data: "task:del:" + task.id }, { text: "\u2B05", callback_data: "task:back" }],
                          ] } },
                      )
                      .catch(() => undefined);
                  }
                  return;
                }
                if (action === "prompt") {
                  // Arm the edit: the next text in this thread becomes the
                  // task's new prompt (checked with a 10-minute window).
                  await ack(t("newtask_prompting"));
                  taskPromptEdit = { id: task.id, name: task.name, threadId: cq.message?.message_thread_id, armedAt: Date.now() };
                  if (cq.message) {
                    await telegram
                      .sendMessage(
                        cq.message.chat.id,
                        "\u270F\uFE0F " + t("task_prompt_card", { name: escapeHtml(task.name), current: escapeHtml(task.prompt.slice(0, 500)) }),
                        { parseMode: "HTML", messageThreadId: cq.message.message_thread_id },
                      )
                      .catch((error) => log("WARN", "task prompt arm", safe(error)));
                  }
                  return;
                }
                if (action === "run") {
                  await ack(t("ack_running_plain"));
                  try {
                    await runTaskNow(task);
                    const all = readTasks();
                    const x = all.find((t) => t.id === task.id);
                    // "en curso" here too: the turn's real outcome arrives via
                    // the session.idle / session.execution.failed handlers.
                    if (x) { x.lastRun = Date.now(); x.lastStatus = "en curso"; writeTasks(all); }
                  } catch (error) {
                    log("WARN", "task run", safe(error));
                    const all = readTasks();
                    const x = all.find((t) => t.id === task.id);
                    if (x) { x.lastStatus = String(error).slice(0, 200); writeTasks(all); }
                    await ack(t("newtask_run_fail"));
                  }
                  return;
                }
                if (action === "toggle") {
                  const all = readTasks();
                  const x = all.find((t) => t.id === task.id);
                  if (x) {
                    x.enabled = !x.enabled;
                    if (x.enabled) x.nextRun = nextRunOf(x.schedule);
                    writeTasks(all);
                    await ack(x.enabled ? t("task_on") : t("task_off"));
                  } else await ack(t("gone"));
                  return;
                }
                if (action === "del") {
                  writeTasks(readTasks().filter((t) => t.id !== task.id));
                  await ack(t("newtask_deleted"));
                  if (cq.message) {
                    await telegram.deleteMessage(cq.message.chat.id, cq.message.message_id).catch(() => undefined);
                  }
                  return;
                }
                if (action === "back") {
                  await ack();
                  if (cq.message) {
                    const list = readTasks();
                    const keyboard = list.map((t) => [{ text: t.name.slice(0, 24) + (t.enabled ? "" : " (off)"), callback_data: "task:view:" + t.id }]);
                    await telegram
                      .editMessageText(cq.message.chat.id, cq.message.message_id, t("tasks_list_back", { n: list.length }), { parseMode: "HTML", replyMarkup: { inline_keyboard: keyboard } })
                      .catch(() => undefined);
                  }
                  return;
                }
                await ack(t("action_unknown"));
                return;
              }
              if (payload.startsWith("ib:")) {
                // Inbox item buttons: reorder, steer, cancel, replace — the
                // same handle the desktop gives its pending-message list.
                // The state is THIS message's card: a /queue opened in
                // another thread never rebinds these buttons.
                const [, action, indexText] = payload.split(":");
                const index = Number(indexText);
                const card = inboxCards.get(cq.message?.message_id);
                const session = card?.session;
                if (!card || !session) {
                  await ack(t("queue_stale"));
                  return;
                }
                if (!(await requireApiAck())) return;
                const rerender = async (): Promise<void> => {
                  if (!cq.message) return;
                  const { text, keyboard } = renderInboxList(card);
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, text, {
                      parseMode: "HTML",
                      replyMarkup: { inline_keyboard: keyboard },
                    })
                    .catch((error) => log("WARN", "inbox render", safe(error)));
                };
                if (action === "order") {
                  // Replay the arranged sequence: cancel the pending items on
                  // the server, then steer each text back in exactly this
                  // order — the agent receives them in the user's arrangement.
                  const ordered = [...card.items];
                  for (const entry of ordered) {
                    await forms
                      .request("DELETE", `/session/${encodeURIComponent(session)}/inbox/${encodeURIComponent(entry.id)}`)
                      .catch((error) => log("WARN", "inbox order cancel", safe(error)));
                  }
                  for (const entry of ordered) {
                    await forms
                      .request("POST", `/session/${encodeURIComponent(session)}/prompt`, { text: entry.text, delivery: "steer" })
                      .catch((error) => log("WARN", "inbox order send", safe(error)));
                  }
                  await ack(t("queue_sent_ack", { n: ordered.length }));
                  if (cq.message) {
                    await telegram
                      .editMessageText(cq.message.chat.id, cq.message.message_id, t("queue_sent_card", { n: ordered.length }), { parseMode: "HTML" })
                      .catch(() => undefined);
                  }
                  inboxCards.drop(cq.message?.message_id);
                  return;
                }
                const item = card.items[index];
                if (!item) {
                  await ack(t("queue_stale"));
                  return;
                }
                if (action === "up" || action === "down") {
                  const to = action === "up" ? index - 1 : index + 1;
                  if (to >= 0 && to < card.items.length) {
                    const [moved] = card.items.splice(index, 1);
                    card.items.splice(to, 0, moved);
                    await rerender();
                  }
                  await ack(t("queue_reordered"));
                  return;
                }
                if (action === "steer") {
                  try {
                    // A 204/empty body is the normal answer for this PATCH:
                    // the item leaving the inbox IS the success, not the
                    // body. Only a thrown non-2xx is a real "could not".
                    await forms.request(
                      "PATCH",
                      `/session/${encodeURIComponent(session)}/inbox/${encodeURIComponent(item.id)}`,
                      { delivery: "steer" },
                    );
                    await ack(t("queue_steered"));
                  } catch (error) {
                    log("WARN", "inbox steer", safe(error));
                    await ack(t("queue_steer_fail", { detail: String((error as Error).message).slice(0, 120) }));
                  }
                  return;
                }
                if (action === "cancel") {
                  await forms
                    .request("DELETE", `/session/${encodeURIComponent(session)}/inbox/${encodeURIComponent(item.id)}`)
                    .catch((error) => log("WARN", "inbox cancel", safe(error)));
                  card.items.splice(index, 1);
                  if (card.items.length === 0) {
                    inboxCards.drop(cq.message?.message_id);
                    if (cq.message) {
                      await telegram
                        .editMessageText(cq.message.chat.id, cq.message.message_id, t("inbox_emptied"), { parseMode: "HTML" })
                        .catch(() => undefined);
                    }
                    await ack(t("cancelled"));
                  } else {
                    await rerender();
                    await ack(t("cancelled"));
                  }
                  return;
                }
                if (action === "edit") {
                  inboxEdit = { id: item.id, text: item.text, session };
                  await ack(t("replace_armed", { text: item.text.slice(0, 60) }));
                  return;
                }
                await ack(t("action_unknown"));
                return;
              }
              if (payload.startsWith("uap:") || payload.startsWith("uan:")) {
                // The /unarchive recovery picker: a row wakes its session, the
                // arrows page the list. The state rides on this message only.
                const card = archiveCards.get(cq.message?.message_id);
                if (!card) {
                  await ack(t("unarchive_stale"));
                  return;
                }
                if (payload === "uan:noop") {
                  // The page counter is not a button to press.
                  await ack();
                  return;
                }
                if (payload.startsWith("uan:") && cq.message) {
                  const page = Number(payload.slice(4));
                  card.page = Number.isFinite(page) ? page : 0;
                  const { text, keyboard } = archivePage(card.rows, card.page);
                  await telegram
                    .editMessageText(cq.message.chat.id, cq.message.message_id, text, {
                      parseMode: "HTML",
                      replyMarkup: { inline_keyboard: keyboard },
                    })
                    .catch((error) => log("WARN", "unarchive picker", safe(error)));
                  await ack();
                  return;
                }
                const row = card.rows[Number(payload.slice(4))];
                if (!row) {
                  await ack(t("unarchive_stale"));
                  return;
                }
                const title = row.title || t("no_title");
                // Drop BEFORE waking: a double tap must not wake it twice.
                archiveCards.drop(cq.message?.message_id);
                await ack(t("unarchive_waking", { title: escapeHtml(title) }));
                if (!(await requireApiAck())) return;
                const note = t(await unarchiveSession(row.id));
                if (cq.message) {
                  await telegram
                    .editMessageText(
                      cq.message.chat.id,
                      cq.message.message_id,
                      t("unarchive_pick_done", { title: escapeHtml(title), note }),
                      { parseMode: "HTML" },
                    )
                    .catch((error) => log("WARN", "unarchive picker", safe(error)));
                }
                return;
              }
              if (payload.startsWith("np:") || payload === "npn:") {
                // The /new picker: a project to open the titled session in, or
                // "new project" to ask for the folder name.
                const card = newProjectCards.get(cq.message?.message_id);
                if (!card) {
                  await ack(t("projects_stale"));
                  return;
                }
                const originThread = cq.message?.message_thread_id;
                if (payload === "npn:") {
                  newProjectCards.drop(cq.message?.message_id);
                  const base = card.items[0]?.directory;
                  if (!base) {
                    await ack(t("projects_stale"));
                    return;
                  }
                  projectAsk = { title: card.title, parent: dirname(base), threadId: originThread, armedAt: Date.now() };
                  await ack();
                  await telegram
                    .sendMessage(
                      cq.message?.chat?.id ?? chatId ?? 0,
                      t("new_project_ask", { parent: escapeHtml((base.split(/[\\/]/).filter(Boolean).pop() ?? base) as string) }),
                      { parseMode: "HTML", messageThreadId: originThread },
                    )
                    .catch(() => undefined);
                  return;
                }
                const chosen = card.items[Number(payload.slice(3))];
                if (!chosen) {
                  await ack(t("projects_stale"));
                  return;
                }
                // Drop BEFORE creating: a double tap must not open two sessions.
                newProjectCards.drop(cq.message?.message_id);
                await ack(t("new_opening"));
                if (!(await requireApiAck())) return;
                try {
                  const born = await bornSession(chosen.directory, card.title, originThread);
                  if (born) {
                    await offerModelPicker(born.id, chosen.directory, card.title, chosen.name, born.tid ?? originThread);
                  }
                  if (cq.message) {
                    await telegram
                      .editMessageText(
                        cq.message.chat.id,
                        cq.message.message_id,
                        t("new_picker_done", { title: escapeHtml(card.title), project: escapeHtml(chosen.name) }),
                        { parseMode: "HTML" },
                      )
                      .catch(() => undefined);
                  }
                } catch (error) {
                  log("WARN", "new session", safe(error));
                  await ack(t("session_create_fail"));
                }
                return;
              }
              if (payload.startsWith("proj:")) {
                const chosen = projectCards.get(cq.message?.message_id)?.[Number(payload.slice(5))];
                if (!chosen) {
                  await ack(t("projects_stale"));
                  return;
                }
                if (!(await requireApiAck())) return;
                try {
                  const created = await forms.request<{ id?: string }>("POST", "/session", {
                    location: { directory: chosen.directory },
                  });
                  if (!created?.id) {
                    await ack(t("session_create_fail"));
                    return;
                  }
                  const id = created.id;
                  log("INFO", `sesi\u00f3n nueva ${id.slice(0, 18)} en ${chosen.directory}`);
                  if (cq.message) {
                    await telegram
                      .editMessageText(
                        cq.message.chat.id,
                        cq.message.message_id,
                        t("projects_session_created", { id: id.slice(0, 22), name: escapeHtml(chosen.name), full: id }),
                        { parseMode: "HTML" },
                      )
                      .catch(() => undefined);
                  }
                  await ack(t("session_created"));
                } catch (error) {
                  log("WARN", "project session", safe(error));
                  await ack(t("session_create_fail"));
                }
                return;
              }              if (payload.startsWith("ag:")) {
                const card = agentCards.get(cq.message?.message_id);
                const chosen = card?.items[Number(payload.slice(3))];
                const target = card?.target;
                if (!chosen || !target) {
                  await ack(t("agents_stale"));
                  return;
                }
                if (!(await requireApiAck())) return;
                try {
                  await forms.request("POST", `/session/${encodeURIComponent(target)}/agent`, { agent: chosen.id });
                  if (cq.message) {
                    await telegram
                      .editMessageText(
                        cq.message.chat.id,
                        cq.message.message_id,
                        t("agent_set", { name: escapeHtml(chosen.name ?? chosen.id) }),
                        { parseMode: "HTML" },
                      )
                      .catch(() => undefined);
                  }
                  await ack(t("agents_changed"));
                } catch (error) {
                  log("WARN", "agent set", safe(error));
                  await ack(t("agents_change_fail"));
                }
                return;
              }
              if (payload.startsWith("perm:")) {
                await ack();
                const [, reqId, indexText] = payload.split(":");
                const index = Number(indexText);
                const entry = reqId === undefined ? undefined : pendingPermissions.get(reqId);
                const resolve = reqId === undefined ? undefined : permissionResolvers.get(reqId);
                if (entry && resolve) {
                  const option = entry.options[index];
                  pendingPermissions.delete(reqId);
                  permissionResolvers.delete(reqId);
                  if (option) {
                    resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
                    if (entry.messageId !== undefined) {
                      await telegram
                        .editMessageText(chatId ?? 0, entry.messageId, `\u2705 ${escapeHtml(option.name)}`, { parseMode: "HTML" })
                        .catch((error) => log("WARN", "perm edit", safe(error)));
                    }
                  } else {
                    resolve({ outcome: { outcome: "cancelled" } });
                  }
                }
                return;
              }
              if (payload.startsWith("lost:new:")) {
                // lost:new:<directory> — create a new session in the same
                // project the lost session belonged to.
                const directory = decodeURIComponent(payload.slice(9));
                if (!(await requireApiAck())) return;
                try {
                  const created = await forms.request<{ id?: string }>("POST", "/session", {
                    location: { directory },
                  });
                  if (!created?.id) {
                    await ack(t("lost_create_fail"));
                    return;
                  }
                  const id = created.id;
                  track(id);
                  const name = directory.split(/[\\/]/).filter(Boolean).pop() ?? directory;
                  if (cq.message) {
                    await telegram
                      .editMessageText(
                        cq.message.chat.id,
                        cq.message.message_id,
                        t("lost_reopened", { name: escapeHtml(name), id: id.slice(0, 22) }),
                        { parseMode: "HTML" },
                      )
                      .catch(() => undefined);
                  }
                  await ack(t("session_created"));
                } catch (error) {
                  log("WARN", "lost new session", safe(error));
                  await ack(t("lost_create_fail"));
                }
                return;
              }
              if (payload.startsWith("lost:retry:")) {
                // lost:retry:<sessionID> — can't resend the original prompt
                // from here; tell the user what to do.
                await ack(t("lost_retry_hint"));
                return;
              }
              if (payload === "lost:sessions") {
                await ack();
                await send(t("lost_use_command"));
                return;
              }
              await ack();
            }
          },
          (error) => log("WARN", "poll", safe(error)),
        )
        .catch((error) => log("ERROR", "longPoll", safe(error)));
    }

    /**
     * A `/reload` tears down the very instance that asked for it, so its
     * receipt can be lost mid-flight. The marker written before the POST is
     * the hand-off: whichever instance boots next and owns the chat finishes
     * the announcement (src/reload-notice.ts).
     */
    const announceReloadReceipt = async (): Promise<void> => {
      if (chatId === undefined) return;
      const notice = readFreshReloadNotice(chatId);
      if (!notice) return;
      clearReloadNotice();
      const receipt =
        notice.stage === "done" && notice.secs !== undefined
          ? t("reload_ok_boot", { secs: notice.secs.toFixed(1) })
          : t("reload_ok_reboot");
      await telegram
        .sendMessage(chatId, receipt, {
          parseMode: "HTML",
          ...(notice.threadId !== undefined ? { messageThreadId: notice.threadId } : {}),
        })
        .catch((error) => log("WARN", "reload receipt", safe(error)));
    };

    async function start(): Promise<void> {
      if (started) return;
      started = true;
      // A re-promoted instance may be reusing a transport stopped earlier —
      // the hand-over picks any live member, and its Telegram could be the
      // corpse that deposal left behind. Revive it before anything talks
      // through it, or setMyCommands fails with "aborted" and the mirror
      // stays silent while the seat is held (measured 2026-10-08).
      telegram.revive();
      if (!dry && chatId !== undefined) {
        await telegram
          .setCommandsEverywhere(commands, config.allowedUsers)
          .catch((error) => log("WARN", "setMyCommands", safe(error)));
      }
      renderer.start();
      startTaskTimer();
      startPoll();
      void announceReloadReceipt();
      log("INFO", `bot ${spec.name} listo (${config.mode})`);
    }

    async function stop(): Promise<void> {
      if (!started) return;
      started = false;
      log("INFO", `cleanup bot ${spec.name}`);
      renderer.stop();
      stopTaskTimer();
      // Await the transport first: its poll socket outlives the abort signal
      // by a beat, and a replacement leader starting inside that window
      // collides at Telegram with HTTP 409. Settling `poll` afterwards only
      // knows the loop exited, not that the socket closed.
      await telegram.stop();
      await poll;
      poll = undefined;
    }

    // The orchestrator owns leadership: it joins the bridge once and runs
    // every runtime's poll. This runtime surfaces exactly what the interface
    // promises — nothing else leaks out of the closure.
    return {
      spec,
      chatId,
      route,
      permissionCard,
      start,
      stop,
      alive: () => (dry ? true : telegram.pollAlive()),
      resyncOffset: () => telegram.resyncOffset(),
      send,
    };
  },
};

export default pluginExport;
