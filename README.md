[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/zhengxinjia82-dev/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/zhengxinjia82-dev/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze — squeeze screenshots into the smallest PNG

A lossless PNG re-encoder for the [make.fun png-squeeze-01](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty. One program, `main.ts` at the repository root, run as `node /bot/main.ts`
on Node 22: it reads `/input/<id>/image.png` for the set's eight 1280x720 RGBA
screenshots and writes each answer as `/output/<id>/image.png`, losslessly, in
as few bytes as it can. Only Node built-ins are used; nothing is installed.

## How it works

1. **Decode** the stored PNG (any filter, colour types 0/2/3/4/6) to RGBA.
2. **Analyse** the pixels in one pass: distinct colours (up to 257), whether
   the image is grey, whether alpha is used.
3. **Pick the smallest colour type that holds the image exactly:**
   - at most 256 colours → palette (type 3), plus `tRNS` when any alpha < 255
   - grey → type 0, or type 4 when alpha is used
   - opaque → type 2 (RGB), otherwise type 6 (RGBA)
   - Palette entries are ordered by luminance so neighbouring indices filter
     smoothly.
4. **Filter search:** for every image it builds six candidate filtered
   streams — per-row best filter by minimum sum of absolute values, plus each
   of the five filters applied to every row — deflates each once at level 9
   and keeps the smallest. The per-row heuristic alone is not a reliable
   predictor of the deflated size (on the practice set it loses to fixed
   Paeth on some images), so the choice is made by actual size.
5. **Deflate search:** the winning stream is deflated with four zlib
   settings (level 9, default/filtered strategies, memLevel 8/9) and the
   smallest output wins.
6. **Emit** only `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND`, bit depth 8, no
   interlace.

The output is a pure function of the input bytes — no clock, no randomness,
no environment input — so two runs write identical bytes. On this machine
the whole set of eight takes about 15 seconds of CPU, inside the 60-second
wall.

## Practice-set result

Scored with the kit's own scorer on the published practice set:

| | score (of 1,000,000) |
|---|---:|
| house baseline `fixed-paeth 1.0.0` | 420,399 |
| **this entry** | **696,717** |

All eight instances answered and exact; every instance beats the baseline,
and seven of the eight come in below the scale compressor's bytes
(`scale_bytes` in the kit manifest, the 667,000-point mark).

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
