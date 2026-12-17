import { AlertTriangle, ArrowLeft, ArrowRight, Bookmark, Check, CloudOff, Flag, Home, Loader2, ShieldAlert, Timer } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { OptionText } from '../components/common';
import { LangSwitch } from '../components/Layout';
import { RichText } from '../components/RichText';
import { Button, Card, ErrorBox, Input, Modal, Progress, Spinner, useToast } from '../components/ui';
import { useI18n } from '../i18n';
import { EVENT_RULES, KEY_RULES, matchClipboardKey, matchKey, needsCamera, type RuleSet, violationText } from '../proctoring';
import type { FaceLandmarker } from '@mediapipe/tasks-vision';
import { CameraProctor } from '../components/CameraProctor';
import { FaceVerifyStep } from '../components/FaceVerify';
import { EssayInput } from '../components/Essay';
import { loadFaceTracker } from '../faceTracker';
import { useLoc, useSubjectName } from '../localize';
import { ThemeToggle } from '../theme';
import type { Question } from '../types';

type Answer = number | number[] | string | null;
interface AttemptData {
  id: number;
  status: string;
  deadline_at: string;
  server_now: string;
  /** Real (non-practice) tests: the first violation warns, the second ends the attempt. */
  proctored?: boolean;
  /** The warning already given in this attempt (it survives a reload). */
  warning?: string | null;
  warning_detail?: string | null;
  /** Restrictions frozen when the attempt started. */
  rules?: RuleSet | null;
  /** Camera rules: seconds before a problem counts as a violation. */
  limits?: Record<string, number> | null;
  /** Whether the small live camera picture is shown during the test. */
  camera_preview?: boolean;
  /** Identity check: questions arrive only after the face matches the account's Face ID. */
  face_required?: boolean;
  face_verified?: boolean;
  has_face?: boolean;
  /** Test length in minutes; sent while the clock waits for the face check. */
  duration_min?: number | null;
  test: { id: number; title: string; subject: string; instruction: string; topic: string };
  questions: Question[];
  answers: Record<string, { answer: Answer; flagged: boolean }>;
}

interface Breach {
  /** Rule id (see proctoring.ts). */
  type: string;
  detail?: string;
}

/** Chromium exposes whether a second monitor is connected; other browsers return undefined. */
const hasSecondScreen = () => (window.screen as Screen & { isExtended?: boolean }).isExtended === true;

/** Events from one action (e.g. Alt+Tab fires blur and visibilitychange) are counted once. */
const SAME_ACTION_MS = 2000;

const isAnswered = (a: Answer | undefined) =>
  a !== null && a !== undefined && !(Array.isArray(a) && a.length === 0) && !(typeof a === 'string' && a.trim() === '');

export function TakeTest() {
  const { id } = useParams();
  const { t } = useI18n();
  const tr = useLoc();
  const sn = useSubjectName();
  const nav = useNavigate();
  const storageKey = `ee_attempt_${id}`;

  const [data, setData] = useState<AttemptData | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [answers, setAnswers] = useState<Record<number, Answer>>({});
  const [flags, setFlags] = useState<Record<number, boolean>>({});
  const [idx, setIdx] = useState(0);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'offline'>('saved');
  const [confirm, setConfirm] = useState(false);
  const [finishing, setFinishing] = useState(false);
  // Proctoring: the student confirms the rules (and enters full screen) before the questions are shown.
  const [armed, setArmed] = useState(false);
  const [secondScreen, setSecondScreen] = useState(false);
  // Camera supervision (only when the administrator turned a camera restriction on).
  const [camera, setCamera] = useState<{ stream: MediaStream; tracker: FaceLandmarker } | null>(null);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  useEffect(() => () => camera?.stream.getTracks().forEach((tr) => tr.stop()), [camera]);
  /** The warning on screen right now (the first violation). */
  const [warning, setWarning] = useState<Breach | null>(null);
  // Bumped after the identity check to load the questions.
  const [reload, setReload] = useState(0);
  const warnedRef = useRef(false);
  const lastBreachAt = useRef(0);
  const toast = useToast();

  const dirty = useRef<Set<number>>(new Set());
  const answersRef = useRef(answers);
  answersRef.current = answers;
  const flagsRef = useRef(flags);
  flagsRef.current = flags;
  const clockOffset = useRef(0);
  const finishedRef = useRef(false);

  const persistLocal = useCallback(() => {
    try {
      const pending = Object.fromEntries([...dirty.current].map((q) => [q, answersRef.current[q] ?? null]));
      localStorage.setItem(storageKey, JSON.stringify(pending));
    } catch {
      /* storage unavailable */
    }
  }, [storageKey]);

  const flush = useCallback(async () => {
    if (!dirty.current.size || finishedRef.current) return true;
    const ids = [...dirty.current];
    const items = ids.map((q) => ({ questionId: q, answer: answersRef.current[q] ?? null, flagged: !!flagsRef.current[q] }));
    setSaveState('saving');
    try {
      await api(`/attempts/${id}/answers`, { method: 'PUT', body: { answers: items } });
      ids.forEach((q) => {
        if (answersRef.current[q] === items.find((i) => i.questionId === q)?.answer) dirty.current.delete(q);
      });
      persistLocal();
      setSaveState(dirty.current.size ? 'saving' : 'saved');
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.code === 'attempt_closed') {
        finishedRef.current = true;
        nav(`/app/attempts/${id}/result`, { replace: true });
        return false;
      }
      setSaveState('offline');
      return false;
    }
  }, [id, nav, persistLocal]);

  // Load attempt and merge any answers that were not yet confirmed by the server (e.g. after a refresh while offline).
  useEffect(() => {
    api<AttemptData>(`/attempts/${id}`)
      .then((d) => {
        if (d.status === 'completed') return nav(`/app/attempts/${id}/result`, { replace: true });
        clockOffset.current = Date.parse(d.server_now) - Date.now();
        const a: Record<number, Answer> = {};
        const fl: Record<number, boolean> = {};
        for (const [q, v] of Object.entries(d.answers)) {
          a[+q] = v.answer;
          fl[+q] = v.flagged;
        }
        try {
          const pending = JSON.parse(localStorage.getItem(storageKey) || '{}');
          for (const [q, v] of Object.entries(pending)) {
            if (d.questions.some((x) => x.id === +q)) {
              a[+q] = v as Answer;
              dirty.current.add(+q);
            }
          }
        } catch {
          /* ignore */
        }
        setAnswers(a);
        setFlags(fl);
        warnedRef.current = !!d.warning;
        setData(d);
        if (dirty.current.size) setTimeout(flush, 0);
      })
      .catch(setError);
  }, [id, nav, storageKey, flush, reload]);

  const finish = useCallback(
    async (auto = false) => {
      if (finishedRef.current) return;
      setFinishing(true);
      const items = [...dirty.current].map((q) => ({ questionId: q, answer: answersRef.current[q] ?? null, flagged: !!flagsRef.current[q] }));
      try {
        await api(`/attempts/${id}/finish`, { body: { answers: items } });
        finishedRef.current = true;
        try {
          localStorage.removeItem(storageKey);
        } catch {
          /* ignore */
        }
        nav(`/app/attempts/${id}/result`, { replace: true, state: { auto } });
      } catch (e) {
        setFinishing(false);
        setError(e);
      }
    },
    [id, nav, storageKey],
  );

  const closeOnViolation = useCallback(
    (type: string) => {
      try {
        localStorage.removeItem(storageKey);
      } catch {
        /* ignore */
      }
      nav(`/app/attempts/${id}/result`, { replace: true, state: { violation: type } });
    },
    [id, nav, storageKey],
  );

  /**
   * A violation: the first one shows a warning naming what was done, the next one ends the attempt.
   * The server keeps the warning, so reloading the page does not reset it.
   */
  const report = useCallback(
    (b: Breach) => {
      if (finishedRef.current) return;
      const at = Date.now();
      if (at - lastBreachAt.current < SAME_ACTION_MS) return;
      lastBreachAt.current = at;
      const items = [...dirty.current].map((q) => ({ questionId: q, answer: answersRef.current[q] ?? null, flagged: !!flagsRef.current[q] }));
      const final = warnedRef.current;
      warnedRef.current = true;
      if (final) {
        finishedRef.current = true;
        setFinishing(true);
      } else {
        setWarning(b);
      }
      // keepalive lets the request complete even if the tab is being closed or hidden.
      fetch(`/api/attempts/${id}/violation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: b.type, detail: b.detail, answers: items }),
        credentials: 'same-origin',
        keepalive: true,
      })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((r: { status?: string } | null) => {
          if (final || r?.status === 'completed') {
            finishedRef.current = true;
            closeOnViolation(b.type);
          } else if (r?.status === 'warned') {
            items.forEach((it) => {
              if (answersRef.current[it.questionId] === it.answer) dirty.current.delete(it.questionId);
            });
          }
        });
    },
    [id, closeOnViolation],
  );

  // Full screen is not required: entering or leaving it (F11) is not a violation.
  /** Rules in a given mode, as short text for the rules screen. */
  /** Camera incident (e.g. a second face): kept with its times for the proctor. keepalive: it may be sent as the page closes. */
  const recordIncident = useCallback(
    (type: string, from: number, to: number) => {
      const off = clockOffset.current;
      fetch(`/api/attempts/${id}/incidents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, startedAt: new Date(from + off).toISOString(), endedAt: new Date(to + off).toISOString() }),
        credentials: 'same-origin',
        keepalive: true,
      }).catch(() => null);
    },
    [id],
  );

  const ruleLines = (rules: RuleSet | null | undefined, m: 'block' | 'violation' | 'log') => [
    ...EVENT_RULES.filter((id) => rules?.[id] === m).map((id) => t(`proctor.rule.${id}`)),
    ...KEY_RULES.filter((r) => rules?.[r.id] === m).map((r) => r.label),
  ];

  const startProctored = async () => {
    if (hasSecondScreen()) {
      setSecondScreen(true);
      return;
    }
    if (needsCamera(data?.rules) && !camera) {
      setCameraBusy(true);
      setCameraError(null);
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('no camera', 'NotFoundError');
        const [stream, tracker] = await Promise.all([
          navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false }),
          loadFaceTracker(),
        ]);
        setCamera({ stream, tracker });
      } catch (e) {
        setCameraError(
          e instanceof DOMException ? t(e.name === 'NotAllowedError' ? 'face.cameraDenied' : 'take.camera.required') : t('take.camera.loadFailed'),
        );
        return;
      } finally {
        setCameraBusy(false);
      }
    }
    setArmed(true);
  };

  // Anti-cheating watchers. Each restriction works as the administrator set it: off, block or violation.
  const rules = data?.rules;
  useEffect(() => {
    if (!data?.proctored || !armed || !rules) return;
    const mode = (id: string) => rules[id] ?? 'off';
    const notAllowed = () => toast(t('take.proctor.blocked'), 'error');
    /** Applies a rule; returns true when the default action must be stopped. */
    const apply = (id: string, detail?: string) => {
      const m = mode(id);
      if (m === 'violation') report({ type: id, detail });
      else if (m === 'block') notAllowed();
      return m !== 'off';
    };
    let blurTimer: ReturnType<typeof setTimeout> | undefined;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && mode('ev_tab_hidden') === 'violation') report({ type: 'ev_tab_hidden' });
    };
    const onBlur = () => {
      if (mode('ev_window_blur') !== 'violation') return;
      // A short check filters out focus moving inside the page itself.
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (!document.hasFocus()) report({ type: 'ev_window_blur' });
      }, 150);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // Copy, cut and paste keys (Ctrl+C, Ctrl+Insert, Shift+Insert...) all follow the clipboard rule.
      const c = matchClipboardKey(e);
      if (c) {
        if (mode('ev_clipboard') === 'off') return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) apply('ev_clipboard', c.label);
        return;
      }
      const r = matchKey(e);
      if (!r || r.id === 'key_printscreen') return;
      // Selecting all of one's own text in the short-answer field is harmless.
      if (r.id === 'key_ctrl_a' && (e.target as HTMLElement | null)?.tagName === 'INPUT') return;
      if (mode(r.id) === 'off') return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) apply(r.id, r.label);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'PrintScreen' && mode('key_printscreen') === 'violation') report({ type: 'key_printscreen', detail: 'Print Screen' });
    };
    const onContextMenu = (e: Event) => {
      if (apply('ev_context_menu')) e.preventDefault();
    };
    // Copying through the menu or any key the page did not see.
    const onClipboard = (e: Event) => {
      if (apply('ev_clipboard')) e.preventDefault();
    };
    // Without the clipboard there is no point in selecting or dragging text out of the test.
    const noCopy = mode('ev_clipboard') !== 'off';
    const noSelect = (e: Event) => {
      if (e.type === 'selectstart' && (e.target as HTMLElement | null)?.tagName === 'INPUT') return;
      e.preventDefault();
    };
    const selectEvents = noCopy ? ['selectstart', 'dragstart', 'drop'] : [];
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    document.addEventListener('contextmenu', onContextMenu, true);
    ['copy', 'cut', 'paste'].forEach((ev) => document.addEventListener(ev, onClipboard, true));
    selectEvents.forEach((ev) => document.addEventListener(ev, noSelect, true));
    // The window may already have been hidden while the rules were on screen.
    onVisibility();
    return () => {
      clearTimeout(blurTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      document.removeEventListener('contextmenu', onContextMenu, true);
      ['copy', 'cut', 'paste'].forEach((ev) => document.removeEventListener(ev, onClipboard, true));
      selectEvents.forEach((ev) => document.removeEventListener(ev, noSelect, true));
    };
  }, [data?.proctored, armed, rules, report, toast, t]);

  // Timer
  useEffect(() => {
    if (!data) return;
    const tick = () => {
      const left = Math.max(0, Math.floor((Date.parse(data.deadline_at) - (Date.now() + clockOffset.current)) / 1000));
      setRemaining(left);
      if (left <= 0 && !finishedRef.current) finish(true);
    };
    tick();
    const h = setInterval(tick, 1000);
    return () => clearInterval(h);
  }, [data, finish]);

  // Periodic autosave + warn before leaving with unsaved answers
  useEffect(() => {
    const h = setInterval(flush, 15_000);
    const onUnload = (e: BeforeUnloadEvent) => {
      if (dirty.current.size && !finishedRef.current) {
        persistLocal();
        e.preventDefault();
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      clearInterval(h);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [flush, persistLocal]);

  const textTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const setAnswer = (qid: number, value: Answer, debounce = false) => {
    setAnswers((s) => ({ ...s, [qid]: value }));
    answersRef.current = { ...answersRef.current, [qid]: value };
    dirty.current.add(qid);
    persistLocal();
    clearTimeout(textTimer.current);
    if (debounce) textTimer.current = setTimeout(flush, 800);
    else flush();
  };

  const toggleFlag = (qid: number) => {
    setFlags((s) => ({ ...s, [qid]: !s[qid] }));
    flagsRef.current = { ...flagsRef.current, [qid]: !flagsRef.current[qid] };
    dirty.current.add(qid);
    flush();
  };

  const go = (i: number) => {
    flush();
    setIdx(i);
    window.scrollTo({ top: 0 });
  };

  const answeredCount = useMemo(() => (data ? data.questions.filter((q) => isAnswered(answers[q.id])).length : 0), [data, answers]);

  if (error && !data) {
    return (
      <div className="take" style={{ padding: 40 }}>
        <Card>
          <ErrorBox error={error} />
          <Button className="mt" onClick={() => nav('/app/my-tests')}>
            {t('common.back')}
          </Button>
        </Card>
      </div>
    );
  }
  if (!data) return <Spinner />;

  const q = data.questions[idx];
  const total = data.questions.length;
  const mm = remaining != null ? Math.floor(remaining / 60) : 0;
  const ss = remaining != null ? remaining % 60 : 0;
  const hh = Math.floor(mm / 60);
  const timeText = remaining == null ? '--:--' : hh ? `${hh}:${String(mm % 60).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  const value = q ? answers[q.id] : undefined;
  const unanswered = total - answeredCount;

  if (data.proctored && !armed) {
    return (
      <div className="take" style={{ padding: '40px 16px' }}>
        <Card className="proctor-gate">
          <div className="row" style={{ alignItems: 'flex-start' }}>
            <ShieldAlert size={32} color="var(--red)" style={{ flexShrink: 0 }} />
            <div>
              <h2 style={{ marginTop: 0 }}>{t('take.proctor.title')}</h2>
              <p className="muted" style={{ marginTop: 4 }}>
                {sn(data.test.subject)} — {tr(data.test, 'title')}
              </p>
            </div>
          </div>
          <div className="alert warning mt">
            <AlertTriangle /> {t('take.proctor.warning')}
          </div>
          <ul className="proctor-rules">
            {ruleLines(data.rules, 'violation').length > 0 && (
              <li>
                <b>{t('take.proctor.violations')}</b> {ruleLines(data.rules, 'violation').join('; ')}.
              </li>
            )}
            {ruleLines(data.rules, 'block').length > 0 && (
              <li>
                <b>{t('take.proctor.blockedList')}</b> {ruleLines(data.rules, 'block').join('; ')}.
              </li>
            )}
            {ruleLines(data.rules, 'log').length > 0 && (
              <li>
                <b>{t('take.proctor.loggedList')}</b> {ruleLines(data.rules, 'log').join('; ')}.
              </li>
            )}
            {needsCamera(data.rules) && <li>{t('take.camera.gate')}</li>}
            {data.face_required && <li>{t('take.face.gate')}</li>}
            <li>{t('take.proctor.rule.prepare')}</li>
          </ul>
          {data.warning && (
            <div className="alert error mt">
              <ShieldAlert />
              <div>
                <b>{t('take.proctor.alreadyWarned')}</b>
                <div>{t('take.proctor.reason', { reason: violationText(t, data.warning, data.warning_detail) })}</div>
              </div>
            </div>
          )}
          {secondScreen && (
            <div className="alert error mt">
              <AlertTriangle /> {t('take.proctor.secondScreen')}
            </div>
          )}
          {cameraError && (
            <div className="alert error mt">
              <AlertTriangle /> {cameraError}
            </div>
          )}
          {data.face_required && (
            <FaceVerifyStep attemptId={data.id} verified={!!data.face_verified} hasFace={!!data.has_face} onVerified={() => setReload((n) => n + 1)} />
          )}
          <div className="row between mt" style={{ flexWrap: 'wrap', marginTop: 20 }}>
            <span className="small muted">
              <Timer size={14} />{' '}
              {data.face_required && !data.face_verified
                ? data.duration_min
                  ? t('take.face.timerWaits', { n: data.duration_min })
                  : t('take.face.timerWaitsNoLimit')
                : `${t('take.timeLeft')}: ${timeText}`}
            </span>
            <div className="row gap-sm wrap">
              <Button onClick={() => nav('/app')}>
                <Home size={17} /> {t('take.backHome')}
              </Button>
              <Button variant="primary" loading={cameraBusy} disabled={!!data.face_required && !data.face_verified} onClick={startProctored}>
                {t('take.proctor.start')}
              </Button>
            </div>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className={`take${data.proctored && data.rules?.ev_clipboard !== 'off' ? ' proctored' : ''}`}>
      {camera && armed && data.rules && <CameraProctor stream={camera.stream} tracker={camera.tracker} rules={data.rules} limits={data.limits} preview={data.camera_preview !== false} onBreach={(type) => report({ type })} onIncident={recordIncident} />}
      <header className="take-head">
        <div className="subj">{sn(data.test.subject).slice(0, 1)}</div>
        <div className="grow">
          <h2 className="ellipsis">
            {sn(data.test.subject)} — {tr(data.test, 'title')}
          </h2>
          <div className="save-state">
            {saveState === 'saved' && (
              <>
                <Check size={13} /> {t('take.saved')}
              </>
            )}
            {saveState === 'saving' && (
              <>
                <Loader2 size={13} /> {t('take.saving')}
              </>
            )}
            {saveState === 'offline' && (
              <span style={{ color: 'var(--red)' }} className="row gap-sm">
                <CloudOff size={13} /> {t('take.offline')}
              </span>
            )}
          </div>
        </div>
        {data.proctored && (warning || warnedRef.current) && (
          <span className="badge red" title={t('take.proctor.warnText')} style={{ marginRight: 8 }}>
            <ShieldAlert size={13} /> {t('take.proctor.warnedBadge')}
          </span>
        )}
        <span className="take-theme">
          <ThemeToggle />
        </span>
        <LangSwitch />
        <div className={`timer ${remaining != null && remaining < 60 ? 'warn' : ''}`} title={t('take.timeLeft')} style={{ marginLeft: 8 }}>
          <Timer /> {timeText}
        </div>
      </header>

      <div className="take-body">
        <aside className="stack">
          <Card>
            <div className="bold mb" style={{ marginBottom: 12 }}>
              {t('take.questions')}
            </div>
            <div className="qnav">
              {data.questions.map((x, i) => (
                <button
                  key={x.id}
                  className={[i === idx ? 'current' : isAnswered(answers[x.id]) ? 'answered' : '', flags[x.id] ? 'flagged' : ''].join(' ')}
                  onClick={() => go(i)}
                  aria-label={t('take.questionOf', { n: i + 1, total })}
                >
                  {i + 1}
                </button>
              ))}
            </div>
            <div className="small muted mt">
              {t('take.answeredCount', { n: answeredCount, total })}
            </div>
            <Button variant="primary" block className="mt" onClick={() => setConfirm(true)}>
              <Flag /> {t('take.finish')}
            </Button>
          </Card>
          {data.test.instruction && (
            <Card>
              <div className="small muted pre">{data.test.instruction}</div>
            </Card>
          )}
        </aside>

        <Card>
          <div className="row between small" style={{ marginBottom: 8 }}>
            <span className="bold">{t('take.questionOf', { n: idx + 1, total })}</span>
            <span className="muted">{t('take.percentDone', { n: Math.round((answeredCount / total) * 100) })}</span>
          </div>
          <Progress value={(answeredCount / total) * 100} />
          <div className="row between" style={{ alignItems: 'flex-start', marginTop: 20 }}>
            <RichText text={tr(q)} className="q-text grow" />
            <span className="badge gray" style={{ marginTop: 8 }}>
              {t('take.points', { n: q.score })}
            </span>
          </div>
          {q.image_url && <img className="q-image" src={q.image_url} alt="" />}
          <div className="small muted" style={{ marginBottom: 10 }}>
            {t(`take.hint.${q.type}`)}
          </div>

          {q.type === 'essay' ? (
            <EssayInput
              key={q.id}
              value={typeof value === 'string' ? value : ''}
              onChange={(v) => setAnswer(q.id, v, true)}
              onBlur={flush}
              min={q.min_words}
              max={q.max_words}
              rubric={q.rubric}
            />
          ) : q.type === 'short_text' ? (
            <Input
              value={typeof value === 'string' ? value : ''}
              onChange={(e) => setAnswer(q.id, e.target.value, true)}
              onBlur={flush}
              placeholder={t('take.typeAnswer')}
              maxLength={1000}
              style={{ height: 48, fontSize: 16 }}
              autoFocus
            />
          ) : (
            q.options.map((o) => {
              const multiple = q.type === 'multiple';
              const selected = multiple ? Array.isArray(value) && value.includes(o.id) : value === o.id;
              return (
                <label key={o.id} className={`answer-opt ${selected ? 'selected' : ''}`}>
                  <input
                    type={multiple ? 'checkbox' : 'radio'}
                    name={`q${q.id}`}
                    checked={selected}
                    onChange={() => {
                      if (multiple) {
                        const cur = Array.isArray(value) ? value : [];
                        setAnswer(q.id, selected ? cur.filter((x) => x !== o.id) : [...cur, o.id]);
                      } else setAnswer(q.id, o.id);
                    }}
                  />
                  <OptionText type={q.type} text={tr(o)} image={o.image_url} />
                </label>
              );
            })
          )}

          <div className="row between mt" style={{ marginTop: 24, flexWrap: 'wrap' }}>
            <Button onClick={() => go(idx - 1)} disabled={idx === 0}>
              <ArrowLeft /> {t('take.prev')}
            </Button>
            <div className="row gap-sm">
              <Button variant="ghost" onClick={() => toggleFlag(q.id)} style={flags[q.id] ? { color: '#d97706' } : undefined}>
                <Bookmark /> {flags[q.id] ? t('take.unflag') : t('take.flag')}
              </Button>
              {isAnswered(value) && q.type !== 'essay' && (
                <Button variant="ghost" onClick={() => setAnswer(q.id, null)}>
                  {t('take.clear')}
                </Button>
              )}
            </div>
            {idx < total - 1 ? (
              <Button variant="primary" onClick={() => go(idx + 1)}>
                {t('take.next')} <ArrowRight />
              </Button>
            ) : (
              <Button variant="primary" onClick={() => setConfirm(true)}>
                <Flag /> {t('take.finish')}
              </Button>
            )}
          </div>
        </Card>
      </div>

      {warning && (
        <Modal
          title={t('take.proctor.warnTitle')}
          onClose={() => setWarning(null)}
          footer={
            <Button variant="primary" onClick={() => setWarning(null)}>
              {t('take.proctor.warnOk')}
            </Button>
          }
        >
          <div className="alert error" style={{ marginBottom: 12 }}>
            <ShieldAlert />
            <div>
              <b>{t('take.proctor.reason', { reason: violationText(t, warning.type, warning.detail) })}</b>
            </div>
          </div>
          <p style={{ margin: 0 }}>{t('take.proctor.warnText')}</p>
        </Modal>
      )}
      {confirm && (
        <Modal
          title={t('take.finishTitle')}
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>{t('take.backToTest')}</Button>
              <Button variant="primary" loading={finishing} onClick={() => finish(false)}>
                {t('take.finishConfirm')}
              </Button>
            </>
          }
        >
          <p style={{ marginTop: 0 }}>{t('take.finishText')}</p>
          {unanswered > 0 && (
            <div className="alert warning">
              <AlertTriangle /> {t('take.unansweredWarn', { n: unanswered })}
            </div>
          )}
          {!!error && <ErrorBox error={error} />}
        </Modal>
      )}
      {finishing && !confirm && (
        <div className="modal-back">
          <Card>
            <Spinner />
            <div className="center">{t('take.timeUp')}</div>
          </Card>
        </div>
      )}
    </div>
  );
}
