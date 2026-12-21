import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Expand a leading `~` without touching the rest of the path.
 *
 * The single implementation behind the Vera paths, the Dagu flow paths and the
 * reference tree, which each used to carry their own copy. Callers that accept
 * configured whitespace trim before calling; this function deliberately does
 * not, so a path like `/abs/~/path` or `relative~/path` is returned unchanged.
 */
export function expandHomePath(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}
