import { CheckCircle2, ScanFace } from 'lucide-react';
import { useState } from 'react';
import { api } from '../api';
import { useMe } from '../auth';
import { useI18n } from '../i18n';
import { FaceCapture } from './FaceCapture';
import { Button, Field, Input, Modal, useToast } from './ui';

/**
 * Before a proctored test: the student shows their face (straight, then turned both ways) and the server
 * compares it with the Face ID of their own account. A student without Face ID adds it here first.
 */
export function FaceVerifyStep({
  attemptId,
  verified,
  hasFace,
  onVerified,
}: {
  attemptId: number;
  verified: boolean;
  hasFace: boolean;
  onVerified: () => void;
}) {
  const { t } = useI18n();
  const me = useMe();
  const toast = useToast();
  const [enrolled, setEnrolled] = useState(hasFace);
  const [step, setStep] = useState<null | 'password' | 'enroll' | 'verify'>(null);
  const [password, setPassword] = useState('');

  if (verified) {
    return (
      <div className="alert success mt">
        <CheckCircle2 /> {t('take.face.done')}
      </div>
    );
  }

  return (
    <div className="face-verify mt">
      <div className="row gap-sm" style={{ alignItems: 'flex-start' }}>
        <ScanFace size={28} style={{ flexShrink: 0, color: 'var(--primary)' }} />
        <div>
          <b>{t('take.face.title')}</b>
          <div className="small muted">{enrolled ? t('take.face.text') : t('take.face.noFace')}</div>
        </div>
      </div>
      <div className="row wrap gap-sm" style={{ marginTop: 12 }}>
        {enrolled ? (
          <Button variant="primary" onClick={() => setStep('verify')}>
            <ScanFace /> {t('take.face.button')}
          </Button>
        ) : (
          <Button
            variant="primary"
            onClick={() => {
              setPassword('');
              setStep(me.has_password ? 'password' : 'enroll');
            }}
          >
            <ScanFace /> {t('face.add')}
          </Button>
        )}
      </div>

      {step === 'password' && (
        <Modal
          title={t('face.confirmPassword')}
          onClose={() => setStep(null)}
          footer={
            <>
              <Button onClick={() => setStep(null)}>{t('common.cancel')}</Button>
              <Button variant="primary" disabled={!password} onClick={() => setStep('enroll')}>
                {t('common.next')}
              </Button>
            </>
          }
        >
          <Field label={t('profile.currentPassword')} hint={t('face.passwordWhy')}>
            <Input type="password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </Field>
        </Modal>
      )}
      {step === 'enroll' && (
        <FaceCapture
          title={t('face.add')}
          consent
          onClose={() => setStep(null)}
          onFrames={async (challengeId, frames) => {
            await api('/face/me', { body: { challengeId, frames, password: password || undefined, consent: true } });
            setEnrolled(true);
            setStep(null);
            toast(t('take.face.enrolled'), 'success');
          }}
        />
      )}
      {step === 'verify' && (
        <FaceCapture
          title={t('take.face.title')}
          onClose={() => setStep(null)}
          onFrames={async (challengeId, frames) => {
            await api(`/attempts/${attemptId}/verify-face`, { body: { challengeId, frames } });
            setStep(null);
            toast(t('take.face.done'), 'success');
            onVerified();
          }}
        />
      )}
    </div>
  );
}
