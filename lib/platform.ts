export const isElectron =
  typeof navigator !== "undefined" && /electron/i.test(navigator.userAgent);

/**
 * Desktop platforms the app ships builds for. "mobile" never gets a build, but
 * is detected so the in-app banner doesn't pitch a desktop build to a phone.
 */
export type Platform =
  | "mac-arm"
  | "mac-intel"
  | "windows"
  | "linux"
  | "mobile"
  | "unknown";

/** Phones and tablets, including iPadOS, which reports a desktop Mac UA. */
function isMobile(ua: string): boolean {
  if (/android|iphone|ipod|ipad|windows phone|mobile/.test(ua)) return true;
  // iPadOS 13+ masquerades as macOS; a touch-capable "Mac" is really an iPad.
  return (
    ua.includes("mac") &&
    typeof navigator !== "undefined" &&
    navigator.maxTouchPoints > 1
  );
}

export function detectPlatform(): Platform {
  if (typeof navigator === "undefined") return "unknown";
  const ua = navigator.userAgent.toLowerCase();
  const platform = (navigator.platform || "").toLowerCase();

  if (isMobile(ua)) return "mobile";
  if (ua.includes("win") || platform.includes("win")) return "windows";
  if (ua.includes("linux") || platform.includes("linux")) return "linux";
  if (ua.includes("mac") || platform.includes("mac")) {
    // The UA can't tell Apple Silicon from Intel, and only Apple Silicon is
    // supported for now (see INSTALLER below).
    return "mac-arm";
  }
  return "unknown";
}

const RELEASES_URL = "https://github.com/ALonghi/rescript/releases";

export const DOWNLOAD_PAGE_URL = `${RELEASES_URL}/latest`;

/**
 * Installer published for each platform. The names come from the
 * `artifactName` patterns in package.json `build` and stay the same across
 * versions, so `/latest/download/<name>` always serves the newest release.
 */
const INSTALLER: Partial<Record<Platform, string>> = {
  "mac-arm": "Rescript-mac-arm64.dmg",
  linux: "Rescript-linux.AppImage",
  // Not supported for now: these builds are not kept up to date, so the app
  // doesn't offer them. Restore the entries (and remove "windows" from
  // NO_DESKTOP_BUILD) once they are.
  // "mac-intel": "Rescript-mac-x64.dmg",
  // windows: "Rescript-Setup.exe",
};

/** Platforms the in-app banner shouldn't pitch a desktop build to. */
const NO_DESKTOP_BUILD: readonly Platform[] = ["mobile", "windows"];

export function offersDesktopBuild(platform: Platform): boolean {
  return !NO_DESKTOP_BUILD.includes(platform);
}

export function downloadUrlFor(platform: Platform): string {
  const file = INSTALLER[platform];
  return file ? `${RELEASES_URL}/latest/download/${file}` : DOWNLOAD_PAGE_URL;
}

export const PLATFORM_LABEL: Record<Platform, string> = {
  "mac-arm": "Mac",
  "mac-intel": "Mac",
  windows: "Windows",
  linux: "Linux",
  mobile: "",
  unknown: "",
};
