const http = require('http');

const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  // Set JSON content type for all responses
  res.setHeader('Content-Type', 'application/json');

  // Health check endpoint
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200);
    res.end(JSON.stringify({
      status: 'ok',
      message: 'Skyline backend is running',
      timestamp: new Date().toISOString()
    }));
    return;
  }

  // All other routes return 404
  res.writeHead(404);
  res.end(JSON.stringify({
    error: 'Not Found',
    message: `Route ${req.method} ${req.url} does not exist`
  }));
});

server.listen(PORT, () => {
  console.log(`Skyline backend server listening on port ${PORT}`);
});
