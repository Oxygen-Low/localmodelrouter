'use strict';

// Minimal fake Ollama server for integration testing.
//   GET  /api/tags    -> { models: [{ name }] }
//   POST /api/chat    -> streaming NDJSON, echoes content
const express = require('express');
const app = express();
app.use(express.json());

app.get('/api/tags', (req, res) => {
  res.json({ models: [{ name: 'fake-ollama:latest', size: 123 }] });
});

app.post('/api/chat', (req, res) => {
  const { messages } = req.body;
  const last = messages[messages.length - 1];
  const text = typeof last.content === 'string' ? last.content : 'hi';
  res.setHeader('Content-Type', 'application/x-ndjson');
  const chunks = text.split(' ');
  // Reasoning arrives before the answer, like a real thinking model.
  const thinking = ['Let me ', 'think about that. '];
  // Chunk delay is fixed at 10 ms by default; tests override it via
  // FAKE_OLLAMA_CHUNK_MS to widen the in-flight window they assert on.
  const CHUNK_MS = parseInt(process.env.FAKE_OLLAMA_CHUNK_MS || '10', 10);
  let t = 0;
  let i = 0;
  const tick = () => {
    if (t < thinking.length) {
      res.write(JSON.stringify({ message: { role: 'assistant', thinking: thinking[t] }, done: false }) + '\n');
      t++;
      setTimeout(tick, CHUNK_MS);
    } else if (i < chunks.length) {
      res.write(JSON.stringify({ message: { role: 'assistant', content: chunks[i] + ' ' }, done: false }) + '\n');
      i++;
      setTimeout(tick, CHUNK_MS);
    } else {
      res.write(JSON.stringify({ done: true, usage: { prompt_tokens: 5, completion_tokens: chunks.length } }) + '\n');
      res.end();
    }
  };
  tick();
});

const port = parseInt(process.argv[2] || '11434', 10);
app.listen(port, () => console.log(`[fake-ollama] on :${port}`));
