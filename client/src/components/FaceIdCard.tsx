import { ScanFace, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { api, del, useApi } from '../api';
import { useMe } from '../auth';
import { useFormat, useI18n } from '../i18n';
import { FaceCapture } from './FaceCapture';
import { Badge, Button, Card, Confirm, Field, Input, Modal, useToast } from './ui';

/** Profile: one's own Face ID — add, replace or remove. */
export function FaceIdCard() {
  const { t } = useI18n();
  const f = useFormat();
  const me = useMe();
  const toast = useToast();
  const state = useApi<{ enabled: boolean; enrolled: boolean; updated_at: string | null }>('/face/me');
  const [step, setStep] = useState<null | 'password' | 'capture' | 'remove'>(null);
  const [password, setPassword] = useState('');

  const s = state.data;
  if (!s || (!s.enabled && !s.enrolled)) return null;
  const begin = () => {
    setPassword('');
    setStep(me.has_password ? 'password' : 'capture');
  };

  return (
    <Card
      title={
        <h2 className="row gap-sm">
          <ScanFace /> Face ID
        </h2>
      }
      action={s.enrolled ? <Badge tone="green">{t('face.on')}</Badge> : <Badge tone="gray">{t('face.off')}</Badge>}
    >
      <div className="stack" style={{ gap: 12 }}>
        <div className="small muted">
          {s.enrolled ? t('face.enrolledText', { date: f.dateTime(s.updated_at) }) : t('face.notEnrolledText')}
        </div>
        {!s.enabled && <div className="alert warning small">{t('face.disabledByAdmin')}</div>}
        <div className="row wrap gap-sm">
          {s.enabled && (
            <Button variant={s.enrolled ? undefined : 'primary'} onClick={begin}>
              <ScanFace /> {s.enrolled ? t('face.update') : t('face.add')}
            </Button>
          )}
          {s.enrolled && (
            <Button variant="danger-ghost" onClick={() => setStep('remove')}>
              <Trash2 /> {t('face.remove')}
            </Button>
          )}
        </div>
      </div>

      {step === 'password' && (
        <Modal
          title={t('face.confirmPassword')}
          onClose={() => setStep(null)}
          footer={
            <>
              <Button onClick={() => setStep(null)}>{t('common.cancel')}</Button>
              <Button variant="primary" disabled={!password} onClick={() => setStep('capture')}>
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
      {step === 'capture' && (
        <FaceCapture
          title={s.enrolled ? t('face.update') : t('face.add')}
          consent
          onClose={() => setStep(null)}
          onFrames={async (challengeId, frames) => {
            const r = await api('/face/me', { body: { challengeId, frames, password: password || undefined, consent: true } });
            state.setData(r);
            setStep(null);
            toast(t('face.saved'), 'success');
          }}
        />
      )}
      {step === 'remove' && (
        <Confirm
          title={t('face.remove')}
          text={t('face.removeText')}
          danger
          confirmLabel={t('face.remove')}
          onConfirm={async () => state.setData(await del('/face/me'))}
          onClose={() => setStep(null)}
        />
      )}
    </Card>
  );
}
