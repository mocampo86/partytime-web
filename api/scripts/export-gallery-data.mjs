import { link, open, unlink } from 'node:fs/promises';
import { exportRows } from '../dist/gallery/backup.js';
import { table } from '../dist/gallery/storage.js';

const [output] = process.argv.slice(2);
if (!output || process.argv.length !== 3) {
  console.error('Uso: node api/scripts/export-gallery-data.mjs <archivo-jsonl-de-salida>');
  process.exitCode = 2;
} else {
  const temporary = `${output}.tmp-${process.pid}-${Date.now()}`;
  try {
    const file = await open(temporary, 'wx');
    let count;
    try {
      count = await exportRows(table(), (line) => file.write(`${line}\n`));
    } finally {
      await file.close();
    }
    await link(temporary, output);
    console.log(`Entidades exportadas: ${count}. Proteja el archivo: contiene datos personales.`);
  } catch {
    console.error('No se pudo exportar GalleryData; no se sobrescribió el archivo.');
    process.exitCode = 1;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
