export async function getServerSideProps() {
  const r = await globalThis.__nf.pool.query('SELECT id, name FROM items WHERE id = 21');
  return { props: { pid: process.pid, row: r.rows[0] } };
}

export default function Page({ pid, row }) {
  return <main><span id="pid">{pid}</span><span id="row">{row.name}</span></main>;
}
