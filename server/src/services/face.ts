import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { all, get } from '../db.js';
import { HttpError } from '../http.js';

/*
 * Face ID: the platform recognises the person by their face through the computer's camera.
 *
 * Everything is computed here on the server (a check in the browser could be skipped). The browser only sends
 * camera frames (JPEG). Liveness: the server asks for a random order of poses (look straight, turn the head one
 * way, then the other). A photo held to the camera cannot turn its head; all frames must also show the same face.
 *
 * Only the face's numeric fingerprint (128 numbers) is stored, never the picture.
 */

const require = createRequire(import.meta.url);

/** Two fingerprints closer than this belong to the same person. */
export const MATCH_DISTANCE = 0.45;
/** Faces of the same person in one session must be at least this close. */
const SAME_SESSION_DISTANCE = 0.55;
/** Head turn: the nose's position between the two edges of the face (0.5 = straight). */
const STRAIGHT = [0.33, 0.67];
const TURNED = 0.12; // a turned head is at least this far from the centre
const MIN_FACE_PX = 90;

type FaceApi = typeof import('@vladmandic/face-api');
let api: Promise<{ faceapi: FaceApi; tf: any }> | null = null;

/** Loads the models once, on first use (about a second). */
function load() {
  api ??= (async () => {
    const tf = require('@tensorflow/tfjs');
    const wasm = require('@tensorflow/tfjs-backend-wasm');
    const wasmDir = path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm/dist/tfjs-backend-wasm.wasm'));
    wasm.setWasmPaths(wasmDir + path.sep);
    const faceapi: FaceApi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
    await tf.setBackend('wasm');
    await tf.ready();
    const models = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'model');
    await faceapi.nets.ssdMobilenetv1.loadFromDisk(models);
    await faceapi.nets.faceLandmark68Net.loadFromDisk(models);
    await faceapi.nets.faceRecognitionNet.loadFromDisk(models);
    return { faceapi, tf };
  })().catch((e) => {
    api = null;
    throw e;
  });
  return api;
}

/** Starts loading the models in the background so that the first Face ID is quick. */
export function warmUpFace() {
  load().catch((e) => console.error('Face ID models could not be loaded:', e?.message ?? e));
}

export interface FaceFrame {
  descriptor: Float32Array;
  /** 0 = nose at the left edge of the face (in the picture), 1 = at the right edge. */
  turn: number;
}

function decodeJpeg(dataUrl: string) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new HttpError(400, 'face_bad_image');
  const jpeg = require('jpeg-js');
  try {
    return jpeg.decode(Buffer.from(m[1], 'base64'), { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 4, maxMemoryUsageInMB: 64 }) as {
      width: number;
      height: number;
      data: Uint8Array;
    };
  } catch {
    throw new HttpError(400, 'face_bad_image');
  }
}

/** Finds exactly one face on a frame and describes it. */
export async function analyzeFrame(dataUrl: string): Promise<FaceFrame> {
  if (process.env.NODE_ENV === 'test' && dataUrl.startsWith('test:')) return testFrame(dataUrl);
  const img = decodeJpeg(dataUrl);
  const { faceapi, tf } = await load();
  const t = tf.tensor3d(img.data, [img.height, img.width, 3], 'int32');
  try {
    const found = await faceapi
      .detectAllFaces(t, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.6 }))
      .withFaceLandmarks()
      .withFaceDescriptors();
    if (found.length === 0) throw new HttpError(422, 'face_not_found');
    if (found.length > 1) throw new HttpError(422, 'face_many');
    const f = found[0];
    if (f.detection.box.width < MIN_FACE_PX) throw new HttpError(422, 'face_too_small');
    const p = f.landmarks.positions;
    // Jaw line points 0 and 16 are the edges of the face, point 30 is the tip of the nose.
    const left = p[0].x;
    const right = p[16].x;
    const turn = right > left ? (p[30].x - left) / (right - left) : 0.5;
    return { descriptor: f.descriptor, turn };
  } finally {
    t.dispose();
  }
}

/**
 * API tests have no camera: "test:<person>:<turn>" stands for a frame of person <person> with the head at <turn>.
 * Only in the test environment.
 */
function testFrame(s: string): FaceFrame {
  const [, person, turn] = s.split(':');
  if (person === 'none') throw new HttpError(422, 'face_not_found');
  let seed = [...person].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32) * 0.2 - 0.1;
  return { descriptor: Float32Array.from({ length: 128 }, rnd), turn: Number(turn) };
}

export function distance(a: ArrayLike<number>, b: ArrayLike<number>) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return Math.sqrt(s);
}

// ---------- Liveness challenges ----------

export type Pose = 'straight' | 'left' | 'right';
const challenges = new Map<string, { poses: Pose[]; expires: number }>();

/** A random order of poses the person has to show. Valid for 3 minutes, once. */
export function newChallenge() {
  const now = Date.now();
  for (const [k, c] of challenges) if (c.expires < now) challenges.delete(k);
  const turns: Pose[] = Math.random() < 0.5 ? ['left', 'right'] : ['right', 'left'];
  const poses: Pose[] = ['straight', ...turns];
  const id = randomBytes(16).toString('hex');
  challenges.set(id, { poses, expires: now + 3 * 60_000 });
  return { id, poses };
}

/**
 * Checks the frames against the challenge: straight first, then the head turned to both sides, all one person.
 * Returns the fingerprint of the person (the average of the frames).
 */
export async function verifyLiveness(challengeId: string, frames: string[]): Promise<Float32Array> {
  const c = challenges.get(challengeId);
  challenges.delete(challengeId);
  if (!c || c.expires < Date.now()) throw new HttpError(400, 'face_challenge_expired');
  if (frames.length !== c.poses.length) throw new HttpError(400, 'face_bad_image');
  const seen: FaceFrame[] = [];
  for (const f of frames) seen.push(await analyzeFrame(f));
  const [front, a, b] = seen;
  if (front.turn < STRAIGHT[0] || front.turn > STRAIGHT[1]) throw new HttpError(422, 'face_not_straight');
  // A camera may or may not mirror the picture, so "left" and "right" are not told apart: it is enough that the
  // head was turned clearly to one side and then clearly to the other.
  const off = (x: FaceFrame) => x.turn - front.turn;
  if (Math.abs(off(a)) < TURNED || Math.abs(off(b)) < TURNED || Math.sign(off(a)) === Math.sign(off(b))) {
    throw new HttpError(422, 'face_liveness_failed');
  }
  for (const x of [a, b]) if (distance(front.descriptor, x.descriptor) > SAME_SESSION_DISTANCE) throw new HttpError(422, 'face_liveness_failed');
  // The straight frame describes the face best; the turned ones add a little.
  const out = new Float32Array(front.descriptor.length);
  for (let i = 0; i < out.length; i++) out[i] = (front.descriptor[i] * 2 + a.descriptor[i] + b.descriptor[i]) / 4;
  return out;
}

// ---------- Stored fingerprints ----------

export const encodeDescriptor = (d: Float32Array) => Buffer.from(d.buffer, d.byteOffset, d.byteLength);
export const decodeDescriptor = (b: Uint8Array) => new Float32Array(new Uint8Array(b).buffer);

/** The closest enrolled face and how close it is. */
export function closestFace(d: Float32Array, exceptUserId?: number) {
  let best: { userId: number; distance: number } | null = null;
  for (const r of all<{ user_id: number; descriptor: Uint8Array }>('SELECT user_id, descriptor FROM user_faces')) {
    if (r.user_id === exceptUserId) continue;
    const dist = distance(d, decodeDescriptor(r.descriptor));
    if (!best || dist < best.distance) best = { userId: r.user_id, distance: dist };
  }
  return best;
}

export const hasFace = (userId: number) => !!get('SELECT 1 FROM user_faces WHERE user_id = ?', userId);

// ---------- Faces taken before the account exists (registration) ----------

const pending = new Map<string, { descriptor: Float32Array; expires: number }>();

export function holdFace(descriptor: Float32Array) {
  const now = Date.now();
  for (const [k, p] of pending) if (p.expires < now) pending.delete(k);
  const token = randomBytes(16).toString('hex');
  pending.set(token, { descriptor, expires: now + 30 * 60_000 });
  return token;
}

export function takeHeldFace(token: string) {
  const p = pending.get(token);
  pending.delete(token);
  if (!p || p.expires < Date.now()) throw new HttpError(400, 'face_token_expired');
  return p.descriptor;
}
