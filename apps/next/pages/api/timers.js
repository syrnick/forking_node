export default function handler(req, res) {
  res.setHeader('content-type', 'text/plain');
  res.end(String(globalThis.__nf.timer.count));
}
