import type { Request, Response } from 'express';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { get, getSetting, now, run } from '../db.js';
import { forbidden, HttpError, notFound, parse, requireAuth, requireRole, user } from '../http.js';
import { actorOf, audit } from '../services/audit.js';
import { createSession, loadAuthUser, verifyPassword } from '../services/auth.js';
import {
  closestFace,
  encodeDescriptor,
  hasFace,
  holdFace,
  MATCH_DISTANCE,
  newChallenge,
  verifyLiveness,
} from '../services/face.js';

/*
 * Face ID: signing in by face, adding a face when registering, and managing one's face in the profile.
 * Signing in with phone and password always stays available.
 */
export const faceRouter = Router();

const limiter = rateLimit({ windowMs: 10 * 60_000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'rate_limited' } });

const framesBody = z.object({
  challengeId: z.string().regex(/^[0-9a-f]{32}$/),
  // JPEG frames from the camera (data URLs), one per pose of the challenge.
  frames: z.array(z.string().max(1_500_000)).min(1).max(3),
});

const enabled = () => getSetting('face_login_enabled') === '1';
const assertEnabled = () => {
  if (!enabled()) throw forbidden('face_disabled');
};

// ---------- Failed face sign-ins: after 10 on one computer, only the password works there ----------

export const FACE_MAX_FAILURES = 10;
const FACE_LOCK_MS = 60 * 60_000;
const DEVICE_COOKIE = 'ee_dev';
const failures = new Map<string, { count: number; at: number }>();

/** Identifies the computer (browser) with a long-lived random cookie; falls back to the IP address. */
function deviceKey(req: Request, res?: Response) {
  let id = req.cookies?.[DEVICE_COOKIE] as string | undefined;
  if (!id || !/^[0-9a-f]{32}$/.test(id)) {
    if (!res) return `ip:${req.ip}`;
    id = randomBytes(16).toString('hex');
    res.cookie(DEVICE_COOKIE, id, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, path: '/', maxAge: 365 * 86400_000 });
  }
  return `dev:${id}`;
}

function failuresLeft(key: string) {
  const f = failures.get(key);
  if (!f) return FACE_MAX_FAILURES;
  if (Date.now() - f.at > FACE_LOCK_MS) {
    failures.delete(key);
    return FACE_MAX_FAILURES;
  }
  return Math.max(0, FACE_MAX_FAILURES - f.count);
}

/** A successful password sign-in on this computer opens Face ID again. */
export function clearFaceFailures(req: Request) {
  failures.delete(deviceKey(req));
}

// ---------- Public ----------

/** The poses to show, in order. */
faceRouter.get('/challenge', limiter, (req, res) => {
  assertEnabled();
  deviceKey(req, res);
  res.json(newChallenge());
});

faceRouter.post('/login', limiter, async (req, res) => {
  assertEnabled();
  const key = deviceKey(req);
  if (failuresLeft(key) === 0) throw new HttpError(429, 'face_locked', { max: FACE_MAX_FAILURES });
  const b = parse(framesBody.extend({ remember: z.boolean().optional() }), req.body);
  const fail = (code: string, extra: Record<string, unknown> = {}, status = 422) => {
    const f = failures.get(key);
    const count = (f && Date.now() - f.at <= FACE_LOCK_MS ? f.count : 0) + 1;
    failures.set(key, { count, at: Date.now() });
    const left = Math.max(0, FACE_MAX_FAILURES - count);
    audit(req, 'auth.face_failed', { actor: null, entityType: 'user', result: 'failure', metadata: { reason: code, ...extra } });
    throw new HttpError(status, left === 0 ? 'face_locked' : code, { left, max: FACE_MAX_FAILURES });
  };
  let descriptor: Float32Array;
  try {
    descriptor = await verifyLiveness(b.challengeId, b.frames);
  } catch (e) {
    if (e instanceof HttpError && e.code !== 'face_challenge_expired' && e.code !== 'face_bad_image') fail(e.code, {}, e.status);
    throw e;
  }
  const best = closestFace(descriptor);
  if (!best || best.distance > MATCH_DISTANCE) fail('face_no_match', best ? { distance: +best.distance.toFixed(3) } : {});
  const u = get<{ id: number; role: string; first_name: string; last_name: string; status: string }>(
    'SELECT id, role, first_name, last_name, status FROM users WHERE id = ?',
    best!.userId,
  )!;
  if (u.status !== 'active') {
    audit(req, 'auth.login_failed', { actor: actorOf(u), entityType: 'user', entityId: u.id, result: 'failure', metadata: { method: 'face', reason: u.status } });
    throw forbidden('account_blocked');
  }
  failures.delete(key);
  createSession(req, res, u.id, b.remember ?? false);
  audit(req, 'auth.login', { actor: actorOf(u), entityType: 'user', entityId: u.id, metadata: { method: 'face', distance: +best!.distance.toFixed(3) } });
  const unread = get<{ c: number }>('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL', u.id)!.c;
  res.json({ user: loadAuthUser(u.id), unreadNotifications: unread });
});

/** Registration, step one: the face is checked and kept for half an hour until the account is created. */
faceRouter.post('/register', limiter, async (req, res) => {
  assertEnabled();
  if (getSetting('registration_enabled') !== '1') throw forbidden('registration_disabled');
  const b = parse(framesBody, req.body);
  const descriptor = await verifyLiveness(b.challengeId, b.frames);
  const twin = closestFace(descriptor);
  if (twin && twin.distance <= MATCH_DISTANCE) throw new HttpError(409, 'face_taken');
  res.json({ token: holdFace(descriptor) });
});

/** Saves a face for a new account (called from registration). */
export function saveFace(userId: number, descriptor: Float32Array) {
  const t = now();
  run(
    `INSERT INTO user_faces (user_id, descriptor, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET descriptor = excluded.descriptor, updated_at = excluded.updated_at`,
    userId,
    encodeDescriptor(descriptor),
    t,
    t,
  );
}

// ---------- One's own face ----------

faceRouter.get('/me', requireAuth, (req, res) => {
  const row = get<{ created_at: string; updated_at: string }>('SELECT created_at, updated_at FROM user_faces WHERE user_id = ?', user(req).id);
  res.json({ enabled: enabled(), enrolled: !!row, updated_at: row?.updated_at ?? null });
});

/** Adds or replaces one's face. The password is asked so that someone at an open session cannot put their own face. */
faceRouter.post('/me', requireAuth, limiter, async (req, res) => {
  assertEnabled();
  const me = user(req);
  const b = parse(framesBody.extend({ password: z.string().max(128).optional(), consent: z.literal(true) }), req.body);
  const hash = get<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = ?', me.id)?.password_hash ?? null;
  if (hash && !(await verifyPassword(b.password ?? '', hash))) throw new HttpError(400, 'wrong_current_password');
  const descriptor = await verifyLiveness(b.challengeId, b.frames);
  const twin = closestFace(descriptor, me.id);
  if (twin && twin.distance <= MATCH_DISTANCE) {
    audit(req, 'face.enroll', { entityType: 'user', entityId: me.id, result: 'failure', metadata: { reason: 'face_taken', otherUserId: twin.userId } });
    throw new HttpError(409, 'face_taken');
  }
  const had = hasFace(me.id);
  saveFace(me.id, descriptor);
  audit(req, 'face.enroll', { entityType: 'user', entityId: me.id, metadata: { replaced: had } });
  res.json({ enabled: true, enrolled: true, updated_at: now() });
});

faceRouter.delete('/me', requireAuth, (req, res) => {
  const me = user(req);
  if (run('DELETE FROM user_faces WHERE user_id = ?', me.id).changes) audit(req, 'face.remove', { entityType: 'user', entityId: me.id });
  res.json({ enabled: enabled(), enrolled: false, updated_at: null });
});

/** The administrator removes someone's face (e.g. it was taken badly); the person can add it again. */
faceRouter.delete('/users/:id', requireAuth, requireRole('admin'), (req, res) => {
  const id = Number(req.params.id);
  if (!get('SELECT 1 FROM users WHERE id = ?', id)) throw notFound();
  if (run('DELETE FROM user_faces WHERE user_id = ?', id).changes) audit(req, 'face.reset', { entityType: 'user', entityId: id });
  res.json({ enrolled: false });
});
