// Stands in for Google Drive (https, as www.googleapis.com) and Evolution API
// (http :8080, as autoshare-evolution). Records every "sent" WhatsApp message.
const fs = require('fs'), http = require('http'), https = require('https');
const FILES = JSON.parse(fs.readFileSync('/tests/files.json'));
let calls = [], state = 'open', faults = [], driveFaults = [], driveDelay = 0, uploads = {};

https.createServer({ key: fs.readFileSync('/certs/key.pem'), cert: fs.readFileSync('/certs/cert.pem') }, (req, res) => {
  const url = new URL(req.url, 'https://x');
  const id = url.pathname.split('/drive/v3/files/')[1];
  const json = (code, o, headers) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(o)); };
  // Resumable upload: POST the metadata, PUT the bytes in chunks, then PATCH.
  if (url.pathname.startsWith('/upload/') || req.method === 'PATCH') {
    const chunks = [];
    return req.on('data', c => chunks.push(c)).on('end', async () => {
      const body = Buffer.concat(chunks);
      if (req.method === 'POST') {
        await new Promise(r => setTimeout(r, driveDelay));
        if (driveFaults.length) return json(driveFaults.shift(), { error: { message: 'mock fault' } });
        const id = 'phone-file-' + Object.keys(uploads).length;
        uploads[id] = { ...JSON.parse(body), mimeType: req.headers['x-upload-content-type'], path: '/tmp/' + id };
        fs.writeFileSync('/tmp/' + id, '');
        return json(200, {}, { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=' + id });
      }
      if (req.method === 'PUT') {
        const id = url.searchParams.get('upload_id'), [, end, total] = /-(\d+)\/(\d+)/.exec(req.headers['content-range']);
        fs.appendFileSync('/tmp/' + id, body);
        return +end + 1 < +total ? json(308, {}) : json(200, { id });
      }
      const { name, parents, mimeType, path } = uploads[id];
      FILES.push({ id, name, mimeType, path, modifiedTime: new Date().toISOString() });
      calls.push({ type: 'upload', name, parents, mimeType, sha: require('crypto').createHash('sha256').update(fs.readFileSync(path)).digest('hex') });
      json(200, { id, name });
    });
  }
  if (!id) {
    calls.push({ type: 'list', q: url.searchParams.get('q'), fields: url.searchParams.get('fields') });
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ files: FILES.map(({ path, ...f }) => ({ ...f, size: String(fs.statSync(path).size) })) }));
  }
  const file = FILES.find(f => f.id === id);
  if (url.searchParams.get('alt') === 'media') {
    calls.push({ type: 'download', name: file.name });
    res.setHeader('content-type', file.mimeType);
    return fs.createReadStream(file.path).pipe(res);
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ name: file.name, mimeType: file.mimeType }));
}).listen(443);

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c)).on('end', () => {
    const body = Buffer.concat(chunks);
    const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/calls') return json(200, calls);
    if (req.url === '/set') { const o = JSON.parse(body); state = o.state ?? state; faults = o.faults ?? faults; driveFaults = o.driveFaults ?? driveFaults; driveDelay = o.driveDelay ?? driveDelay; if (o.reset) calls = []; return json(200, {}); }
    if (req.url.startsWith('/instance/connectionState/')) return json(200, { instance: { state } });
    if (req.url.startsWith('/message/sendText/')) { calls.push({ type: 'text', ...JSON.parse(body) }); return json(201, { key: { id: 'T' + calls.length } }); }
    if (req.url.startsWith('/message/sendMedia/')) {
      const fault = faults.shift();
      if (fault === 'drop') return req.socket.destroy();
      if (fault === 'unsaved') return json(400, { status: 400, error: 'Bad Request', response: { message: ['PrismaClientKnownRequestError: \nInvalid `prisma.message.create()` invocation'] } });
      if (fault) return json(fault, { error: 'mock fault' });
      const text = body.toString('latin1'), call = { type: 'media', at: Date.now(), bytes: body.length };
      for (const m of text.matchAll(/name="(number|mediatype|mimetype|fileName|caption)"\r\n\r\n([^]*?)\r\n--/g)) call[m[1]] = Buffer.from(m[2], 'latin1').toString();
      calls.push(call);
      return json(201, { key: { id: 'M' + calls.length } });
    }
    json(404, {});
  });
}).listen(8080);
