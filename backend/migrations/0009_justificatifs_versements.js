/**
 * 0009 — Justificatifs Excel : l'export officiel d'un versement HelloAsso est
 * un fichier .xlsx. Seule la synchronisation peut en joindre (voir addAttachment).
 */
import { sql } from 'kysely';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export async function up(db) {
  await sql.raw(`
    ALTER TABLE attachment
      DROP CONSTRAINT IF EXISTS attachment_mime,
      ADD CONSTRAINT attachment_mime CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf', '${XLSX}'))
  `).execute(db);
}

// Un justificatif ne se supprime pas : la contrainte élargie reste en place.
export async function down() {}
