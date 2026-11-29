# png-squeeze

A lossless PNG re-encoder, written for make.fun's "Squeeze screenshots into
the smallest PNG" bounty (27 November 2026, $100 in USDC).

## What it does

`main.ts` (Node, standard library only) answers a set of eight screenshots in
one run. For every instance directory `<id>` under the input directory it
reads `<input>/<id>/image.png`, decodes it to RGBA pixels, and writes the same
pixels to `<output>/<id>/image.png` as the smallest PNG it can build:

- **Exact colour forms.** One analysis pass over the pixels finds which PNG
  colour types can hold the image with every channel of every pixel intact:
  a palette (colour type 3, at most 256 colours, transparent entries first so
  the `tRNS` chunk stays short), grey (type 0) or grey+alpha (type 4) when
  every pixel is grey, RGB (type 2) or RGBA (type 6) otherwise — and, when
  every non-opaque pixel is one fully transparent value that no opaque pixel
  uses, a `tRNS` key instead of an alpha channel.
- **Per-form filter screening.** Each form's rows are filtered with the
  choices worth trying for it (the None, Up and Paeth fixed filters, and the
  PNG minimum-sum heuristic that picks each row's best filter), and each
  candidate is weighed as a whole file — deflated stream plus its
  `PLTE`/`tRNS` chunks — at zlib level 6.
- **The final squeeze.** The winning candidate's filtered data is deflated
  again at zlib level 9 under the default and filtered strategies; the
  smallest stream wins.

The output holds only the chunks the contest reads (`IHDR`, `PLTE`, `tRNS`,
`IDAT`, `IEND`), at bit depth 8, never interlaced, as one zlib stream.

## How it is scored

The contest's own decoder reads each answer back and compares it pixel by
pixel against the reference screenshot: any differing channel (a fully
transparent pixel's colour included) scores the instance 0. An exact answer
earns points from its byte size between the instance's floor (twice the
reference compressor's size) and its target (half of it), so smaller is
strictly better and every saved byte counts.

## Running it

```sh
MAKEFUN_INPUT_DIR=<set>/input MAKEFUN_OUTPUT_DIR=<out> node main.ts
```

With no environment set it reads `/input` and writes `/output`. The output
directory's contents are cleared first (the directory itself is kept), and
each answer lands at `<output>/<id>/image.png`.

## License

MIT — see `LICENSE`.
