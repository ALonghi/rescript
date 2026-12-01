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

`lib/captionStyle.ts` (`CAPTION_FONTS`) holds each file's family name and the
metrics the preview needs to match libass; update it if a file changes.
Copied to `public/vendor/caption-fonts/` on install (`scripts/copy-assets.mjs`)
and shipped beside the native ffmpeg in the desktop app (`extraResources`).
