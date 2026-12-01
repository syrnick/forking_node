export default function handler(req, res) {
  res.setHeader('content-type', 'text/plain');
  res.end(globalThis.__nf.gens[req.query.kind]());
}
