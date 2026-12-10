import { readFile } from 'node:fs/promises';
import { createServer, request as requestLocalApi } from 'node:http';

const snapshot = JSON.parse(await readFile(new URL('./dev-demo-data.json', import.meta.url), 'utf8'));
const boroughs = new Map(snapshot.boroughs.map((borough) => [borough.slug, borough]));
const postcodeReports = new Map(snapshot.reportData.map((report) => [report.postcode.code, report]));
const boroughDetail = /^\/api\/v1\/boroughs\/(?:slug\/)?[^/]+$/;
const postcodeDetail = /^\/api\/v1\/(?:postcodes\/code\/[^/]+\/report-data|data\/postcode\/[^/]+)$/;

const server = createServer((incoming, outgoing) => {
  const { pathname } = new URL(incoming.url, 'http://localhost:5001');
  const isBorough = incoming.method === 'GET' && boroughDetail.test(pathname);
  const isPostcode = incoming.method === 'GET' && postcodeDetail.test(pathname);
  const replaceAnalytics = isBorough || isPostcode;
  const headers = { ...incoming.headers, host: 'localhost:5000' };
  if (replaceAnalytics) headers['accept-encoding'] = 'identity';

  const upstream = requestLocalApi({
    hostname: 'localhost',
    port: 5000,
    method: incoming.method,
    path: incoming.url,
    headers,
  }, async (response) => {
    if (!replaceAnalytics || response.statusCode !== 200) {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
      return;
    }

    try {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const source = isBorough ? boroughs.get(body.data?.slug) : postcodeReports.get(body.data?.postcode?.code);
      if (source) {
        const analytics = Object.fromEntries(Object.entries(source).filter(([key, value]) =>
          isBorough ? Array.isArray(value) || key === 'crimeHighlight'
            : key !== 'postcode' && key !== 'borough'));
        body.data = { ...body.data, ...analytics };
      }
      const output = JSON.stringify(body);
      const responseHeaders = { ...response.headers };
      delete responseHeaders['transfer-encoding'];
      delete responseHeaders.etag;
      responseHeaders['content-length'] = Buffer.byteLength(output);
      outgoing.writeHead(200, responseHeaders);
      outgoing.end(output);
    } catch (error) {
      outgoing.writeHead(502);
      outgoing.end('Could not read the local RoomReview analytics response.');
      process.stderr.write(`${error.message}\n`);
    }
  });

  upstream.on('error', (error) => {
    if (!outgoing.headersSent) outgoing.writeHead(502);
    outgoing.end('Start the local RoomReview backend on port 5000.');
    process.stderr.write(`${error.message}\n`);
  });
  outgoing.on('close', () => upstream.destroy());
  incoming.pipe(upstream);
});

server.listen(5001, 'localhost', () => process.stdout.write('RoomReview demo API ready on http://localhost:5001\n'));
