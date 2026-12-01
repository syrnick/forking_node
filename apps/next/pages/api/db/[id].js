export default async function handler(req, res) {
  const r = await globalThis.__nf.pool.query('SELECT id, name FROM items WHERE id = $1', [Number(req.query.id)]);
  res.json(r.rows[0] ?? null);
}
