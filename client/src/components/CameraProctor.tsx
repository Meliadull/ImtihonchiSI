import type { FaceLandmarker } from '@mediapipe/tasks-vision';
import { useEffect, useRef, useState } from 'react';
import { trackFace } from '../faceTracker';
import { useI18n } from '../i18n';
import type { RuleSet } from '../proctoring';

/*
 * Camera supervision during a test (the restrictions in the "Camera" group). A small live picture stays in the
 * corner so the student knows the camera is on. Problems are first shown as a notice; only when one lasts
 * (no face 5 s, another person 2 s, looking away 5 s) does it count as a violation.
 */
/** Defaults; the administrator can change the seconds (Settings → Restrictions), each attempt keeps its own. */
const DEFAULT_LIMITS = { ev_face_missing: 5, ev_face_multiple: 2, ev_look_away: 5 } as const;
type CamRule = keyof typeof DEFAULT_LIMITS;
/** A notice appears this long before it becomes a violation. */
const NOTICE_MS = 1200;
/** After a violation nothing is counted for a moment, so one event is not reported twice. */
const PAUSE_MS = 4000;

export function CameraProctor({
  stream,
  tracker,
  rules,
  limits,
  preview = true,
  onBreach,
  onIncident,
}: {
  stream: MediaStream;
  tracker: FaceLandmarker;
  rules: RuleSet;
  /** Seconds a problem may last before it is a violation. */
  limits?: Partial<Record<string, number>> | null;
  /** Show the small live picture; when off the camera still works and only problems are shown. */
  preview?: boolean;
  onBreach: (type: CamRule) => void;
  /** A problem that lasted past its limit, with its start and end (ms): recorded for the proctor. */
  onIncident?: (type: CamRule, from: number, to: number) => void;
}) {
  const { t } = useI18n();
  const video = useRef<HTMLVideoElement>(null);
  const [issue, setIssue] = useState<CamRule | null>(null);
  const breach = useRef(onBreach);
  breach.current = onBreach;
  const incident = useRef(onIncident);
  incident.current = onIncident;

  useEffect(() => {
    const v = video.current!;
    v.srcObject = stream;
    v.play().catch(() => undefined);
    const since: Partial<Record<CamRule, number>> = {};
    let pausedUntil = 0;
    // Where this student normally looks: taken from the first seconds of the test.
    const calib: { turn: number; tilt: number }[] = [];
    let base: { turn: number; tilt: number } | null = null;
    const on = (r: CamRule) => rules[r] === 'violation' || rules[r] === 'log';
    // "Record" mode: an incident stays open while the problem lasts and is reported when it ends.
    const open: Partial<Record<CamRule, number>> = {};
    const lastSeen: Partial<Record<CamRule, number>> = {};
    const close = (r: CamRule, end: number) => {
      if (open[r] == null) return;
      incident.current?.(r, open[r]!, end);
      delete open[r];
    };
    const LIMIT_MS = Object.fromEntries(
      (Object.keys(DEFAULT_LIMITS) as CamRule[]).map((r) => [r, (limits?.[r] ?? DEFAULT_LIMITS[r]) * 1000]),
    ) as Record<CamRule, number>;

    const tick = () => {
      const now = Date.now();
      const ended = stream.getVideoTracks().every((tr) => tr.readyState === 'ended');
      const st = ended ? { faces: 0, turn: 0.5, tilt: 0.5 } : trackFace(tracker, v);
      if (!st) return;
      if (st.faces === 1 && !base) {
        calib.push({ turn: st.turn, tilt: st.tilt });
        if (calib.length >= 6) {
          const med = (k: 'turn' | 'tilt') => calib.map((c) => c[k]).sort((a, b) => a - b)[Math.floor(calib.length / 2)];
          base = { turn: med('turn'), tilt: med('tilt') };
        }
      }
      const away = st.faces === 1 && !!base && (Math.abs(st.turn - base.turn) > 0.22 || Math.abs(st.tilt - base.tilt) > 0.12);
      const now_: Record<CamRule, boolean> = {
        ev_face_missing: st.faces === 0,
        ev_face_multiple: st.faces > 1,
        ev_look_away: away,
      };
      let shown: CamRule | null = null;
      for (const r of Object.keys(LIMIT_MS) as CamRule[]) {
        if (!on(r) || !now_[r] || now < pausedUntil) {
          close(r, lastSeen[r] ?? now);
          delete since[r];
          continue;
        }
        since[r] ??= now;
        lastSeen[r] = now;
        const lasted = now - since[r]!;
        if (rules[r] === 'log') {
          if (lasted >= LIMIT_MS[r]) open[r] ??= since[r]!;
          if (lasted >= Math.min(NOTICE_MS, LIMIT_MS[r] / 2) && !shown) shown = r;
          continue;
        }
        if (lasted >= LIMIT_MS[r]) {
          incident.current?.(r, since[r]!, now);
          for (const k of Object.keys(since) as CamRule[]) delete since[k];
          pausedUntil = now + PAUSE_MS;
          breach.current(r);
          break;
        }
        if (lasted >= Math.min(NOTICE_MS, LIMIT_MS[r] / 2) && !shown) shown = r;
      }
      setIssue(shown);
    };
    const h = setInterval(tick, 300);
    return () => {
      clearInterval(h);
      const end = Date.now();
      for (const r of Object.keys(open) as CamRule[]) close(r, end);
    };
  }, [stream, tracker, rules, limits]);

  return (
    <div className={`cam-pip${issue ? ' warn' : ''}${preview ? '' : ' no-preview'}${!preview && !issue ? ' idle' : ''}`}>
      <video ref={video} playsInline muted />
      <div className="cam-pip-label">
        <span className="dot" /> {issue ? t(`take.camera.issue.${issue}`) : t('take.camera.on')}
      </div>
    </div>
  );
}
