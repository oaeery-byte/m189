const http = require('http');
const Gun = require('gun');

const port = process.env.PORT || 8765;

const server = http.createServer((req, res) => {
    if (Gun.serve(req, res)) return;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Gun relay is running');
});

Gun({ web: server, file: 'data' });

server.listen(port, '0.0.0.0', () => {
    console.log('Gun relay listening on port ' + port);
});
