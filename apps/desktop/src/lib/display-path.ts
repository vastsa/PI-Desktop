export function joinDisplayPath(root: string, relative: string): string {
  const windowsRoot = /^(?:[a-z]:[\\/]|\\|\/\/)/i.test(root);
  if (!windowsRoot) return `${root.replace(/\/+$/, "")}/${relative}`;

  const separator = root.includes("\\") ? "\\" : "/";
  return `${root.replace(/[\\/]+$/, "")}/${relative}`.replace(/[\\/]/g, separator);
}
