// Probe: how does node:http server treat requests WITHOUT a Host header?
import http from 'node:http';
import net from 'node:net';

const server = http.createServer((req, res) => {
  res.end(JSON.stringify({ seenHost: req.headers.host ?? null }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

function raw(payload) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => sock.write(payload));
    let data = '';
    sock.on('data', (d) => { data += d; });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
    setTimeout(() => sock.end(), 300);
  });
}

console.log('HTTP/1.1 no Host  =>', JSON.stringify(await raw('GET /x HTTP/1.1\r\n\r\n')).slice(0, 200));
console.log('HTTP/1.0 no Host  =>', JSON.stringify(await raw('GET /x HTTP/1.0\r\n\r\n')).slice(0, 200));
console.log('HTTP/1.1 w/ Host  =>', JSON.stringify(await raw('GET /x HTTP/1.1\r\nHost: probe.test\r\n\r\n')).slice(0, 200));
server.close();
