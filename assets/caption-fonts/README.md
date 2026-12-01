# Caption fonts

Fonts burned into exported video by the caption renderer (libass) and used by
the editor's live caption preview. All are licensed under the SIL Open Font
License 1.1; each family's license is next to it.

| File | Family (as libass / CSS see it) | Source |
| --- | --- | --- |
| `Inter-Bold.ttf` | Inter, weight 700 | [rsms/inter](https://github.com/rsms/inter) v4.1 (`extras/ttf`) |
| `Montserrat-ExtraBold.ttf` | Montserrat ExtraBold, weight 800 | [JulietaUla/Montserrat](https://github.com/JulietaUla/Montserrat) (`fonts/ttf`) |
| `Anton-Regular.ttf` | Anton, weight 400 | [google/fonts](https://github.com/google/fonts/tree/main/ofl/anton) |
| `DMSerifDisplay-Regular.ttf` | DM Serif Display, weight 400 | [google/fonts](https://github.com/google/fonts/tree/main/ofl/dmserifdisplay) |
| `NotoSansCJK-Bold.ttc` *(fetched)* | Noto Sans CJK JP / KR / SC / TC, weight 700 | [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) `Sans/OTC`, pinned commit |

## Fallback

The four styled fonts cover Latin (Inter and Montserrat also Cyrillic and
Greek). Characters a style's font lacks fall back to Inter, then to Noto Sans
CJK — chosen per character from each font's cmap, the way a browser would, so
the preview and the export agree (`lib/captionFonts.ts`). Anything none of
them covers (Arabic, Hebrew, Devanagari, Thai, …) would burn in as boxes; the
caption panel and the Export dialog say so.

## The CJK font isn't in git

At 20 MB it is three times the size of the repository, so
`scripts/fetch-caption-fonts.mjs` downloads it at a pinned commit, checks its
SHA-256, and writes it here (it's gitignored). `make setup`, `bun run dev`,
the builds and `electron:dev` run it; release builds fail without it, dev
builds just warn.

## After changing a font

1. Update `CAPTION_FONTS` in `lib/captionStyle.ts` (family name, weight, and
   the metrics the preview needs to line up with libass), or `CJK_FONT` in
   `lib/captionFonts.ts`.
2. Regenerate the coverage table: `bun scripts/generate-caption-font-coverage.mjs`.
   `tests/caption-fonts-test.ts` fails while it's stale.

Copied to `public/vendor/caption-fonts/` on install (`scripts/copy-assets.mjs`)
and shipped beside the native ffmpeg in the desktop app (`extraResources`).
