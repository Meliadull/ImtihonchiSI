/*
 * Draws the face points MediaPipe follows as a light "low-poly" net over the camera picture, so the person sees
 * that the computer is tracking their face. A few dozen of the 478 points are used; they are joined into
 * triangles once (Delaunay) and the same net then moves with the face.
 */

export type Pt = { x: number; y: number };

/** Face outline, brows, eyes, nose, cheeks, lips and chin (MediaPipe Face Mesh indices). */
const POINTS = [
  10, 297, 284, 389, 454, 361, 397, 379, 400, 152, 176, 150, 172, 132, 234, 162, 54, 67,
  70, 105, 107, 336, 334, 300,
  33, 133, 159, 145, 362, 263, 386, 374,
  168, 6, 197, 1, 98, 327,
  50, 280, 205, 425,
  61, 291, 0, 17, 200,
];
/** Brighter dots: the main points. */
const KEY = new Set([10, 152, 234, 454, 33, 263, 133, 362, 1, 61, 291, 168]);

let edges: [number, number][] | null = null;

/** Bowyer–Watson Delaunay triangulation; returns the unique edges as pairs of positions in `pts`. */
function triangulate(pts: Pt[]): [number, number][] {
  const n = pts.length;
  const big = 1e5;
  const all = [...pts, { x: -big, y: -big }, { x: big, y: -big }, { x: 0, y: big }];
  let tris: [number, number, number][] = [[n, n + 1, n + 2]];
  const circ = (a: Pt, b: Pt, c: Pt, p: Pt) => {
    const ax = a.x - p.x, ay = a.y - p.y, bx = b.x - p.x, by = b.y - p.y, cx = c.x - p.x, cy = c.y - p.y;
    const det = (ax * ax + ay * ay) * (bx * cy - cx * by) - (bx * bx + by * by) * (ax * cy - cx * ay) + (cx * cx + cy * cy) * (ax * by - bx * ay);
    const orient = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    return orient > 0 ? det > 0 : det < 0;
  };
  for (let i = 0; i < n; i++) {
    const p = all[i];
    const bad = tris.filter(([a, b, c]) => circ(all[a], all[b], all[c], p));
    const count = new Map<string, [number, number]>();
    const seen = new Map<string, number>();
    for (const [a, b, c] of bad)
      for (const [u, v] of [[a, b], [b, c], [c, a]] as [number, number][]) {
        const k = u < v ? `${u},${v}` : `${v},${u}`;
        seen.set(k, (seen.get(k) ?? 0) + 1);
        count.set(k, [u, v]);
      }
    tris = tris.filter((t) => !bad.includes(t));
    for (const [k, [u, v]] of count) if (seen.get(k) === 1) tris.push([u, v, i]);
  }
  const out = new Map<string, [number, number]>();
  for (const [a, b, c] of tris)
    for (const [u, v] of [[a, b], [b, c], [c, a]] as [number, number][]) {
      if (u >= n || v >= n) continue;
      out.set(u < v ? `${u},${v}` : `${v},${u}`, [u, v]);
    }
  return [...out.values()];
}

/** Draws the net on a canvas the size of the video (picture coordinates, not mirrored). */
export function drawFaceMesh(ctx: CanvasRenderingContext2D, landmarks: Pt[] | null, good: boolean, straight = true) {
  const { width: w, height: h } = ctx.canvas;
  ctx.clearRect(0, 0, w, h);
  if (!landmarks || landmarks.length < 468) return;
  const pts = POINTS.map((i) => ({ x: landmarks[i].x * w, y: landmarks[i].y * h }));
  // The net is built once from a face looking straight and then reused, so its lines do not jump between frames.
  const net = edges ?? triangulate(pts);
  if (!edges && straight) edges = net;
  const color = good ? '74, 222, 128' : '34, 211, 238';
  ctx.lineWidth = Math.max(1, w / 500);
  ctx.strokeStyle = `rgba(${color}, 0.55)`;
  ctx.beginPath();
  for (const [a, b] of net) {
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
  ctx.stroke();
  const r = Math.max(2, w / 230);
  POINTS.forEach((idx, i) => {
    ctx.fillStyle = `rgba(${color}, ${KEY.has(idx) ? 1 : 0.85})`;
    ctx.beginPath();
    ctx.arc(pts[i].x, pts[i].y, KEY.has(idx) ? r * 1.3 : r, 0, Math.PI * 2);
    ctx.fill();
  });
  // Corner brackets around the face.
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const pad = (Math.max(...xs) - Math.min(...xs)) * 0.18;
  const x0 = Math.min(...xs) - pad, x1 = Math.max(...xs) + pad, y0 = Math.min(...ys) - pad, y1 = Math.max(...ys) + pad;
  const len = (x1 - x0) * 0.16;
  ctx.strokeStyle = `rgba(255, 255, 255, 0.9)`;
  ctx.lineWidth = Math.max(2, w / 260);
  ctx.beginPath();
  for (const [cx, cy, dx, dy] of [[x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]]) {
    ctx.moveTo(cx, cy + dy * len);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx + dx * len, cy);
  }
  ctx.stroke();
}

/** Forget the net (a new person or a new session). */
export function resetFaceMesh() {
  edges = null;
}
