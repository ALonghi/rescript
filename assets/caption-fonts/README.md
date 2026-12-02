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
| `NotoSans<Script>-Bold.ttf` *(fetched)* | Noto Sans Arabic, Armenian, Bengali, Devanagari, Ethiopic, Georgian, Gujarati, Gurmukhi, Hebrew, Kannada, Khmer, Lao, Malayalam, Myanmar, Sinhala, Tamil, Telugu, Thai; weight 700 | [notofonts.github.io](https://github.com/notofonts/notofonts.github.io) `fonts/*/hinted/ttf`, pinned commit (license: `NotoSans-OFL.txt`) |

## Fallback

The four styled fonts cover Latin (Inter and Montserrat also Cyrillic and
Greek). Characters a style's font lacks fall back to Inter, then Noto Sans
CJK, then the Noto Sans for their script — chosen per character from each
font's cmap, the way a browser would, so the preview and the export agree
(`lib/captionFonts.ts`). HarfBuzz and FriBidi (in libass and in the browser)
do the shaping and direction: Arabic joining, Indic conjuncts, right-to-left.
Anything no font covers (Tibetan, Mongolian, emoji, …) would burn in as boxes;
the caption panel and the Export dialog say so.

## The Noto fonts aren't in git

Together they're 23 MB — the CJK one alone three times the size of the
repository — so `scripts/fetch-caption-fonts.mjs` downloads each at a pinned
commit, checks its SHA-256, and writes it here (they're gitignored).
`make setup`, `bun run dev`, the builds and `electron:dev` run it; release
builds fail without them, dev builds just warn, and a missing one renders its
script as boxes rather than failing an export. `check-supply-chain` holds the
pins. The browser registers each with a `unicode-range` of only what the styled
fonts lack (`lib/captionFontFaces.ts`), so it downloads a fallback only once a
caption needs it.

## After changing a font

1. Update `CAPTION_FONTS` in `lib/captionStyle.ts` (family name, weight, and
   the metrics the preview needs to line up with libass), or `FALLBACK_FONTS`
   in `lib/captionFonts.ts` and `FONTS` in `scripts/fetch-caption-fonts.mjs`.
2. Regenerate coverage, metrics and unicode-ranges:
   `bun scripts/generate-caption-font-coverage.mjs`.
   `tests/caption-fonts-test.ts` fails while they're stale.

Copied to `public/vendor/caption-fonts/` on install (`scripts/copy-assets.mjs`)
and shipped beside the native ffmpeg in the desktop app (`extraResources`).
