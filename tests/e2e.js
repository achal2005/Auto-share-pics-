#!/usr/bin/env node
// End-to-end check: sample photos -> ingest -> face recognition -> delivery.
// Uses the real workflows and CompreFace, but a throwaway database and a fake
// Google Drive + WhatsApp (tests/mock.js). Nothing is really sent. alice and bob
// are added to CompreFace's Demo service and removed again; your friends aren't touched.
//
//   docker compose up -d compreface-fe
//   python tests/make-samples.py
//   node tests/e2e.js            [--keep to leave the stack running]
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const assert = require('assert');
const fs = require('fs'), path = require('path');

const ROOT = path.resolve(__dirname, '..'), RUN = path.join(__dirname, '.run');
const N8N = 'http://127.0.0.1:15678/webhook/';
const CF = 'http://127.0.0.1:8000/api/v1/recognition/', CF_KEY = '00000000-0000-0000-0000-000000000002'; // same key in every CompreFace
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: __dirname, encoding: 'utf8', env: { ...process.env, CF_RECOGNITION_API_KEY: CF_KEY }, stdio: ['pipe', 'pipe', 'pipe'], ...opts });
const dc = (...args) => sh('docker', ['compose', ...args]);
const sql = q => dc('exec', '-T', 'postgres', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'tester', '-d', 'autoshare_test', '-Atc', q).trim();
const rows = q => JSON.parse(sql(`SELECT coalesce(json_agg(t), '[]') FROM (${q}) t`));
const mock = (p, body) => JSON.parse(dc('exec', '-T', 'mock', 'node', '-e', `fetch('http://localhost:8080${p}',{method:'POST',body:${JSON.stringify(JSON.stringify(body || {}))}}).then(r=>r.text()).then(console.log)`));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, fn, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(700)) { try { const v = await fn(); if (v) return v; } catch {} }
  throw new Error('Timed out waiting for: ' + what);
}
const post = (hook, headers = {}) => fetch(N8N + hook, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
const SECRET = { 'x-webhook-secret': 'test-secret' };
let failures = 0;
const check = (name, fn) => { try { fn(); console.log('  ok    ' + name); } catch (e) { failures++; console.log('  FAIL  ' + name + '\n        ' + e.message.split('\n').slice(0, 12).join('\n        ')); } };
const idle = () => until('n8n to go idle', () => sql(`SELECT count(*) FROM execution_entity WHERE status IN ('running','waiting','new')`) === '0', 90);

// name in Drive -> [sample file, mime type, expected status, expected friends]
const TRICKY = `it's, "bob" $(touch /tmp/pwned) ../x;1.png`;
const CASES = {
  'alice_solo.jpg': ['alice_solo.jpg', 'image/jpeg', 'delivered', ['alice']],
  'bob_sideways.jpg': ['bob_sideways.jpg', 'image/jpeg', 'delivered', ['bob']],
  'IMG_0042.HEIC': ['alice_iphone.heic', 'image/heif', 'delivered', ['alice']],
  'group.jpg': ['group_alice_bob.jpg', 'image/jpeg', 'delivered', ['alice', 'bob']],
  'clip.mp4': ['alice_video.mp4', 'video/mp4', 'delivered', ['alice']],
  [TRICKY]: ['bob_tricky_name.png', 'image/png', 'delivered', ['bob']],
  'landscape.jpg': ['landscape_no_faces.jpg', 'image/jpeg', 'skipped', []],
  'corrupt.jpg': ['corrupt.jpg', 'image/jpeg', 'failed', []],
};

function prepare() {
  fs.rmSync(RUN, { recursive: true, force: true });
  fs.mkdirSync(path.join(RUN, 'certs'), { recursive: true });
  const openssl = ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/ucrt64/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe']
    .find(p => { try { sh(p, ['version']); return true; } catch { return false; } });
  assert(openssl, 'openssl not found');
  sh(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=www.googleapis.com', '-addext', 'subjectAltName=DNS:www.googleapis.com', '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: path.join(RUN, 'certs') });
  fs.writeFileSync(path.join(RUN, 'files.json'), JSON.stringify(Object.entries(CASES).map(([name, [file, mimeType]], i) =>
    ({ id: 'drive-file-' + i, name, mimeType, modifiedTime: '2026-12-29T10:00:00.000Z', path: '/samples/' + file }))));
  fs.writeFileSync(path.join(RUN, 'credentials.json'), JSON.stringify([
    { id: 'YOUR_POSTGRES_CRED_ID', name: 'pg', type: 'postgres', data: { host: 'postgres', port: 5432, database: 'autoshare_test', user: 'tester', password: 'tester', ssl: 'disable' } },
    { id: 'YOUR_GDRIVE_CRED_ID', name: 'gd', type: 'googleDriveOAuth2Api', data: { clientId: 'x', clientSecret: 'x', oauthTokenData: { access_token: 'x', refresh_token: 'x', token_type: 'Bearer', expires_in: 3600 } } },
  ]));
  // Same workflows, plus a webhook that stands in for each schedule, and no 5-minute wait.
  const flows = ['01-ingest', '02-process', '03-deliver', '04-phone-upload'].map(f => JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', f + '.json'), 'utf8')));
  for (const [wf, schedule, hook] of [[flows[0], 'Every 5 Minutes', 'test-ingest'], [flows[1], 'Catch-All Schedule (30 min)', 'test-process'], [flows[2], 'Every 5 Minutes', 'test-autosend']]) {
    const node = wf.nodes.find(n => n.name === schedule);
    Object.assign(node, { type: 'n8n-nodes-base.webhook', typeVersion: 2, webhookId: hook, parameters: { httpMethod: 'POST', path: hook, responseMode: 'onReceived', options: {} } });
  }
  Object.assign(flows[2].nodes.find(n => n.name.startsWith('Wait 5 min')).parameters, { amount: 1, unit: 'seconds' });
  fs.writeFileSync(path.join(RUN, 'workflows.json'), JSON.stringify(flows));
}

const forget = () => Promise.all(['alice', 'bob'].map(s => fetch(CF + 'subjects/' + s, { method: 'DELETE', headers: { 'x-api-key': CF_KEY } })));
async function enroll() {
  await forget();
  for (const name of ['alice', 'bob']) for (const file of fs.readdirSync(path.join(ROOT, 'reference_photos', name))) {
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(path.join(ROOT, 'reference_photos', name, file))]), file);
    // Photos with a second face in them are refused; one good one per person is enough.
    await fetch(`${CF}faces?subject=${name}&det_prob_threshold=0.8`, { method: 'POST', headers: { 'x-api-key': CF_KEY }, body: form });
  }
}

// Scores measured on real photos of two friends who look alike, and of strangers.
function matching() {
  console.log('\nWho counts as a match');
  const { jsCode } = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows/02-process.json'), 'utf8')).nodes.find(n => n.name === 'Parse Recognition Results').parameters;
  const friends = scores => new Function('$env', '$', '$input', jsCode)({}, () => ({ first: () => ({ json: {} }) }),
    { all: () => [{ json: { statusCode: 200, body: { result: [{ box: {}, subjects: Object.entries(scores).map(([subject, similarity]) => ({ subject, similarity })) }] } } }] })[0].json.friends;
  for (const [what, scores, expected] of [
    ['a friend with a lookalike friend', { a: 0.9995, b: 0.9681 }, ['a']],
    ['a friend with a very close lookalike', { a: 0.9985, b: 0.98995 }, ['a']],
    ['too close to call: nobody', { a: 0.991, b: 0.99 }, []],
    ['a stranger who resembles one friend: nobody', { a: 0.8532, b: 0.7817 }, []],
    ['a stranger who resembles both: nobody', { a: 0.8996, b: 0.8929 }, []],
    ['a perfect score', { a: 1 }, ['a']],
  ]) check(what, () => assert.deepStrictEqual(friends(scores), expected));
}

async function main() {
  prepare();
  matching();
  await enroll();
  dc('down', '-v');
  dc('up', '-d');
  await until('database', () => sql(`SELECT count(*) FROM pg_proc WHERE proname = 'sweep_retention'`) === '1');
  await until('n8n', async () => (await fetch('http://127.0.0.1:15678/healthz/readiness')).ok, 90);
  await Promise.all([['credentials', 'credentials'], ['workflow', 'workflows']].map(([what, file]) => promisify(execFile)('docker', ['compose', 'exec', '-T', 'n8n', 'n8n', `import:${what}`, `--input=/tests/run/${file}.json`], { cwd: __dirname, env: { ...process.env, CF_RECOGNITION_API_KEY: CF_KEY } })));
  dc('exec', '-T', 'n8n', 'n8n', 'update:workflow', '--all', '--active=true');
  dc('restart', 'n8n');
  await until('webhooks', async () => (await post('manual-send')).status !== 404, 90);
  sql(`INSERT INTO friends_contacts (subject_name, display_name, phone_number, consent_given) VALUES ('alice','Alice','910000000001',true), ('bob','Bob','910000000002',true)`);
  const media = () => Object.fromEntries(rows(`SELECT * FROM media_files`).map(m => [m.original_filename, m]));
  const calls = () => mock('/calls');
  const sent = () => calls().filter(c => c.type === 'media');

  console.log('\nIngest and recognition');
  await post('test-ingest');
  await until('all files ingested', () => Object.keys(media()).length === Object.keys(CASES).length);
  await until('first pass done', () => Object.values(media()).every(m => !['processing'].includes(m.status) && (m.status !== 'pending' || m.process_attempts > 0)), 90);
  await idle();
  for (let i = 0; i < 2; i++) { await post('test-process'); await sleep(1500); await idle(); }
  const m = media();
  for (const [name, [, , status, friends]] of Object.entries(CASES)) {
    check(`${name}: ${friends.join(' + ') || 'nobody'}`, () => {
      assert.deepStrictEqual(m[name].friends_identified, friends);
      assert.strictEqual(m[name].status, status === 'failed' ? 'failed' : 'processed');
    });
  }
  check('corrupt photo gave up after 3 tries, with a reason', () => { assert.strictEqual(m['corrupt.jpg'].process_attempts, 3); assert(m['corrupt.jpg'].last_error); });
  check('capture time comes from EXIF', () => assert.strictEqual(new Date(m['alice_solo.jpg'].taken_at).toISOString(), '2026-12-28T12:30:00.000Z'));
  check('HEIC capture time comes from EXIF', () => assert.strictEqual(new Date(m['IMG_0042.HEIC'].taken_at).toISOString(), '2026-12-28T13:00:00.000Z'));
  check('photos from one evening share one session', () => assert.strictEqual(new Set(['alice_solo.jpg', 'bob_sideways.jpg', 'group.jpg', 'IMG_0042.HEIC'].map(n => m[n].session_id)).size, 1));
  check('file name could not run a shell command', () => assert.strictEqual(dc('exec', '-T', 'n8n', 'sh', '-c', 'ls /tmp/pwned 2>/dev/null || echo none').trim(), 'none'));
  check('Drive is searched for photos and videos in the inbox only', () => { const q = calls().find(c => c.type === 'list').q; assert(q.includes("'test-folder' in parents") && q.includes("mimeType contains 'image/'") && q.includes('trashed = false'), q); });

  // Rows from before files were named by Drive ID can hold any file name.
  const odd = "/home/node/media_cache/it's $(cd;touch pwned);'$(cd;touch pwned)'.jpg";
  dc('exec', '-T', 'n8n', 'sh', '-c', 'cp "$1" "$2"', '-', m['alice_solo.jpg'].local_path, odd);
  sql(`UPDATE media_files SET status='pending', process_attempts=0, friends_identified='{}', local_path='${odd.replaceAll("'", "''")}' WHERE original_filename='alice_solo.jpg'`);
  await post('test-process'); await sleep(1500); await idle();
  check('quotes in a stored path are harmless', () => {
    assert.deepStrictEqual(media()['alice_solo.jpg'].friends_identified, ['alice']);
    assert.strictEqual(dc('exec', '-T', 'n8n', 'sh', '-c', 'ls /home/node/pwned 2>/dev/null || echo none').trim(), 'none');
  });

  console.log('\nWebhook security');
  for (const hook of ['manual-send', 'geofence-trigger']) {
    const bad = [await post(hook), await post(hook, { 'x-webhook-secret': 'wrong' })];
    check(`${hook} rejects a missing or wrong secret`, () => assert.deepStrictEqual(bad.map(r => r.status), [401, 401]));
  }
  mock('/set', { state: 'connecting' });
  await post('manual-send', SECRET); await sleep(1500); await idle();
  check('nothing is attempted while WhatsApp is disconnected', () => { assert.strictEqual(sent().length, 0); assert.strictEqual(sql('SELECT count(*) FROM delivery_logs'), '0'); });

  console.log('\nDelivery');
  // First send is refused, second drops mid-request, third is sent but Evolution fails to save it; two triggers arrive together.
  mock('/set', { state: 'open', faults: [500, 'drop', 'unsaved'] });
  const started = await Promise.all([post('manual-send', SECRET), post('geofence-trigger', SECRET)]);
  check('both triggers accepted', () => assert.deepStrictEqual(started.map(r => r.status), [202, 202]));
  await sleep(2000); await idle();
  const pending = rows(`SELECT m.original_filename, d.error_message FROM delivery_logs d JOIN media_files m ON m.id = d.media_file_id WHERE d.status = 'pending'`);
  await post('manual-send', SECRET); await sleep(1500); await idle();
  const out = sent(), d = media();
  check('refused send was recorded and retried', () => assert.strictEqual(sql('SELECT count(*) FROM delivery_logs WHERE retry_count = 1'), '1'));
  check('two triggers at once: no photo sent twice', () => assert.strictEqual(new Set(out.map(c => c.fileName + c.number)).size, out.length));
  check('everything else was sent', () => assert.strictEqual(out.length, 4));
  check('sends that may have gone out are held back, not re-sent', () => { assert.strictEqual(pending.length, 2, JSON.stringify(pending)); assert(!out.some(c => pending.some(p => p.original_filename === c.fileName))); });
  for (const c of out) {
    const [, mime, , friends] = CASES[c.fileName] || [];
    check(`${c.fileName} (${friends?.join(' + ')}) -> group as ${c.mediatype}`, () => {
      assert.strictEqual(c.number, '120000000000000000@g.us');
      assert.strictEqual(c.mediatype, mime.startsWith('video/') ? 'video' : 'document');
      assert.strictEqual(c.mimetype, mime);
      assert(c.bytes > 1000);
      assert.strictEqual(d[c.fileName].status, 'delivered');
    });
  }
  check('photo with nobody in it is skipped', () => assert.strictEqual(d['landscape.jpg'].status, 'skipped'));
  check('summary goes to the owner', () => { const t = calls().filter(c => c.type === 'text'); assert(t.length && t.every(c => c.number === '910000000099'), JSON.stringify(t)); });
  check('photo data is not stored in the executions table', () => assert(+sql('SELECT max(length(data)) FROM execution_data') < 500000));
  const before = sent().length;
  await post('test-ingest'); await sleep(2500); await post('manual-send', SECRET); await sleep(1500); await idle();
  check('running everything again sends nothing new', () => { assert.strictEqual(sent().length, before); assert.strictEqual(sql('SELECT count(*) FROM media_files'), String(Object.keys(CASES).length)); });

  // The documented way to resend: cancel the log rows, set the media back to processed.
  sql(`UPDATE delivery_logs SET status='cancelled'; UPDATE media_files SET status='processed' WHERE status='delivered'`);
  mock('/set', { reset: true });
  // Started by the schedule this time, twice: the second must leave the first alone.
  await post('test-autosend'); await sleep(2000); await post('test-autosend'); await sleep(1500); await idle();
  check('automatic sending: every photo once, one run at a time', () => { const names = sent().map(c => c.fileName); assert(names.length >= 5); assert.strictEqual(new Set(names).size, names.length); assert.strictEqual(calls().filter(c => c.type === 'text').length, 1); });
  const times = sent().map(c => c.at), gaps = times.slice(1).map((t, i) => t - times[i]);
  check('sends are spaced out, with a cooldown after each batch of 3', () => assert(gaps.length >= 4 && gaps.every(g => g >= 300) && gaps[2] >= 3000, gaps.join()));

  console.log('\nConsent and database functions');
  sql(`UPDATE media_files SET status='processed' WHERE original_filename='group.jpg'`);
  dc('exec', '-T', 'postgres', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'tester', '-d', 'autoshare_test', '-qf', '/docker-entrypoint-initdb.d/001_schema.sql');
  check('running the schema again changes no data', () => { assert.strictEqual(media()['group.jpg'].status, 'processed'); assert.strictEqual(sql('SELECT count(*) FROM friends_contacts'), '2'); });
  const { nodes } = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows/03-deliver.json'), 'utf8'));
  const [skip, load, ready] = ['Mark Skipped', 'Load Deliveries', 'Ready to Send?'].map(name => nodes.find(n => n.name === name).parameters.query);
  const route = (setup, group = 'G@g.us', faces = 'true') => sql(`BEGIN; UPDATE media_files SET status='processed' WHERE original_filename='group.jpg'; UPDATE media_files SET status='failed' WHERE original_filename<>'group.jpg'; DELETE FROM delivery_logs; ${setup}; ${skip.replaceAll('$1', `'${group}'`).replaceAll('$2', faces)} SELECT string_agg(recipient_type||':'||recipient_name, ',' ORDER BY recipient_name) FROM (${load.replaceAll('$1', `'${group}'`).replaceAll('$2', faces).replace(/;\s*$/, '')}) q; ROLLBACK`).split('\n').filter(l => /:|^$/.test(l) && !/^(BEGIN|UPDATE|DELETE|ROLLBACK)/.test(l)).join('');
  const waits = (setup, on = 'true') => sql(`BEGIN; DELETE FROM phone_uploads; UPDATE media_files SET status='processed' WHERE original_filename='group.jpg'; UPDATE media_files SET updated_at = NOW() - INTERVAL '1 hour'; ${setup}; ${ready.replaceAll('$1', `'${on}'`).replaceAll('$2', "'none'").replaceAll('$3', "'0'").replaceAll('$4', 'true')} ROLLBACK`).split('\n').includes('f');
  check('automatic sending waits for the whole album', () => {
    assert.strictEqual(waits('SELECT 1'), false);
    assert.strictEqual(waits('SELECT 1', 'false'), true, 'switched off');
    assert.strictEqual(waits(`INSERT INTO phone_uploads (key) VALUES ('just now')`), true, 'still uploading');
    assert.strictEqual(waits(`INSERT INTO phone_uploads (key, gdrive_file_id, claimed_at) VALUES ('x', 'not-ingested', NOW() - INTERVAL '5 minutes')`), true, 'not picked up yet');
    assert.strictEqual(waits(`UPDATE media_files SET status='pending', updated_at=NOW() WHERE original_filename='clip.mp4'`), true, 'faces not checked yet');
    assert.strictEqual(waits(`UPDATE media_files SET status='delivered'`), true, 'nothing to send');
  });
  check('no group configured: a DM each', () => assert.strictEqual(route('SELECT', ''), 'dm:Alice,dm:Bob'));
  const only = who => `UPDATE media_files SET friends_identified='{${who}}' WHERE original_filename='group.jpg'`;
  check('one friend or two: the group, once', () => { assert.strictEqual(route('SELECT'), 'group:Squad Group'); assert.strictEqual(route(only('alice')), 'group:Squad Group'); });
  check('a friend set to dm_only gets their own photos privately', () => assert.strictEqual(route(`${only('alice')}; UPDATE friends_contacts SET send_preference='dm_only' WHERE subject_name='alice'`), 'dm:Alice'));
  const groupOnly = `${only('alice')}; UPDATE friends_contacts SET send_preference='group_only' WHERE subject_name='alice'`;
  check('a friend set to group_only: the group, never a DM', () => { assert.strictEqual(route(groupOnly), 'group:Squad Group'); assert.strictEqual(route(groupOnly, ''), ''); });
  check('a photo of only someone without consent goes nowhere', () => assert.strictEqual(route(`${only('bob')}; UPDATE friends_contacts SET consent_given=false WHERE subject_name='bob'`), ''));
  check('friend without consent is left out', () => assert.strictEqual(route(`UPDATE friends_contacts SET consent_given=false WHERE subject_name='bob'`, ''), 'dm:Alice'));
  check("friend set to 'none' is left out", () => assert.strictEqual(route(`UPDATE friends_contacts SET send_preference='none' WHERE subject_name='alice'`, ''), 'dm:Bob'));
  check('erase_friend() removes the friend everywhere', () => {
    sql(`INSERT INTO delivery_logs (media_file_id, recipient_type, recipient_jid, recipient_name, sent_as, idempotency_key) SELECT id, 'dm', '910000000001@s.whatsapp.net', 'Alice', 'document', id || '_910000000001@s.whatsapp.net' FROM media_files LIMIT 1`);
    sql(`SELECT * FROM erase_friend('Alice')`);
    assert.strictEqual(sql(`SELECT (SELECT count(*) FROM media_files WHERE 'alice'=ANY(friends_identified)) + (SELECT count(*) FROM hangout_sessions WHERE 'alice'=ANY(friends_present)) + (SELECT count(*) FROM delivery_logs WHERE recipient_jid LIKE '910000000001%' OR idempotency_key LIKE '%910000000001%') + (SELECT count(*) FROM friends_contacts WHERE phone_number='910000000001' OR whatsapp_jid LIKE '910000000001%')`), '0');
  });
  check('sweep_retention() handles several old files', () => assert.strictEqual(sql(`BEGIN; UPDATE media_files SET ingested_at = NOW() - INTERVAL '400 days'; SELECT media_purged FROM sweep_retention(); ROLLBACK`).split('\n').includes(String(Object.keys(CASES).length)), true));

  console.log('\nPhone upload');
  mock('/set', { reset: true });
  const sample = file => fs.readFileSync(path.join(ROOT, 'test_photos', file));
  const sha = file => require('crypto').createHash('sha256').update(sample(file)).digest('hex');
  const uploads = () => calls().filter(c => c.type === 'upload');
  const phone = async (name, file, { headers = SECRET, type = 'application/octet-stream' } = {}) => {
    const form = new FormData();
    if (name) form.append('photo', new Blob([file ? sample(file) : ''], { type }), name); else form.append('note', 'x');
    return (await fetch(N8N + 'phone-upload', { method: 'POST', headers, body: form })).status;
  };
  const refused = [await phone('a.jpg', 'alice_solo.jpg', { headers: {} }), await phone('a.jpg', 'alice_solo.jpg', { headers: { 'x-webhook-secret': 'wrong' } }), await phone(), await phone('empty.jpg'), await phone('notes.txt', 'corrupt.jpg')];
  check('refuses a missing or wrong secret, no or empty file, and other file types', () => { assert.deepStrictEqual(refused, [401, 401, 400, 400, 415]); assert.strictEqual(uploads().length, 0); });
  // The phone gets its answer before Drive has the photo.
  const inDrive = n => until(n + ' photos in Drive', () => uploads().length >= n, 30);
  const first = await phone('IMG_7001.HEIC', 'alice_iphone.heic'); await inDrive(1);
  check('photo lands in the inbox folder, unchanged and with the right type', () => { assert.strictEqual(first, 201); const [{ type, ...u }] = uploads(); assert.deepStrictEqual(u, { name: 'IMG_7001.HEIC', parents: ['test-folder'], mimeType: 'image/heic', sha: sha('alice_iphone.heic') }); });
  const again = await phone('IMG_7001.HEIC', 'alice_iphone.heic');
  check('sending it again changes nothing', () => { assert.strictEqual(again, 200); assert.strictEqual(uploads().length, 1); });
  const sameName = await phone('IMG_7001.HEIC', 'group_alice_bob.jpg', { type: 'image/jpeg' }); await inDrive(2);
  check('a different photo with the same name is kept (5 MB, sent in pieces)', () => { assert.strictEqual(sameName, 201); assert.strictEqual(uploads()[1].sha, sha('group_alice_bob.jpg')); });
  mock('/set', { driveFaults: [500] });
  const hiccup = await phone('IMG_7002.MP4', 'alice_video.mp4'); await inDrive(3);
  check('if Drive fails once, it is tried again without the phone', () => { assert.strictEqual(hiccup, 201); assert.strictEqual(uploads()[2].mimeType, 'video/mp4'); });
  mock('/set', { driveFaults: [500, 500, 500] });
  const lost = await phone('IMG_7004.JPG', 'alice_solo.jpg');
  await until('failed photo forgotten', () => sql(`SELECT count(*) FROM phone_uploads WHERE key LIKE 'IMG_7004%'`) === '0', 30);
  const resent = await phone('IMG_7004.JPG', 'alice_solo.jpg'); await inDrive(4);
  check('if Drive keeps failing, the next album run sends it again', () => { assert.deepStrictEqual([lost, resent], [201, 201]); assert.strictEqual(uploads()[3].name, 'IMG_7004.JPG'); });
  const race = await Promise.all([phone('IMG_7003.JPG', 'bob_sideways.jpg'), phone('IMG_7003.JPG', 'bob_sideways.jpg')]); await inDrive(5);
  check('the same photo twice at once is saved once', () => { assert.deepStrictEqual(race.sort(), [200, 201]); assert.strictEqual(uploads().length, 5); });
  await sleep(1500);
  check('no copies are left on disk', () => assert.strictEqual(dc('exec', '-T', 'n8n', 'sh', '-c', 'find /home/node/.n8n/binaryData/workflows/4 -type f 2>/dev/null | wc -l').trim(), '0'));
  await post('test-ingest'); await until('phone photos ingested', () => sql(`SELECT count(*) FROM media_files WHERE gdrive_file_id LIKE 'phone-%'`) === '5'); await idle();
  await post('test-process'); await sleep(1500); await idle();
  check('the phone photo is recognised like any other', () => assert.deepStrictEqual(rows(`SELECT friends_identified f, status FROM media_files WHERE gdrive_file_id='phone-file-0'`), [{ f: ['alice'], status: 'processed' }]));

  // A big album while Drive is slow: every photo is answered without waiting for it.
  mock('/set', { reset: true, driveDelay: 3000 });
  const slowest = { ms: 0 }, answers = [];
  for (let i = 0; i < 100; i++) { const t = Date.now(); answers.push(await phone(`IMG_${8000 + i}.JPG`, 'group_alice_bob.jpg', { type: 'image/jpeg' })); slowest.ms = Math.max(slowest.ms, Date.now() - t); }
  await until('album in Drive', () => uploads().length >= 100, 60); await idle();
  check(`100 photos of 5 MB in a row all arrive (slowest answer ${slowest.ms} ms)`, () => { assert(answers.every(a => a === 201), answers.join()); assert.strictEqual(new Set(uploads().map(u => u.name)).size, 100); assert.strictEqual(uploads().length, 100); assert(slowest.ms < 3000); });

  console.log('\nFace recognition switched off');
  process.env.TEST_FACES = 'false';
  dc('up', '-d', 'n8n');
  await until('webhooks', async () => (await post('manual-send')).status === 401, 90);
  sql('TRUNCATE media_files, phone_uploads CASCADE');
  mock('/set', { reset: true, driveDelay: 0 });
  await post('test-ingest'); await until('files ingested', () => Object.keys(media()).length >= Object.keys(CASES).length); await idle();
  check('nothing is checked for faces, everything is ready to send', () => { for (const f of Object.values(media())) assert.deepStrictEqual([f.status, f.process_attempts, f.friends_identified || []], ['processed', 0, []]); });
  // Keep the sample files only; the phone photos above would take minutes to send.
  sql(`DELETE FROM media_files WHERE gdrive_file_id LIKE 'phone-%'`);
  await post('test-autosend'); await sleep(1500); await idle();
  check('every photo goes to the group once, whoever is in it', () => {
    assert.deepStrictEqual(sent().map(c => c.fileName).sort(), Object.keys(CASES).sort());
    assert(sent().every(c => c.number === '120000000000000000@g.us' && !c.caption), JSON.stringify(sent().map(c => [c.number, c.caption])));
  });
  await post('test-autosend'); await sleep(1500); await idle();
  check('and never again', () => assert.strictEqual(sent().length, Object.keys(CASES).length));
}

main().catch(e => { failures++; console.error('\n' + (e.stderr || e.stack)); try { console.error(dc('logs', '--tail', '25', 'n8n')); } catch {} })
  .finally(async () => {
    if (!process.argv.includes('--keep')) { dc('down', '-v'); await forget(); }
    console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
  });
