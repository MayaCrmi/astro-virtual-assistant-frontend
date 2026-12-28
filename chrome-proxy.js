// Proxies port 9998 → https://console.stage.redhat.com so local chrome assets come from stage.
// This avoids the hash mismatch between fec-chrome-local (latest) and stage's pinned version.
// Stage answers some asset URLs with a redirect onto console.stage.redhat.com. Following that
// redirect here keeps the browser on the dev host; the browser would otherwise drop it as CORS.
const http = require('http');
const https = require('https');
const { URL } = require('url');

const TARGET_HOST = 'console.stage.redhat.com';

function fetchStage(path, headers, redirectsLeft, done) {
  const req = https.request(
    {
      hostname: TARGET_HOST,
      port: 443,
      path,
      method: 'GET',
      headers: { ...headers, host: TARGET_HOST },
      family: 4,
    },
    (upstream) => {
      const location = upstream.headers.location;
      const status = upstream.statusCode || 0;
      if (location && status >= 300 && status < 400 && redirectsLeft > 0) {
        upstream.resume();
        const next = new URL(location, `https://${TARGET_HOST}`);
        if (next.hostname !== TARGET_HOST) {
          done(null, upstream, path);
          return;
        }
        fetchStage(`${next.pathname}${next.search}`, headers, redirectsLeft - 1, done);
        return;
      }
      done(null, upstream, path);
    }
  );
  req.on('error', (error) => done(error));
  req.end();
}

const server = http.createServer((req, res) => {
  const headers = { ...req.headers };
  delete headers.host;
  fetchStage(req.url, headers, 5, (error, upstream) => {
    if (error || !upstream) {
      console.error('Proxy error:', error ? error.message : 'no response');
      res.writeHead(502);
      res.end('Bad Gateway');
      return;
    }
    res.writeHead(upstream.statusCode, upstream.headers);
    upstream.pipe(res, { end: true });
  });
});

server.listen(9998, '127.0.0.1', () => {
  console.log('Chrome proxy listening on http://127.0.0.1:9998 → https://console.stage.redhat.com');
});
