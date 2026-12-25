// Runs the built Worker from dist/ in Cloudflare's local runtime, with an empty database and bucket.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Miniflare } from 'miniflare';

export async function startWorker({ vars = {}, ...options } = {}) {
  const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
  const binary = name => /\.woff2$/.test(name);
  const mf = new Miniflare({ ...options, workers: [{
    config: {
      name: 'paste',
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      manifest: {
        mainModule: 'worker.js',
        modulesRoot: resolve('dist'),
        modules: Object.fromEntries(readdirSync('dist')
          .filter(name => name === 'worker.js' || /^[a-f0-9]{40}-/.test(name))
          .map(name => [name, { type: name === 'worker.js' ? 'esm' : binary(name) ? 'data' : 'text', contents: readFileSync(resolve('dist', name), binary(name) ? undefined : 'utf8') }])),
      },
      env: {
        DB: { type: 'd1', id: 'local-test' },
        FILES: { type: 'r2', name: 'files' },
        ...Object.fromEntries(config.ratelimits.map(({ name, namespace_id, simple }) => [name, { type: 'rate-limit', namespace: namespace_id, simple }])),
        ...Object.fromEntries(Object.entries({ ...config.vars, ...vars }).map(([name, value]) => [name, { type: 'json', value }])),
      },
    },
    dev: { stripCfConnectingIp: false },
  }] });
  const db = await mf.getD1Database('DB');
  for (const file of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) {
    for (const sql of readFileSync(`migrations/${file}`, 'utf8').split(';').filter(sql => sql.trim())) await db.prepare(sql).run();
  }
  return { mf, db };
}
