![make.fun](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)
![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/lluo38403-cyber/rubiks-cube-solver-20261206/rank.svg)
![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/lluo38403-cyber/rubiks-cube-solver-20261206/reward.svg)

# Rubik's Cube Solver

A self-written two-phase (Kociemba-style) Rubik's Cube solver in TypeScript, built for the [make.fun bounty](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206).

## How it works

- Derives all 18 quarter/half-turn permutations from 3D cubie geometry, then converts facelet strings to cubie coordinates (corner permutation/orientation, edge permutation/orientation).
- Phase 1 drives the cube into the G1 subgroup (all corners/edges oriented, E-slice edges in the E slice) using IDA* with pruning tables built at startup: twist×flip (2187×2048), slice (495×24), and two joint subset tables (slice-subset×flip, slice-subset×twist) that tighten the phase-1 heuristic.
- Phase 2 solves within G1 (only U/D quarter turns and half turns of all faces) with a second IDA* search that returns the shortest completion it can find, by iterative deepening.
- The search runs on three axes in turn (U/D, R/L, F/B as the "up" pair), because which axis is up changes the phase-1 landscape; the shortest total across axes wins. Each axis is a whole-cube rotation applied as positions plus colour renaming, so the transformed cube stays a valid cube with standard centres.
- Search budgets are fixed node counts, never wall-clock time, so two runs produce byte-identical output.
- Practice set: 10/10 solved, 20–23 moves each (mean 21.5), ~9.5 s locally. Score 593,618 on the practice set (house baseline two-phase 1.0.0: 585,405). On 20 freshly drawn cubes (10 kit-style 16–18 move scrambles + 10 deep 25-move scrambles): 20/20 solved, mean 21.05 moves.

## Usage

```sh
MAKEFUN_INPUT_DIR=<input dir> MAKEFUN_OUTPUT_DIR=<output dir> node main.ts
```

Reads `<input>/<id>/cube.txt` (54 facelet letters) and writes `<output>/<id>/solution.txt` (space-separated move names) for each cube id.

## Files

- `main.ts` — the whole solver (no dependencies, plain Node 22).
- `LICENSE` — MIT.
