import { Cctv, CheckCircle2, Clock, EyeOff, Hourglass, Info, MinusCircle, PenLine, RotateCcw, ShieldAlert, Trophy, XCircle } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api, useApi } from '../api';
import { useMe } from '../auth';
import { ScoreRing } from '../components/charts';
import { OptionText } from '../components/common';
import { RichText } from '../components/RichText';
import { Badge, Button, Card, Field, Input, Loader, Modal, PageHead, Textarea, useAction } from '../components/ui';
import { useFormat, useI18n } from '../i18n';
import { useLoc, useSubjectName } from '../localize';
import { violationText } from '../proctoring';
import { RubricList, wordCount } from '../components/Essay';

/** An essay as the student wrote it, with the teacher's scores and comments once graded. */
export function EssayResult({ e, n }: { e: any; n?: number }) {
  const { t } = useI18n();
  const tr = useLoc();
  return (
    <Card>
      <div className="row between" style={{ alignItems: 'flex-start' }}>
        <div>
          {n ? <div className="small muted">{t('result.questionN', { n })}</div> : null}
          <RichText text={tr(e)} className="bold" />
        </div>
        {e.graded ? (
          <Badge tone="blue">
            {e.score} / {e.max_score}
          </Badge>
        ) : (
          <Badge tone="orange">{t('essay.pending')}</Badge>
        )}
      </div>
      <div className="essay-text mt">{e.answer || <span className="muted">{t('essay.notWritten')}</span>}</div>
      <div className="tiny muted mt-sm">{t('essay.words', { n: wordCount(e.answer) })}</div>
      {e.graded && <RubricList rubric={e.rubric} scores={e.criteria} />}
      {e.comment && (
        <div className="alert info mt-sm" style={{ textAlign: 'left' }}>
          <Info />
          <div>
            <div className="tiny bold">{t('essay.teacherComment')}</div>
            <div className="pre">{e.comment}</div>
          </div>
        </div>
      )}
    </Card>
  );
}

function ReviewItem({ q, n }: { q: any; n: number }) {
  const { t } = useI18n();
  const tr = useLoc();
  const chosen = (id: number) => (Array.isArray(q.answer) ? q.answer.includes(id) : q.answer === id);
  const icon = q.is_correct === 1 ? <CheckCircle2 color="var(--green)" /> : q.is_correct === 0 ? <XCircle color="var(--red)" /> : <MinusCircle color="var(--faint)" />;
  return (
    <Card>
      <div className="row between" style={{ alignItems: 'flex-start' }}>
        <div className="row" style={{ alignItems: 'flex-start' }}>
          {icon}
          <div>
            <div className="small muted">{t('result.questionN', { n })}</div>
            <RichText text={tr(q)} className="bold" />
          </div>
        </div>
        <Badge tone={q.is_correct === 1 ? 'green' : q.is_correct === 0 ? 'red' : 'gray'}>
          {q.score} / {q.max_score}
        </Badge>
      </div>
      {q.image_url && <img className="q-image mt" src={q.image_url} alt="" />}
      <div className="mt">
        {q.type === 'short_text' ? (
          <div className="stack" style={{ gap: 8 }}>
            <div className={`answer-opt ${q.is_correct === 1 ? 'correct' : q.answer ? 'wrong' : ''}`} style={{ margin: 0 }}>
              <span className="muted small">{t('result.yourAnswer')}:</span> <b>{q.answer ?? '—'}</b>
            </div>
            <div className="small">
              <span className="muted">{t('result.acceptedAnswers')}:</span> {q.options.map((o: any) => tr(o)).join('; ')}
            </div>
          </div>
        ) : (
          q.options.map((o: any) => (
            <div key={o.id} className={`answer-opt ${o.is_correct ? 'correct' : chosen(o.id) ? 'wrong' : ''}`} style={{ cursor: 'default' }}>
              <input type={q.type === 'multiple' ? 'checkbox' : 'radio'} readOnly checked={chosen(o.id)} />
              <span className="grow">
                <OptionText type={q.type} text={tr(o)} image={o.image_url} />
              </span>
              {o.is_correct && <Badge tone="green">{t('result.correctAnswer')}</Badge>}
            </div>
          ))
        )}
      </div>
      {q.explanation && (
        <div className="alert info" style={{ marginTop: 10 }}>
          <Info />
          <RichText text={tr(q, 'explanation')} />
        </div>
      )}
    </Card>
  );
}

/** Camera incidents (a second face, no face, looking away) with when they happened: for the proctor to check. */
function Incidents({ r }: { r: any }) {
  const { t } = useI18n();
  const f = useFormat();
  const offset = (iso: string) => {
    const s = Math.max(0, Math.round((Date.parse(iso) - Date.parse(r.started_at)) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return (
    <div className="mt" style={{ maxWidth: 820, margin: '24px auto 0' }}>
      <Card flush title={<h2 className="row gap-sm"><Cctv /> {t('incidents.title', { n: r.incidents.length })}</h2>}>
        <div className="alert info small" style={{ margin: '0 16px 12px' }}>{t('incidents.hint')}</div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t('incidents.what')}</th>
                <th>{t('incidents.when')}</th>
                <th>{t('incidents.atMinute')}</th>
                <th>{t('incidents.duration')}</th>
              </tr>
            </thead>
            <tbody>
              {r.incidents.map((x: any, i: number) => (
                <tr key={i}>
                  <td className="bold">{t(`proctor.rule.${x.type}`)}</td>
                  <td className="nowrap">
                    {time(x.started_at)} – {time(x.ended_at)}
                    <div className="tiny muted">{f.date(x.started_at)}</div>
                  </td>
                  <td className="nowrap">{offset(x.started_at)}</td>
                  <td className="nowrap">{t('incidents.seconds', { n: x.duration_sec })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

function AdjustScore({ r, onDone }: { r: any; onDone: () => void }) {
  const { t } = useI18n();
  const [score, setScore] = useState(String(r.score));
  const [reason, setReason] = useState('');
  const { busy, run } = useAction();
  return (
    <Modal
      title={t('result.adjustTitle')}
      onClose={onDone}
      footer={
        <>
          <Button onClick={onDone}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={async () => {
              const ok = await run(() => api(`/attempts/${r.id}/score`, { method: 'PATCH', body: { score: Number(score), reason } }), t('common.saved'));
              if (ok) onDone();
            }}
          >
            {t('common.save')}
          </Button>
        </>
      }
    >
      <div className="alert warning mb">{t('result.adjustWarn')}</div>
      <div className="stack" style={{ gap: 14 }}>
        <Field label={`${t('result.score')} (max ${r.max_score})`}>
          <Input type="number" min={0} max={r.max_score} step={0.5} value={score} onChange={(e) => setScore(e.target.value)} />
        </Field>
        <Field label={t('result.reason')}>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}

export function AttemptResult() {
  const { id } = useParams();
  const me = useMe();
  const { t } = useI18n();
  const f = useFormat();
  const loc = useLocation() as { state?: { auto?: boolean } };
  const tr = useLoc();
  const sn = useSubjectName();
  const state = useApi(`/attempts/${id}/result`);
  const [review, setReview] = useState(me.role !== 'student');
  const [adjust, setAdjust] = useState(false);
  const reasonText = (type: string, detail?: string | null) => violationText(t, type, detail);

  return (
    <Loader state={state}>
      {(r: any) => (
        <>
          {me.role !== 'student' && (
            <PageHead
              title={tr(r.test, 'title')}
              subtitle={`${r.student.last_name} ${r.student.first_name} · ${f.dateTime(r.completed_at)}`}
              back={{ to: r.can_open_test ? `/app/tests/${r.test.id}` : `/app/students/${r.student.id}`, label: t('common.back') }}
              actions={
                <>
                  {r.essays?.length > 0 && me.role !== 'auditor' && (
                    <Link to={`/app/reviews/${r.id}`} className={`btn ${r.pending_review ? 'primary' : ''}`}>
                      <PenLine size={17} /> {r.pending_review ? t('essay.gradeNow') : t('essay.openGrading')}
                    </Link>
                  )}
                  {me.role === 'admin' && <Button onClick={() => setAdjust(true)}>{t('result.adjust')}</Button>}
                </>
              }
            />
          )}
          <div className="card center" style={{ maxWidth: 720, margin: '0 auto', padding: '32px 24px' }}>
            {me.role === 'student' && (
              <>
                <div style={{ fontSize: 44 }}>{r.violation ? '⛔' : r.pending_review ? '⏳' : r.show_result ? (r.passed ? '🏆' : '📘') : '✅'}</div>
                <h1>{r.violation ? t('result.violationTitle') : t('result.finished')}</h1>
                <p className="muted" style={{ marginTop: 6 }}>
                  {sn(r.test.subject)} — {tr(r.test, 'title')}
                </p>
                {loc.state?.auto && !r.violation && <div className="alert warning" style={{ justifyContent: 'center' }}>{t('result.autoFinished')}</div>}
              </>
            )}
            {r.violation && (
              <div className="alert error" style={{ textAlign: 'left' }}>
                <ShieldAlert />
                <div>
                  <b>{t(me.role === 'student' ? 'result.violationText' : 'result.violationStaff')}</b>
                  <div>{t('result.violationReason', { reason: reasonText(r.violation, r.violation_detail) })}</div>
                  {r.warning && <div>{t('result.warningGiven', { reason: reasonText(r.warning, r.warning_detail) })}</div>}
                </div>
              </div>
            )}
            {!r.violation && r.warning && (
              <div className="alert warning" style={{ textAlign: 'left' }}>
                <ShieldAlert /> {t('result.warningGiven', { reason: reasonText(r.warning, r.warning_detail) })}
              </div>
            )}
            {r.pending_review && (
              <div className="alert warning mt" style={{ textAlign: 'left' }}>
                <Hourglass />
                <div>
                  <b>{t('essay.pendingTitle')}</b>
                  <div>{t(me.role === 'student' ? 'essay.pendingStudent' : 'essay.pendingStaff')}</div>
                </div>
              </div>
            )}
            {r.show_result && !(r.pending_review && me.role === 'student') ? (
              <>
                <div className="row" style={{ justifyContent: 'center', margin: '20px 0 6px' }}>
                  <ScoreRing value={r.percentage ?? 0} />
                </div>
                <div className="muted">
                  {t('result.pointsOf', { score: r.score, max: r.max_score })}
                </div>
                <div className="row" style={{ justifyContent: 'center', marginTop: 10 }}>
                  <Badge tone={r.passed ? 'green' : 'red'}>
                    {r.passed ? t('result.passed') : t('result.failed')} · {t('result.passScore', { n: r.pass_score })}
                  </Badge>
                </div>
                <div className="grid g3 mt" style={{ textAlign: 'left' }}>
                  <div className="card stat" style={{ boxShadow: 'none' }}>
                    <div className="stat-icon tone-green"><CheckCircle2 /></div>
                    <div>
                      <div className="stat-label">{t('result.correct')}</div>
                      <div className="stat-value">{r.correct_count}</div>
                    </div>
                  </div>
                  <div className="card stat" style={{ boxShadow: 'none' }}>
                    <div className="stat-icon tone-red"><XCircle /></div>
                    <div>
                      <div className="stat-label">{t('result.wrong')}</div>
                      <div className="stat-value">{r.wrong_count + r.skipped_count}</div>
                    </div>
                  </div>
                  <div className="card stat" style={{ boxShadow: 'none' }}>
                    <div className="stat-icon tone-blue"><Clock /></div>
                    <div>
                      <div className="stat-label">{t('result.time')}</div>
                      <div className="stat-value">{f.duration(r.duration_sec)}</div>
                    </div>
                  </div>
                </div>
              </>
            ) : r.pending_review && me.role === 'student' ? null : (
              <div className="alert info mt" style={{ justifyContent: 'center' }}>
                <EyeOff /> {t('result.hiddenByTeacher')}
              </div>
            )}
            {r.answers_after_end && <div className="alert info mt">{t('result.answersAfterEnd')}</div>}
            {me.role === 'student' && (
              <div className="row wrap mt" style={{ justifyContent: 'center' }}>
                {r.show_answers && r.review && (
                  <Button variant="primary" onClick={() => setReview((v) => !v)}>
                    <Trophy /> {review ? t('result.hideReview') : t('result.showReview')}
                  </Button>
                )}
                {r.can_retry && (
                  <Link to={r.is_practice ? '/app/practice' : '/app/my-tests'} className="btn">
                    <RotateCcw size={17} /> {t('student.retry')}
                  </Link>
                )}
                {r.is_practice && !r.can_retry && (
                  <Link to="/app/practice" className="btn">
                    {t('practice.backToList')}
                  </Link>
                )}
                <Link to="/app" className="btn">
                  {t('result.toHome')}
                </Link>
              </div>
            )}
          </div>
          {r.incidents?.length > 0 && <Incidents r={r} />}
          {r.essays?.length > 0 && (
            <div className="stack mt" style={{ maxWidth: 820, margin: '24px auto 0' }}>
              <h2>{t(me.role === 'student' ? 'essay.myEssays' : 'essay.essays')}</h2>
              {r.essays.map((e: any) => (
                <EssayResult key={e.id} e={e} />
              ))}
            </div>
          )}
          {review && r.review && r.review.some((q: any) => q.type !== 'essay') && (
            <div className="stack mt" style={{ maxWidth: 820, margin: '24px auto 0' }}>
              <h2>{t('result.review')}</h2>
              {r.review.map((q: any, i: number) => (q.type === 'essay' ? null : <ReviewItem key={q.id} q={q} n={i + 1} />))}
            </div>
          )}
          {adjust && (
            <AdjustScore
              r={r}
              onDone={() => {
                setAdjust(false);
                state.reload();
              }}
            />
          )}
        </>
      )}
    </Loader>
  );
}
