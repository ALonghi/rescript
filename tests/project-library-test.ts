import {
  filterProjects,
  formatBytes,
  isProjectSort,
  isProjectView,
  isStorageNearlyFull,
  placeholderWaveform,
  sortProjects,
  splitExtension,
} from "../lib/projectLibrary";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const day = 86_400_000;
const projects = [
  { id: "a", name: "Take 10.mp4", updatedAt: 5 * day, createdAt: 1 * day },
  { id: "b", name: "Café interview – final.mov", updatedAt: 9 * day, createdAt: 2 * day },
  { id: "c", name: "take 2.wav", updatedAt: 1 * day, createdAt: 8 * day },
  { id: "d", name: "Podcast EP3.m4a", updatedAt: 7 * day, createdAt: 3 * day },
];
const ids = (rows: { id: string }[]) => rows.map((r) => r.id).join(",");

// Sorting
assert(ids(sortProjects(projects, "edited", "en")) === "b,d,a,c", "last edited first");
assert(ids(sortProjects(projects, "created", "en")) === "c,d,b,a", "newest created first");
assert(
  ids(sortProjects(projects, "name", "en")) === "b,d,c,a",
  "name: natural, case-insensitive (take 2 before Take 10)"
);
assert(ids(projects) === "a,b,c,d", "sorting copies instead of mutating");

// Search
assert(ids(filterProjects(projects, "", "en")) === "a,b,c,d", "blank query matches all");
assert(ids(filterProjects(projects, "   ", "en")) === "a,b,c,d", "whitespace query matches all");
assert(ids(filterProjects(projects, "TAKE", "en")) === "a,c", "case-insensitive");
assert(ids(filterProjects(projects, "cafe", "en")) === "b", "accent-insensitive");
assert(ids(filterProjects(projects, "final  interview", "en")) === "b", "every word, any order");
assert(filterProjects(projects, "nope", "en").length === 0, "no match");

// Sizes
assert(formatBytes(0, "en") === "0 byte", `0 bytes → ${formatBytes(0, "en")}`);
assert(formatBytes(1_400_000_000, "en") === "1.4 GB", `1.4 GB → ${formatBytes(1_400_000_000, "en")}`);
assert(formatBytes(56_000_000_000, "en") === "56 GB", `56 GB → ${formatBytes(56_000_000_000, "en")}`);
assert(formatBytes(999_600, "en") === "1 MB", `rounding carries → ${formatBytes(999_600, "en")}`);
assert(formatBytes(512_000, "en") === "512 kB", `512 kB → ${formatBytes(512_000, "en")}`);
assert(formatBytes(1_400_000_000, "de").includes("1,4"), "localized decimals");
assert(formatBytes(Number.NaN, "en") === "0 byte", "NaN is treated as empty");

// Storage warning
const gb = 1_000_000_000;
assert(!isStorageNearlyFull({ usage: 8.9 * gb, quota: 10 * gb }), "89% is fine");
assert(isStorageNearlyFull({ usage: 9 * gb, quota: 10 * gb }), "90% warns");
assert(isStorageNearlyFull({ usage: 12 * gb, quota: 10 * gb }), "over quota warns");
assert(!isStorageNearlyFull({ usage: 5 * gb, quota: 10 * gb }, 0.6), "custom threshold");
assert(!isStorageNearlyFull({ usage: 1, quota: 0 }), "no quota reported: no warning");
assert(!isStorageNearlyFull({ usage: Number.NaN, quota: 10 * gb }), "unknown usage: no warning");

// File names
const split = splitExtension("Interview final.mp4");
assert(split.base === "Interview final" && split.ext === ".mp4", "splits the extension");
assert(splitExtension("archive.tar.gz").ext === ".gz", "last extension only");
assert(splitExtension("README").ext === "" && splitExtension("README").base === "README", "none");
assert(splitExtension(".mp4").ext === "", "a dotfile is all name");

// Placeholder waveform
const wave = placeholderWaveform("project-1", 36);
assert(wave.length === 36, "bar count");
assert(wave.every((h) => h >= 0.12 && h <= 1), "heights in range");
assert(wave.join() === placeholderWaveform("project-1", 36).join(), "stable per seed");
assert(wave.join() !== placeholderWaveform("project-2", 36).join(), "differs per seed");

// Stored preference guards
assert(isProjectSort("name") && !isProjectSort("size"), "sort guard");
assert(isProjectView("list") && !isProjectView("table"), "view guard");

console.log("ALL PROJECT LIBRARY TESTS PASSED");
