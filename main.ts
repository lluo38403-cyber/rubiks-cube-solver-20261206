// Rubik's Cube solver for make.fun's rubiks-cube-solver-01-run-20261206 bounty.
//
// Approach: Herbert Kociemba's two-phase algorithm, written from scratch in
// this session. Every table is derived at startup from 3D geometry, never
// shipped or memorised, so the repository stays far under the 1 MiB cap:
//
//  * Each facelet has a 3D position and outward normal (net: U seen from
//    above with F at the bottom, D from below with F at the top, R/F/L/B
//    seen from outside with U up). A quarter turn is a -90 degree rotation
//    about the face's outward axis, clockwise as seen from outside. The
//    18 move permutations fall out of that geometry.
//  * A cube is kept in cubie form (corner/edge permutation + orientation).
//    Cubie move tables come from simulating the 18 moves on the solved cube.
//  * Phase 1 drives the cube into the subgroup G1 (corners/edges oriented,
//    E-slice edges inside the E slice) with an IDA* search guided by BFS
//    pruning tables built at startup. Phase 2 finishes inside G1 with a
//    second IDA* search that returns the shortest completion it can find.
//  * The whole search runs on three axes in turn (U/D, R/L, F/B as the
//    "up" pair), because which axis is up changes the phase-1 landscape;
//    the shortest total across axes wins. Whole-cube rotations are also
//    derived from the same geometry, and solution moves are mapped back
//    through the inverse face map.
//  * All budgets are fixed node counts, never wall-clock time, so two runs
//    of the program write byte-identical output.
//
// Usage: MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
// Reads <input>/<id>/cube.txt (54 facelet letters) and writes
// <output>/<id>/solution.txt (space-separated move names) for each cube id.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- geometry
// Facelet index = face*9 + row*3 + col, faces U,R,F,D,L,B, row/col as seen
// from outside with U up (U: F at the bottom of the picture, D: F at the
// top). Coordinates: x right, y up, z towards F.
const POS = new Int8Array(54 * 3);
const NRM = new Int8Array(54 * 3);
for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
  const put = (f: number, x: number, y: number, z: number, nx: number, ny: number, nz: number) => {
    const i = f * 9 + r * 3 + c;
    POS[i * 3] = x; POS[i * 3 + 1] = y; POS[i * 3 + 2] = z;
    NRM[i * 3] = nx; NRM[i * 3 + 1] = ny; NRM[i * 3 + 2] = nz;
  };
  put(0, c - 1, 1, r - 1, 0, 1, 0);      // U
  put(1, 1, 1 - r, 1 - c, 1, 0, 0);      // R
  put(2, c - 1, 1 - r, 1, 0, 0, 1);      // F
  put(3, c - 1, -1, 1 - r, 0, -1, 0);    // D
  put(4, -1, 1 - r, c - 1, -1, 0, 0);    // L
  put(5, 1 - c, 1 - r, -1, 0, 0, -1);    // B
}
// Rotate (x,y,z) by -90 degrees about axis ax (clockwise seen from the tip
// of that axis). ax: 0=+x 1=-x 2=+y 3=-y 4=+z 5=-z.
function rot(ax: number, x: number, y: number, z: number): [number, number, number] {
  switch (ax) {
    case 0: return [x, z, -y];
    case 1: return [x, -z, y];
    case 2: return [-z, y, x];
    case 3: return [z, y, -x];
    case 4: return [y, -x, z];
    default: return [-y, x, z];
  }
}
const FACE_AXIS = [2, 0, 4, 3, 1, 5]; // U R F D L B -> rotation axis
const FACE_COORD = [1, 0, 2, 1, 0, 2]; // coordinate along the face normal
const FACE_SIGN = [1, 1, 1, -1, -1, -1]; // layer sits at +1 / -1 on it
const KEY_OF = new Map<string, number>();
for (let i = 0; i < 54; i++) {
  KEY_OF.set(
    POS[i * 3] + ',' + POS[i * 3 + 1] + ',' + POS[i * 3 + 2] + '|' +
    NRM[i * 3] + ',' + NRM[i * 3 + 1] + ',' + NRM[i * 3 + 2], i);
}
// Facelet permutation of a -90 degree rotation about axis ax:
// newState[i] = old[perm[i]].
function rotPerm(ax: number): Uint8Array {
  const perm = new Uint8Array(54);
  for (let i = 0; i < 54; i++) perm[i] = i;
  for (let j = 0; j < 54; j++) {
    const p = rot(ax, POS[j * 3], POS[j * 3 + 1], POS[j * 3 + 2]);
    const n = rot(ax, NRM[j * 3], NRM[j * 3 + 1], NRM[j * 3 + 2]);
    perm[KEY_OF.get(p[0] + ',' + p[1] + ',' + p[2] + '|' + n[0] + ',' + n[1] + ',' + n[2])!] = j;
  }
  return perm;
}
// Quarter-turn facelet permutation for each face.
const QUARTER: Uint8Array[] = [];
for (let f = 0; f < 6; f++) {
  const perm = new Uint8Array(54);
  for (let i = 0; i < 54; i++) perm[i] = i;
  for (let j = 0; j < 54; j++) {
    if (POS[j * 3 + FACE_COORD[f]] !== FACE_SIGN[f]) continue;
    const p = rot(FACE_AXIS[f], POS[j * 3], POS[j * 3 + 1], POS[j * 3 + 2]);
    const n = rot(FACE_AXIS[f], NRM[j * 3], NRM[j * 3 + 1], NRM[j * 3 + 2]);
    perm[KEY_OF.get(p[0] + ',' + p[1] + ',' + p[2] + '|' + n[0] + ',' + n[1] + ',' + n[2])!] = j;
  }
  QUARTER.push(perm);
}
// The 18 moves: face order U R F D L B, powers 1, 2, 3 (3 = counter-clockwise).
const FACE_LETTER = 'URFDLB';
const MOVE_NAME: string[] = [];
const MOVE_PERM: Uint8Array[] = [];
for (let f = 0; f < 6; f++) {
  const q = QUARTER[f];
  const q2 = new Uint8Array(54);
  const q3 = new Uint8Array(54);
  for (let i = 0; i < 54; i++) { q2[i] = q[q[i]]; q3[i] = q[q2[i]]; }
  MOVE_PERM.push(q, q2, q3);
  MOVE_NAME.push(FACE_LETTER[f], FACE_LETTER[f] + '2', FACE_LETTER[f] + "'");
}
const FACE_OF_MOVE = new Uint8Array(18);
for (let m = 0; m < 18; m++) FACE_OF_MOVE[m] = (m / 3) | 0;
const OPP_FACE = [3, 4, 5, 0, 1, 2]; // U<->D, R<->L, F<->B

const FACE_NORM: [number, number, number][] = [
  [0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
];
function faceOfNormal(x: number, y: number, z: number): number {
  for (let f = 0; f < 6; f++) {
    if (FACE_NORM[f][0] === x && FACE_NORM[f][1] === y && FACE_NORM[f][2] === z) return f;
  }
  return -1;
}
// Whole-cube rotations used as extra axes. Axis 0 is the identity (U stays
// up). Axis 1 turns R up to U (a +90 degree rotation about +z, i.e. -90
// about -z, ax 5). Axis 2 turns B up to U (+90 about +x, i.e. -90 about
// -x, ax 1), so the F/B pair becomes the up pair. For each axis:
//  * perm rotates facelet POSITIONS (new[i] = old[perm[i]]);
//  * pi relabels COLOURS (a sticker of old face f is renamed to face
//    pi[f], the face f rotates to). Both halves are needed: rotating the
//    positions alone moves the centres, and a string with moved centres
//    names a cubie state outside the face-turn group (corner/edge parity
//    disagree), which no search can solve. With the colours renamed the
//    same way, the transformed string is a valid cube with standard
//    centres, the solved cube maps to itself, and the transform is a group
//    automorphism: a solution of the transformed cube maps back through
//    invFace (a move of face g in the transformed frame is a move of face
//    invFace[g], the face that rotates to g, in the original frame), with
//    powers unchanged: a proper rotation keeps clockwise clockwise.
interface Axis { perm: Uint8Array; pi: number[]; invFace: number[] }
const AXES: Axis[] = (() => {
  const ident = new Uint8Array(54);
  for (let i = 0; i < 54; i++) ident[i] = i;
  const out: Axis[] = [{ perm: ident, pi: [0, 1, 2, 3, 4, 5], invFace: [0, 1, 2, 3, 4, 5] }];
  for (const ax of [5, 1]) {
    const perm = rotPerm(ax);
    const pi = new Array(6).fill(-1);
    const invFace = new Array(6).fill(-1);
    for (let f = 0; f < 6; f++) {
      const n = rot(ax, FACE_NORM[f][0], FACE_NORM[f][1], FACE_NORM[f][2]);
      pi[f] = faceOfNormal(n[0], n[1], n[2]);
      invFace[pi[f]] = f;
    }
    out.push({ perm, pi, invFace });
  }
  return out;
})();
function applyPermToFacelets(s: string[], perm: Uint8Array): string[] {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[i] = s[perm[i]];
  return out;
}
// The axis transform of a facelet string: rotate positions, then rename
// colours by the same rotation.
function transformFacelets(s: string[], ax: Axis): string[] {
  const r = applyPermToFacelets(s, ax.perm);
  return r.map((ch) => FACE_LETTER[ax.pi[FACE_LETTER.indexOf(ch)]]);
}

// ---------------------------------------------------------------- cubies
// Corners URF UFL ULB UBR DFR DLF DBL DRB; edges UR UF UL UB DR DF DL DB
// FR FL BL BR. A corner's facelets are [U/D facelet, ...]; an edge's are
// [primary facelet, ...] where primary is U/D (or F/B for E-slice edges).
const fIdx = (face: string, n: number) => 9 * FACE_LETTER.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fIdx('U', 9), fIdx('R', 1), fIdx('F', 3)],
  [fIdx('U', 7), fIdx('F', 1), fIdx('L', 3)],
  [fIdx('U', 1), fIdx('L', 1), fIdx('B', 3)],
  [fIdx('U', 3), fIdx('B', 1), fIdx('R', 3)],
  [fIdx('D', 3), fIdx('F', 9), fIdx('R', 7)],
  [fIdx('D', 1), fIdx('L', 9), fIdx('F', 7)],
  [fIdx('D', 7), fIdx('B', 9), fIdx('L', 7)],
  [fIdx('D', 9), fIdx('R', 9), fIdx('B', 7)],
];
const EDGE_FACELET = [
  [fIdx('U', 6), fIdx('R', 2)], [fIdx('U', 8), fIdx('F', 2)],
  [fIdx('U', 4), fIdx('L', 2)], [fIdx('U', 2), fIdx('B', 2)],
  [fIdx('D', 6), fIdx('R', 8)], [fIdx('D', 2), fIdx('F', 8)],
  [fIdx('D', 4), fIdx('L', 8)], [fIdx('D', 8), fIdx('B', 8)],
  [fIdx('F', 6), fIdx('R', 4)], [fIdx('F', 4), fIdx('L', 6)],
  [fIdx('B', 6), fIdx('L', 4)], [fIdx('B', 4), fIdx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
const CORNER_ID = new Map<string, number>();
const EDGE_ID = new Map<string, number>();
for (let i = 0; i < 8; i++) CORNER_ID.set([...CORNER_COLOR[i]].sort().join(''), i);
for (let i = 0; i < 12; i++) EDGE_ID.set([...EDGE_COLOR[i]].sort().join(''), i);

interface Cubie { cp: number[]; co: number[]; ep: number[]; eo: number[] }
// Facelet string (54 letters) -> cubie state. co[p] is 0 when the corner's
// U/D colour sits on the U/D facelet, else 1 or 2 by which of the other two
// facelets holds it. eo[p] is 0 when the edge's primary colour (U/D, or F/B
// on the E slice) sits on its primary facelet.
function toCubies(s: string[]): Cubie {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let p = 0; p < 8; p++) {
    const fl = CORNER_FACELET[p];
    const a = s[fl[0]], b = s[fl[1]], c = s[fl[2]];
    cp[p] = CORNER_ID.get([a, b, c].sort().join(''))!;
    const ud = cp[p] < 4 ? 'U' : 'D';
    co[p] = a === ud ? 0 : (b === ud ? 1 : 2);
  }
  for (let p = 0; p < 12; p++) {
    const fl = EDGE_FACELET[p];
    const a = s[fl[0]], b = s[fl[1]];
    ep[p] = EDGE_ID.get([a, b].sort().join(''))!;
    const pc = ep[p] < 4 ? 'U' : ep[p] < 8 ? 'D' : ep[p] < 10 ? 'F' : 'B';
    eo[p] = a === pc ? 0 : 1;
  }
  return { cp, co, ep, eo };
}
// Cubie move tables, derived by simulating each move on the solved cube:
// newCp[to] = oldCp[cpM[m][to]], newCo[to] = (oldCo[cpM[m][to]] + coM[m][to]) % 3,
// and the same pattern for edges.
const SOLVED = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB'.split('');
const CP_M: number[][] = [], CO_M: number[][] = [], EP_M: number[][] = [], EO_M: number[][] = [];
for (let m = 0; m < 18; m++) {
  const st = toCubies(applyPermToFacelets(SOLVED, MOVE_PERM[m]));
  CP_M.push(st.cp); CO_M.push(st.co); EP_M.push(st.ep); EO_M.push(st.eo);
}
function applyCubie(st: Cubie, m: number): Cubie {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const cpm = CP_M[m], com = CO_M[m], epm = EP_M[m], eom = EO_M[m];
  for (let to = 0; to < 8; to++) {
    cp[to] = st.cp[cpm[to]];
    co[to] = (st.co[cpm[to]] + com[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    ep[to] = st.ep[epm[to]];
    eo[to] = (st.eo[epm[to]] + eom[to]) % 2;
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------- coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800, 479001600];
const Cnk: number[][] = [];
for (let n = 0; n <= 12; n++) {
  Cnk.push([]);
  for (let k = 0; k <= 4; k++) Cnk[n].push(n < k ? 0 : FACT[n] / (FACT[k] * FACT[n - k]));
}
function permRank(a: number[]): number {
  let r = 0;
  for (let i = 0; i < a.length; i++) {
    let c = 0;
    for (let j = i + 1; j < a.length; j++) if (a[j] < a[i]) c++;
    r += c * FACT[a.length - 1 - i];
  }
  return r;
}
function permUnrank(r: number, n: number): number[] {
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const a = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const k = (r / f) | 0;
    r -= k * f;
    a[i] = avail.splice(k, 1)[0];
  }
  return a;
}
function twistCode(co: number[]): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function twistDecode(t: number): number[] {
  const co = new Array(8);
  let s = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; s += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
function flipCode(eo: number[]): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
function flipDecode(f: number): number[] {
  const eo = new Array(12);
  let s = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = f % 2; s += eo[i]; f = (f / 2) | 0; }
  eo[11] = s % 2;
  return eo;
}
// Slice coordinate: which 4 of the 12 edge slots hold E-slice edges (8..11),
// in colex rank, times 24 for their order.
function sliceCode(ep: number[]): number {
  const pos: number[] = [];
  const order: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { pos.push(i); order.push(ep[i] - 8); }
  let rank = 0;
  for (let k = 0; k < 4; k++) rank += Cnk[pos[k]][k + 1];
  return rank * 24 + permRank(order);
}
// Which 4 slots hold E-slice edges, ignoring order (495 values), in colex rank.
function subsetCode(ep: number[]): number {
  let rank = 0, k = 0;
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { rank += Cnk[i][k + 1]; k++; }
  return rank;
}
// Inverse of the colex subset rank: the sorted slot list for a rank.
function subsetDecode(sub: number): number[] {
  const pos: number[] = [];
  let rem = sub, hi = 12;
  for (let k = 3; k >= 0; k--) {
    let p = hi - 1;
    while (p > 0 && Cnk[p][k + 1] > rem) p--;
    pos.push(p);
    rem -= Cnk[p][k + 1];
    hi = p;
  }
  return pos.sort((a, b) => a - b);
}
// Inverse of sliceCode: slot list + order for a slice coordinate.
function sliceDecode(sl: number): number[] {
  const order = permUnrank(sl % 24, 4);
  const pos = subsetDecode((sl / 24) | 0);
  const at = new Array(12).fill(-1);
  for (let k = 0; k < 4; k++) at[pos[k]] = order[k];
  return at;
}
const cpCode = (cp: number[]): number => permRank(cp);
const ep8Code = (ep: number[]): number => permRank(ep.slice(0, 8));
const spCode = (ep: number[]): number => permRank(ep.slice(8).map((v) => v - 8));

// Coordinate move tables: [coord * nMoves + move] -> coord after the move.
function buildCoordMoves() {
  const twM = new Uint16Array(2187 * 18);
  const flM = new Uint16Array(2048 * 18);
  const slM = new Uint16Array(11880 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = twistDecode(t);
    for (let m = 0; m < 18; m++) {
      const nc = new Array(8);
      for (let to = 0; to < 8; to++) nc[to] = (co[CP_M[m][to]] + CO_M[m][to]) % 3;
      twM[t * 18 + m] = twistCode(nc);
    }
  }
  for (let f = 0; f < 2048; f++) {
    const eo = flipDecode(f);
    for (let m = 0; m < 18; m++) {
      const ne = new Array(12);
      for (let to = 0; to < 12; to++) ne[to] = (eo[EP_M[m][to]] + EO_M[m][to]) % 2;
      flM[f * 18 + m] = flipCode(ne);
    }
  }
  for (let s = 0; s < 11880; s++) {
    const at = sliceDecode(s);
    for (let m = 0; m < 18; m++) {
      const na = new Array(12).fill(-1);
      for (let to = 0; to < 12; to++) na[to] = at[EP_M[m][to]];
      // Slots the move left empty hold a non-slice edge; mark them 0 so the
      // code only sees the four slice edges.
      slM[s * 18 + m] = sliceCode(na.map((v) => (v < 0 ? 0 : v + 8)));
    }
  }
  return { twM, flM, slM };
}
// Phase-2 moves: U U2 U' D D2 D' R2 L2 F2 B2 (indices into the 18).
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
function buildPhase2Moves() {
  const cpM = new Uint16Array(40320 * 10);
  const epM = new Uint16Array(40320 * 10);
  const spM = new Uint8Array(24 * 10);
  for (let c = 0; c < 40320; c++) {
    const cp = permUnrank(c, 8);
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k];
      const nc = new Array(8);
      for (let to = 0; to < 8; to++) nc[to] = cp[CP_M[m][to]];
      cpM[c * 10 + k] = permRank(nc);
    }
  }
  for (let e = 0; e < 40320; e++) {
    const ep = permUnrank(e, 8);
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k];
      const ne = new Array(8);
      for (let to = 0; to < 8; to++) ne[to] = ep[EP_M[m][to]];
      epM[e * 10 + k] = permRank(ne);
    }
  }
  for (let s = 0; s < 24; s++) {
    const sp = permUnrank(s, 4);
    for (let k = 0; k < 10; k++) {
      const m = P2_MOVES[k];
      const ns = new Array(4);
      for (let to = 0; to < 4; to++) ns[to] = sp[EP_M[m][to + 8] - 8];
      spM[s * 10 + k] = permRank(ns);
    }
  }
  return { cpM, epM, spM };
}
function buildSubsetMoves(): Uint16Array {
  const sbM = new Uint16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    const pos = subsetDecode(s);
    const b = new Array(12).fill(false);
    for (const p of pos) b[p] = true;
    for (let m = 0; m < 18; m++) {
      let rank = 0, k = 0;
      for (let to = 0; to < 12; to++) if (b[EP_M[m][to]]) { rank += Cnk[to][k + 1]; k++; }
      sbM[s * 18 + m] = rank;
    }
  }
  return sbM;
}

// ---------------------------------------------------------------- pruning tables (BFS from solved)
// The slice coordinate of the solved cube is 494*24 = 11856 (E-slice edges
// in slots 8..11), not 0; the slice table is a BFS out of it. The joint
// subset tables (subset x flip, subset x twist, ~1M entries each) capture
// the interaction the separate tables miss.
const SLICE_SOLVED = 494 * 24;
function bfsTwistFlip(twM: Uint16Array, flM: Uint16Array): Uint8Array {
  const N = 2187 * 2048;
  const dist = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  dist[0] = 0; q[qt++] = 0;
  while (qh < qt) {
    const s = q[qh++];
    const tw = s >> 11, fl = s & 2047;
    const nd = dist[s] + 1;
    const bt = tw * 18, bf = fl * 18;
    for (let m = 0; m < 18; m++) {
      const t = twM[bt + m] * 2048 + flM[bf + m];
      if (dist[t] === 255) { dist[t] = nd; q[qt++] = t; }
    }
  }
  return dist;
}
function bfsSlice(slM: Uint16Array): Uint8Array {
  const N = 11880;
  const dist = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  dist[SLICE_SOLVED] = 0; q[qt++] = SLICE_SOLVED;
  while (qh < qt) {
    const s = q[qh++];
    const nd = dist[s] + 1;
    const b = s * 18;
    for (let m = 0; m < 18; m++) {
      const t = slM[b + m];
      if (dist[t] === 255) { dist[t] = nd; q[qt++] = t; }
    }
  }
  return dist;
}
function bfsSubsetFlip(sbM: Uint16Array, flM: Uint16Array): Uint8Array {
  const N = 495 * 2048;
  const dist = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  dist[494 * 2048] = 0; q[qt++] = 494 * 2048;
  while (qh < qt) {
    const s = q[qh++];
    const sb = (s / 2048) | 0, fl = s % 2048;
    const nd = dist[s] + 1;
    const bs = sb * 18, bf = fl * 18;
    for (let m = 0; m < 18; m++) {
      const t = sbM[bs + m] * 2048 + flM[bf + m];
      if (dist[t] === 255) { dist[t] = nd; q[qt++] = t; }
    }
  }
  return dist;
}
function bfsSubsetTwist(sbM: Uint16Array, twM: Uint16Array): Uint8Array {
  const N = 495 * 2187;
  const dist = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  dist[494 * 2187] = 0; q[qt++] = 494 * 2187;
  while (qh < qt) {
    const s = q[qh++];
    const sb = (s / 2187) | 0, tw = s % 2187;
    const nd = dist[s] + 1;
    const bs = sb * 18, bt = tw * 18;
    for (let m = 0; m < 18; m++) {
      const t = sbM[bs + m] * 2187 + twM[bt + m];
      if (dist[t] === 255) { dist[t] = nd; q[qt++] = t; }
    }
  }
  return dist;
}
function bfsCpSp(cpM: Uint16Array, spM: Uint8Array): Uint8Array {
  const N = 40320 * 24;
  const dist = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  dist[0] = 0; q[qt++] = 0;
  while (qh < qt) {
    const s = q[qh++];
    const cp = (s / 24) | 0, sp = s % 24;
    const nd = dist[s] + 1;
    const bc = cp * 10, bs = sp * 10;
    for (let k = 0; k < 10; k++) {
      const t = cpM[bc + k] * 24 + spM[bs + k];
      if (dist[t] === 255) { dist[t] = nd; q[qt++] = t; }
    }
  }
  return dist;
}
function bfsEpSp(epM: Uint16Array, spM: Uint8Array): Uint8Array {
  const N = 40320 * 24;
  const dist = new Uint8Array(N).fill(255);
  const q = new Int32Array(N);
  let qh = 0, qt = 0;
  dist[0] = 0; q[qt++] = 0;
  while (qh < qt) {
    const s = q[qh++];
    const ep = (s / 24) | 0, sp = s % 24;
    const nd = dist[s] + 1;
    const be = ep * 10, bs = sp * 10;
    for (let k = 0; k < 10; k++) {
      const t = epM[be + k] * 24 + spM[bs + k];
      if (dist[t] === 255) { dist[t] = nd; q[qt++] = t; }
    }
  }
  return dist;
}

interface Tables {
  twM: Uint16Array; flM: Uint16Array; slM: Uint16Array; sbM: Uint16Array;
  cpM: Uint16Array; epM: Uint16Array; spM: Uint8Array;
  tfPrun: Uint8Array; slPrun: Uint8Array; ssFlipPrun: Uint8Array;
  ssTwistPrun: Uint8Array; cpSpPrun: Uint8Array; epSpPrun: Uint8Array;
}
let TABLES: Tables | null = null;
function initTables(): Tables {
  if (TABLES) return TABLES;
  const cm = buildCoordMoves();
  const p2 = buildPhase2Moves();
  const sbM = buildSubsetMoves();
  TABLES = {
    twM: cm.twM, flM: cm.flM, slM: cm.slM, sbM,
    cpM: p2.cpM, epM: p2.epM, spM: p2.spM,
    tfPrun: bfsTwistFlip(cm.twM, cm.flM),
    slPrun: bfsSlice(cm.slM),
    ssFlipPrun: bfsSubsetFlip(sbM, cm.flM),
    ssTwistPrun: bfsSubsetTwist(sbM, cm.twM),
    cpSpPrun: bfsCpSp(p2.cpM, p2.spM),
    epSpPrun: bfsEpSp(p2.epM, p2.spM),
  };
  return TABLES;
}

// ---------------------------------------------------------------- search
// Move-order pruning: never repeat a face, and of an opposite-face pair
// only one order is ever used (the higher face after the lower is skipped),
// which keeps each commutative pair in a single canonical order.
function allowedMove(m: number, prevFace: number): boolean {
  if (prevFace < 0) return true;
  const f = FACE_OF_MOVE[m];
  if (f === prevFace) return false;
  if (OPP_FACE[f] === prevFace && prevFace < f) return false;
  return true;
}
function phase1Heuristic(t: Tables, tw: number, fl: number, sl: number, sb: number): number {
  return Math.max(
    t.tfPrun[tw * 2048 + fl], t.slPrun[sl],
    t.ssFlipPrun[sb * 2048 + fl], t.ssTwistPrun[sb * 2187 + tw]);
}

// Phase 1: collect up to `want` move sequences of exactly `depth` moves
// that land in G1. Returns the sequences and the nodes spent.
function collectPhase1(t: Tables, tw0: number, fl0: number, sl0: number, sb0: number,
    depth: number, want: number, nodeCap: number): { sols: number[][]; nodes: number } {
  const sols: number[][] = [];
  let nodes = 0;
  const path = new Array(depth);
  const dfs = (tw: number, fl: number, sl: number, sb: number, d: number, prevFace: number): void => {
    if (sols.length >= want || nodes >= nodeCap) return;
    nodes++;
    if (d + phase1Heuristic(t, tw, fl, sl, sb) > depth) return;
    if (d === depth) {
      if (tw === 0 && fl === 0 && sl === SLICE_SOLVED) sols.push(path.slice());
      return;
    }
    for (let m = 0; m < 18; m++) {
      if (!allowedMove(m, prevFace)) continue;
      path[d] = m;
      dfs(t.twM[tw * 18 + m], t.flM[fl * 18 + m], t.slM[sl * 18 + m],
        t.sbM[sb * 18 + m], d + 1, FACE_OF_MOVE[m]);
      if (sols.length >= want || nodes >= nodeCap) return;
    }
  };
  dfs(tw0, fl0, sl0, sb0, 0, -1);
  return { sols, nodes };
}

// Phase 2: the shortest completion inside G1 up to maxDepth, by iterative
// deepening from the heuristic lower bound. A "find any" search would
// return a solution near the depth limit; deepening depth by depth returns
// the shortest one.
function searchPhase2(t: Tables, cp0: number, ep0: number, sp0: number,
    maxDepth: number, nodeCap: number): { sol: number[] | null; nodes: number } {
  const h0 = Math.max(t.cpSpPrun[cp0 * 24 + sp0], t.epSpPrun[ep0 * 24 + sp0]);
  let spent = 0;
  for (let depth = h0; depth <= maxDepth; depth++) {
    let nodes = 0;
    let found: number[] | null = null;
    const path = new Array(depth);
    const dfs = (cp: number, ep: number, sp: number, d: number, prevFace: number): void => {
      if (found || spent + nodes >= nodeCap) return;
      nodes++;
      if (d + Math.max(t.cpSpPrun[cp * 24 + sp], t.epSpPrun[ep * 24 + sp]) > depth) return;
      if (d === depth) {
        if (cp === 0 && ep === 0 && sp === 0) found = path.slice();
        return;
      }
      for (let k = 0; k < 10; k++) {
        const m = P2_MOVES[k];
        if (!allowedMove(m, prevFace)) continue;
        path[d] = k;
        dfs(t.cpM[cp * 10 + k], t.epM[ep * 10 + k], t.spM[sp * 10 + k], d + 1, FACE_OF_MOVE[m]);
        if (found || spent + nodes >= nodeCap) return;
      }
    };
    dfs(cp0, ep0, sp0, 0, -1);
    spent += nodes;
    if (found) return { sol: found, nodes: spent };
    if (spent >= nodeCap) break;
  }
  return { sol: null, nodes: spent };
}

// Node budgets: fixed counts, so the run is deterministic.
const P1_PROBE_CAP = 5000000;    // finding the minimal phase-1 depth
const P1_WANT = 150;             // phase-1 solutions collected per level
const P1_COLLECT_CAP = 5000000;  // per phase-1 level
const P2_ATTEMPT_CAP = 500000;   // per phase-2 attempt
const P2_AXIS_CAP = 5000000;     // phase-2 nodes per axis
const AIM_TOTAL = 21;            // first aim for a solution this short
const STOP_LEN = 18;             // good enough: stop trying further axes

interface Cand { p1: number[]; cp: number; ep: number; sp: number; h2: number }

function solveCube(facelets: string[]): string | null {
  const t = initTables();
  let best: number[] | null = null; // move indices in the ORIGINAL frame
  const bestLen = () => (best ? best.length : Infinity);

  for (let axis = 0; axis < 3; axis++) {
    if (bestLen() <= STOP_LEN) break;
    const ax = AXES[axis];
    const rotated = axis === 0 ? facelets : transformFacelets(facelets, ax);
    const st0 = toCubies(rotated);
    const tw0 = twistCode(st0.co), fl0 = flipCode(st0.eo);
    const sl0 = sliceCode(st0.ep), sb0 = subsetCode(st0.ep);
    const h1 = phase1Heuristic(t, tw0, fl0, sl0, sb0);
    // Minimal phase-1 depth.
    let d1min = -1;
    for (let d = h1; d <= 12; d++) {
      const r = collectPhase1(t, tw0, fl0, sl0, sb0, d, 1, P1_PROBE_CAP);
      if (r.sols.length) { d1min = d; break; }
    }
    if (d1min < 0) continue; // unreachable for a valid cube
    let p2spent = 0;
    // Turn phase-1 sequences into sorted, de-duplicated phase-2
    // candidates: same phase-2 state reached twice is the same search,
    // and the lowest lower bound (d1 + h2) is tried first.
    const buildCandidates = (sols: number[][]): Cand[] => {
      const cands: Cand[] = [];
      const seen = new Set<string>();
      for (const p1 of sols) {
        let st = st0;
        for (const m of p1) st = applyCubie(st, m);
        const cp = cpCode(st.cp), ep = ep8Code(st.ep), sp = spCode(st.ep);
        const key = cp + ':' + ep + ':' + sp;
        if (seen.has(key)) continue;
        seen.add(key);
        cands.push({ p1, cp, ep, sp, h2: Math.max(t.cpSpPrun[cp * 24 + sp], t.epSpPrun[ep * 24 + sp]) });
      }
      cands.sort((a, b) => (a.p1.length + a.h2) - (b.p1.length + b.h2));
      return cands;
    };
    // `target` is the total length this level aims at when no better
    // solution exists yet: 21 at the minimal phase-1 depth, 22 one level
    // deeper. Aiming at 21 on the deeper level too would throw away the
    // 22-move solutions that live there and fall back to a much longer
    // completion instead.
    const tryLevel = (depth: number, target: number) => {
      if (bestLen() <= STOP_LEN) return;
      const r1 = collectPhase1(t, tw0, fl0, sl0, sb0, depth, P1_WANT, P1_COLLECT_CAP);
      const cands = buildCandidates(r1.sols);
      for (const c of cands) {
        if (p2spent >= P2_AXIS_CAP || bestLen() <= STOP_LEN) return;
        if (c.p1.length + c.h2 >= bestLen()) continue;
        const limit = best
          ? bestLen() - c.p1.length - 1
          : target - c.p1.length;
        if (c.h2 > limit) continue;
        const cap = Math.min(P2_ATTEMPT_CAP, P2_AXIS_CAP - p2spent);
        const r2 = searchPhase2(t, c.cp, c.ep, c.sp, limit, cap);
        p2spent += r2.nodes;
        if (r2.sol) {
          const moves = c.p1.concat(r2.sol.map((k) => P2_MOVES[k]));
          if (moves.length < bestLen()) {
            // Map the solution back to the original frame: each move's
            // face goes through the axis's inverse face map.
            best = moves.map((m) => ax.invFace[FACE_OF_MOVE[m]] * 3 + (m % 3));
          }
        }
      }
    };
    tryLevel(d1min, AIM_TOTAL);
    if (bestLen() > AIM_TOTAL) tryLevel(d1min + 1, AIM_TOTAL + 1);
    // Fallback: never leave a cube unanswered; take any completion.
    // Candidates are tried lowest lower bound first, as in tryLevel.
    if (!best) {
      const r1 = collectPhase1(t, tw0, fl0, sl0, sb0, d1min, P1_WANT, P1_COLLECT_CAP);
      for (const c of buildCandidates(r1.sols)) {
        if (p2spent >= P2_AXIS_CAP) break;
        const cap = Math.min(P2_ATTEMPT_CAP, P2_AXIS_CAP - p2spent);
        const r2 = searchPhase2(t, c.cp, c.ep, c.sp, 15, cap);
        p2spent += r2.nodes;
        if (r2.sol) {
          const moves = c.p1.concat(r2.sol.map((k) => P2_MOVES[k]));
          best = moves.map((m) => ax.invFace[FACE_OF_MOVE[m]] * 3 + (m % 3));
          break;
        }
      }
    }
  }
  if (!best) return null;
  return best.map((m) => MOVE_NAME[m]).join(' ');
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim().split('');
  const sol = solveCube(facelets);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), (sol ?? '') + '\n');
}
