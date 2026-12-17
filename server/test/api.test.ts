/*
 * End-to-end API tests: a real server process with a fresh, temporary demo database.
 * The user's own database is never touched.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'imtihonchisi-test-'));
const PORT = 4500 + Math.floor(Math.random() * 400);
const BASE = `http://localhost:${PORT}/api`;
let proc: ChildProcess;

const PASSWORD = 'Demo1234';
const PHONES = { student: '+998901234567', teacher: '+998900000002', teacher2: '+998900000004', admin: '+998900000001', auditor: '+998900000003' };

async function call(method: string, url: string, opts: { cookie?: string; body?: unknown } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(opts.cookie ? { cookie: opts.cookie } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
}

const sessions: Record<string, string> = {};
async function login(who: keyof typeof PHONES) {
  if (!sessions[who]) {
    const r = await call('POST', '/auth/login', { body: { login: PHONES[who], password: PASSWORD } });
    assert.equal(r.status, 200, `login ${who}`);
    sessions[who] = r.cookie!;
  }
  return sessions[who];
}

before(async () => {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', 'src/index.ts'], {
    cwd: serverRoot,
    env: {
      ...process.env,
      API_PORT: String(PORT),
      DB_PATH: path.join(tmp, 'test.db'),
      BACKUP_DIR: path.join(tmp, 'backups'),
      UPLOADS_DIR: path.join(tmp, 'uploads'),
      SEED_DEMO: 'true',
      SMS_PROVIDER: 'console',
      NODE_ENV: 'test',
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(BASE + '/health')).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('server did not start');
});

after(() => {
  proc?.kill();
  setTimeout(() => fs.rmSync(tmp, { recursive: true, force: true }), 500).unref();
});

describe('authentication', () => {
  it('rejects a wrong password and accepts the right one', async () => {
    assert.equal((await call('POST', '/auth/login', { body: { login: PHONES.student, password: 'wrong-pass' } })).status, 401);
    const ok = await call('POST', '/auth/login', { body: { login: '+998 90 123 45 67', password: PASSWORD } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.user.role, 'student');
  });

  it('self-registration with an SMS code; a teacher request is not a role', async () => {
    const otp = await call('POST', '/auth/otp', { body: { phone: '+998 93 555 44 33', purpose: 'register' } });
    assert.equal(otp.status, 200);
    const reg = await call('POST', '/auth/register', {
      body: { phone: '+998935554433', firstName: 'Test', lastName: 'Teacher', password: 'Parol1234', code: otp.data.devCode, asTeacher: true },
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.user.role, 'student');
    assert.equal(reg.data.user.requested_role, 'teacher');
    const again = await call('POST', '/auth/otp', { body: { phone: '+998935554433', purpose: 'register' } });
    assert.equal(again.status, 409);
  });

  it('administrators cannot create accounts (only self-registration)', async () => {
    const r = await call('POST', '/users', { cookie: await login('admin'), body: { firstName: 'A', lastName: 'B', phone: '+998931112233', role: 'teacher' } });
    assert.equal(r.status, 404);
  });
});

describe('permissions', () => {
  it('the administrator changes a student\'s phone number; the student cannot', async () => {
    const admin = await login('admin');
    const s = await login('student');
    const me = (await call('GET', '/auth/me', { cookie: s })).data.user;
    const body = (phone: string) => ({ firstName: me.first_name, lastName: me.last_name, phone, email: me.email ?? null });
    assert.equal((await call('PATCH', `/users/${me.id}`, { cookie: s, body: body('+998935550011') })).status, 403);
    const taken = await call('PATCH', `/users/${me.id}`, { cookie: admin, body: body(PHONES.teacher) });
    assert.equal(taken.status, 409);
    assert.equal(taken.data.error, 'phone_taken');
    assert.equal((await call('PATCH', `/users/${me.id}`, { cookie: admin, body: body('+998 93 555 00 11') })).status, 200);
    assert.equal((await call('POST', '/auth/login', { body: { login: '+998935550011', password: PASSWORD } })).status, 200);
    assert.equal((await call('PATCH', `/users/${me.id}`, { cookie: admin, body: body(PHONES.student) })).status, 200);
  });

  it('students cannot reach staff endpoints', async () => {
    assert.equal((await call('GET', '/tests', { cookie: await login('student') })).status, 403);
    assert.equal((await call('GET', '/users', { cookie: await login('student') })).status, 403);
  });

  it('the auditor is read-only', async () => {
    const r = await call('POST', '/groups', { cookie: await login('auditor'), body: { name: 'X', academicYear: '2026' } });
    assert.equal(r.status, 403);
    assert.equal(r.data.error, 'read_only_role');
    assert.equal((await call('GET', '/audit', { cookie: await login('auditor') })).status, 200);
  });

  it('teachers cannot manage subjects or group composition', async () => {
    const t = await login('teacher');
    assert.equal((await call('POST', '/subjects', { cookie: t, body: { name: 'Astronomy' } })).status, 403);
    assert.equal((await call('POST', '/groups/1/students', { cookie: t, body: { userIds: [5] } })).status, 403);
  });

  it('teachers create tests only for subjects assigned to them', async () => {
    const t = await login('teacher');
    const subjects = (await call('GET', '/subjects', { cookie: t })).data as any[];
    const mine = (await call('GET', '/subjects?mine=1', { cookie: t })).data as any[];
    const other = subjects.find((s) => !mine.some((m) => m.id === s.id))!;
    const denied = await call('POST', '/tests', { cookie: t, body: { title: 'x', subjectId: other.id } });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.error, 'subject_not_assigned');
    const ok = await call('POST', '/tests', { cookie: t, body: { title: 'tmp', subjectId: mine[0].id } });
    assert.equal(ok.status, 201);
    assert.equal((await call('DELETE', `/tests/${ok.data.id}`, { cookie: t })).status, 200);
  });

  it('subject topics are edited by the subject teacher only', async () => {
    const t = await login('teacher');
    const mine = (await call('GET', '/subjects?mine=1', { cookie: t })).data as any[];
    assert.equal((await call('PUT', `/subjects/${mine[0].id}/topics`, { cookie: t, body: { topics: ['A', 'B'] } })).status, 200);
    assert.equal((await call('PUT', `/subjects/${mine[0].id}/topics`, { cookie: await login('admin'), body: { topics: ['X'] } })).status, 403);
    const all = (await call('GET', '/subjects', { cookie: t })).data as any[];
    const foreign = all.find((s) => !mine.some((m) => m.id === s.id))!;
    assert.equal((await call('PUT', `/subjects/${foreign.id}/topics`, { cookie: t, body: { topics: ['X'] } })).status, 403);
  });
});

describe('class leader', () => {
  it('sees the whole class, but only own tests in other groups', async () => {
    const t = await login('teacher');
    const groups = (await call('GET', '/groups', { cookie: t })).data as any[];
    const led = groups.find((g) => g.is_leader)!;
    const other = groups.find((g) => !g.is_leader)!;
    const full = (await call('GET', `/analytics/groups/${led.id}`, { cookie: t })).data;
    const own = (await call('GET', `/analytics/groups/${other.id}`, { cookie: t })).data;
    assert.equal(full.scope, 'full');
    assert.equal(own.scope, 'own');
    const me = (await call('GET', '/auth/me', { cookie: t })).data.user.id;
    assert.ok(full.tests.some((x: any) => x.teacher_id !== me), 'leader sees other teachers’ tests');
    assert.ok(own.tests.every((x: any) => x.teacher_id === me), 'non-leader sees only own tests');
    assert.equal((await call('GET', `/analytics/class/${led.id}`, { cookie: t })).status, 200);
    assert.equal((await call('GET', `/analytics/class/${other.id}`, { cookie: t })).status, 403);
  });
});

describe('taking a test', () => {
  it('start → answer → finish → result; no second attempt; correct answers never sent while running', async () => {
    // The identity check has its own test below.
    const adm = await login('admin');
    assert.equal((await call('PUT', '/proctoring', { cookie: adm, body: { rules: { face_verify: 'off' } } })).status, 200);
    const s = await login('student');
    const list = (await call('GET', '/student/tests', { cookie: s })).data as any[];
    assert.equal(new Set(list.map((a) => a.test_id)).size, list.length, 'one card per test');
    const target = list.find((a) => a.status === 'available' && !a.active_attempt_id)!;
    assert.ok(target, 'an available test exists');

    const start = await call('POST', '/attempts', { cookie: s, body: { assignmentId: target.id } });
    assert.equal(start.status, 201);
    const attempt = await call('GET', `/attempts/${start.data.id}`, { cookie: s });
    assert.ok(!JSON.stringify(attempt.data).includes('is_correct'));

    const answers = attempt.data.questions.map((q: any) => ({
      questionId: q.id,
      answer: q.type === 'short_text' ? 'x' : q.type === 'multiple' ? [q.options[0].id] : q.options[0].id,
    }));
    assert.equal((await call('PUT', `/attempts/${start.data.id}/answers`, { cookie: s, body: { answers } })).status, 200);
    assert.equal((await call('POST', `/attempts/${start.data.id}/finish`, { cookie: s, body: {} })).status, 200);

    const result = (await call('GET', `/attempts/${start.data.id}/result`, { cookie: s })).data;
    assert.equal(result.status, 'completed');
    assert.equal(typeof result.percentage, 'number');
    assert.equal(result.correct_count + result.wrong_count + result.skipped_count, attempt.data.questions.length);

    const again = await call('POST', '/attempts', { cookie: s, body: { assignmentId: target.id } });
    assert.equal(again.status, 409);
    assert.equal(again.data.error, 'no_attempts_left');
    const after = ((await call('GET', '/student/tests', { cookie: s })).data as any[]).find((a) => a.test_id === target.test_id);
    assert.equal(after.status, 'completed');
  });

  it('anti-cheating: the first violation warns, the second ends the attempt with the reasons kept', async () => {
    const s = await login('student');
    const list = (await call('GET', '/student/tests', { cookie: s })).data as any[];
    const target = list.find((a) => a.status === 'available' && !a.active_attempt_id)!;
    assert.ok(target, 'another available test exists');
    const start = await call('POST', '/attempts', { cookie: s, body: { assignmentId: target.id } });
    assert.equal(start.status, 201);
    const attempt = (await call('GET', `/attempts/${start.data.id}`, { cookie: s })).data;
    assert.equal(attempt.proctored, true);
    const q = attempt.questions[0];
    const answer = q.type === 'short_text' ? 'x' : q.type === 'multiple' ? [q.options[0].id] : q.options[0].id;

    assert.equal(attempt.rules.key_ctrl_p, 'violation');
    assert.equal(attempt.rules.ev_clipboard, 'block');
    assert.equal(attempt.rules.key_ctrl_a, 'off');

    const bad = await call('POST', `/attempts/${start.data.id}/violation`, { cookie: s, body: { type: 'nonsense' } });
    assert.equal(bad.status, 400);
    // A blocked or switched-off rule is never a violation.
    for (const type of ['ev_clipboard', 'key_ctrl_a']) {
      const r = await call('POST', `/attempts/${start.data.id}/violation`, { cookie: s, body: { type } });
      assert.equal(r.status, 400, type);
      assert.equal(r.data.error, 'rule_not_enforced');
    }
    // The administrator switches Ctrl+P off: the attempt already running keeps the rules it started with.
    const admin = await login('admin');
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { rules: { key_ctrl_p: 'off' } } })).status, 200);
    // First violation: only a warning, kept on the attempt; the answer sent with it is saved.
    const w = await call('POST', `/attempts/${start.data.id}/violation`, {
      cookie: s,
      body: { type: 'key_ctrl_p', answers: [{ questionId: q.id, answer }] },
    });
    assert.equal(w.status, 200);
    assert.equal(w.data.status, 'warned');
    const still = (await call('GET', `/attempts/${start.data.id}`, { cookie: s })).data;
    assert.equal(still.status, 'in_progress');
    assert.equal(still.warning, 'key_ctrl_p');
    // Second violation ends the attempt.
    const v = await call('POST', `/attempts/${start.data.id}/violation`, { cookie: s, body: { type: 'ev_window_blur' } });
    assert.equal(v.status, 200);
    assert.equal(v.data.status, 'completed');

    const result = (await call('GET', `/attempts/${start.data.id}/result`, { cookie: s })).data;
    assert.equal(result.status, 'completed');
    assert.equal(result.finish_reason, 'violation');
    assert.equal(result.violation, 'ev_window_blur');
    assert.equal(result.warning, 'key_ctrl_p');
    assert.equal(result.correct_count + result.wrong_count, 1, 'the answer sent with the report is scored');
    // A closed attempt cannot be continued.
    const put = await call('PUT', `/attempts/${start.data.id}/answers`, { cookie: s, body: { answers: [{ questionId: q.id, answer }] } });
    assert.equal(put.status, 409);
    const history = (await call('GET', '/student/attempts', { cookie: s })).data as any[];
    assert.equal(history.find((h) => h.id === start.data.id).violation, 'ev_window_blur');
    // Back to the defaults for the tests that follow.
    const info = (await call('GET', '/proctoring', { cookie: admin })).data;
    const defaults = Object.fromEntries(info.catalog.map((c: any) => [c.id, c.default]));
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { rules: defaults } })).status, 200);
  });

  it('Face ID: enrol with liveness, sign in by face, register with a face, limits and admin reset', async () => {
    const frames = (person: string, a = 0.3, b = 0.72) => [`test:${person}:0.5`, `test:${person}:${a}`, `test:${person}:${b}`];
    const challenge = async (cookie?: string) => {
      const r = await call('GET', '/face/challenge', { cookie });
      assert.equal(r.status, 200);
      assert.deepEqual(r.data.poses[0], 'straight');
      return r.data.id as string;
    };
    const s = await login('student');
    assert.equal((await call('GET', '/face/me', { cookie: s })).data.enrolled, false);

    // The password is required to add a face; consent too.
    const noPass = await call('POST', '/face/me', { cookie: s, body: { challengeId: await challenge(), frames: frames('alice'), consent: true } });
    assert.equal(noPass.status, 400);
    assert.equal(noPass.data.error, 'wrong_current_password');
    // A photo cannot turn its head.
    const flat = await call('POST', '/face/me', { cookie: s, body: { challengeId: await challenge(), frames: frames('alice', 0.5, 0.5), password: PASSWORD, consent: true } });
    assert.equal(flat.status, 422);
    assert.equal(flat.data.error, 'face_liveness_failed');
    // Turned to the same side twice is not enough either.
    const oneSide = await call('POST', '/face/me', { cookie: s, body: { challengeId: await challenge(), frames: frames('alice', 0.3, 0.32), password: PASSWORD, consent: true } });
    assert.equal(oneSide.data.error, 'face_liveness_failed');
    // Frames of two different people.
    const mixed = await call('POST', '/face/me', {
      cookie: s,
      body: { challengeId: await challenge(), frames: ['test:alice:0.5', 'test:bob:0.3', 'test:alice:0.7'], password: PASSWORD, consent: true },
    });
    assert.equal(mixed.data.error, 'face_liveness_failed');
    const cid = await challenge();
    const ok = await call('POST', '/face/me', { cookie: s, body: { challengeId: cid, frames: frames('alice'), password: PASSWORD, consent: true } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.enrolled, true);
    // A challenge is used once.
    const reuse = await call('POST', '/face/me', { cookie: s, body: { challengeId: cid, frames: frames('alice'), password: PASSWORD, consent: true } });
    assert.equal(reuse.data.error, 'face_challenge_expired');
    // The same face cannot belong to two accounts.
    const t = await login('teacher');
    const twin = await call('POST', '/face/me', { cookie: t, body: { challengeId: await challenge(), frames: frames('alice'), password: PASSWORD, consent: true } });
    assert.equal(twin.status, 409);
    assert.equal(twin.data.error, 'face_taken');

    // Sign in by face.
    const fl = await call('POST', '/face/login', { body: { challengeId: await challenge(), frames: frames('alice', 0.72, 0.3) } });
    assert.equal(fl.status, 200);
    assert.equal(fl.data.user.phone, PHONES.student);
    assert.equal((await call('GET', '/auth/me', { cookie: fl.cookie })).data.user.phone, PHONES.student);
    const stranger = await call('POST', '/face/login', { body: { challengeId: await challenge(), frames: frames('bob') } });
    assert.equal(stranger.status, 422);
    assert.equal(stranger.data.error, 'face_no_match');
    const audit = (await call('GET', '/audit?action=auth.login', { cookie: await login('admin') })).data.items;
    assert.ok(audit.some((a: any) => a.metadata?.includes('"face"')));

    // Registration: the face first, then the form.
    const held = await call('POST', '/face/register', { body: { challengeId: await challenge(), frames: frames('carol') } });
    assert.equal(held.status, 200);
    const takenReg = await call('POST', '/face/register', { body: { challengeId: await challenge(), frames: frames('alice') } });
    assert.equal(takenReg.data.error, 'face_taken');
    const otp = await call('POST', '/auth/otp', { body: { phone: '+998935550011', purpose: 'register' } });
    const reg = await call('POST', '/auth/register', {
      body: { phone: '+998935550011', firstName: 'Face', lastName: 'Id', password: 'Parol1234', code: otp.data.devCode, faceToken: held.data.token },
    });
    assert.equal(reg.status, 201);
    const carol = await call('POST', '/face/login', { body: { challengeId: await challenge(), frames: frames('carol') } });
    assert.equal(carol.status, 200);
    assert.equal(carol.data.user.phone, '+998935550011');

    // The administrator removes the student's face: it no longer signs in.
    const admin = await login('admin');
    const studentId = (await call('GET', '/auth/me', { cookie: s })).data.user.id;
    assert.equal((await call('GET', `/users/${studentId}`, { cookie: admin })).data.has_face, true);
    assert.equal((await call('DELETE', `/face/users/${studentId}`, { cookie: t })).status, 403);
    assert.equal((await call('DELETE', `/face/users/${studentId}`, { cookie: admin })).status, 200);
    const gone = await call('POST', '/face/login', { body: { challengeId: await challenge(), frames: frames('alice') } });
    assert.equal(gone.data.error, 'face_no_match');

    // Ten failed attempts on one computer: then only the password works there, until a password sign-in.
    const devRes = await call('GET', '/face/challenge');
    const dev = devRes.cookie!;
    assert.match(dev, /^ee_dev=/);
    let last: any;
    for (let i = 0; i < 10; i++) last = await call('POST', '/face/login', { cookie: dev, body: { challengeId: await challenge(dev), frames: frames('nobody') } });
    assert.equal(last.data.error, 'face_locked');
    const locked = await call('POST', '/face/login', { cookie: dev, body: { challengeId: await challenge(dev), frames: frames('carol') } });
    assert.equal(locked.status, 429);
    assert.equal(locked.data.error, 'face_locked');
    assert.equal((await call('POST', '/auth/login', { cookie: dev, body: { login: PHONES.teacher, password: PASSWORD } })).status, 200);
    const reopened = await call('POST', '/face/login', { cookie: dev, body: { challengeId: await challenge(dev), frames: frames('carol') } });
    assert.equal(reopened.status, 200);

    // The administrator can switch Face ID off.
    assert.equal((await call('PUT', '/admin/settings', { cookie: admin, body: { face_login_enabled: '0' } })).status, 200);
    assert.equal((await call('GET', '/face/challenge')).status, 403);
    assert.equal((await call('GET', '/auth/config')).data.faceLoginEnabled, false);
    await call('PUT', '/admin/settings', { cookie: admin, body: { face_login_enabled: '1' } });
  });

  it('identity check: a proctored test shows no questions until the face matches the student\'s Face ID', async () => {
    const frames = (person: string) => [`test:${person}:0.5`, `test:${person}:0.3`, `test:${person}:0.72`];
    const challenge = async () => (await call('GET', '/face/challenge')).data.id as string;
    const admin = await login('admin');
    const info = (await call('GET', '/proctoring', { cookie: admin })).data;
    assert.deepEqual(info.catalog.find((c: any) => c.id === 'face_verify'), { id: 'face_verify', kind: 'check', modes: ['off', 'block'], default: 'block' });
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { rules: { face_verify: 'violation' } } })).status, 400);
    assert.equal(info.rules.face_verify, 'block');

    const s = await login('student');
    const list = (await call('GET', '/student/tests', { cookie: s })).data as any[];
    const target = list.find((a) => a.status === 'available' && !a.active_attempt_id)!;
    assert.ok(target, 'a third available test exists');
    const start = await call('POST', '/attempts', { cookie: s, body: { assignmentId: target.id } });
    assert.equal(start.status, 201);
    const id = start.data.id;
    const locked = (await call('GET', `/attempts/${id}`, { cookie: s })).data;
    assert.equal(locked.face_required, true);
    assert.equal(locked.face_verified, false);
    assert.equal(locked.has_face, false);
    assert.equal(locked.questions.length, 0, 'questions stay hidden');
    // The test time does not run during the identity check.
    assert.equal(locked.deadline_at, target.ends_at, 'only the assignment window applies before the face check');
    assert.ok(locked.duration_min > 0);
    // No Face ID on the account yet.
    const none = await call('POST', `/attempts/${id}/verify-face`, { cookie: s, body: { challengeId: await challenge(), frames: frames('alice') } });
    assert.equal(none.status, 409);
    assert.equal(none.data.error, 'face_not_enrolled');
    const enrol = await call('POST', '/face/me', { cookie: s, body: { challengeId: await challenge(), frames: frames('alice'), password: PASSWORD, consent: true } });
    assert.equal(enrol.status, 200);
    // Someone else in front of the camera.
    const other = await call('POST', `/attempts/${id}/verify-face`, { cookie: s, body: { challengeId: await challenge(), frames: frames('mallory') } });
    assert.equal(other.status, 422);
    assert.equal(other.data.error, 'face_mismatch');
    // A still photo of the student (no turns) is not enough.
    const photo = await call('POST', `/attempts/${id}/verify-face`, {
      cookie: s,
      body: { challengeId: await challenge(), frames: ['test:alice:0.5', 'test:alice:0.5', 'test:alice:0.5'] },
    });
    assert.equal(photo.status, 422);
    // Answers are refused until the check passes.
    const early = await call('PUT', `/attempts/${id}/answers`, { cookie: s, body: { answers: [{ questionId: 1, answer: null }] } });
    assert.equal(early.status, 403);
    assert.equal(early.data.error, 'face_verification_required');
    // A rule changed while the student waits at the identity check applies: the test starts after the check.
    assert.equal(locked.rules.key_f12, 'violation');
    await call('PUT', '/proctoring', { cookie: admin, body: { rules: { key_f12: 'off' } } });
    const ok = await call('POST', `/attempts/${id}/verify-face`, { cookie: s, body: { challengeId: await challenge(), frames: frames('alice') } });
    assert.equal(ok.status, 200);
    const started = (await call('GET', `/attempts/${id}`, { cookie: s })).data;
    assert.equal(started.rules.key_f12, 'off', 'rules are taken when the test really starts');
    await call('PUT', '/proctoring', { cookie: admin, body: { rules: { key_f12: 'violation' } } });
    const left = Date.parse(started.deadline_at) - Date.now();
    assert.ok(left > (locked.duration_min - 1) * 60_000 && left <= locked.duration_min * 60_000, 'the clock starts after the face check');
    assert.ok(started.started_at > locked.started_at || started.started_at === locked.started_at);
    assert.equal(ok.data.verified, true);
    const open = (await call('GET', `/attempts/${id}`, { cookie: s })).data;
    assert.equal(open.face_verified, true);
    assert.ok(open.questions.length > 0);
    const q = open.questions[0];
    const answer = q.type === 'short_text' ? 'x' : q.type === 'multiple' ? [q.options[0].id] : q.options[0].id;
    assert.equal((await call('PUT', `/attempts/${id}/answers`, { cookie: s, body: { answers: [{ questionId: q.id, answer }] } })).status, 200);
    const log = (await call('GET', '/audit?action=attempt.face_mismatch', { cookie: admin })).data;
    assert.ok((log.items ?? log).some((e: any) => e.entity_id === String(id)));
    assert.equal((await call('POST', `/attempts/${id}/finish`, { cookie: s, body: {} })).status, 200);
    await call('DELETE', '/face/me', { cookie: s });
  });

  it('restrictions: everyone can read them, only the administrator changes them, changes are audited', async () => {
    for (const who of ['student', 'teacher', 'auditor', 'admin'] as const) {
      const r = await call('GET', '/proctoring', { cookie: await login(who) });
      assert.equal(r.status, 200, who);
      assert.equal(r.data.rules.key_f12, 'violation');
      assert.ok(r.data.catalog.length >= 24);
      assert.equal(r.data.rules.ev_face_missing, 'off', 'camera rules are off until the administrator turns them on');
    }
    for (const who of ['student', 'teacher', 'auditor'] as const) {
      const r = await call('PUT', '/proctoring', { cookie: await login(who), body: { rules: { key_f12: 'off' } } });
      assert.equal(r.status, 403, who);
    }
    const admin = await login('admin');
    // Print Screen cannot be blocked, unknown rules are refused.
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { rules: { key_printscreen: 'block' } } })).status, 400);
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { rules: { key_ctrl_z: 'off' } } })).status, 400);
    const ok = await call('PUT', '/proctoring', { cookie: admin, body: { rules: { key_f12: 'off' } } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.rules.key_f12, 'off');
    assert.equal(ok.data.rules.ev_clipboard, 'block', 'rules not sent keep their mode');
    assert.ok(ok.data.updated_at);
    assert.ok(ok.data.updated_by);
    const log = (await call('GET', '/audit?action=proctoring.update', { cookie: admin })).data;
    assert.deepEqual(log.items[0].metadata ? JSON.parse(log.items[0].metadata).key_f12 : null, { from: 'violation', to: 'off' });
    await call('PUT', '/proctoring', { cookie: admin, body: { rules: { key_f12: 'violation' } } });
  });

  it('camera time limits: the administrator sets the seconds, attempts keep the values they started with', async () => {
    const admin = await login('admin');
    const info = (await call('GET', '/proctoring', { cookie: admin })).data;
    assert.deepEqual(info.limits, { ev_face_missing: 5, ev_face_multiple: 2, ev_look_away: 5 });
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { limits: { ev_face_missing: 0 } } })).status, 400);
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { limits: { ev_face_missing: 2.5 } } })).status, 400);
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { limits: { key_f12: 3 } } })).status, 400);
    assert.equal((await call('PUT', '/proctoring', { cookie: await login('teacher'), body: { limits: { ev_look_away: 9 } } })).status, 403);
    const ok = await call('PUT', '/proctoring', { cookie: admin, body: { limits: { ev_look_away: 9 } } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.limits.ev_look_away, 9);
    assert.equal(ok.data.limits.ev_face_missing, 5, 'limits not sent keep their value');
    const log = (await call('GET', '/audit?action=proctoring.update', { cookie: admin })).data;
    assert.deepEqual(JSON.parse(log.items[0].metadata).ev_look_away_seconds, { from: 5, to: 9 });
    // A new attempt takes the new value; a later change does not reach it.
    const s = await login('student');
    const t = await login('teacher');
    const me = (await call('GET', '/auth/me', { cookie: s })).data.user;
    const mine = (await call('GET', '/subjects?mine=1', { cookie: t })).data as any[];
    const created = await call('POST', '/tests', { cookie: t, body: { title: 'Limits', subjectId: mine[0].id } });
    const testId = created.data.id;
    await call('PUT', `/tests/${testId}/questions`, { cookie: t, body: { questions: [{ type: 'single', text: 'q', score: 1, options: [{ text: 'a', isCorrect: true }, { text: 'b', isCorrect: false }] }] } });
    await call('POST', `/tests/${testId}/status`, { cookie: t, body: { status: 'published' } });
    const asg = await call('POST', '/assignments', {
      cookie: t,
      body: { testId, groupIds: [], userIds: [me.id], startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 86400_000).toISOString(), durationMin: 10, attemptsLimit: 1, passScore: 50, showResult: true, showAnswers: false },
    });
    const start = await call('POST', '/attempts', { cookie: s, body: { assignmentId: asg.data.ids[0] } });
    assert.equal(start.status, 201);
    await call('PUT', '/proctoring', { cookie: admin, body: { limits: { ev_look_away: 5 } } });
    const att = (await call('GET', `/attempts/${start.data.id}`, { cookie: s })).data;
    assert.equal(att.limits.ev_look_away, 9);
    assert.equal(att.rules.ev_clipboard, 'block', 'the stored limits do not disturb the rules');
    // Camera incidents are recorded only for rules that are on.
    const inc = (type: string, from: number, to: number) =>
      call('POST', `/attempts/${start.data.id}/incidents`, { cookie: s, body: { type, startedAt: new Date(from).toISOString(), endedAt: new Date(to).toISOString() } });
    assert.equal((await inc('ev_face_multiple', Date.now() - 4000, Date.now())).status, 400, 'rule is off');
  });

  it('camera rules in "record" mode: second-face times are kept for the proctor, the student is not punished', async () => {
    const admin = await login('admin');
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { rules: { ev_face_multiple: 'block' } } })).status, 400);
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { rules: { key_f12: 'log' } } })).status, 400, 'only camera rules can be recorded');
    assert.equal((await call('PUT', '/proctoring', { cookie: admin, body: { rules: { ev_face_multiple: 'log' } } })).status, 200);
    const s = await login('student');
    const t = await login('teacher');
    const me = (await call('GET', '/auth/me', { cookie: s })).data.user;
    const mine = (await call('GET', '/subjects?mine=1', { cookie: t })).data as any[];
    const testId = (await call('POST', '/tests', { cookie: t, body: { title: 'Incidents', subjectId: mine[0].id } })).data.id;
    await call('PUT', `/tests/${testId}/questions`, { cookie: t, body: { questions: [{ type: 'single', text: 'q', score: 1, options: [{ text: 'a', isCorrect: true }, { text: 'b', isCorrect: false }] }] } });
    await call('POST', `/tests/${testId}/status`, { cookie: t, body: { status: 'published' } });
    const asg = await call('POST', '/assignments', {
      cookie: t,
      body: { testId, groupIds: [], userIds: [me.id], startsAt: new Date(Date.now() - 1000).toISOString(), endsAt: new Date(Date.now() + 86400_000).toISOString(), durationMin: 10, attemptsLimit: 1, passScore: 50, showResult: true, showAnswers: false },
    });
    const id = (await call('POST', '/attempts', { cookie: s, body: { assignmentId: asg.data.ids[0] } })).data.id;
    const att = (await call('GET', `/attempts/${id}`, { cookie: s })).data;
    assert.equal(att.rules.ev_face_multiple, 'log');
    // Recording mode is not a violation.
    assert.equal((await call('POST', `/attempts/${id}/violation`, { cookie: s, body: { type: 'ev_face_multiple' } })).data.error, 'rule_not_enforced');
    await new Promise((r) => setTimeout(r, 1200));
    const now = Date.now();
    const inc = (type: string, from: number, to: number) =>
      call('POST', `/attempts/${id}/incidents`, { cookie: s, body: { type, startedAt: new Date(from).toISOString(), endedAt: new Date(to).toISOString() } });
    assert.equal((await inc('ev_face_multiple', now - 3000, now)).status, 201);
    assert.equal((await inc('ev_look_away', now - 3000, now)).status, 400, 'that rule is off');
    assert.equal((await inc('ev_face_multiple', now, now - 1000)).status, 400);
    assert.equal((await call('POST', `/attempts/${id}/incidents`, { cookie: t, body: { type: 'ev_face_multiple', startedAt: new Date(now - 2000).toISOString(), endedAt: new Date(now).toISOString() } })).status, 403);
    assert.equal((await call('POST', `/attempts/${id}/finish`, { cookie: s, body: {} })).status, 200);
    // The last incident is closed when the page closes, just after finishing.
    assert.equal((await inc('ev_face_multiple', Date.now() - 1500, Date.now())).status, 201);
    const forStaff = (await call('GET', `/attempts/${id}/result`, { cookie: t })).data;
    assert.equal(forStaff.incidents.length, 2);
    assert.equal(forStaff.incidents[0].type, 'ev_face_multiple');
    assert.ok(forStaff.incidents[0].duration_sec >= 1);
    assert.equal((await call('GET', `/attempts/${id}/result`, { cookie: s })).data.incidents, undefined, 'the student does not see them');
    assert.equal(forStaff.finish_reason, 'manual');
    // The small camera picture can be switched off; attempts keep the value they started with.
    assert.equal(att.camera_preview, true);
    const pv = await call('PUT', '/proctoring', { cookie: admin, body: { cameraPreview: false } });
    assert.equal(pv.data.camera_preview, false);
    await call('PUT', '/proctoring', { cookie: admin, body: { cameraPreview: true } });
    const list = (await call('GET', '/results', { cookie: t, body: undefined })).data;
    assert.equal(list.items.find((r: any) => r.id === id)?.incidents, 2);
    await call('PUT', '/proctoring', { cookie: admin, body: { rules: { ev_face_multiple: 'off' } } });
  });

  it('the same test cannot be assigned twice to a group while open', async () => {
    const t = await login('teacher');
    const tests = (await call('GET', '/tests?status=published', { cookie: t })).data as any[];
    const groups = (await call('GET', '/groups', { cookie: t })).data as any[];
    const now = Date.now();
    const body = {
      testId: tests[0].id,
      groupIds: [groups[groups.length - 1].id],
      userIds: [],
      startsAt: new Date(now).toISOString(),
      endsAt: new Date(now + 86400_000).toISOString(),
      durationMin: 10,
      attemptsLimit: 1,
      passScore: 60,
      showResult: true,
      showAnswers: false,
    };
    const first = await call('POST', '/assignments', { cookie: t, body });
    assert.ok([201, 409].includes(first.status));
    const second = await call('POST', '/assignments', { cookie: t, body });
    assert.equal(second.status, 409);
    assert.equal(second.data.error, 'already_assigned');
  });
});

describe('subject names by interface language', () => {
  it('every demo subject has an Uzbek and a Russian name, and an administrator can set them', async () => {
    const a = await login('admin');
    const subjects = (await call('GET', '/subjects', { cookie: a })).data as any[];
    const names = (await call('GET', '/subjects/names', { cookie: a })).data as any[];
    const byName = new Map(names.map((n) => [n.name, n]));
    for (const s of subjects) {
      const n = byName.get(s.name);
      assert.ok(n?.name_uz && n?.name_ru, `translations for ${s.name}`);
    }
    assert.equal(byName.get('История')?.name_uz, 'Tarix');

    const created = await call('POST', '/subjects', { cookie: a, body: { name: 'Астрономия X', name_uz: 'Astronomiya X', name_ru: '' } });
    assert.equal(created.status, 201);
    const after = ((await call('GET', '/subjects/names', { cookie: a })).data as any[]).find((n) => n.name === 'Астрономия X');
    assert.equal(after.name_uz, 'Astronomiya X');
    assert.equal(after.name_ru, null);
    await call('DELETE', `/subjects/${created.data.id}`, { cookie: a });
  });
});

describe('search & backups', () => {
  it('search is case-insensitive for Cyrillic', async () => {
    const a = await login('admin');
    for (const q of ['Каримова', 'каримова', 'КАРИМОВА']) {
      const r = await call('GET', `/users?search=${encodeURIComponent(q)}`, { cookie: a });
      assert.ok(r.data.total >= 1, q);
    }
  });

  it('assignment list filters by search, subject and teacher', async () => {
    const a = await login('admin');
    const all = (await call('GET', '/assignments', { cookie: a })).data as any[];
    assert.ok(all.length > 0);
    const sample = all[0];
    const bySearch = (await call('GET', `/assignments?search=${encodeURIComponent(sample.test_title.slice(0, 5).toUpperCase())}`, { cookie: a })).data as any[];
    assert.ok(bySearch.some((x) => x.id === sample.id));
    const bySubject = (await call('GET', `/assignments?subjectId=${(await call('GET', `/tests/${sample.test_id}`, { cookie: a })).data.subject_id}`, { cookie: a })).data as any[];
    assert.ok(bySubject.length && bySubject.every((x) => x.subject_name === sample.subject_name));
    const byTeacher = (await call('GET', `/assignments?teacherId=${sample.teacher_id}`, { cookie: a })).data as any[];
    assert.ok(byTeacher.length && byTeacher.every((x) => x.teacher_id === sample.teacher_id));
    assert.equal(((await call('GET', '/assignments?search=zzzz-nothing', { cookie: a })).data as any[]).length, 0);
  });

  it('admins create and list backups; others cannot', async () => {
    const a = await login('admin');
    const created = await call('POST', '/admin/backups', { cookie: a });
    assert.equal(created.status, 201);
    const list = (await call('GET', '/admin/backups', { cookie: a })).data as any[];
    assert.ok(list.some((b) => b.name === created.data.name));
    assert.equal((await call('GET', '/admin/backups', { cookie: await login('teacher') })).status, 403);
    assert.equal((await call('GET', '/admin/backups/..%2Ftest.db', { cookie: a })).status, 404);
  });

  it('demo quick-login lists only accounts that still use the demo password', async () => {
    const before = (await call('GET', '/auth/config')).data.demoAccounts as any[];
    assert.ok(before.some((d) => d.login === PHONES.teacher2));
    const t2 = await login('teacher2');
    assert.equal((await call('POST', '/auth/password', { cookie: t2, body: { current: PASSWORD, next: 'Another123' } })).status, 200);
    const afterList = (await call('GET', '/auth/config')).data.demoAccounts as any[];
    assert.ok(!afterList.some((d) => d.login === PHONES.teacher2));
  });
});

describe('excel import', () => {
  it('the downloadable template passes the import check', async () => {
    const t = await login('teacher');
    const file = await fetch(BASE + '/tests/import/template', { headers: { cookie: t } });
    assert.equal(file.status, 200);
    const data = Buffer.from(await file.arrayBuffer()).toString('base64');
    const r = await call('POST', '/tests/import/preview', { cookie: t, body: { data, fileName: 'template.xlsx' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.errorCount, 0);
    assert.deepEqual(
      r.data.questions.map((q: any) => q.type),
      ['single', 'multiple', 'short_text'],
    );
  });
});

describe('sample bank', () => {
  it('teachers see samples only for their subjects; samples stay out of normal lists', async () => {
    const t = await login('teacher');
    const samples = (await call('GET', '/tests/samples', { cookie: t })).data as any[];
    assert.ok(samples.length >= 5, 'math samples are loaded');
    assert.ok(samples.every((s) => s.subject_name === 'Математика' || s.subject_name === 'Физика' || s.subject_name === 'Информатика'));
    assert.ok(samples[0].title_ru, 'samples carry a Russian title');
    const t2 = await login('teacher2'); // teaches history and English, not mathematics
    const other = (await call('GET', '/tests/samples', { cookie: t2 })).data as any[];
    assert.ok(!other.some((s) => s.subject_name === 'Математика'));
    const own = (await call('GET', '/tests', { cookie: await login('admin') })).data as any[];
    assert.ok(!own.some((x) => samples.some((s) => s.id === x.id)), 'samples are not in the tests list');
  });

  it('a sample can be copied with its translations but never edited, assigned or opened by others', async () => {
    const t = await login('teacher');
    const [sample] = (await call('GET', '/tests/samples', { cookie: t })).data as any[];
    assert.equal((await call('GET', `/tests/${sample.id}`, { cookie: await login('teacher2') })).status, 403);
    const detail = (await call('GET', `/tests/${sample.id}`, { cookie: t })).data;
    assert.equal(detail.can_edit, false);
    assert.ok(detail.questions[0].text_ru, 'questions carry a Russian text');
    assert.equal((await call('POST', `/tests/${sample.id}/status`, { cookie: await login('admin'), body: { status: 'archived' } })).status, 403);

    const copy = await call('POST', `/tests/${sample.id}/copy`, { cookie: t });
    assert.equal(copy.status, 201);
    const mine = (await call('GET', `/tests/${copy.data.id}`, { cookie: t })).data;
    assert.equal(mine.is_sample, 0);
    assert.equal(mine.status, 'draft');
    assert.equal(mine.can_edit, true);
    assert.equal(mine.title, detail.title);
    assert.equal(mine.title_ru, detail.title_ru);
    assert.equal(mine.questions.length, detail.questions.length);
    assert.equal(mine.questions[0].text_ru, detail.questions[0].text_ru);
    assert.equal(mine.questions[0].options[0].text_ru, detail.questions[0].options[0].text_ru);

    // Re-saving the questions from the builder (original text only) keeps the translations.
    const questions = mine.questions.map((q: any) => ({
      type: q.type,
      text: q.text,
      score: q.score,
      explanation: q.explanation,
      options: q.options.map((o: any) => ({ text: o.text, isCorrect: !!o.is_correct })),
    }));
    questions[1].text = questions[1].text + ' (o‘zgartirildi)';
    const saved = (await call('PUT', `/tests/${copy.data.id}/questions`, { cookie: t, body: { questions } })).data.questions;
    assert.equal(saved[0].text_ru, detail.questions[0].text_ru, 'unchanged question keeps its translation');
    assert.equal(saved[1].text_ru, null, 'edited question drops the stale translation');
  });

  it('answer options can carry a picture (with or without text)', async () => {
    const t = await login('teacher');
    const tests = (await call('GET', '/tests', { cookie: t })).data as any[];
    const draft = tests.find((x) => x.status === 'draft' && x.can_edit !== false) ?? tests[0];
    // 1x1 PNG
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const up = await call('POST', '/uploads/image', { cookie: t, body: { data: png } });
    assert.equal(up.status, 201);
    const questions = [
      {
        type: 'single',
        text: 'Qaysi rasm uchburchak?',
        score: 1,
        options: [
          { text: '', imageUrl: up.data.url, isCorrect: true },
          { text: 'Kvadrat', imageUrl: up.data.url, isCorrect: false },
          { text: 'Doira', isCorrect: false },
          { text: '', isCorrect: false },
        ],
      },
    ];
    const r = await call('PUT', `/tests/${draft.id}/questions`, { cookie: t, body: { questions } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const opts = r.data.questions[0].options;
    assert.equal(opts.length, 3, 'an option with neither text nor picture is dropped');
    assert.equal(opts[0].image_url, up.data.url);
    assert.equal(opts[0].text, '');
    assert.equal(opts[2].image_url, null);
    const bad = await call('PUT', `/tests/${draft.id}/questions`, {
      cookie: t,
      body: { questions: [{ ...questions[0], options: [{ text: 'x', imageUrl: 'https://evil.example/a.png', isCorrect: true }, { text: 'y', isCorrect: false }] }] },
    });
    assert.equal(bad.status, 400);
  });
});

describe('essays', () => {
  it('a student writes an essay, the result waits for the teacher, the teacher grades by criteria and the student sees the comments', async () => {
    const admin = await login('admin');
    const prev = (await call('GET', '/proctoring', { cookie: admin })).data.rules.face_verify;
    await call('PUT', '/proctoring', { cookie: admin, body: { rules: { face_verify: 'off' } } });
    const t = await login('teacher');
    const s = await login('student');
    const me = (await call('GET', '/auth/me', { cookie: s })).data.user;
    const mine = (await call('GET', '/subjects?mine=1', { cookie: t })).data as any[];
    const created = await call('POST', '/tests', { cookie: t, body: { title: 'Essay test', subjectId: mine[0].id } });
    assert.equal(created.status, 201);
    const testId = created.data.id;
    const essay = {
      type: 'essay',
      text: 'Describe your city',
      score: 1,
      minWords: 3,
      maxWords: 50,
      rubric: [{ name: 'Content', max: 6 }, { name: 'Grammar', max: 4 }],
    };
    const single = { type: 'single', text: '2+2', score: 2, options: [{ text: '4', isCorrect: true }, { text: '5', isCorrect: false }] };
    const badRange = await call('PUT', `/tests/${testId}/questions`, { cookie: t, body: { questions: [{ ...essay, minWords: 60 }] } });
    assert.equal(badRange.status, 400);
    const saved = await call('PUT', `/tests/${testId}/questions`, { cookie: t, body: { questions: [single, essay] } });
    assert.equal(saved.status, 200);
    const eq = saved.data.questions.find((q: any) => q.type === 'essay');
    assert.equal(eq.score, 10, 'essay score is the sum of its criteria');
    assert.equal(eq.min_words, 3);
    assert.equal((await call('POST', `/tests/${testId}/status`, { cookie: t, body: { status: 'published' } })).status, 200);
    const now = Date.now();
    const asg = await call('POST', '/assignments', {
      cookie: t,
      body: {
        testId, groupIds: [], userIds: [me.id], startsAt: new Date(now - 1000).toISOString(), endsAt: new Date(now + 86400_000).toISOString(),
        durationMin: 30, attemptsLimit: 1, passScore: 50, showResult: true, showAnswers: false,
      },
    });
    assert.equal(asg.status, 201, JSON.stringify(asg.data));
    const assignmentId = asg.data.ids?.[0] ?? asg.data.id;
    const start = await call('POST', '/attempts', { cookie: s, body: { assignmentId } });
    assert.equal(start.status, 201, JSON.stringify(start.data));
    const id = start.data.id;
    const att = (await call('GET', `/attempts/${id}`, { cookie: s })).data;
    const q1 = att.questions.find((q: any) => q.type === 'single');
    const q2 = att.questions.find((q: any) => q.type === 'essay');
    assert.deepEqual(q2.options, []);
    assert.equal(q2.max_words, 50);
    assert.equal(q2.rubric.length, 2);
    const text = 'My city is green and calm. '.repeat(60);
    assert.ok(text.length > 1000);
    const answers = [
      { questionId: q1.id, answer: q1.options.find((o: any) => o.text === '4').id },
      { questionId: q2.id, answer: text },
    ];
    assert.equal((await call('PUT', `/attempts/${id}/answers`, { cookie: s, body: { answers } })).status, 200);
    assert.equal((await call('POST', `/attempts/${id}/finish`, { cookie: s, body: {} })).status, 200);

    const pending = (await call('GET', `/attempts/${id}/result`, { cookie: s })).data;
    assert.equal(pending.pending_review, true);
    assert.equal(pending.percentage, null);
    assert.equal(pending.essays[0].answer, text);
    assert.equal(pending.essays[0].score, null);
    const hist = ((await call('GET', '/student/attempts', { cookie: s })).data as any[]).find((h) => h.id === id);
    assert.equal(hist.pending_review, 1);
    assert.equal(hist.percentage, null);

    // The teacher's queue.
    assert.ok((await call('GET', '/reviews/count', { cookie: t })).data.pending >= 1);
    const queue = (await call('GET', '/reviews?status=pending', { cookie: t })).data as any[];
    assert.ok(queue.some((r) => r.id === id));
    assert.equal((await call('GET', '/reviews', { cookie: s })).status, 403);
    const notifs = (await call('GET', '/notifications', { cookie: t })).data;
    assert.ok(JSON.stringify(notifs).includes('essay_review'));
    const detail = (await call('GET', `/reviews/${id}`, { cookie: t })).data;
    assert.equal(detail.can_grade, true);
    assert.equal(detail.essays[0].answer, text);
    // The auditor sees it but cannot grade.
    assert.equal((await call('PUT', `/reviews/${id}/${q2.id}`, { cookie: await login('auditor'), body: { criteria: [{ score: 1 }, { score: 1 }], comment: '' } })).status, 403);
    const tooMuch = await call('PUT', `/reviews/${id}/${q2.id}`, { cookie: t, body: { criteria: [{ score: 7 }, { score: 1 }], comment: '' } });
    assert.equal(tooMuch.status, 400);
    assert.equal(tooMuch.data.error, 'score_exceeds_max');
    const missing = await call('PUT', `/reviews/${id}/${q2.id}`, { cookie: t, body: { criteria: [{ score: 1 }], comment: '' } });
    assert.equal(missing.data.error, 'essay_criteria_required');
    const graded = await call('PUT', `/reviews/${id}/${q2.id}`, {
      cookie: t,
      body: { criteria: [{ score: 5, comment: 'Good ideas' }, { score: 3 }], comment: 'Well done, watch repetition.' },
    });
    assert.equal(graded.status, 200, JSON.stringify(graded.data));

    const res = (await call('GET', `/attempts/${id}/result`, { cookie: s })).data;
    assert.equal(res.pending_review, false);
    assert.equal(res.score, 10);
    assert.equal(res.max_score, 12);
    assert.equal(res.percentage, 83.3);
    assert.equal(res.passed, true);
    assert.equal(res.essays[0].score, 8);
    assert.equal(res.essays[0].comment, 'Well done, watch repetition.');
    assert.equal(res.essays[0].criteria[0].comment, 'Good ideas');
    const sn = (await call('GET', '/notifications', { cookie: s })).data;
    assert.ok(JSON.stringify(sn).includes('essay_graded'));
    assert.ok(!((await call('GET', '/reviews?status=pending', { cookie: t })).data as any[]).some((r) => r.id === id));
    assert.ok(((await call('GET', '/reviews?status=graded', { cookie: t })).data as any[]).some((r) => r.id === id));
    await call('PUT', '/proctoring', { cookie: admin, body: { rules: { face_verify: prev } } });
  });
});
