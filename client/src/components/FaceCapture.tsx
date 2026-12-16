import { CameraOff, RotateCcw, ScanFace } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { drawFaceMesh, resetFaceMesh } from '../faceMesh';
import { loadFaceTracker, trackFace, type FaceState } from '../faceTracker';
import { useI18n } from '../i18n';
import { Button, Check, errorText, Modal } from './ui';

type Pose = 'straight' | 'left' | 'right';

export type ScanPhase = 'intro' | 'camera' | 'sending' | 'error';

/** Runs the camera, the live tracker and the pose challenge; the pictures go to onFrames. */
export function useFaceScan(onFrames: (challengeId: string, frames: string[]) => Promise<void>, initial: ScanPhase = 'camera') {
  const { t } = useI18n();
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  /** The latest thing the tracker saw, and whether the current pose is right (the net turns green). */
  const latest = useRef<FaceState | null>(null);
  const goodRef = useRef(false);
  const onFramesRef = useRef(onFrames);
  onFramesRef.current = onFrames;
  const stream = useRef<MediaStream | null>(null);
  const [phase, setPhase] = useState<ScanPhase>(initial);
  const [pose, setPose] = useState<Pose | null>(null);
  const [step, setStep] = useState(0);
  const [count, setCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [noCamera, setNoCamera] = useState(false);
  const [flash, setFlash] = useState(false);
  /** What the live tracker sees right now (automatic mode). */
  const [hint, setHint] = useState<null | 'noFace' | 'many' | 'more' | 'straighter'>(null);
  const [auto, setAuto] = useState(false);
  const run = useRef(0);
  const [timedOut, setTimedOut] = useState(false);

  const stop = () => {
    stream.current?.getTracks().forEach((tr) => tr.stop());
    stream.current = null;
  };
  useEffect(() => stop, []);

  const snap = () => {
    const v = video.current!;
    const c = document.createElement('canvas');
    const scale = Math.min(1, 640 / (v.videoWidth || 640));
    c.width = Math.round((v.videoWidth || 640) * scale);
    c.height = Math.round((v.videoHeight || 480) * scale);
    c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
    setFlash(true);
    setTimeout(() => setFlash(false), 150);
    return c.toDataURL('image/jpeg', 0.88);
  };

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const start = useCallback(async () => {
    const my = ++run.current;
    setError(null);
    setTimedOut(false);
    setPhase('camera');
    setStep(0);
    setPose(null);
    try {
      if (!stream.current) {
        if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('no camera', 'NotFoundError');
        stream.current = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false });
      }
      if (my !== run.current) return;
      const v = video.current!;
      v.srcObject = stream.current;
      await v.play().catch(() => undefined);
      // The live tracker takes each picture by itself at the right moment; without it, a countdown is used.
      const lm = await loadFaceTracker().catch(() => null);
      if (my !== run.current) return;
      setAuto(!!lm);
      if (lm) {
        // Follow the face on every frame and draw its points over the picture.
        resetFaceMesh();
        latest.current = null;
        const draw = () => {
          if (my !== run.current || !stream.current) {
            canvas.current?.getContext('2d')?.clearRect(0, 0, canvas.current.width, canvas.current.height);
            return;
          }
          const v = video.current;
          const c = canvas.current;
          if (v && c) {
            const st = trackFace(lm, v);
            if (st) {
              latest.current = st;
              if (c.width !== v.videoWidth) c.width = v.videoWidth;
              if (c.height !== v.videoHeight) c.height = v.videoHeight;
              const ctx = c.getContext('2d');
              if (ctx) drawFaceMesh(ctx, st.faces === 1 ? (st.points ?? null) : null, goodRef.current, Math.abs(st.turn - 0.5) < 0.08);
            }
          }
          requestAnimationFrame(draw);
        };
        requestAnimationFrame(draw);
      }
      const ch = await api<{ id: string; poses: Pose[] }>('/face/challenge');
      const frames: string[] = [];
      let base = 0.5;
      let firstSide = 0;
      for (let i = 0; i < ch.poses.length; i++) {
        if (my !== run.current) return;
        setStep(i);
        setPose(ch.poses[i]);
        setHint(null);
        if (lm) {
          const begun = Date.now();
          let goodSince = 0;
          for (;;) {
            await sleep(80);
            if (my !== run.current) return;
            if (Date.now() - begun > 25_000) throw new Error('timeout');
            const st = latest.current;
            if (!st) continue;
            let good = false;
            if (st.faces === 0) setHint('noFace');
            else if (st.faces > 1) setHint('many');
            else if (ch.poses[i] === 'straight') {
              good = Math.abs(st.turn - 0.5) < 0.1;
              setHint(good ? null : 'straighter');
            } else {
              const off = st.turn - base;
              // A clear turn; the second one to the other side than the first.
              good = Math.abs(off) > 0.2 && (firstSide === 0 || Math.sign(off) !== firstSide);
              setHint(good || Date.now() - begun < 4000 ? null : 'more');
            }
            goodRef.current = good;
            if (!good) {
              goodSince = 0;
              continue;
            }
            goodSince ||= Date.now();
            if (Date.now() - goodSince >= (ch.poses[i] === 'straight' ? 500 : 250)) {
              if (ch.poses[i] === 'straight') base = st.turn;
              else if (firstSide === 0) firstSide = Math.sign(st.turn - base);
              break;
            }
          }
          setHint(null);
          goodRef.current = false;
        } else {
          // Time to read the instruction and turn the head.
          for (let n = i === 0 ? 3 : 2; n > 0; n--) {
            setCount(n);
            await sleep(1000);
            if (my !== run.current) return;
          }
          setCount(0);
        }
        frames.push(snap());
        await sleep(250);
      }
      setPhase('sending');
      await onFramesRef.current(ch.id, frames);
      stop();
    } catch (e) {
      if (my !== run.current) return;
      if (e instanceof DOMException) {
        setNoCamera(true);
        setError(t(e.name === 'NotAllowedError' ? 'face.cameraDenied' : 'face.noCamera'));
      } else if (e instanceof Error && e.message === 'timeout') {
        setTimedOut(true);
        setError(t('face.timeout'));
        // Nobody posed in time: let the camera rest until the person asks again.
        stop();
      }
      else setError(errorText(t, e));
      setPhase('error');
    }
  }, [t]);

  const cancel = () => {
    run.current++;
    stop();
  };
  useEffect(() => () => {
    run.current++;
  }, []);

  return { video, canvas, phase, setPhase, pose, step, count, error, noCamera, flash, hint, auto, timedOut, start, cancel };
}


/** The camera picture with the face net, the instruction and the three pose steps. */
export function FaceStage({ scan }: { scan: ReturnType<typeof useFaceScan> }) {
  const { t } = useI18n();
  const { video, canvas, phase, pose, step, count, noCamera, flash, hint, auto } = scan;
  return (
    <>
      <div className={`face-stage${flash ? ' flash' : ''}`}>
        {noCamera ? (
          <div className="face-nocam">
            <CameraOff />
          </div>
        ) : (
          <>
            <video ref={video} playsInline muted />
            <canvas ref={canvas} className="face-mesh" />
          </>
        )}
        {(!auto || hint === 'noFace') && !noCamera && <div className={`face-oval${pose && pose !== 'straight' ? ' turn' : ''}`} />}
        {phase === 'camera' && pose && (
          <div className="face-instr">
            <b>{t(`face.pose.${pose}`)}</b>
            {count > 0 && <span className="face-count">{count}</span>}
            {auto && hint && <span className="face-hint">{t(`face.hint.${hint}`)}</span>}
          </div>
        )}
        {phase === 'sending' && (
          <div className="face-instr">
            <span className="spinner" style={{ width: 18, height: 18, margin: 0, borderWidth: 2 }} /> <b>{t('face.checking')}</b>
          </div>
        )}
      </div>
      {phase !== 'error' && (
        <div className="face-steps">
          {[0, 1, 2].map((i) => (
            <span key={i} className={i < step || phase === 'sending' ? 'done' : i === step ? 'now' : ''} />
          ))}
        </div>
      )}
    </>
  );
}

/*
 * Face ID camera. The server gives a random order of poses (look straight, turn the head to one side,
 * then to the other); one picture is taken for each and everything is checked on the server.
 */
export function FaceCapture({
  title,
  consent,
  submitLabel,
  onFrames,
  onClose,
}: {
  title: string;
  /** Asks to agree to keeping the face's fingerprint (adding a face, registration). */
  consent?: boolean;
  submitLabel?: string;
  /** Sends the pictures; a thrown error is shown and the person may try again. */
  onFrames: (challengeId: string, frames: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const scan = useFaceScan(onFrames, consent ? 'intro' : 'camera');
  const { phase, error, noCamera, start, cancel } = scan;
  const [agreed, setAgreed] = useState(false);

  useEffect(() => {
    if (!consent) start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const close = () => {
    cancel();
    onClose();
  };

  return (
    <Modal title={<span className="row gap-sm"><ScanFace /> {title}</span>} onClose={close}>
      {phase === 'intro' ? (
        <div className="stack" style={{ gap: 14 }}>
          <p>{t('face.introText')}</p>
          <ul className="face-howto">
            <li>{t('face.howLight')}</li>
            <li>{t('face.howAlone')}</li>
            <li>{t('face.howTurn')}</li>
          </ul>
          <div className="alert info small">{t('face.privacy')}</div>
          <Check checked={agreed} onChange={setAgreed} label={t('face.consent')} />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={close}>{t('common.cancel')}</Button>
            <Button variant="primary" disabled={!agreed} onClick={start}>
              <ScanFace /> {t('face.startCamera')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="stack" style={{ gap: 14 }}>
          <FaceStage scan={scan} />
          {phase === 'error' && (
            <>
              <div className="alert error">{error}</div>
              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <Button onClick={close}>{submitLabel ?? t('common.close')}</Button>
                {!noCamera && (
                  <Button variant="primary" onClick={start}>
                    <RotateCcw /> {t('face.retry')}
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
