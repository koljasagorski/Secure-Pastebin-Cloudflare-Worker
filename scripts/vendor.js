// Creates the files in web/ that are not in the repository. Runs on install and before every build.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { buildSync } from 'esbuild';

const bundle = { bundle: true, format: 'esm', logLevel: 'warning' };
buildSync({ ...bundle, entryPoints: ['scripts/argon2.entry.js'], outfile: 'web/argon2.browser.js' });
// The command line tool as a single file, so that it can be downloaded from the website.
buildSync({ ...bundle, entryPoints: ['cli/spaste.js'], outfile: 'web/spaste.browser.js', platform: 'node', target: 'node22' });

// The commit this build comes from, or nothing if there are changes that no commit contains.
function commit() {
  if (process.env.WORKERS_CI_COMMIT_SHA) return process.env.WORKERS_CI_COMMIT_SHA;
  try {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return git('status', '--porcelain') ? '' : git('rev-parse', 'HEAD');
  } catch { return ''; }
}
const current = `${commit()}\n`;
let previous;
try { previous = readFileSync('web/commit.txt', 'utf8'); } catch { /* This is the first build. */ }
if (current !== previous) writeFileSync('web/commit.txt', current);
