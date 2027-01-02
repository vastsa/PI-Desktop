/** File Manager's private view-location contract; other plugins keep opaque locations. */
export const FILE_MANAGER_LOCATION_PREFIX = "pi-file-open:v1:";
export const FILE_MANAGER_POSITION_VERSION = "0.14.0-pi.2";
export const FILE_MANAGER_LOCATION_LIMIT = 8 * 1024;

export type FileManagerOpenOptions = {
  line?: number;
  column?: number;
  mimeType?: string;
};

/** Only documented Desktop release lines are known to implement this protocol. */
const POSITION_CONTRACTS = [
  { core: "0.14.0", revision: 2 },
  { core: "0.16.0", revision: 1 },
  { core: "0.17.0", revision: 1 },
] as const;

export function supportsFileManagerPosition(version: string): boolean {
  const match = /^(\d+\.\d+\.\d+)-pi\.(0|[1-9]\d*)(?:\+[\w.-]+)?$/.exec(version);
  if (!match) return false;
  return POSITION_CONTRACTS.some(({ core, revision }) =>
    match[1] === core && Number.isSafeInteger(Number(match[2])) && Number(match[2]) >= revision);
}

function validPosition(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value > 0);
}

export function fileManagerLocation(
  path: string,
  options: FileManagerOpenOptions = {},
  requestId: string = crypto.randomUUID(),
): string {
  const { line, column, mimeType } = options;
  if (!path.trim() || path.includes("\0") || path.startsWith("pi-file-open:") ||
      !validPosition(line) || !validPosition(column) || (column !== undefined && line === undefined) ||
      !requestId.trim() || requestId.length > 128 ||
      (mimeType !== undefined && (!mimeType.trim() || mimeType.length > 255))) {
    throw new Error("Invalid File Manager open request");
  }
  const positioned = line !== undefined || mimeType !== undefined;
  const location = positioned ? FILE_MANAGER_LOCATION_PREFIX + encodeURIComponent(JSON.stringify({
    version: 1, path, requestId,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
  })) : path;
  if (location.length > FILE_MANAGER_LOCATION_LIMIT) {
    throw new Error("File Manager open request exceeds the view location limit");
  }
  return location;
}
