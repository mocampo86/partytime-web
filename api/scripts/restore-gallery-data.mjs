import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { restoreRows } from '../dist/gallery/backup.js';
import { namedTable } from '../dist/gallery/storage.js';

const [input, confirmation] = process.argv.slice(2);
if (!input || process.argv.length > 4) {
  console.error(
    'Uso: GALLERY_RESTORE_TABLE_NAME=<tabla> node api/scripts/restore-gallery-data.mjs <archivo-jsonl> --confirm-restore',
  );
  process.exitCode = 2;
} else if (confirmation !== '--confirm-restore' || !process.env.GALLERY_RESTORE_TABLE_NAME) {
  console.error('Restauración no confirmada o tabla de destino ausente; no se modificó Table Storage.');
  process.exitCode = 2;
} else {
  try {
    const lines = createInterface({
      input: createReadStream(input, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    const count = await restoreRows(
      namedTable(process.env.GALLERY_RESTORE_TABLE_NAME),
      lines,
    );
    console.log(`Entidades restauradas/actualizadas: ${count}. Verifique el destino antes de usarlo.`);
  } catch {
    console.error('No se pudo completar la restauración en la tabla indicada.');
    process.exitCode = 1;
  }
}
