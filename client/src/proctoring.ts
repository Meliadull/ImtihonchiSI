import type { TFn } from './i18n';

/*
 * Anti-cheating restrictions. The administrator chooses a mode for each rule (Settings → Restrictions);
 * the server keeps the modes and freezes them into every attempt when it starts.
 *   off       — the key or action works as usual;
 *   block     — it does nothing and a short "not allowed" notice is shown;
 *   violation — the first one warns, the second ends the attempt.
 */
export type RuleMode = 'off' | 'block' | 'violation' | 'log';
export type RuleSet = Record<string, RuleMode>;

export interface KeyRule {
  id: string;
  /** What the student presses, e.g. "Ctrl+Shift+I". */
  label: string;
  group: 'devtools' | 'other';
  key: string;
  ctrl?: boolean;
  shift?: boolean;
}

/** Ctrl means Ctrl on Windows/Linux and Cmd on a Mac. A rule matches only the exact combination. */
export const KEY_RULES: KeyRule[] = [
  { id: 'key_f12', label: 'F12', group: 'devtools', key: 'f12' },
  { id: 'key_ctrl_shift_i', label: 'Ctrl+Shift+I', group: 'devtools', key: 'i', ctrl: true, shift: true },
  { id: 'key_ctrl_shift_j', label: 'Ctrl+Shift+J', group: 'devtools', key: 'j', ctrl: true, shift: true },
  { id: 'key_ctrl_shift_c', label: 'Ctrl+Shift+C', group: 'devtools', key: 'c', ctrl: true, shift: true },
  { id: 'key_ctrl_shift_k', label: 'Ctrl+Shift+K', group: 'devtools', key: 'k', ctrl: true, shift: true },
  { id: 'key_ctrl_a', label: 'Ctrl+A', group: 'other', key: 'a', ctrl: true },
  { id: 'key_ctrl_p', label: 'Ctrl+P', group: 'other', key: 'p', ctrl: true },
  { id: 'key_ctrl_s', label: 'Ctrl+S', group: 'other', key: 's', ctrl: true },
  { id: 'key_ctrl_u', label: 'Ctrl+U', group: 'other', key: 'u', ctrl: true },
  { id: 'key_ctrl_f', label: 'Ctrl+F', group: 'other', key: 'f', ctrl: true },
  { id: 'key_ctrl_g', label: 'Ctrl+G', group: 'other', key: 'g', ctrl: true },
  { id: 'key_ctrl_h', label: 'Ctrl+H', group: 'other', key: 'h', ctrl: true },
  { id: 'key_ctrl_j', label: 'Ctrl+J', group: 'other', key: 'j', ctrl: true },
  { id: 'key_ctrl_o', label: 'Ctrl+O', group: 'other', key: 'o', ctrl: true },
  { id: 'key_ctrl_r', label: 'Ctrl+R', group: 'other', key: 'r', ctrl: true },
  { id: 'key_f5', label: 'F5', group: 'other', key: 'f5' },
  { id: 'key_printscreen', label: 'Print Screen', group: 'other', key: 'printscreen' },
];

/**
 * Every key that copies, cuts or pastes. They all fall under one rule, the clipboard ("ev_clipboard"),
 * together with the menu and dragging text.
 */
export const CLIPBOARD_KEYS: { label: string; key: string; ctrl?: boolean; shift?: boolean }[] = [
  { label: 'Ctrl+C', key: 'c', ctrl: true },
  { label: 'Ctrl+X', key: 'x', ctrl: true },
  { label: 'Ctrl+V', key: 'v', ctrl: true },
  { label: 'Ctrl+Shift+V', key: 'v', ctrl: true, shift: true },
  { label: 'Ctrl+Insert', key: 'insert', ctrl: true },
  { label: 'Shift+Insert', key: 'insert', shift: true },
  { label: 'Shift+Delete', key: 'delete', shift: true },
];

/** Rules that are not keys. The clipboard comes first: it has a card of its own. */
/** Watched through the camera; when any of them is on, the test cannot start without a camera. */
export const CAMERA_RULES = ['ev_face_missing', 'ev_face_multiple', 'ev_look_away'];

export const EVENT_RULES = ['ev_window_blur', 'ev_tab_hidden', 'ev_context_menu', 'ev_clipboard', ...CAMERA_RULES];

/** Does this attempt watch the camera? */
export const needsCamera = (rules?: RuleSet | null) => !!rules && CAMERA_RULES.some((id) => rules[id] === 'violation' || rules[id] === 'log');

/** The browser keeps these to itself: a page cannot catch them (opening a new tab is caught as leaving the page). */
export const UNCATCHABLE_KEYS = ['Ctrl+N', 'Ctrl+T', 'Ctrl+W'];

const LABEL = new Map(KEY_RULES.map((r) => [r.id, r.label]));
// Warnings recorded while copy keys were separate rules.
const OLD_CLIPBOARD = new Map([['key_ctrl_c', 'Ctrl+C'], ['key_ctrl_x', 'Ctrl+X'], ['key_ctrl_v', 'Ctrl+V']]);

/** The key rule for this exact key combination, if any. */
export function matchKey(e: KeyboardEvent): KeyRule | undefined {
  const k = e.key.toLowerCase();
  const ctrl = e.ctrlKey || e.metaKey;
  return KEY_RULES.find((r) => r.key === k && !!r.ctrl === ctrl && !!r.shift === e.shiftKey && !e.altKey);
}

/** The clipboard key for this exact key combination, if any. */
export function matchClipboardKey(e: KeyboardEvent) {
  const k = e.key.toLowerCase();
  const ctrl = e.ctrlKey || e.metaKey;
  return CLIPBOARD_KEYS.find((r) => r.key === k && !!r.ctrl === ctrl && !!r.shift === e.shiftKey && !e.altKey);
}

/** What was done, in the interface language: "Ctrl+P — opens the print dialog" / "Switching to another window". */
export function violationText(t: TFn, type: string, detail?: string | null): string {
  const label = LABEL.get(type);
  if (label) return t('proctor.keyPressed', { key: label, what: t(`proctor.rule.${type}`) });
  if (type === 'ev_clipboard' && detail) return t('proctor.keyPressed', { key: detail, what: t('proctor.clipboardUsed') });
  if (OLD_CLIPBOARD.has(type)) return t('proctor.keyPressed', { key: OLD_CLIPBOARD.get(type), what: t('proctor.clipboardUsed') });
  if (type.startsWith('ev_')) return t(`proctor.rule.${type}`);
  // Records from before the restrictions became configurable.
  const base = t(`violation.${type}`);
  if (!detail || type === 'screenshot') return base;
  return type === 'shortcut' ? `${base}: ${detail}` : `${base} (${detail})`;
}
