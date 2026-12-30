// Reads .env the way Docker Compose does, for the scripts in this folder.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function readEnv(file = path.join(ROOT, '.env')) {
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (line.startsWith('#') || eq < 0) continue;
    // Drop inline comments, or an unfilled .env.example value counts as filled in.
    env[line.slice(0, eq).trim()] = line.slice(eq + 1).replace(/(^|\s)#.*$/, '').trim().replace(/^["']|["']$/g, '');
  }
  return env;
}

module.exports = { ROOT, readEnv };
