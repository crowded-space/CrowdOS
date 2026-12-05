// Shared display-only listing rule for LocalFilesystem.list and channel-mount-service.browseFs (not a security boundary).

/** Repo markers that stay visible despite the leading dot. */
export const REPO_MARKER_NAMES: readonly string[] = [".ThisCrowd", ".crowdos", ".crowdosrc"];

/** True when a directory entry should be listed. Hidden = display only. */
export function isVisibleEntryName(name: string): boolean {
  if (REPO_MARKER_NAMES.includes(name)) return true;
  return !name.startsWith(".");
}
