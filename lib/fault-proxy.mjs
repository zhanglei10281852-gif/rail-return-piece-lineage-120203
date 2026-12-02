// 演练用故障代理：在工作台与某台模拟台之间转发 HTTP。
// setDown(true) 后新请求直接销毁套接字（模拟断网）；setDown(false) 恢复，
// 代理端口不变，因此工作台配置的设备地址无需改变即可“重连同一个补截”。
import http from 'node:http';

export function createFaultProxy(targetUrl) {
  const target = new URL(targetUrl);
  let down = false;
  const server = http.createServer((req, res) => {
    if (down) {
      req.socket.destroy();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const proxyReq = http.request({
        hostname: target.hostname,
        port: target.port || 80,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      }, (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      });
      proxyReq.on('error', (error) => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'proxy upstream failure: ' + error.message }));
      });
      if (body.length) proxyReq.write(body);
      proxyReq.end();
    });
    req.on('error', () => { try { res.destroy(); } catch {} });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        setDown(value) { down = value; },
        isDown() { return down; },
        async close() { await new Promise((r) => server.close(r)); },
      });
    });
  });
}
