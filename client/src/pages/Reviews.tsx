import { ArrowRight, CheckCircle2, PenLine, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { put, useApi } from '../api';
import { Subj } from '../components/common';
import { RubricList, WordCounter } from '../components/Essay';
import { RichText } from '../components/RichText';
import { Badge, Button, Card, Empty, Field, Input, Loader, PageHead, PctBadge, Tabs, Textarea, useAction } from '../components/ui';
import { useFormat, useI18n } from '../i18n';
import { useLoc } from '../localize';

/** Teacher's queue: attempts whose essays wait for grading, and those already graded. */
export function Reviews() {
  const { t } = useI18n();
  const f = useFormat();
  const tr = useLoc();
  const nav = useNavigate();
  const [tab, setTab] = useState<'pending' | 'graded'>('pending');
  const list = useApi<any[]>('/reviews', { status: tab });
  const count = useApi<{ pending: number }>('/reviews/count');
  return (
    <>
      <PageHead title={t('nav.reviews')} subtitle={t('essay.queueSubtitle')} />
      <Tabs
        tabs={[
          { id: 'pending', label: t('essay.tabPending'), count: count.data?.pending },
          { id: 'graded', label: t('essay.tabGraded') },
        ]}
        value={tab}
        onChange={setTab}
      />
      <Loader state={list}>
        {(rows) =>
          rows.length ? (
            <Card flush>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t('common.student')}</th>
                      <th>{t('common.test')}</th>
                      <th>{t('essay.essays')}</th>
                      <th>{t('common.date')}</th>
                      <th>{tab === 'pending' ? t('common.status') : t('common.result')}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.id} className="click" onClick={() => nav(`/app/reviews/${r.id}`)}>
                        <td className="bold">
                          {r.last_name} {r.first_name}
                        </td>
                        <td>
                          {tr(r, 'title')}
                          <div className="tiny muted">
                            <Subj name={r.subject_name} />
                          </div>
                        </td>
                        <td>
                          {r.graded} / {r.essays}
                        </td>
                        <td className="nowrap">{f.dateTime(r.completed_at)}</td>
                        <td>{tab === 'pending' ? <Badge tone="orange">{t('essay.pending')}</Badge> : <PctBadge value={r.percentage} />}</td>
                        <td className="nowrap">
                          <Link to={`/app/reviews/${r.id}`} className="btn sm" onClick={(e) => e.stopPropagation()}>
                            <PenLine size={15} /> {tab === 'pending' ? t('essay.grade') : t('essay.openGrading')}
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ) : (
            <Empty title={tab === 'pending' ? t('essay.queueEmpty') : t('essay.gradedEmpty')} icon={<CheckCircle2 />} />
          )
        }
      </Loader>
    </>
  );
}

interface Draft {
  criteria: { score: string; comment: string }[];
  score: string;
  comment: string;
}

const draftOf = (e: any): Draft => ({
  criteria: (e.rubric ?? []).map((_: any, i: number) => {
    const c = e.feedback?.criteria?.[i];
    return { score: c ? String(c.score) : '', comment: c?.comment ?? '' };
  }),
  score: e.score != null ? String(e.score) : '',
  comment: e.feedback?.comment ?? '',
});

function EssayGrader({ e, canGrade, attemptId, onSaved }: { e: any; canGrade: boolean; attemptId: number; onSaved: () => void }) {
  const { t } = useI18n();
  const f = useFormat();
  const tr = useLoc();
  const [d, setD] = useState<Draft>(() => draftOf(e));
  const { busy, run } = useAction();
  useEffect(() => setD(draftOf(e)), [e]);
  const hasRubric = !!e.rubric?.length;
  const total = hasRubric ? d.criteria.reduce((s, c) => s + (Number(c.score) || 0), 0) : Number(d.score) || 0;
  const complete = hasRubric ? d.criteria.every((c) => c.score !== '') : d.score !== '';
  const over = hasRubric ? d.criteria.some((c, i) => Number(c.score) > e.rubric[i].max || Number(c.score) < 0) : total > e.max_score || total < 0;
  const save = () =>
    run(async () => {
      await put(`/reviews/${attemptId}/${e.id}`, {
        ...(hasRubric ? { criteria: d.criteria.map((c) => ({ score: Number(c.score), comment: c.comment.trim() || undefined })) } : { score: Number(d.score) }),
        comment: d.comment.trim(),
      });
      onSaved();
    }, t('essay.saved'));
  return (
    <Card>
      <div className="row between" style={{ alignItems: 'flex-start' }}>
        <div>
          <div className="small muted">{t('result.questionN', { n: e.number })}</div>
          <RichText text={tr(e)} className="bold" />
        </div>
        {e.graded_at ? (
          <Badge tone="green">
            {e.score} / {e.max_score}
          </Badge>
        ) : (
          <Badge tone="orange">{t('essay.pending')}</Badge>
        )}
      </div>
      {e.image_url && <img className="q-image mt" src={e.image_url} alt="" />}
      <div className="essay-text mt">{e.answer || <span className="muted">{t('essay.notWritten')}</span>}</div>
      <div className="mt-sm">
        <WordCounter text={e.answer ?? ''} min={e.min_words} max={e.max_words} />
      </div>
      {e.graded_at && (
        <div className="tiny muted mt-sm">
          {t('essay.gradedBy', { name: e.grader ?? '—', date: f.dateTime(e.graded_at) })}
        </div>
      )}
      {!e.answer ? null : canGrade ? (
        <div className="essay-grade mt">
          {hasRubric ? (
            e.rubric.map((c: any, i: number) => (
              <div className="essay-crit" key={i}>
                <div className="row between">
                  <span className="bold small">{c.name}</span>
                  <span className="row gap-sm small nowrap">
                    <Input
                      type="number"
                      min={0}
                      max={c.max}
                      step={0.5}
                      style={{ width: 80 }}
                      value={d.criteria[i]?.score ?? ''}
                      aria-label={c.name}
                      onChange={(ev) => setD({ ...d, criteria: d.criteria.map((x, j) => (j === i ? { ...x, score: ev.target.value } : x)) })}
                    />
                    / {c.max}
                  </span>
                </div>
                <Input
                  className="mt-sm"
                  value={d.criteria[i]?.comment ?? ''}
                  placeholder={t('essay.criterionComment')}
                  maxLength={2000}
                  onChange={(ev) => setD({ ...d, criteria: d.criteria.map((x, j) => (j === i ? { ...x, comment: ev.target.value } : x)) })}
                />
              </div>
            ))
          ) : (
            <Field label={t('essay.scoreOf', { n: e.max_score })}>
              <Input type="number" min={0} max={e.max_score} step={0.5} style={{ width: 120 }} value={d.score} onChange={(ev) => setD({ ...d, score: ev.target.value })} />
            </Field>
          )}
          <Field label={t('essay.teacherComment')} className="mt-sm">
            <Textarea value={d.comment} maxLength={5000} placeholder={t('essay.commentPlaceholder')} onChange={(ev) => setD({ ...d, comment: ev.target.value })} />
          </Field>
          <div className="row between mt-sm wrap">
            <span className="bold" style={over ? { color: 'var(--red)' } : undefined}>{t('essay.total', { n: Math.round(total * 100) / 100, max: e.max_score })}</span>
            <Button variant="primary" loading={busy} disabled={!complete || over} onClick={save}>
              <Save /> {e.graded_at ? t('essay.update') : t('essay.saveGrade')}
            </Button>
          </div>
        </div>
      ) : (
        <>
          {e.graded_at && <RubricList rubric={e.rubric} scores={e.feedback?.criteria} />}
          {e.feedback?.comment && <div className="alert info mt-sm pre">{e.feedback.comment}</div>}
        </>
      )}
    </Card>
  );
}

/** One attempt: the student's essays with grading forms. */
export function ReviewGrade() {
  const { id } = useParams();
  const { t } = useI18n();
  const f = useFormat();
  const tr = useLoc();
  const state = useApi<any>(`/reviews/${id}`);
  return (
    <Loader state={state}>
      {(r) => (
        <>
          <PageHead
            title={`${r.student.last_name} ${r.student.first_name}`}
            subtitle={`${tr(r.test, 'title')} · ${f.dateTime(r.completed_at)}`}
            back={{ to: '/app/reviews', label: t('nav.reviews') }}
            actions={
              <>
                <Link to={`/app/attempts/${r.id}/result`} className="btn">
                  {t('essay.wholeResult')}
                </Link>
                {r.next_id && (
                  <Link to={`/app/reviews/${r.next_id}`} className="btn primary">
                    {t('essay.next')} <ArrowRight size={17} />
                  </Link>
                )}
              </>
            }
          />
          <div className="row wrap mb small">
            {r.pending_review ? <Badge tone="orange">{t('essay.pending')}</Badge> : <Badge tone="green">{t('essay.allGraded')}</Badge>}
            <Badge tone="gray">{t('result.pointsOf', { score: r.score, max: r.max_score })}</Badge>
            {!r.pending_review && <PctBadge value={r.percentage} />}
          </div>
          {!r.can_grade && <div className="alert info mb">{t('essay.readOnly')}</div>}
          <div className="stack" style={{ maxWidth: 900 }}>
            {r.essays.map((e: any) => (
              <EssayGrader key={e.id} e={e} canGrade={r.can_grade} attemptId={r.id} onSaved={state.reload} />
            ))}
          </div>
        </>
      )}
    </Loader>
  );
}
