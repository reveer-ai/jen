// The jen command as npm installs it: the package's name, and whether the
// running command is that package installed with npm install -g, which jen
// update and jen uninstall act on through npm.

import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { Runner } from "./docker.ts";

// The package's name on npm.
export const PACKAGE = "jen-ai";

// Whether the running main.ts, or the package's main.js, is inside the
// global npm folder's package.
export async function installedWithNpm(mainPath: string, npm: Runner): Promise<boolean> {
  const output = await npm("npm", ["root", "-g"]);
  if (output.code !== 0) return false;
  try {
    const root = realpathSync(output.stdout.trim());
    return realpathSync(mainPath).startsWith(join(root, PACKAGE) + sep);
  } catch {
    return false;
  }
}
