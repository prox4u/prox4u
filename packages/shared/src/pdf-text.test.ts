import { describe, expect, it } from 'vitest';
import { pdfAscii, toPdfDocument } from './pdf-text';

describe('pdfAscii / toPdfDocument (60 SIM V2 export PDF)', () => {
  it('translittération ASCII (€ → EUR, accents, tirets)', () => {
    expect(pdfAscii('Fenêtre — 0,5 €/Go · « ok »')).toBe('Fenetre - 0,5 EUR/Go - " ok "');
    expect(pdfAscii('éèêàçôû')).toBe('eeeacou');
  });

  it('structure PDF : header, pages, xref, EOF', () => {
    const pdf = toPdfDocument('Scénario', ['ligne 1', 'ligne (2) \\ parens']);
    expect(pdf.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdf).toContain('/Type /Catalog');
    expect(pdf).toContain('/Type /Page ');
    expect(pdf).toContain('/BaseFont /Courier');
    expect(pdf).toContain('xref');
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdf).toContain('(ligne \\(2\\) \\\\ parens)');
  });

  it('coupure de page à 54 lignes', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `l${i}`);
    const pdf = toPdfDocument('T', lines);
    const pageCount = (pdf.match(/\/Type \/Page /g) ?? []).length;
    expect(pageCount).toBe(2); // 54 + 6
    expect(pdf).toContain('/Count 2');
  });
});