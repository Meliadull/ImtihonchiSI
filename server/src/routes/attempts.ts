import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { all, get, getSetting, now, run, tx } from '../db.js';
import { badRequest, conflict, forbidden, HttpError, int, notFound, parse, requireAuth, requireRole, user } from '../http.js';
import { assertCanViewTest, leadsStudent, loadTest } from '../services/access.js';
import { audit } from '../services/audit.js';
import {
  finalizeAttempt,
  shuffle,
  STUDENT_ASSIGNMENTS_SQL,
  studentIsTargeted,
  studentStatus,
  type AssignmentRow,
  type AttemptRow,
} from '../services/attempts.js';
import { closestFace, decodeDescriptor, distance, hasFace, MATCH_DISTANCE, verifyLiveness } from '../services/face.js';
import { attemptLimits, attemptPreview, attemptRules, currentRules, RULE_IDS, rulesSnapshot } from '../services/proctoring.js';
import { loadQuestions } from '../services/tests.js';

export const attemptsRouter = Router();
export const studentRouter = Router();
attemptsRouter.use(requireAuth);
studentRouter.use(requireAuth, requireRole('student'));

const GRACE_MS = 5000;

function loadAttempt(id: number): AttemptRow {
  const a = get<AttemptRow>('SELECT * FROM attempts WHERE id = ?', id);
  if (!a) throw notFound('attempt_not_found');
  return a;
}

/** Closes the attempt if its time is up; returns the fresh row. */
function enforceDeadline(a: AttemptRow): AttemptRow {
  if (a.status === 'in_progress' && Date.parse(a.deadline_at) + GRACE_MS < Date.now()) {
    const asg = get<{ ends_at: string }>('SELECT ends_at FROM assignments WHERE id = ?', a.assignment_id)!;
    finalizeAttempt(a.id, a.deadline_at >= asg.ends_at ? 'deadline' : 'timeout');
    return loadAttempt(a.id);
  }
  return a;
}

/**
 * Identity check: a proctored test whose restrictions require it shows no questions and takes no answers
 * until the student's face matches the Face ID of their own account. Off when Face ID is switched off.
 */
function faceRequired(a: AttemptRow, isSample: boolean) {
  return !isSample && getSetting('face_login_enabled') === '1' && attemptRules(a.proctor_rules).face_verify === 'block';
}
const faceVerified = (a: AttemptRow) => !!a.face_verified_at;

/** Time limit of an attempt that starts now: the test duration, but never past the end of the assignment. */
function attemptDeadline(asg: { duration_min: number | null; ends_at: string }, test: { duration_min: number | null }) {
  const duration = asg.duration_min ?? test.duration_min;
  const byDuration = duration ? Date.now() + duration * 60_000 : Infinity;
  return new Date(Math.min(byDuration, Date.parse(asg.ends_at))).toISOString();
}

function assertFaceOk(a: AttemptRow) {
  const test = loadTest(a.test_id);
  if (faceRequired(a, !!test.is_sample) && !faceVerified(a)) throw forbidden('face_verification_required');
}

attemptsRouter.post('/', requireRole('student'), (req, res) => {
  const me = user(req);
  const { assignmentId } = parse(z.object({ assignmentId: z.number().int().positive() }), req.body);
  const result = tx(() => {
    const asg = get<AssignmentRow>('SELECT * FROM assignments WHERE id = ?', assignmentId);
    if (!asg || !studentIsTargeted(asg, me.id)) throw forbidden('not_assigned');
    const test = loadTest(asg.test_id);
    if (test.status !== 'published') throw conflict('test_not_available');
    const active = get<AttemptRow>(
      "SELECT * FROM attempts WHERE test_id = ? AND user_id = ? AND status = 'in_progress'",
      asg.test_id,
      me.id,
    );
    const completed = get<{ c: number }>("SELECT COUNT(*) AS c FROM attempts WHERE test_id = ? AND user_id = ? AND status = 'completed'", asg.test_id, me.id)!.c;
    if (completed >= asg.attempts_limit) throw conflict('no_attempts_left');
    if (active && Date.parse(active.deadline_at) + GRACE_MS >= Date.now()) return { id: active.id, resumed: true };
    if (active) finalizeAttempt(active.id, 'timeout');
    const t = now();
    if (t < asg.starts_at) throw conflict('test_not_started');
    if (t > asg.ends_at) throw conflict('test_deadline_passed');
    // Attempts count per test across all assignments of it.
    const used = get<{ c: number }>('SELECT COUNT(*) AS c FROM attempts WHERE test_id = ? AND user_id = ?', asg.test_id, me.id)!.c;
    if (used >= asg.attempts_limit) throw conflict('no_attempts_left');
    const questions = loadQuestions(test.id);
    if (!questions.length) throw conflict('test_not_available');
    const order = test.shuffle_questions ? shuffle(questions.map((q) => q.id)) : questions.map((q) => q.id);
    const optionOrder: Record<number, number[]> = {};
    if (test.shuffle_options) {
      for (const q of questions) if (q.type === 'single' || q.type === 'multiple') optionOrder[q.id] = shuffle(q.options.map((o) => o.id));
    }
    // With the identity check on, the clock starts only once the face is confirmed (see verify-face);
    // until then only the end of the assignment window applies.
    const rules = test.is_sample ? null : currentRules();
    const faceFirst = !test.is_sample && getSetting('face_login_enabled') === '1' && rules?.face_verify === 'block';
    const deadline = faceFirst ? asg.ends_at : attemptDeadline(asg, test);
    const { id } = run(
      `INSERT INTO attempts (assignment_id, test_id, user_id, status, started_at, deadline_at, question_order, option_order, ip, proctor_rules)
       VALUES (?, ?, ?, 'in_progress', ?, ?, ?, ?, ?, ?)`,
      asg.id,
      test.id,
      me.id,
      t,
      deadline,
      JSON.stringify(order),
      JSON.stringify(optionOrder),
      req.ip ?? null,
      // Practice is not proctored; real tests keep the restrictions in force when they start.
      rules ? rulesSnapshot() : null,
    );
    return { id, resumed: false, testId: test.id, attemptNo: used + 1 };
  });
  if (!result.resumed) {
    audit(req, 'attempt.start', { entityType: 'attempt', entityId: result.id, metadata: { testId: result.testId, attemptNo: result.attemptNo } });
  }
  res.status(result.resumed ? 200 : 201).json(result);
});

attemptsRouter.get('/:id', (req, res) => {
  const me = user(req);
  let a = loadAttempt(int(req.params.id));
  if (a.user_id !== me.id) throw forbidden();
  a = enforceDeadline(a);
  if (a.status === 'completed') return res.json({ id: a.id, status: 'completed' });
  const test = loadTest(a.test_id);
  const subject = get<{ name: string }>('SELECT name FROM subjects WHERE id = ?', test.subject_id)!;
  const faceReq = faceRequired(a, !!test.is_sample);
  const locked = faceReq && !faceVerified(a);
  // Until the face is confirmed the questions stay on the server.
  const questions = locked ? [] : loadQuestions(test.id);
  const byId = new Map(questions.map((q) => [q.id, q]));
  const optionOrder: Record<string, number[]> = JSON.parse(a.option_order);
  const ordered = (JSON.parse(a.question_order) as number[])
    .map((qid) => byId.get(qid))
    .filter((q): q is NonNullable<typeof q> => !!q)
    .map((q) => {
      const order = optionOrder[q.id];
      const opts = order ? order.map((oid) => q.options.find((o) => o.id === oid)!).filter(Boolean) : q.options;
      return {
        id: q.id,
        type: q.type,
        text: q.text,
        text_ru: q.text_ru,
        image_url: q.image_url,
        score: q.score,
        // Correctness is never sent while the attempt is running; short-text accepted answers are hidden entirely.
        options: q.type === 'short_text' || q.type === 'essay' ? [] : opts.map((o) => ({ id: o.id, text: o.text, text_ru: o.text_ru, image_url: o.image_url })),
        ...(q.type === 'essay' ? { min_words: q.min_words, max_words: q.max_words, rubric: q.rubric } : {}),
      };
    });
  const answers = Object.fromEntries(
    all<{ question_id: number; answer: string | null; flagged: number }>(
      'SELECT question_id, answer, flagged FROM student_answers WHERE attempt_id = ?',
      a.id,
    ).map((r) => [r.question_id, { answer: r.answer ? JSON.parse(r.answer) : null, flagged: !!r.flagged }]),
  );
  res.json({
    id: a.id,
    status: a.status,
    started_at: a.started_at,
    deadline_at: a.deadline_at,
    server_now: now(),
    // Proctoring (leaving the window ends the attempt) applies to real tests, not to practice.
    proctored: !test.is_sample,
    rules: test.is_sample ? null : attemptRules(a.proctor_rules),
    limits: test.is_sample ? null : attemptLimits(a.proctor_rules),
    camera_preview: attemptPreview(a.proctor_rules),
    warning: a.warning ?? null,
    warning_detail: a.warning_detail ?? null,
    face_required: faceReq,
    face_verified: faceVerified(a),
    /** Minutes the test lasts once the face is confirmed (the clock is not running yet). */
    duration_min: locked ? (get<{ duration_min: number | null }>('SELECT duration_min FROM assignments WHERE id = ?', a.assignment_id)!.duration_min ?? test.duration_min) : undefined,
    has_face: faceReq ? hasFace(me.id) : undefined,
    test: { id: test.id, title: test.title, title_ru: test.title_ru, subject: subject.name, instruction: test.instruction, topic: test.topic, topic_ru: test.topic_ru },
    questions: ordered,
    answers,
  });
});

const answerBody = z.object({
  questionId: z.number().int().positive(),
  answer: z.union([z.number().int(), z.array(z.number().int()).max(20), z.string().max(20000), z.null()]),
  flagged: z.boolean().optional(),
});

function saveAnswers(a: AttemptRow, items: z.infer<typeof answerBody>[]) {
  const qids = new Set(JSON.parse(a.question_order) as number[]);
  const t = now();
  tx(() => {
    for (const it of items) {
      if (!qids.has(it.questionId)) throw badRequest('question_not_in_attempt');
      run(
        `INSERT INTO student_answers (attempt_id, question_id, answer, flagged, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (attempt_id, question_id) DO UPDATE SET answer = excluded.answer,
           flagged = COALESCE(?, flagged), updated_at = excluded.updated_at`,
        a.id,
        it.questionId,
        it.answer === null || (Array.isArray(it.answer) && !it.answer.length) || it.answer === '' ? null : JSON.stringify(it.answer),
        it.flagged ?? false,
        t,
        it.flagged === undefined ? null : it.flagged,
      );
    }
  });
  return t;
}

attemptsRouter.put('/:id/answers', (req, res) => {
  const me = user(req);
  let a = loadAttempt(int(req.params.id));
  if (a.user_id !== me.id) throw forbidden();
  a = enforceDeadline(a);
  if (a.status !== 'in_progress') throw conflict('attempt_closed');
  assertFaceOk(a);
  const b = parse(z.object({ answers: z.array(answerBody).min(1).max(300) }), req.body);
  res.json({ savedAt: saveAnswers(a, b.answers) });
});

attemptsRouter.post('/:id/finish', (req, res) => {
  const me = user(req);
  let a = loadAttempt(int(req.params.id));
  if (a.user_id !== me.id) throw forbidden();
  a = enforceDeadline(a);
  if (a.status === 'in_progress') {
    const b = parse(z.object({ answers: z.array(answerBody).max(300).optional() }), req.body ?? {});
    if (b.answers?.length) {
      assertFaceOk(a);
      saveAnswers(a, b.answers);
    }
    finalizeAttempt(a.id, 'manual');
  }
  res.json({ id: a.id, status: 'completed' });
});

/** The student shows their face (straight, then turned both ways); it must match their own Face ID. */
const faceLimiter = rateLimit({ windowMs: 10 * 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'rate_limited' } });

attemptsRouter.post('/:id/verify-face', faceLimiter, async (req, res) => {
  const me = user(req);
  let a = loadAttempt(int(req.params.id));
  if (a.user_id !== me.id) throw forbidden();
  a = enforceDeadline(a);
  if (a.status !== 'in_progress') throw conflict('attempt_closed');
  const test = loadTest(a.test_id);
  if (!faceRequired(a, !!test.is_sample)) return res.json({ verified: true, required: false });
  if (faceVerified(a)) return res.json({ verified: true });
  const row = get<{ descriptor: Uint8Array }>('SELECT descriptor FROM user_faces WHERE user_id = ?', me.id);
  if (!row) throw conflict('face_not_enrolled');
  const b = parse(
    z.object({ challengeId: z.string().regex(/^[0-9a-f]{32}$/), frames: z.array(z.string().max(1_500_000)).min(1).max(3) }),
    req.body,
  );
  const descriptor = await verifyLiveness(b.challengeId, b.frames);
  const d = distance(descriptor, decodeDescriptor(row.descriptor));
  const meta = { testId: a.test_id, distance: +d.toFixed(3) };
  if (d > MATCH_DISTANCE) {
    run('UPDATE attempts SET face_failures = face_failures + 1 WHERE id = ?', a.id);
    // Whose face it was, if it belongs to another account (helps the teacher spot a stand-in).
    const other = closestFace(descriptor, me.id);
    audit(req, 'attempt.face_mismatch', {
      entityType: 'attempt',
      entityId: a.id,
      result: 'failure',
      metadata: { ...meta, ...(other && other.distance <= MATCH_DISTANCE ? { matchedUserId: other.userId } : {}) },
    });
    throw new HttpError(422, 'face_mismatch');
  }
  // The test time starts now, not when the attempt was opened.
  const asg = get<AssignmentRow>('SELECT * FROM assignments WHERE id = ?', a.assignment_id)!;
  const t = now();
  // The test really starts here, so it runs under the restrictions in force now (an attempt opened earlier
  // and left at the identity check must not keep older rules).
  run(
    'UPDATE attempts SET face_verified_at = ?, started_at = ?, deadline_at = ?, proctor_rules = ? WHERE id = ?',
    t,
    t,
    attemptDeadline(asg, test),
    rulesSnapshot(),
    a.id,
  );
  audit(req, 'attempt.face_verified', { entityType: 'attempt', entityId: a.id, metadata: meta });
  res.json({ verified: true });
});

/** Camera rules that are recorded with their times (the student's browser reports how long the problem lasted). */
const CAMERA_RULES = ['ev_face_missing', 'ev_face_multiple', 'ev_look_away'] as const;

/**
 * A camera incident: e.g. a second face stayed in the frame longer than the limit. Kept with its start and end
 * so the proctor can check that moment after the test. Accepted shortly after the attempt ends too, because the
 * last incident is closed when the test page closes.
 */
attemptsRouter.post('/:id/incidents', (req, res) => {
  const me = user(req);
  const a = loadAttempt(int(req.params.id));
  if (a.user_id !== me.id) throw forbidden();
  const b = parse(
    z.object({ type: z.enum(CAMERA_RULES), startedAt: z.string().datetime(), endedAt: z.string().datetime() }),
    req.body,
  );
  const mode = attemptRules(a.proctor_rules)[b.type];
  if (mode !== 'log' && mode !== 'violation') throw badRequest('rule_not_enforced');
  const late = a.status === 'completed' && a.completed_at && Date.now() - Date.parse(a.completed_at) > 2 * 60_000;
  if (a.status !== 'in_progress' && (a.status !== 'completed' || late)) throw conflict('attempt_closed');
  // Times are kept inside the attempt and never in the future.
  const from = Math.max(Date.parse(b.startedAt), Date.parse(a.started_at));
  const to = Math.min(Date.parse(b.endedAt), Date.now(), a.completed_at ? Date.parse(a.completed_at) + 5_000 : Infinity);
  if (!(to > from)) throw badRequest('invalid_time');
  const count = get<{ c: number }>('SELECT COUNT(*) AS c FROM attempt_incidents WHERE attempt_id = ?', a.id)!.c;
  if (count >= 500) return res.json({ ok: true, skipped: true });
  run(
    'INSERT INTO attempt_incidents (attempt_id, type, started_at, ended_at, duration_sec) VALUES (?, ?, ?, ?, ?)',
    a.id,
    b.type,
    new Date(from).toISOString(),
    new Date(to).toISOString(),
    Math.max(1, Math.round((to - from) / 1000)),
  );
  res.status(201).json({ ok: true });
});

/** What the browser reported when the student left the test window. */

/**
 * Anti-cheating: the client reports a violation (Alt+Tab, another tab or app, a forbidden key, ...).
 * The first one only warns the student (kept on the attempt, so a reload does not reset it); the second
 * closes and scores the attempt at once. Practice on the sample bank is exempt.
 */
attemptsRouter.post('/:id/violation', (req, res) => {
  const me = user(req);
  let a = loadAttempt(int(req.params.id));
  if (a.user_id !== me.id) throw forbidden();
  a = enforceDeadline(a);
  if (a.status === 'in_progress') {
    const b = parse(
      z.object({
        /** The restriction that was broken (see services/proctoring.ts). */
        type: z.enum(RULE_IDS),
        /** What exactly happened, e.g. the key combination ("Ctrl+P"). */
        detail: z.string().trim().max(40).optional(),
        answers: z.array(answerBody).max(300).optional(),
      }),
      req.body ?? {},
    );
    const test = loadTest(a.test_id);
    if (test.is_sample) throw badRequest('practice_not_proctored');
    // Only a rule that was in force as a violation when the attempt started counts.
    if (attemptRules(a.proctor_rules)[b.type] !== 'violation') throw badRequest('rule_not_enforced');
    if (b.answers?.length && !(faceRequired(a, !!test.is_sample) && !faceVerified(a))) saveAnswers(a, b.answers);
    const detail = b.detail || null;
    if (!a.warning) {
      run('UPDATE attempts SET warning = ?, warning_detail = ?, warned_at = ? WHERE id = ?', b.type, detail, now(), a.id);
      audit(req, 'attempt.warning', { entityType: 'attempt', entityId: a.id, metadata: { testId: a.test_id, type: b.type, detail } });
      return res.json({ id: a.id, status: 'warned', warning: b.type, warning_detail: detail });
    }
    finalizeAttempt(a.id, 'violation', b.type);
    run('UPDATE attempts SET violation_detail = ? WHERE id = ?', detail, a.id);
    audit(req, 'attempt.violation', { entityType: 'attempt', entityId: a.id, metadata: { testId: a.test_id, type: b.type, detail } });
  }
  res.json({ id: a.id, status: 'completed' });
});

attemptsRouter.get('/:id/result', (req, res) => {
  const me = user(req);
  let a = loadAttempt(int(req.params.id));
  const test = loadTest(a.test_id);
  const isOwner = a.user_id === me.id;
  if (!isOwner && !leadsStudent(me, a.user_id)) assertCanViewTest(me, test);
  a = enforceDeadline(a);
  if (a.status !== 'completed') throw conflict('attempt_in_progress');
  const asg = get<AssignmentRow>('SELECT * FROM assignments WHERE id = ?', a.assignment_id)!;
  const student = get<any>('SELECT id, first_name, last_name FROM users WHERE id = ?', a.user_id);
  const subject = get<{ name: string }>('SELECT name FROM subjects WHERE id = ?', test.subject_id)!;
  const staff = !isOwner || me.role !== 'student';

  const used = get<{ c: number }>('SELECT COUNT(*) AS c FROM attempts WHERE test_id = ? AND user_id = ?', a.test_id, a.user_id)!.c;
  const finishedForGood = used >= asg.attempts_limit || now() > asg.ends_at;
  const showResult = staff || !!asg.show_result;
  // Practice on the sample bank is for learning: the review is shown right after every attempt.
  const showAnswers = staff || (!!asg.show_answers && (finishedForGood || !!test.is_sample));

  const base = {
    id: a.id,
    status: a.status,
    test: { id: test.id, title: test.title, title_ru: test.title_ru, subject: subject.name },
    student,
    started_at: a.started_at,
    completed_at: a.completed_at,
    duration_sec: a.duration_sec,
    finish_reason: a.finish_reason,
    violation: a.violation ?? null,
    violation_detail: a.violation_detail ?? null,
    warning: a.warning ?? null,
    warning_detail: a.warning_detail ?? null,
    show_result: showResult,
    show_answers: showAnswers,
    answers_after_end: !staff && !!asg.show_answers && !finishedForGood,
    pass_score: asg.pass_score,
    can_retry: isOwner && used < asg.attempts_limit && now() <= asg.ends_at && test.status === 'published',
    assignment_id: asg.id,
    can_open_test: !test.is_sample && (me.role === 'admin' || me.role === 'auditor' || test.teacher_id === me.id),
    is_practice: !!test.is_sample,
    pending_review: !!a.pending_review,
    // Camera incidents with their times: for staff only.
    incidents: staff
      ? all('SELECT type, started_at, ended_at, duration_sec FROM attempt_incidents WHERE attempt_id = ? ORDER BY started_at', a.id)
      : undefined,
    // The student always sees their own essays with the teacher's comments once they are graded.
    essays: essaysOf(a, test.id, staff || !a.pending_review),
  };
  if (!showResult) return res.json(base);

  const summary = {
    score: a.score,
    max_score: a.max_score,
    percentage: a.percentage,
    correct_count: a.correct_count,
    wrong_count: a.wrong_count,
    skipped_count: a.skipped_count,
    passed: !!a.passed,
  };
  if (a.pending_review && !staff) return res.json({ ...base, ...summary, percentage: null, passed: null });
  if (!showAnswers) return res.json({ ...base, ...summary });

  const answers = new Map(
    all<{ question_id: number; answer: string | null; is_correct: number | null; score: number | null }>(
      'SELECT question_id, answer, is_correct, score FROM student_answers WHERE attempt_id = ?',
      a.id,
    ).map((r) => [r.question_id, r]),
  );
  const byId = new Map(loadQuestions(test.id).map((q) => [q.id, q]));
  const review = (JSON.parse(a.question_order) as number[])
    .map((qid) => byId.get(qid))
    .filter((q): q is NonNullable<typeof q> => !!q)
    .map((q) => {
      const ans = answers.get(q.id);
      return {
        id: q.id,
        type: q.type,
        text: q.text,
        text_ru: q.text_ru,
        image_url: q.image_url,
        explanation: q.explanation,
        explanation_ru: q.explanation_ru,
        max_score: q.score,
        score: ans?.score ?? 0,
        is_correct: ans?.is_correct ?? null,
        answer: ans?.answer ? JSON.parse(ans.answer) : null,
        options: q.options.map((o) => ({ id: o.id, text: o.text, text_ru: o.text_ru, image_url: o.image_url, is_correct: !!o.is_correct })),
      };
    });
  res.json({ ...base, ...summary, review });
});

/** The written essays of an attempt; scores and comments are included only once grading may be shown. */
function essaysOf(a: AttemptRow, testId: number, withGrades: boolean) {
  const qs = loadQuestions(testId).filter((q) => q.type === 'essay');
  if (!qs.length) return [];
  const rows = new Map(
    all<{ question_id: number; answer: string | null; score: number | null; feedback: string | null; graded_at: string | null }>(
      'SELECT question_id, answer, score, feedback, graded_at FROM student_answers WHERE attempt_id = ?',
      a.id,
    ).map((r) => [r.question_id, r]),
  );
  const order = JSON.parse(a.question_order) as number[];
  return qs
    .sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id))
    .map((q) => {
      const r = rows.get(q.id);
      const fb = withGrades && r?.feedback ? JSON.parse(r.feedback) : null;
      return {
        id: q.id,
        text: q.text,
        text_ru: q.text_ru,
        max_score: q.score,
        rubric: q.rubric,
        answer: r?.answer ? JSON.parse(r.answer) : null,
        graded: !!r?.graded_at,
        score: withGrades && r?.graded_at ? r.score : null,
        comment: fb?.comment ?? null,
        criteria: fb?.criteria ?? null,
      };
    });
}

/** Administrative score correction (recorded in the audit log). */
attemptsRouter.patch('/:id/score', requireRole('admin'), (req, res) => {
  const a = loadAttempt(int(req.params.id));
  if (a.status !== 'completed') throw conflict('attempt_in_progress');
  const b = parse(z.object({ score: z.number().min(0), reason: z.string().trim().min(3).max(500) }), req.body);
  if (b.score > (a.max_score ?? 0)) throw badRequest('score_exceeds_max');
  const asg = get<AssignmentRow>('SELECT pass_score FROM assignments WHERE id = ?', a.assignment_id)!;
  const pct = a.max_score ? Math.round((b.score / a.max_score) * 1000) / 10 : 0;
  run('UPDATE attempts SET score = ?, percentage = ?, passed = ? WHERE id = ?', b.score, pct, pct >= asg.pass_score, a.id);
  audit(req, 'result.admin_change', {
    entityType: 'attempt',
    entityId: a.id,
    metadata: { from: a.score, to: b.score, fromPct: a.percentage, toPct: pct, reason: b.reason },
  });
  res.json({ ok: true, percentage: pct });
});

/* ---------- Student area ---------- */

const STATUS_RANK: Record<string, number> = { available: 0, scheduled: 1, completed: 2, overdue: 3 };

/** One entry per test: if a test reaches the student through several assignments, show the most relevant one. */
function myAssignments(userId: number) {
  const rows = all<any>(STUDENT_ASSIGNMENTS_SQL, { uid: userId } as any).map((r) => {
    const status = studentStatus(r);
    const hide = !r.show_result;
    return { ...r, status, best_percentage: hide ? null : r.best_percentage };
  });
  const byTest = new Map<number, any>();
  for (const r of rows) {
    const cur = byTest.get(r.test_id);
    const better =
      !cur ||
      STATUS_RANK[r.status] < STATUS_RANK[cur.status] ||
      (STATUS_RANK[r.status] === STATUS_RANK[cur.status] && r.ends_at > cur.ends_at);
    if (better) byTest.set(r.test_id, r);
  }
  return [...byTest.values()].sort((a, b) => (a.ends_at < b.ends_at ? -1 : 1));
}

studentRouter.get('/tests', (req, res) => {
  res.json(myAssignments(user(req).id));
});

studentRouter.get('/dashboard', (req, res) => {
  const me = user(req);
  const list = myAssignments(me.id);
  const count = (s: string) => list.filter((r) => r.status === s).length;
  const stats = get<any>(
    `SELECT COUNT(*) AS completed, ROUND(AVG(at.percentage), 1) AS avg_percentage, MAX(at.percentage) AS best_percentage,
       ROUND(AVG(at.duration_sec)) AS avg_duration_sec
     FROM attempts at JOIN assignments asg ON asg.id = at.assignment_id
     WHERE at.user_id = ? AND at.status = 'completed' AND asg.show_result = 1 AND at.pending_review = 0 AND at.test_id NOT IN (SELECT id FROM tests WHERE is_sample = 1)`,
    me.id,
  );
  const recent = all(
    `SELECT at.id, at.percentage, at.score, at.max_score, at.completed_at, at.passed, at.pending_review, t.title, t.title_ru, s.name AS subject_name, asg.show_result
     FROM attempts at JOIN tests t ON t.id = at.test_id JOIN subjects s ON s.id = t.subject_id JOIN assignments asg ON asg.id = at.assignment_id
     WHERE at.user_id = ? AND at.status = 'completed' AND t.is_sample = 0 ORDER BY at.completed_at DESC LIMIT 5`,
    me.id,
  ).map((r: any) => (r.show_result && !r.pending_review ? r : { ...r, percentage: null, score: null, passed: null }));
  const dynamics = all(
    `SELECT substr(at.completed_at, 1, 10) AS date, ROUND(AVG(at.percentage), 1) AS value
     FROM attempts at JOIN assignments asg ON asg.id = at.assignment_id
     WHERE at.user_id = ? AND at.status = 'completed' AND asg.show_result = 1 AND at.pending_review = 0 AND at.test_id NOT IN (SELECT id FROM tests WHERE is_sample = 1) GROUP BY 1 ORDER BY 1 LIMIT 60`,
    me.id,
  );
  res.json({
    counts: { available: count('available'), scheduled: count('scheduled'), completed: count('completed'), overdue: count('overdue') },
    stats,
    upcoming: list.filter((r) => r.status === 'available' || r.status === 'scheduled').slice(0, 6),
    recent,
    dynamics,
  });
});

studentRouter.get('/attempts', (req, res) => {
  const me = user(req);
  const rows = all<any>(
    `SELECT at.id, at.status, at.started_at, at.completed_at, at.duration_sec, at.score, at.max_score, at.percentage,
       at.correct_count, at.wrong_count, at.skipped_count, at.passed, at.finish_reason, at.violation, at.assignment_id, at.pending_review,
       t.title, t.title_ru, t.id AS test_id, s.name AS subject_name, asg.show_result
     FROM attempts at JOIN tests t ON t.id = at.test_id JOIN subjects s ON s.id = t.subject_id JOIN assignments asg ON asg.id = at.assignment_id
     WHERE at.user_id = ? AND t.is_sample = 0 ORDER BY at.started_at DESC`,
    me.id,
  );
  res.json(
    rows.map((r) =>
      r.show_result
        ? r
        : { ...r, score: null, percentage: null, correct_count: null, wrong_count: null, skipped_count: null, passed: null },
    ).map((r) =>
      r.pending_review ? { ...r, score: null, percentage: null, passed: null } : r,
    ),
  );
});

