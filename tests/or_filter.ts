/* eslint-disable @typescript-eslint/no-explicit-any */
// For the fake databases in the tests: what Supabase does with .or('a.is.true,b.not.is.null,c.not.in.(x,y)').
// Anything it does not know is an error, so a typing mistake in a filter never passes a test.
const COLUMNS = ['doc_key', 'received', 'file_name', 'storage_path', 'mime_type', 'size_bytes', 'extracted'];   // of the documents table
export function orFilter(filter: string): (row: Record<string, any>) => boolean {
  const any = filter.split(/,(?![^(]*\))/).map((part) => {
    const m = part.match(/^(\w+)\.(not\.)?(?:is\.(true|false|null)|in\.\(([\w,]+)\))$/);
    if (!m) throw new Error(`failed to parse logic tree (${part})`);
    const [, col, not, is, list] = m, values = list?.split(',');
    if (!COLUMNS.includes(col)) throw new Error(`column documents.${col} does not exist`);
    return (row: Record<string, any>) => {
      const value = row[col] ?? null;   // a column nobody filled in is null
      if (values && value === null) return false;
      return !not === (values ? values.includes(value) : value === JSON.parse(is));
    };
  });
  return (row) => any.some((f) => f(row));
}
