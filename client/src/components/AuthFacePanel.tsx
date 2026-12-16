import { CheckCircle2, LogIn, RotateCcw, ScanFace, ShieldCheck } from 'lucide-react';
import type { User } from '../types';
import { useEffect, useState, type ReactNode } from 'react';
import { ApiError } from '../api';
import { useI18n } from '../i18n';
import { FaceStage, useFaceScan } from './FaceCapture';
import { Logo } from './Logo';
import { Button } from './ui';

/** Wide screens show the camera next to the form; on a phone the form is alone. */
export function useWideScreen() {
  const query = '(min-width: 961px)';
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return wide;
}

/**
 * Left side of the sign-in and sign-up pages when Face ID is on: the camera starts by itself and checks
 * the person while the usual form stays on the right.
 */
export function AuthFacePanel({
  mode,
  done,
  doneContent,
  onFrames,
}: {
  mode: 'login' | 'register';
  /** Registration: the face is already checked. */
  done?: boolean;
  /** Shown in place of the camera once done (e.g. who was recognized). */
  doneContent?: ReactNode;
  onFrames: (challengeId: string, frames: string[]) => Promise<void>;
}) {
  const { t } = useI18n();
  const [locked, setLocked] = useState(false);
  const scan = useFaceScan(async (id, frames) => {
    try {
      await onFrames(id, frames);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'face_locked') setLocked(true);
      throw e;
    }
  });
  const { phase, error, noCamera, timedOut, start, cancel } = scan;

  useEffect(() => {
    if (!done) start();
    else cancel();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done]);

  return (
    <div className="auth-side auth-face">
      <Logo onDark style={{ padding: 0, position: 'relative', zIndex: 2 }} />
      <div className="auth-face-body">
        <div className="auth-face-head">
          <ScanFace size={26} />
          <div>
            <h2>{t(mode === 'login' ? 'face.panel.loginTitle' : 'face.panel.registerTitle')}</h2>
            <p>{t(mode === 'login' ? 'face.panel.loginText' : 'face.panel.registerText')}</p>
          </div>
        </div>
        {done && doneContent ? (
          doneContent
        ) : done ? (
          <div className="auth-face-done">
            <CheckCircle2 size={44} />
            <b>{t('face.registerDone')}</b>
          </div>
        ) : (
          <div className="auth-face-cam">
            <FaceStage scan={scan} />
          </div>
        )}
        {!done && phase === 'error' && (
          <div className={`auth-face-msg${timedOut ? '' : ' bad'}`}>
            <span>{timedOut ? t('face.panel.paused') : noCamera ? `${error} ${t('face.panel.useForm')}` : error}</span>
            {!noCamera && !locked && (
              <Button size="sm" onClick={start}>
                <RotateCcw /> {timedOut ? t('face.panel.again') : t('face.retry')}
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="auth-face-foot">
        <ShieldCheck size={16} /> {t('face.panel.privacy')}
      </div>
    </div>
  );
}

/** Face sign-in recognized someone: who it is, before going in (or "this is not me"). */
export function FaceRecognized({ user, onContinue, onNotMe, busy }: { user: User; onContinue: () => void; onNotMe: () => void; busy?: boolean }) {
  const { t } = useI18n();
  const rows: [string, string | null][] = [
    [t('profile.firstName'), user.first_name],
    [t('profile.lastName'), user.last_name],
    ['Email', user.email],
    [t('auth.phone'), user.phone],
    [t('users.role'), t(`role.${user.role}`)],
  ];
  return (
    <div className="face-who">
      <div className="face-who-head">
        <CheckCircle2 size={30} />
        <b>{t('face.who.title')}</b>
      </div>
      <div className="face-who-user">
        {user.avatar_url ? <img src={user.avatar_url} alt="" /> : <span>{(user.first_name[0] ?? '') + (user.last_name[0] ?? '')}</span>}
        <div>
          <b>
            {user.first_name} {user.last_name}
          </b>
        </div>
      </div>
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v || '—'}</dd>
          </div>
        ))}
      </dl>
      <div className="face-who-actions">
        <Button onClick={onNotMe} disabled={busy}>
          {t('face.who.notMe')}
        </Button>
        <Button variant="primary" onClick={onContinue} disabled={busy}>
          <LogIn /> {t('face.who.continue')}
        </Button>
      </div>
    </div>
  );
}
