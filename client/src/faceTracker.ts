/*
 * Live face tracking in the browser with MediaPipe Face Landmarker (Google, Apache-2.0).
 * It only follows faces (how many, where the head is turned); it does not know who the person is —
 * recognising the person is done on the server. Everything is loaded on first use and served by this
 * platform itself (no internet needed): the WebAssembly runtime from the npm package, the model from /mediapipe/.
 */
import type { FaceLandmarker } from '@mediapipe/tasks-vision';
import wasmLoaderPath from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryPath from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';

export interface FaceState {
  /** Faces in the frame. */
  faces: number;
  /** Left–right turn of the (first) face in the camera picture: 0.5 = straight, less/more = turned. */
  turn: number;
  /** Up–down: 0.5 is about straight; larger = looking down. */
  tilt: number;
  /** The first face's 478 points (0–1 of the picture), for drawing. */
  points?: { x: number; y: number }[];
}

let landmarker: Promise<FaceLandmarker> | null = null;

export function loadFaceTracker() {
  landmarker ??= (async () => {
    const { FaceLandmarker } = await import('@mediapipe/tasks-vision');
    const fileset = { wasmLoaderPath, wasmBinaryPath };
    const make = (delegate: 'GPU' | 'CPU') =>
      FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: '/mediapipe/face_landmarker.task', delegate },
        runningMode: 'VIDEO',
        numFaces: 3,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
      });
    try {
      return await make('GPU');
    } catch {
      return await make('CPU');
    }
  })().catch((e) => {
    landmarker = null;
    throw e;
  });
  return landmarker;
}

let lastTs = 0;

/** Looks at the current video frame. */
export function trackFace(lm: FaceLandmarker, video: HTMLVideoElement): FaceState | null {
  if (video.readyState < 2 || !video.videoWidth) return null;
  // MediaPipe wants strictly increasing timestamps.
  const ts = Math.max(performance.now(), lastTs + 1);
  lastTs = ts;
  const r = lm.detectForVideo(video, ts);
  const all = r.faceLandmarks ?? [];
  if (!all.length) return { faces: 0, turn: 0.5, tilt: 0.5 };
  const p = all[0];
  // 1 = tip of the nose, 234/454 = the two sides of the face, 10 = top of the forehead, 152 = chin.
  const a = p[234].x;
  const b = p[454].x;
  const lo = Math.min(a, b);
  const w = Math.abs(b - a) || 1e-6;
  const turn = (p[1].x - lo) / w;
  const h = Math.abs(p[152].y - p[10].y) || 1e-6;
  const tilt = (p[1].y - p[10].y) / h;
  return { faces: all.length, turn, tilt, points: p };
}
