import DOMPurify from 'dompurify';
import { marked } from 'marked';

/**
 * Rendu Markdown → HTML (lib `marked`, GFM : tableaux, listes, code), puis
 * **sanitization DOMPurify** (défense en profondeur, audit sécurité 2026-12-05
 * item 5). Les notices sont du Markdown statique bundlé au build (import
 * `?raw`) : le contenu est de confiance (source dans le repo) — la sanitization
 * ne change donc rien au rendu aujourd'hui, mais garantit qu'aucun futur flux
 * moins maîtrisé (import/export, API) ne devienne un XSS stocké.
 */
marked.setOptions({ gfm: true, breaks: false });

export function renderMarkdown(md: string): string {
  const html = marked.parse(md, { async: false }) as string;
  return DOMPurify.sanitize(html);
}