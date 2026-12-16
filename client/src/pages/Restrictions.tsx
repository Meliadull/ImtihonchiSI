import { Cctv, ClipboardX, ScanFace, Info, Keyboard, MousePointerClick, RotateCcw, ShieldCheck } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { put, useApi } from '../api';
import { useMe } from '../auth';
import { Badge, Button, Card, Confirm, Loader, PageHead, useAction, type Tone } from '../components/ui';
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
  updated_at: string | null;
  updated_by: string | null;
}

const MODES: RuleMode[] = ['off', 'block', 'violation'];
const TONE: Record<RuleMode, Tone> = { off: 'gray', block: 'orange', violation: 'red' };
const GROUPS = ['devtools', 'other'] as const;
const CLIPBOARD = 'ev_clipboard';
const FACE = 'face_verify';

function ModePicker({ value, allowed, onChange, labels }: { value: RuleMode; allowed: RuleMode[]; onChange: (m: RuleMode) => void; labels?: string }) {
  const { t } = useI18n();
  // A rule with only two modes (e.g. the identity check: off / required) shows just those.
  const shown = allowed.length === 2 && !allowed.includes('violation') ? allowed : MODES;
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
  const [leaveTo, setLeaveTo] = useState<string | null>(null);
  const { busy, run } = useAction();

  useEffect(() => {
    if (state.data) setDraft(state.data.rules);
  }, [state.data]);

  const catalog = useMemo(() => new Map((state.data?.catalog ?? []).map((c) => [c.id, c])), [state.data]);
  const saved = state.data?.rules;
  const changes = draft && saved ? Object.keys(saved).filter((id) => saved[id] !== draft[id]).length : 0;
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
  const reset = () =>
    setDraft((d) => {
      const next = { ...d! };
      for (const c of catalog.values()) next[c.id] = c.default;
      return next;
    });
  const confirm = () =>
    run(() => put<RulesInfo>('/proctoring', { rules: draft }), t('proctor.saved')).then((r) => r && state.setData(r));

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
                      <tr key={id} className={changedCls(id)}>
                        <td>
                          <b>{t(`proctor.rule.${id}`)}</b>
                          <div className="muted small">{t(`proctor.hint.${id}`)}</div>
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
                  <Button disabled={!dirty || busy} onClick={() => setDraft(saved!)}>
                    {t('proctor.cancel')}
                  </Button>
                  <Button variant="primary" disabled={!dirty} loading={busy} onClick={confirm}>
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
                  setDraft(saved!);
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
