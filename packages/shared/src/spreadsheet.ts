/**
 * 60 SIM V2 (plan 60) — SpreadsheetML 2003 XML GÉNÉRIQUE (export XLS zéro
 * dépendance). Extrait de `proxmox-inventory.ts` (58b) : `invToSpreadsheetML`
 * délègue désormais ici (sortie identique — ses tests restent le filet).
 * Cellules `ss:Type="String"` : formules neutralisées structurellement.
 */
export function xmlEsc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Classeur SpreadsheetML 2003 : une feuille, lignes de cellules texte. */
export function toSpreadsheetML(header: string[], rows: string[][], sheetName = 'Sheet1'): string {
  const row = (cells: string[]) => `<Row>${cells.map((s) => `<Cell ss:Type="String">${xmlEsc(s)}</Cell>`).join('')}</Row>`;
  const body = [row(header), ...rows.map(row)].join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<?mso-application progid="Excel.Sheet"?>\n' +
    '<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" ' +
    'xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">' +
    `<Worksheet ss:Name="${xmlEsc(sheetName)}"><Table>${body}</Table></Worksheet>` +
    '</Workbook>'
  );
}