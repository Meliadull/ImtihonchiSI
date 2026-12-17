import { Cctv, ClipboardX, ScanFace, Info, Keyboard, MousePointerClick, RotateCcw, ShieldCheck } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { put, useApi } from '../api';
import { useMe } from '../auth';
import { Badge, Button, Card, Confirm, Input, ToggleRow, Loader, PageHead, useAction, type Tone } from '../components/ui';
import { useFormat, useI18n } from '../i18n';
import { CAMERA_RULES, CLIPBOARD_KEYS, EVENT_RULES, KEY_RULES, UNCATCHABLE_KEYS, type RuleMode, type RuleSet } from '../proctoring';

interface CatalogItem {
  id: string;
  kind: 'key' | 'event' | 'check';
  modes: RuleMode[];
  default: RuleMode;
}
interface RulesInfo {
  catalog: CatalogItem[];
  rules: RuleSet;
  limits: Record<string, number>;
  camera_preview: boolean;
  limit_defaults: Record<string, number>;
  limit_range: [number, number];
  updated_at: string | null;
  updated_by: string | null;
}

const MODES: RuleMode[] = ['off', 'block', 'violation'];
const TONE: Record<RuleMode, Tone> = { off: 'gray', block: 'orange', violation: 'red', log: 'blue' };
const GROUPS = ['devtools', 'other'] as const;
const CLIPBOARD = 'ev_clipboard';
const FACE = 'face_verify';

function ModePicker({ value, allowed, onChange, labels }: { value: RuleMode; allowed: RuleMode[]; onChange: (m: RuleMode) => void; labels?: string }) {
  const { t } = useI18n();
  // A rule with only two modes (e.g. the identity check: off / required) shows just those.
  // Camera rules: off / record / violation.
  const shown = (allowed.length === 2 && !allowed.includes('violation')) || allowed.includes('log') ? allowed : MODES;
  return (
    <div className="seg mode-seg" role="radiogroup">
      {shown.map((m) => {
        const ok = allowed.includes(m);
        return (
          <button
            key={m}
            role="radio"
            aria-checked={value === m}
            disabled={!ok}
            title={ok ? undefined : t('proctor.noBlock')}
            className={`${value === m ? 'active' : ''} m-${m}`}
            onClick={() => ok && onChange(m)}
          >
            {t(`${labels ?? 'proctor.mode'}.${m}`)}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Anti-cheating restrictions. The administrator edits them; every other role sees the current state only.
 * `onDirtyChange` lets a parent (the Settings tabs) know about unconfirmed changes.
 */
export function RestrictionsPanel({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const { t } = useI18n();
  const f = useFormat();
  const me = useMe();
  const navigate = useNavigate();
  const editable = me.role === 'admin';
  const state = useApi<RulesInfo>('/proctoring');
  const [draft, setDraft] = useState<RuleSet | null>(null);
  /** Camera rules: seconds before a problem counts (kept as text while typing). */
  const [limits, setLimits] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState(true);
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  const { busy, run } = useAction();

  useEffect(() => {
    if (state.data) {
      setDraft(state.data.rules);
      setLimits(Object.fromEntries(Object.entries(state.data.limits).map(([k, v]) => [k, String(v)])));
      setPreview(state.data.camera_preview);
    }
  }, [state.data]);

  const catalog = useMemo(() => new Map((state.data?.catalog ?? []).map((c) => [c.id, c])), [state.data]);
  const saved = state.data?.rules;
  const savedLimits = state.data?.limits;
  const [minSec, maxSec] = state.data?.limit_range ?? [1, 120];
  const limitValid = (id: string) => {
    const n = Number(limits[id]);
    return Number.isInteger(n) && n >= minSec && n <= maxSec;
  };
  const limitChanged = (id: string) => !!savedLimits && String(savedLimits[id]) !== limits[id];
  const limitsInvalid = Object.keys(limits).some((id) => !limitValid(id));
  const changes =
    (draft && saved ? Object.keys(saved).filter((id) => saved[id] !== draft[id]).length : 0) +
    (savedLimits ? Object.keys(savedLimits).filter(limitChanged).length : 0) +
    (state.data && state.data.camera_preview !== preview ? 1 : 0);
  const dirty = editable && changes > 0;

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // Unconfirmed changes: ask before the page is closed or left through a link.
  useEffect(() => {
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    const onClick = (e: MouseEvent) => {
      if (!dirtyRef.current || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const a = (e.target as HTMLElement).closest('a');
      const href = a?.getAttribute('href');
      if (!a || !href || a.target === '_blank' || !href.startsWith('/') || href === window.location.pathname) return;
      e.preventDefault();
      e.stopPropagation();
      setLeaveTo(href);
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, []);

  const set = (id: string, m: RuleMode) => setDraft((d) => ({ ...d!, [id]: m }));
  const setAll = (m: RuleMode) =>
    setDraft((d) => {
      const next = { ...d! };
      for (const c of catalog.values()) if (c.kind !== 'check' && c.modes.includes(m)) next[c.id] = m;
      return next;
    });
  const reset = () => {
    setDraft((d) => {
      const next = { ...d! };
      for (const c of catalog.values()) next[c.id] = c.default;
      return next;
    });
    if (state.data) setLimits(Object.fromEntries(Object.entries(state.data.limit_defaults).map(([k, v]) => [k, String(v)])));
    setPreview(true);
  };
  const cancel = () => {
    setDraft(saved!);
    if (savedLimits) setLimits(Object.fromEntries(Object.entries(savedLimits).map(([k, v]) => [k, String(v)])));
    if (state.data) setPreview(state.data.camera_preview);
  };
  const confirm = () =>
    run(
      () => put<RulesInfo>('/proctoring', { rules: draft, limits: Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, Number(v)])), cameraPreview: preview }),
      t('proctor.saved'),
    ).then((r) => r && state.setData(r));

  const control = (id: string, labels?: string) => {
    const c = catalog.get(id);
    const v = draft?.[id] ?? 'off';
    if (!c) return null;
    if (!editable) return <Badge tone={TONE[v]}>{t(`${labels ?? 'proctor.mode'}.${v}`)}</Badge>;
    return <ModePicker value={v} allowed={c.modes} labels={labels} onChange={(m) => set(id, m)} />;
  };
  const changedCls = (id: string) => (editable && saved && draft && saved[id] !== draft[id] ? 'rule-changed' : '');

  return (
    <Loader state={state}>
      {(info) =>
        draft && (
          <div className="stack restrictions">
            <div className={`alert ${editable ? 'info' : 'warning'}`}>
              <Info />
              <div>
                {!editable && <b>{t('proctor.readOnly')} </b>}
                <div>{t('proctor.modeHint')}</div>
                <div className="muted small">
                  {t('proctor.appliesNew')}{' '}
                  {info.updated_at ? t('proctor.updated', { when: f.dateTime(info.updated_at), who: info.updated_by ?? '—' }) : t('proctor.neverUpdated')}
                </div>
              </div>
            </div>

            {editable && (
              <div className="restr-toolbar">
                <span className="muted">{t('proctor.all')}</span>
                {MODES.map((m) => (
                  <Button key={m} size="sm" onClick={() => setAll(m)}>
                    <span className={`dot m-${m}`} /> {t(`proctor.mode.${m}`)}
                  </Button>
                ))}
                <Button size="sm" variant="ghost" onClick={reset}>
                  <RotateCcw /> {t('proctor.reset')}
                </Button>
              </div>
            )}

            {catalog.has(FACE) && (
              <Card title={<h2 className="row gap-sm"><ScanFace /> {t('proctor.identity')}</h2>} className={changedCls(FACE)}>
                <div className="clip-card">
                  <div>
                    <div>{t('proctor.identityText')}</div>
                    <div className="muted small">{t(`proctor.verifyMode.${draft[FACE] ?? 'off'}Hint`)}</div>
                  </div>
                  <div className="mode-cell">{control(FACE, 'proctor.verifyMode')}</div>
                </div>
              </Card>
            )}

            <Card title={<h2 className="row gap-sm"><ClipboardX /> {t('proctor.clipboard')}</h2>} className={changedCls(CLIPBOARD)}>
              <div className="clip-card">
                <div>
                  <div>{t('proctor.clipboardText')}</div>
                  <div className="clip-keys">
                    {CLIPBOARD_KEYS.map((k) => (
                      <kbd key={k.label}>{k.label}</kbd>
                    ))}
                    <span className="muted small">{t('proctor.clipboardOther')}</span>
                  </div>
                  <div className="muted small">{t(`proctor.clipMode.${draft[CLIPBOARD] ?? 'off'}Hint`)}</div>
                </div>
                <div className="mode-cell">{control(CLIPBOARD, 'proctor.clipMode')}</div>
              </div>
            </Card>

            <Card title={<h2 className="row gap-sm"><Keyboard /> {t('proctor.keys')}</h2>} flush>
              <div className="table-wrap">
                <table className="table restr-table">
                  <thead>
                    <tr>
                      <th>{t('proctor.colKey')}</th>
                      <th>{t('proctor.colWhat')}</th>
                      <th>{t('proctor.colMode')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {GROUPS.map((g) => (
                      <GroupRows key={g} title={t(`proctor.group.${g}`)}>
                        {KEY_RULES.filter((r) => r.group === g).map((r) => (
                          <tr key={r.id} className={changedCls(r.id)}>
                            <td><kbd>{r.label}</kbd></td>
                            <td>
                              {t(`proctor.rule.${r.id}`)}
                              {catalog.get(r.id)?.modes.includes('block') === false && <div className="muted small">{t('proctor.noBlock')}</div>}
                            </td>
                            <td className="mode-cell">{control(r.id)}</td>
                          </tr>
                        ))}
                      </GroupRows>
                    ))}
                    <GroupRows title={t('proctor.uncatchTitle')}>
                      {UNCATCHABLE_KEYS.map((k) => (
                        <tr key={k} className="rule-disabled">
                          <td><kbd>{k}</kbd></td>
                          <td>{t(`proctor.rule.${k}`)}</td>
                          <td className="mode-cell"><Badge tone="gray">{t('proctor.uncatchMode')}</Badge></td>
                        </tr>
                      ))}
                      <tr className="rule-disabled">
                        <td colSpan={3} className="muted small">{t('proctor.uncatchable')}</td>
                      </tr>
                    </GroupRows>
                  </tbody>
                </table>
              </div>
            </Card>

            <Card title={<h2 className="row gap-sm"><MousePointerClick /> {t('proctor.events')}</h2>} flush>
              <div className="table-wrap">
                <table className="table restr-table">
                  <thead>
                    <tr>
                      <th>{t('proctor.colAction')}</th>
                      <th>{t('proctor.colMode')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {EVENT_RULES.filter((id) => id !== CLIPBOARD && !CAMERA_RULES.includes(id)).map((id) => (
                      <tr key={id} className={changedCls(id)}>
                        <td>
                          <b>{t(`proctor.rule.${id}`)}</b>
                          <div className="muted small">{t(`proctor.hint.${id}`)}</div>
                          {catalog.get(id)?.modes.includes('block') === false && <div className="muted small">{t('proctor.noBlock')}</div>}
                        </td>
                        <td className="mode-cell">{control(id)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>

            <Card title={<h2 className="row gap-sm"><Cctv /> {t('proctor.camera')}</h2>} flush>
              <div className="alert info small" style={{ margin: '0 16px 12px' }}>{t('proctor.cameraText')}</div>
              <div className={`cam-preview-row${editable && state.data && state.data.camera_preview !== preview ? ' rule-changed' : ''}`}>
                <ToggleRow
                  title={t('proctor.preview')}
                  hint={t(preview ? 'proctor.previewOn' : 'proctor.previewOff')}
                  checked={preview}
                  disabled={!editable}
                  onChange={setPreview}
                />
              </div>
              <div className="table-wrap">
                <table className="table restr-table">
                  <thead>
                    <tr>
                      <th>{t('proctor.colAction')}</th>
                      <th>{t('proctor.colMode')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {CAMERA_RULES.map((id) => (
                      <tr key={id} className={changedCls(id) || (editable && limitChanged(id) ? 'rule-changed' : '')}>
                        <td>
                          <b>{t(`proctor.rule.${id}`)}</b>
                          <div className="muted small">{t(`proctor.hint.${id}`, { n: limits[id] || info.limits[id] })}</div>
                          <div className="limit-row small">
                            {t(draft[id] === 'log' ? 'proctor.limitLabelLog' : 'proctor.limitLabel')}
                            {editable ? (
                              <Input
                                type="number"
                                min={minSec}
                                max={maxSec}
                                step={1}
                                className={`sm limit-input${limitValid(id) ? '' : ' invalid'}`}
                                value={limits[id] ?? ''}
                                aria-label={t('proctor.limitLabel')}
                                onChange={(e) => setLimits((l) => ({ ...l, [id]: e.target.value }))}
                              />
                            ) : (
                              <b>{info.limits[id]}</b>
                            )}
                            {t('proctor.seconds')}
                            {editable && !limitValid(id) && <span className="text-danger">{t('proctor.limitRange', { min: minSec, max: maxSec })}</span>}
                          </div>
                        </td>
                        <td className="mode-cell">{control(id)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>

            {editable && (
              <div className="restr-footer">
                <span className={dirty ? 'unsaved' : 'muted'}>{dirty ? t('proctor.unsaved', { count: changes }) : t('proctor.noChanges')}</span>
                <div className="row gap-sm">
                  <Button disabled={!dirty || busy} onClick={cancel}>
                    {t('proctor.cancel')}
                  </Button>
                  <Button variant="primary" disabled={!dirty || limitsInvalid} loading={busy} onClick={confirm}>
                    <ShieldCheck /> {t('proctor.confirm')}
                  </Button>
                </div>
              </div>
            )}

            {leaveTo && (
              <Confirm
                title={t('proctor.leaveTitle')}
                text={t('proctor.leaveText')}
                confirmLabel={t('proctor.leave')}
                danger
                onConfirm={() => {
                  dirtyRef.current = false;
                  cancel();
                  navigate(leaveTo);
                }}
                onClose={() => setLeaveTo(null)}
              />
            )}
          </div>
        )
      }
    </Loader>
  );
}

function GroupRows({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <tr className="group-row">
        <td colSpan={3}>{title}</td>
      </tr>
      {children}
    </>
  );
}

/** Read-only page for teachers, students and auditors: what is restricted during tests right now. */
export function RestrictionsPage() {
  const { t } = useI18n();
  return (
    <>
      <PageHead title={t('proctor.title')} subtitle={t('proctor.subtitle')} />
      <RestrictionsPanel />
    </>
  );
}
