/**
 * Justificatifs joints automatiquement aux écritures synchronisées.
 *
 *  - SumUp : relevé PDF établi à partir de l'API (détail des paiements versés,
 *    commissions retenues, références de versement). L'API ne fournit pas la
 *    facture de frais officielle : SumUp l'envoie chaque mois par email.
 *  - HelloAsso : export officiel du versement (fichier Excel de HelloAsso).
 *
 * Le passage cherche les écritures encore sans justificatif : un échec est donc
 * repris à la synchronisation suivante, et l'historique est rattrapé seul.
 * Un justificatif retiré par le bureau n'est pas remis.
 */
import PDFDocument from 'pdfkit';
import { getPool, withTransaction } from '../../config/database.js';
import { addAttachment, formatEuros } from '../compta.js';

const MAX_PER_RUN = 25;

const frDate = (iso) => iso.split('-').reverse().join('/');

/**
 * @param {{ day: string, number: string, merchantCode?: string, items: {
 *   code: string, reference: string, type: string, amount: number, fee: number }[] }} data montants en centimes
 * @returns {Promise<Buffer>}
 */
export function sumupStatementPdf({ day, number, merchantCode, items, now = new Date() }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 45, info: { Title: `Relevé de versement SumUp du ${frDate(day)}`, Author: 'Club Quisine', CreationDate: now } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const fees = items.reduce((n, i) => n + i.fee, 0);
    const net = items.reduce((n, i) => n + i.amount, 0);

    doc.font('Helvetica-Bold').fontSize(16).text(`Relevé de versement SumUp du ${frDate(day)}`);
    doc.moveDown(0.5).font('Helvetica').fontSize(10)
      .text(`Club Quisine${merchantCode ? `, code marchand SumUp ${merchantCode}` : ''}`)
      .text(`Pièce comptable : ${number}`)
      .text(`Paiements bruts : ${formatEuros(net + fees)}`)
      .text(`Commissions retenues : ${formatEuros(fees)}`)
      .text(`Net : ${formatEuros(net)}`);
    doc.moveDown();

    const cols = [
      { w: 105, align: 'left' }, { w: 150, align: 'left' }, { w: 70, align: 'right' },
      { w: 85, align: 'right' }, { w: 70, align: 'right' },
    ];
    const row = (cells, font = 'Helvetica') => {
      if (doc.y > doc.page.height - 90) doc.addPage();
      const y = doc.y;
      let x = doc.page.margins.left;
      doc.font(font).fontSize(9);
      cells.forEach((c, i) => {
        doc.text(c, x, y, { width: cols[i].w, align: cols[i].align, lineBreak: false });
        x += cols[i].w;
      });
      doc.x = doc.page.margins.left;
      doc.y = y + 15;
    };
    row(['Transaction', 'Référence', 'Brut', 'Commission', 'Net'], 'Helvetica-Bold');
    for (const i of items) {
      row([i.code, i.type === 'PAYOUT' ? i.reference : `Déduction ${i.reference}`,
        formatEuros(i.amount + i.fee), formatEuros(i.fee), formatEuros(i.amount)]);
    }
    row(['Total', '', formatEuros(net + fees), formatEuros(fees), formatEuros(net)], 'Helvetica-Bold');

    doc.moveDown().font('Helvetica').fontSize(8).fillColor('#555555').text(
      `Document établi automatiquement par le Club Quisine le ${now.toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' })} `
      + 'à partir des données de versement de l\'API SumUp. '
      + 'Il ne remplace pas la facture de frais mensuelle émise par SumUp.',
      doc.page.margins.left, doc.y, { width: doc.page.width - 90 });
    doc.end();
  });
}

/** Écritures d'un fournisseur sans aucun justificatif (même retiré). */
async function entriesWithoutProof(provider, kinds) {
  const pool = getPool();
  const [rows] = await pool.query(
    `SELECT e.id, e.number, DATE_FORMAT(e.date, '%Y-%m-%d') AS day, x.external_id, x.amount, x.fee
       FROM external_transaction x JOIN entry e ON e.id = x.origin_id
      WHERE x.provider = ? AND x.kind IN (?)
        AND NOT EXISTS (SELECT 1 FROM attachment a WHERE a.origin_id = e.origin_id)
      ORDER BY e.date, e.number, x.id`, [provider, kinds]
  );
  const entries = new Map();
  for (const r of rows) {
    if (!entries.has(r.id)) entries.set(r.id, { id: r.id, number: r.number, day: r.day, items: [] });
    entries.get(r.id).items.push({ id: r.external_id, amount: Number(r.amount), fee: Number(r.fee) });
  }
  return [...entries.values()];
}

/**
 * Joint les justificatifs manquants. Une erreur sur une écriture n'empêche ni
 * les autres, ni la synchronisation elle-même.
 * @param {(entry: object) => Promise<{ filename: string, buffer: Buffer, declaredMime: string }[]>} build
 * @returns {Promise<{ added: number, missing: number }>}
 */
export async function attachMissingProofs(provider, kinds, build, actor) {
  const entries = await entriesWithoutProof(provider, kinds);
  let added = 0;
  for (const entry of entries.slice(0, MAX_PER_RUN)) {
    try {
      const files = await build(entry);
      if (!files.length) continue;
      await withTransaction(async (conn) => {
        for (const f of files) await addAttachment(conn, entry.id, { ...f, allowXlsx: true }, actor);
      });
      added++;
    } catch (err) {
      console.error(`[justificatif:${provider}] ${entry.number}`, err.message);
    }
  }
  return { added, missing: entries.length - added };
}
