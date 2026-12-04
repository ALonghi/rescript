"use client";

import { memo } from "react";
import { Merge } from "lucide-react";

/**
 * Descript-style edit boundary: the "|" between two pieces a split made —
 * two clips, or a split pause's or copy's halves. Click it to join them back
 * together (the inverse of Split / S). `title` says what's split, `label`
 * what clicking does.
 */
function TranscriptSplitMarker({ title, label, onJoin }: { title: string; label: string; onJoin: () => void }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={label}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onJoin}
      className="group relative mx-0.5 inline-flex h-4 w-2 cursor-pointer select-none items-center justify-center align-middle"
    >
      <span className="h-4 w-0.5 rounded-full bg-zinc-300 transition-colors group-hover:bg-zinc-600 dark:bg-zinc-600 dark:group-hover:bg-zinc-300" />
      <span className="pointer-events-none absolute -top-5 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-md bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap text-white opacity-0 transition-opacity group-hover:opacity-100 dark:bg-zinc-100 dark:text-zinc-900">
        <Merge size={9} />
        {label}
      </span>
    </button>
  );
}

export default memo(TranscriptSplitMarker);
