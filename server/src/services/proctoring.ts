import { get, getSetting, now, run } from '../db.js';

/*
 * Anti-cheating rules an administrator manages (Settings → Restrictions). Each rule has a mode:
 *   off       — nothing happens, the key or action works as usual;
 *   block     — the key or action does nothing and the student sees a short "not allowed" notice;
 *   violation — it counts as a violation: the first one warns, the second ends the attempt.
 * Keys are matched exactly ("Ctrl+A" does not match Ctrl+Shift+A). The client holds the key bindings
 * and labels; the server keeps the ids, the allowed modes and the defaults.
 */
export type RuleMode = 'off' | 'block' | 'violation' | 'log';
const ALL: RuleMode[] = ['off', 'block', 'violation'];
const NO_BLOCK: RuleMode[] = ['off', 'violation'];
/** Camera rules can also just be recorded: the times go to the result for the proctor, the student is not punished. */
const CAMERA: RuleMode[] = ['off', 'log', 'violation'];

export const PROCTOR_RULES: { id: string; kind: 'key' | 'event' | 'check'; modes: RuleMode[]; default: RuleMode }[] = [
  // Developer tools
  { id: 'key_f12', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_shift_i', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_shift_j', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_shift_c', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_shift_k', kind: 'key', modes: ALL, default: 'violation' },
  // Other shortcuts
  { id: 'key_ctrl_a', kind: 'key', modes: ALL, default: 'off' },
  { id: 'key_ctrl_p', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_s', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_u', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_f', kind: 'key', modes: ALL, default: 'off' },
  { id: 'key_ctrl_g', kind: 'key', modes: ALL, default: 'off' },
  { id: 'key_ctrl_h', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_j', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_o', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_ctrl_r', kind: 'key', modes: ALL, default: 'violation' },
  { id: 'key_f5', kind: 'key', modes: ALL, default: 'violation' },
  // The picture is taken by the system before the page hears the key: it can be punished, not prevented.
  { id: 'key_printscreen', kind: 'key', modes: NO_BLOCK, default: 'violation' },
  // Not keys
  { id: 'ev_context_menu', kind: 'event', modes: ALL, default: 'violation' },
  // The clipboard as a whole: every way to copy, cut or paste (Ctrl+C/X/V, Ctrl+Insert, Shift+Insert,
  // Shift+Delete, the menu, dragging). Blocked by default.
  { id: 'ev_clipboard', kind: 'event', modes: ALL, default: 'block' },
  { id: 'ev_window_blur', kind: 'event', modes: NO_BLOCK, default: 'violation' },
  { id: 'ev_tab_hidden', kind: 'event', modes: NO_BLOCK, default: 'violation' },
  // Camera (MediaPipe in the browser). Off by default; when one is on, the test needs a camera.
  { id: 'ev_face_missing', kind: 'event', modes: CAMERA, default: 'off' },
  { id: 'ev_face_multiple', kind: 'event', modes: CAMERA, default: 'off' },
  { id: 'ev_look_away', kind: 'event', modes: CAMERA, default: 'off' },
  // Identity check before a proctored test: the student's face is compared with their own Face ID.
  // 'block' means required (the attempt takes no answers until the face matches); 'off' skips it.
  { id: 'face_verify', kind: 'check', modes: ['off', 'block'], default: 'block' },
];
export const RULE_IDS = PROCTOR_RULES.map((r) => r.id) as [string, ...string[]];
const BY_ID = new Map(PROCTOR_RULES.map((r) => [r.id, r]));

export type RuleSet = Record<string, RuleMode>;

/** Camera rules: how many seconds a problem may last before it counts as a violation (the administrator sets them). */
export const LIMIT_DEFAULTS: Record<string, number> = { ev_face_missing: 5, ev_face_multiple: 2, ev_look_away: 5 };
export const LIMIT_MIN = 1;
export const LIMIT_MAX = 120;
export type Limits = Record<string, number>;

export function normalizeLimits(input: Record<string, unknown> | null | undefined): Limits {
  const out = { ...LIMIT_DEFAULTS };
  for (const [id, v] of Object.entries(input ?? {})) {
    if (id in LIMIT_DEFAULTS && Number.isInteger(v) && (v as number) >= LIMIT_MIN && (v as number) <= LIMIT_MAX) out[id] = v as number;
  }
  return out;
}

export function currentLimits(): Limits {
  try {
    return normalizeLimits(JSON.parse(getSetting('proctor_limits') || '{}'));
  } catch {
    return { ...LIMIT_DEFAULTS };
  }
}

/** Whether the student sees the small live camera picture during the test (the camera works either way). */
export const currentPreview = () => getSetting('proctor_cam_preview') !== '0';

/** What an attempt stores when it starts: the rules plus the camera time limits (`_limits`) and preview (`_preview`). */
export const rulesSnapshot = () => JSON.stringify({ ...currentRules(), _limits: currentLimits(), _preview: currentPreview() });

export function attemptPreview(snapshot: string | null | undefined): boolean {
  if (!snapshot) return currentPreview();
  try {
    return JSON.parse(snapshot)._preview !== false;
  } catch {
    return true;
  }
}

/** The camera time limits an attempt runs under (attempts from before limits existed get the defaults). */
export function attemptLimits(snapshot: string | null | undefined): Limits {
  if (!snapshot) return currentLimits();
  try {
    return normalizeLimits(JSON.parse(snapshot)._limits);
  } catch {
    return { ...LIMIT_DEFAULTS };
  }
}

export const defaultRules = (): RuleSet => Object.fromEntries(PROCTOR_RULES.map((r) => [r.id, r.default]));

/** Keeps only known rules and allowed modes; anything missing falls back to the default. */
export function normalizeRules(input: Record<string, unknown> | null | undefined): RuleSet {
  const out = defaultRules();
  for (const [id, mode] of Object.entries(input ?? {})) {
    const r = BY_ID.get(id);
    if (r && r.modes.includes(mode as RuleMode)) out[id] = mode as RuleMode;
  }
  return out;
}

export function currentRules(): RuleSet {
  try {
    return normalizeRules(JSON.parse(getSetting('proctor_rules') || '{}'));
  } catch {
    return defaultRules();
  }
}

export function rulesInfo() {
  const by = getSetting('proctor_rules_updated_by');
  return {
    catalog: PROCTOR_RULES.map(({ id, kind, modes, default: d }) => ({ id, kind, modes, default: d })),
    rules: currentRules(),
    limits: currentLimits(),
    camera_preview: currentPreview(),
    limit_defaults: LIMIT_DEFAULTS,
    limit_range: [LIMIT_MIN, LIMIT_MAX],
    updated_at: getSetting('proctor_rules_updated_at') || null,
    updated_by: by ? (get<{ name: string }>("SELECT first_name || ' ' || last_name AS name FROM users WHERE id = ?", Number(by))?.name ?? null) : null,
  };
}

/** Saves new modes and returns what changed (for the audit log). */
export function saveRules(next: RuleSet, userId: number, nextLimits: Limits = currentLimits(), nextPreview: boolean = currentPreview()) {
  const before = currentRules();
  const beforeLimits = currentLimits();
  const changed: Record<string, { from: RuleMode | number; to: RuleMode | number }> = {};
  for (const id of RULE_IDS) if (before[id] !== next[id]) changed[id] = { from: before[id], to: next[id] };
  const limitsChanged = Object.keys(LIMIT_DEFAULTS).some((id) => beforeLimits[id] !== nextLimits[id]);
  for (const id of Object.keys(LIMIT_DEFAULTS)) {
    if (beforeLimits[id] !== nextLimits[id]) changed[`${id}_seconds`] = { from: beforeLimits[id], to: nextLimits[id] };
  }
  if (nextPreview !== currentPreview()) changed.camera_preview = { from: Number(currentPreview()), to: Number(nextPreview) };
  const put = (k: string, v: string) =>
    run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', k, v);
  if (Object.keys(changed).length) {
    put('proctor_rules', JSON.stringify(next));
    if (limitsChanged) put('proctor_limits', JSON.stringify(nextLimits));
    put('proctor_cam_preview', nextPreview ? '1' : '0');
    put('proctor_rules_updated_at', now());
    put('proctor_rules_updated_by', String(userId));
  }
  return changed;
}

/** The rules an attempt runs under: frozen when it starts, so a change does not affect running tests. */
export function attemptRules(snapshot: string | null | undefined): RuleSet {
  if (!snapshot) return currentRules();
  try {
    return normalizeRules(JSON.parse(snapshot));
  } catch {
    return currentRules();
  }
}
