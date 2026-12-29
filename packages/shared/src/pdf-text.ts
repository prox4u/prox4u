/**
 * 60 SIM V2 (plan 60) — writer PDF TEXTE PUR zéro dépendance (export scénario
 * en preuve d'arbitrage, Q1 figée PDF+XLS+CSV). Pas de mise en page graphique :
 * Courier 9 pt, lignes monospace, coupure à 54 lignes/page, translittération
 * ASCII (WinAnsi-safe) + échappement `()\`. Tests structurels (%PDF, pages, EOF).
 */

/** Translittération ASCII des caractères courants FR/EU (WinAnsi-safe). */
const TRANSLIT: Record<string, string> = {
  é: 'e', è: 'e', ê: 'e', ë: 'e', à: 'a', â: 'a', ä: 'a', ù: 'u', û: 'u', ü: 'u',
  ô: 'o', ö: 'o', ò: 'o', î: 'i', ï: 'i', ì: 'i', ç: 'c',
  '€': 'EUR', '·': '-', '—': '-', '–': '-', '…': '...', '«': '"', '»': '"',
  '’': "'", '‘': "'", '“': '"', '”': '"', '°': ' deg', '×': 'x', '≈': '~',
};

export function pdfAscii(s: string): string {
  let out = '';
  for (const ch of s) {
    const m = TRANSLIT[ch];
    if (m !== undefined) out += m;
    else if (ch.charCodeAt(0) < 128) out += ch;
    else out += '?';
  }
  return out;
}

/** Échappement des octets spéciaux PDF dans une chaîne littérale. */
function pdfEsc(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

const LINES_PER_PAGE = 54;

/**
 * Document PDF 1.4 mono-police : titre (ligne 1 des `lines` fourni par
 * l'appelant) — chaque ligne = une ligne Courier ; page saut à 54 lignes.
 */
export function toPdfDocument(title: string, lines: string[]): string {
  const all = [pdfAscii(title), ...lines.map((l) => pdfAscii(l))];
  const pages: string[][] = [];
  for (let i = 0; i < all.length; i += LINES_PER_PAGE) pages.push(all.slice(i, i + LINES_PER_PAGE));
  if (pages.length === 0) pages.push([]);

  const objs: string[] = [];
  const kids: string[] = [];
  // 1 = Catalog, 2 = Pages, 3 = Font ; pages/contents alternent à partir de 4.
  let next = 4;
  for (const page of pages) {
    const text = page.map((l) => `(${pdfEsc(l)}) Tj T*`).join('\n');
    const stream = `BT /F1 9 Tf 14 TL 36 756 Td\n${text}\nET`;
    const contentId = next;
    const pageId = next + 1;
    kids.push(`${pageId} 0 R`);
    objs[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`;
    objs[contentId] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    next += 2;
  }
  objs[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objs[2] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages.length} >>`;
  objs[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>`;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < objs.length; id++) {
    offsets[id] = out.length;
    out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
  }
  const xrefStart = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objs.length; id++) {
    out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return out;
}