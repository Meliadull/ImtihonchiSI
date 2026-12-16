import { Router } from 'express';
import { z } from 'zod';
import { all, get, now, run, tx } from '../db.js';
import { badRequest, conflict, forbidden, int, notFound, parse, requireAuth, requireRole, user } from '../http.js';
import { attemptScope, loadTest } from '../services/access.js';
import { audit } from '../services/audit.js';
import { recomputeAttempt, type AttemptRow } from '../services/attempts.js';
import { notify } from '../services/notify.js';
import { loadQuestions } from '../services/tests.js';
import type { AuthUser } from '../types.js';

/*
 * Essays are graded by people: the teacher who owns the test (or an administrator) gives points per criterion
 * and writes comments. Auditors can read everything here but change nothing.
 */
export const reviewsRouter = Router();
reviewsRouter.use(requireAuth, requireRole('teacher', 'admin', 'auditor'));

const canGrade = (u: AuthUser, teacherId: number) => u.role === 'admin' || (u.role === 'teacher' && u.id === teacherId);

interface Feedback {
  criteria?: { score: number; comment?: string }[];
  comment?: string;
}

/** Attempts with written essays: waiting for grading, or already graded. */
reviewsRouter.get('/', (req, res) => {
  const me = user(req);
  const status = req.query.status === 'graded' ? 'graded' : 'pending';
  const scope = attemptScope(me);
  const rows = all<any>(
    `SELECT at.id, at.completed_at, at.percentage, at.score, at.max_score, at.pending_review, at.finish_reason,
       u.id AS student_id, u.first_name, u.last_name, t.id AS test_id, t.title, t.title_ru, s.name AS subject_name,
       (SELECT COUNT(*) FROM student_answers sa JOIN questions q ON q.id = sa.question_id
          WHERE sa.attempt_id = at.id AND q.type = 'essay' AND sa.answer IS NOT NULL) AS essays,
       (SELECT COUNT(*) FROM student_answers sa JOIN questions q ON q.id = sa.question_id
          WHERE sa.attempt_id = at.id AND q.type = 'essay' AND sa.answer IS NOT NULL AND sa.graded_at IS NOT NULL) AS graded,
       (SELECT MAX(sa.graded_at) FROM student_answers sa WHERE sa.attempt_id = at.id) AS graded_at
     FROM attempts at JOIN tests t ON t.id = at.test_id JOIN users u ON u.id = at.user_id JOIN subjects s ON s.id = t.subject_id
     WHERE at.status = 'completed' AND t.is_sample = 0 AND ${scope.sql}
       AND EXISTS (SELECT 1 FROM student_answers sa JOIN questions q ON q.id = sa.question_id
                   WHERE sa.attempt_id = at.id AND q.type = 'essay' AND sa.answer IS NOT NULL)
       AND at.pending_review = ?
     ORDER BY ${status === 'pending' ? 'at.completed_at ASC' : 'graded_at DESC'} LIMIT 300`,
    ...scope.params,
    status === 'pending' ? 1 : 0,
  );
  res.json(rows);
});

/** How many attempts wait for grading (the badge in the menu). */
reviewsRouter.get('/count', (req, res) => {
  const scope = attemptScope(user(req));
  const c = get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM attempts at JOIN tests t ON t.id = at.test_id
     WHERE at.status = 'completed' AND at.pending_review = 1 AND ${scope.sql}`,
    ...scope.params,
  )!.c;
  res.json({ pending: c });
});

function loadForReview(me: AuthUser, attemptId: number) {
  const at = get<AttemptRow>('SELECT * FROM attempts WHERE id = ?', attemptId);
  if (!at) throw notFound('attempt_not_found');
  const test = loadTest(at.test_id);
  if (me.role !== 'admin' && me.role !== 'auditor' && test.teacher_id !== me.id) throw forbidden();
  if (at.status !== 'completed') throw conflict('attempt_in_progress');
  return { at, test };
}

/** One attempt's essays with what has been graded so far. */
reviewsRouter.get('/:attemptId', (req, res) => {
  const me = user(req);
  const { at, test } = loadForReview(me, int(req.params.attemptId));
  const student = get<any>('SELECT id, first_name, last_name FROM users WHERE id = ?', at.user_id);
  const answers = new Map(
    all<any>(
      `SELECT sa.question_id, sa.answer, sa.score, sa.feedback, sa.graded_at, g.first_name || ' ' || g.last_name AS grader
       FROM student_answers sa LEFT JOIN users g ON g.id = sa.graded_by WHERE sa.attempt_id = ?`,
      at.id,
    ).map((r) => [r.question_id, r]),
  );
  const order = JSON.parse(at.question_order) as number[];
  const byId = new Map(loadQuestions(test.id).map((q) => [q.id, q]));
  const essays = order
    .map((id, i) => ({ q: byId.get(id), n: i + 1 }))
    .filter((x) => x.q?.type === 'essay')
    .map(({ q, n }) => {
      const a = answers.get(q!.id);
      return {
        id: q!.id,
        number: n,
        text: q!.text,
        text_ru: q!.text_ru,
        image_url: q!.image_url,
        max_score: q!.score,
        min_words: q!.min_words,
        max_words: q!.max_words,
        rubric: q!.rubric,
        answer: a?.answer ? (JSON.parse(a.answer) as string) : null,
        score: a?.graded_at ? a.score : null,
        feedback: a?.feedback ? (JSON.parse(a.feedback) as Feedback) : null,
        graded_at: a?.graded_at ?? null,
        grader: a?.graded_at ? a.grader : null,
      };
    });
  const scope = attemptScope(me);
  const next = get<{ id: number }>(
    `SELECT at.id FROM attempts at JOIN tests t ON t.id = at.test_id
     WHERE at.status = 'completed' AND at.pending_review = 1 AND at.id != ? AND ${scope.sql}
     ORDER BY at.completed_at ASC LIMIT 1`,
    at.id,
    ...scope.params,
  );
  res.json({
    id: at.id,
    student,
    test: { id: test.id, title: test.title, title_ru: test.title_ru },
    completed_at: at.completed_at,
    finish_reason: at.finish_reason,
    score: at.score,
    max_score: at.max_score,
    percentage: at.percentage,
    pending_review: !!at.pending_review,
    can_grade: canGrade(me, test.teacher_id),
    essays,
    next_id: next?.id ?? null,
  });
});

const gradeBody = z.object({
  /** Points per criterion, in the rubric's order (when the essay has criteria). */
  criteria: z.array(z.object({ score: z.number().min(0), comment: z.string().trim().max(2000).optional() })).max(10).optional(),
  /** Points for an essay without criteria. */
  score: z.number().min(0).optional(),
  comment: z.string().trim().max(5000).optional().default(''),
});

/** Grades (or regrades) one essay. When the last essay of the attempt is graded, the student is told. */
reviewsRouter.put('/:attemptId/:questionId', (req, res) => {
  const me = user(req);
  const { at, test } = loadForReview(me, int(req.params.attemptId));
  if (!canGrade(me, test.teacher_id)) throw forbidden();
  const qid = int(req.params.questionId);
  const q = loadQuestions(test.id).find((x) => x.id === qid);
  if (!q || q.type !== 'essay') throw notFound('question_not_found');
  const row = get<{ answer: string | null }>('SELECT answer FROM student_answers WHERE attempt_id = ? AND question_id = ?', at.id, qid);
  if (!row?.answer) throw badRequest('essay_not_written');
  const b = parse(gradeBody, req.body);
  let score: number;
  const feedback: Feedback = { comment: b.comment || undefined };
  if (q.rubric?.length) {
    if (!b.criteria || b.criteria.length !== q.rubric.length) throw badRequest('essay_criteria_required');
    b.criteria.forEach((c, i) => {
      if (c.score > q.rubric![i].max) throw badRequest('score_exceeds_max');
    });
    score = b.criteria.reduce((s, c) => s + c.score, 0);
    feedback.criteria = b.criteria.map((c) => ({ score: c.score, comment: c.comment || undefined }));
  } else {
    if (b.score === undefined) throw badRequest('essay_score_required');
    if (b.score > q.score) throw badRequest('score_exceeds_max');
    score = b.score;
  }
  score = Math.round(score * 100) / 100;
  const wasPending = !!at.pending_review;
  const result = tx(() => {
    run(
      `UPDATE student_answers SET score = ?, is_correct = ?, feedback = ?, graded_by = ?, graded_at = ?
       WHERE attempt_id = ? AND question_id = ?`,
      score,
      score >= q.score / 2 ? 1 : 0,
      JSON.stringify(feedback),
      me.id,
      now(),
      at.id,
      qid,
    );
    return recomputeAttempt(at.id);
  });
  audit(req, 'essay.grade', { entityType: 'attempt', entityId: at.id, metadata: { testId: test.id, questionId: qid, score, max: q.score } });
  if (wasPending && result.pending === 0) {
    notify(at.user_id, 'essay_graded', { test: test.title, percentage: result.percentage }, `/app/attempts/${at.id}/result`);
  }
  res.json({ score, attempt: result });
});
