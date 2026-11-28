# PNG Squeeze v1 — Lossless PNG Compressor

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Wahyupurnomoaji21/png-squeeze-01-run-20261127-v1/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Wahyupurnomoaji21/png-squeeze-01-run-20261127-v1/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A submission to the [make.fun bounty "Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127) ($100).

Practice-set score (grade-local, process driver): **708,062 / 1,000,000** —
8/8 instances answered, deterministic byte-for-byte across two runs, vs the
house baseline fixed-paeth 1.0.0 at 420,399.

## What it does

`main.ts` (Node 22, built-in modules only) answers all 8 instances of a set
in one run: it reads each 1280×720 RGBA screenshot from
`/input/<id>/image.png` and writes a lossless PNG to
`/output/<id>/image.png` — every channel of every pixel exact, including the
colour of fully transparent pixels.

## How it squeezes

1. **Decode** — parses the input PNG (all five filters) to RGBA.
2. **Colour-type reduction** — per instance it tries every lossless form the
   image admits: palette (≤256 colours, ordered by count and by luminance,
   transparent entries first so tRNS stays short), grey / grey+alpha,
   RGB / RGBA, and the single-transparent-value tRNS key form. Palette
   images are never also tried as RGB — a palette holds them in a third of
   the bytes or less.
3. **Adaptive filters** — each row gets the filter (None / Sub / Up /
   Average / Paeth) whose bytes have the lowest estimated entropy; the
   winning form is also tried with the minimum-sum heuristic and the smaller
   zlib level 9 stream wins.
4. **Optimal-parsing deflate** — the filtered stream is re-encoded with a
   from-scratch optimal parser (hash chains + dynamic-programming parse over
   LZ77 tokens, costs from a greedy first pass, dynamic Huffman blocks,
   fixed-Huffman and stored fallbacks), in the manner of zopfli. The stream
   is kept only when it beats Node zlib at level 9 on the same bytes.
5. **Verify** — the written PNG is decoded back and compared pixel by pixel
   before the run finishes; only IHDR / PLTE / tRNS / IDAT / IEND chunks,
   bit depth 8, non-interlaced, correct CRCs.

Deterministic: no clock, no randomness, no environment reads — two runs on
the same set write byte-identical outputs.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT
