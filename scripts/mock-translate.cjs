// 翻译管线 E2E 用本地 mock:OpenAI 兼容 chat/completions,回显逐行"译文"
// 用法:node scripts/mock-translate.cjs  (后台常驻,127.0.0.1:9464)
const http = require('http');

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    try {
      const data = JSON.parse(body);
      const userMsg = data.messages.find((m) => m.role === 'user');
      const texts = JSON.parse(userMsg.content);
      const translated = texts.map((t) => '【译】' + t);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: JSON.stringify(translated) } }],
      }));
      console.log('[mock-translate] served', texts.length, 'lines');
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock parse failure: ' + e.message } }));
    }
  });
});

server.listen(9464, '127.0.0.1', () => console.log('[mock-translate] listening on 127.0.0.1:9464'));
