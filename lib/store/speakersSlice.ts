/**
 * The speakers slice of the editor store: naming speakers and deciding who
 * says what. The `speakers` list itself stays with the transcript it labels
 * (loading, importing and resetting replace both); these are the edits to it,
 * each one undo step, with the bookkeeping in lib/speakers.ts.
 */
import type { StateCreator } from "zustand";
import type { EditorState } from "@/lib/store";
import {
  addSpeaker as addSpeakerEntry,
  findSpeakerByName,
  moveSpeakerBoundary,
  reassignWords,
  removeSpeaker as removeSpeakerEntry,
  renameSpeaker as renameSpeakerEntry,
  replaceSpeaker as replaceSpeakerEntry,
  speakersFromWords,
} from "../speakers";
import { commitEdit, type EditLabel } from "./history";

export interface SpeakersSlice {
  /** Rename a speaker everywhere it appears. */
  renameSpeaker: (id: number, name: string) => void;
  /** Create a new speaker; returns its id (or -1 if unchanged). */
  addSpeaker: (name?: string) => number;
  /** Reassign selected / listed words to a speaker (creating the speaker if needed). */
  reassignWordsToSpeaker: (ids: number[], toSpeaker: number) => void;
  /**
   * Change who speaks a turn. Pass `toSpeaker: "new"` to create a speaker.
   * Optional `name` renames/creates with that label.
   */
  changeTurnSpeaker: (wordIds: number[], toSpeaker: number | "new", name?: string) => void;
  /** Move a turn's start to `targetWordId` (boundary with the previous turn). */
  moveSpeakerLabel: (turnStartWordId: number, targetWordId: number) => void;
  /** Merge all of `fromId` into `toId` across the project. */
  replaceSpeakerInProject: (fromId: number, toId: number) => void;
  /** Remove a speaker; their turns join the speaker above in the script. */
  removeSpeakerFromProject: (id: number) => void;
}

/** `onChange` runs after every edit (the store passes its autosave scheduler). */
export function createSpeakersSlice(onChange: () => void): StateCreator<EditorState, [], [], SpeakersSlice> {
  return (set, get) => {
    const edit = (next: Partial<EditorState>, label: EditLabel) => {
      set(commitEdit(get(), next, label));
      onChange();
    };
    return {
      renameSpeaker: (id, name) => {
        const { speakers, words } = get();
        const next = renameSpeakerEntry(speakers, id, name);
        if (next === speakers) return;
        edit({ speakers: speakersFromWords(words, next) }, "history.renameSpeaker");
      },
      addSpeaker: (name) => {
        const { speakers } = get();
        const trimmed = name?.trim();
        if (trimmed) {
          const existing = findSpeakerByName(speakers, trimmed);
          if (existing) return existing.id;
        }
        const { speakers: next, id } = addSpeakerEntry(speakers, name);
        edit({ speakers: next }, "history.addSpeaker");
        return id;
      },
      reassignWordsToSpeaker: (ids, toSpeaker) => {
        if (ids.length === 0) return;
        const s = get();
        const words = reassignWords(s.words, ids, toSpeaker);
        if (words === s.words) return;
        edit({ words, speakers: speakersFromWords(words, s.speakers) }, "history.changeSpeaker");
      },
      changeTurnSpeaker: (wordIds, toSpeaker, name) => {
        if (wordIds.length === 0) return;
        const s = get();
        let speakers = s.speakers;
        let targetId: number;
        if (toSpeaker === "new") {
          const added = addSpeakerEntry(speakers, name);
          speakers = added.speakers;
          targetId = added.id;
        } else {
          targetId = toSpeaker;
          if (name && name.trim()) {
            speakers = renameSpeakerEntry(speakers, targetId, name);
          } else if (!speakers.some((sp) => sp.id === targetId)) {
            speakers = speakersFromWords(s.words, [...speakers, { id: targetId, name: `Speaker ${targetId + 1}` }]);
          }
        }
        const words = reassignWords(s.words, wordIds, targetId);
        if (words === s.words && speakers === s.speakers) return;
        edit({ words, speakers: speakersFromWords(words, speakers) }, "history.changeSpeaker");
      },
      moveSpeakerLabel: (turnStartWordId, targetWordId) => {
        const next = moveSpeakerBoundary(get().words, turnStartWordId, targetWordId);
        if (!next) return;
        edit({ words: next }, "history.moveSpeakerLabel");
      },
      replaceSpeakerInProject: (fromId, toId) => {
        const s = get();
        const result = replaceSpeakerEntry(s.words, s.speakers, fromId, toId);
        if (!result) return;
        edit(
          { words: result.words, speakers: speakersFromWords(result.words, result.speakers) },
          "history.replaceSpeaker"
        );
      },
      removeSpeakerFromProject: (id) => {
        const s = get();
        const result = removeSpeakerEntry(s.words, s.speakers, id);
        if (!result) return;
        edit(
          { words: result.words, speakers: speakersFromWords(result.words, result.speakers) },
          "history.removeSpeaker"
        );
      },
    };
  };
}
