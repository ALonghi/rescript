"use client";

import { Fragment, memo } from "react";
import { isCopy, type PlacedInsertion } from "@/lib/insertions";
import { joinable } from "@/lib/insertionSplit";
import { useEditorStore } from "@/lib/store";
import { useI18n } from "./I18nProvider";
import TranscriptCopyMark from "./TranscriptCopyMark";
import TranscriptPauseMark from "./TranscriptPauseMark";
import TranscriptSplitMarker from "./TranscriptSplitMarker";

/**
 * The pauses and copies the edit plays at one place in the transcript (in
 * play order: lib/insertions.ts `mapPausesToWords`), each a mark, with the
 * "|" a split leaves between the halves of a split pause or copy
 * (lib/insertionSplit.ts) — which, as between two clips, joins them back.
 */
function TranscriptInsertionMarks({ marks }: { marks: readonly PlacedInsertion[] }) {
  const { t } = useI18n();
  return (
    <>
      {marks.map((p, k) => {
        const prev = k > 0 ? marks[k - 1] : null;
        const copy = isCopy(p);
        return (
          <Fragment key={p.id}>
            {prev && joinable(prev, p) && (
              <TranscriptSplitMarker
                title={t(copy ? "transcript.joinCopySplit" : "transcript.joinPauseSplit")}
                label={t(copy ? "timeline.menu.joinCopies" : "timeline.menu.joinPauses")}
                onJoin={() => useEditorStore.getState().joinInsertions(prev.id, p.id)}
              />
            )}
            {copy ? <TranscriptCopyMark copy={p} /> : <TranscriptPauseMark pause={p} />}
          </Fragment>
        );
      })}
    </>
  );
}

export default memo(TranscriptInsertionMarks);
