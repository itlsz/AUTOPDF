/**
 * Lectura de facturas: funciones puras (sin DOM) para poder probarlas con PDFs reales.
 *
 * Modelos soportados:
 *  1. Factura con "Observaciones": el COD va en ese bloque ("COD 123" o una línea solo con el número)
 *     y la factura termina en la página con "Total a pagar".
 *  2. World Office (p. ej. "LC 8018"): el COD va en "Por Concepto de: … PLACA MOVIL WMT384 CODIGO 2654",
 *     la factura termina en la página con "TOTAL DOCUMENTO" o "Pág N de N".
 */

export type TextItemLike = { str?: string; transform?: number[] };

export interface InvoiceFields {
  codigo: number | null;
  factura: string;
  placa: string;
}

/** Reconstruye el texto de una página en orden de lectura: de arriba abajo y de izquierda a derecha. */
export function pageTextInReadingOrder(items: TextItemLike[]): string {
  const clean = items.filter((item) => item.str?.trim()).slice().sort((a, b) => {
    const ay = a.transform?.[5] ?? 0; const by = b.transform?.[5] ?? 0;
    const ax = a.transform?.[4] ?? 0; const bx = b.transform?.[4] ?? 0;
    return (by - ay) || (ax - bx);
  });
  const lines: string[][] = [];
  let currentY: number | null = null;
  for (const item of clean) {
    const y = item.transform?.[5] ?? 0;
    if (currentY === null || Math.abs(y - currentY) > 2) { lines.push([]); currentY = y; }
    lines[lines.length - 1].push(item.str!);
  }
  return lines.map((line) => line.join(' ')).join('\n');
}

/** ¿Esta página es la última de una factura? */
export function isInvoiceEnd(pageText: string): boolean {
  if (/total\s+a\s+pagar|total\s+documento/i.test(pageText)) return true;
  const page = pageText.match(/p[áa]g(?:ina)?\.?\s*(\d+)\s*de\s*(\d+)/i);
  return page !== null && page[1] === page[2];
}

// Número de factura, del más fiable al menos fiable. "\b" evita falsos positivos como "Teléfono PBX 601…".
const INVOICE_PATTERNS = [
  /factura[^\n]{0,80}?\bn(?:o\.?|[°º])\s*[:.]?\s*([A-Z]{2,8})\s*[-.]?\s*(\d{1,12})/i,
  /\bn(?:o\s*[.:]|[°º])\s*([A-Z]{2,8})\s*[-.]?\s*(\d{1,12})/i,
  /\bno\s+([A-Z]{2,8})\s*[-.]?\s*(\d{2,12})/i
];

export function extractFields(text: string): InvoiceFields {
  const observations = sliceBlock(text, /observaciones\s*[:;]?/i, /total\s+bruto|a\s+esta\s+factura|cufe|total\s+a\s+pagar/i);
  const concept = sliceBlock(text, /por\s+concepto\s+de\s*[:;]?/i, /\bitem\b|c[óo]digo\s+descripci[óo]n|valor\s+en\s+letras|subtotal|total\s+documento/i);
  return {
    codigo: findCode(observations, concept),
    factura: findInvoiceNumber(text),
    placa: findPlate(observations) || findBarePlate(observations) || findPlate(concept) || findPlate(text)
  };
}

/** Texto entre el encabezado `start` y el primer `stop` (vacío si no está el encabezado). */
function sliceBlock(text: string, start: RegExp, stop: RegExp): string {
  const head = text.match(start);
  if (head?.index === undefined) return '';
  const block = text.slice(head.index + head[0].length);
  const end = block.search(stop);
  return end >= 0 ? block.slice(0, end) : block;
}

function findCode(observations: string, concept: string): number | null {
  // Modelo 1: "COD 123", "Código: 123" o una línea que sea solo el número, dentro de Observaciones.
  const inObservations = observations.match(/\bc[óo]d(?:igo)?\s*[*:;.,=\-]?\s*(\d{2,7})/i);
  if (inObservations) return Number(inObservations[1]);
  const alone = observations.split(/\n/).map((line) => line.trim()).find((line) => /^\d{2,7}$/.test(line));
  if (alone) return Number(alone);
  // Modelo 2 (World Office): "… CODIGO 2654" en la misma línea, dentro de "Por Concepto de".
  const inConcept = concept.match(/\bc[óo]d(?:igo)?\.?[ \t]*[*:;.,=#\-]?[ \t]*(\d{2,7})\b/i);
  return inConcept ? Number(inConcept[1]) : null;
}

function findInvoiceNumber(text: string): string {
  const first = text.match(INVOICE_PATTERNS[0]);
  if (first) return `${first[1].toUpperCase()} ${first[2]}`;

  // Prefijo de la resolución DIAN: "habilita desde LC 4001 hasta LC 10000" (World Office) o "prefijo MDL desde…" (Siigo).
  // Se busca "LC 8018" / "MDL 266" fuera de esa frase. Solo si el prefijo va en mayúsculas.
  const resolution = text.match(/desde\s+([A-Z]{1,6})[\s-]*\d+\s+hasta\s+(?:[A-Z]{1,6})?[\s-]*\d+/i) ?? text.match(/prefijo\s+([A-Z]{1,6})\b/i);
  if (resolution && resolution[1] === resolution[1].toUpperCase()) {
    const prefix = resolution[1];
    const rest = text.replace(resolution[0], ' ');
    const match = rest.match(new RegExp(`\\b${prefix}[ \\t]*-?[ \\t]*(\\d{1,12})\\b`));
    if (match) return `${prefix} ${match[1]}`;
  }

  for (const pattern of INVOICE_PATTERNS.slice(1)) {
    const match = text.match(pattern);
    if (match) return `${match[1].toUpperCase()} ${match[2]}`;
  }
  // Factura sin prefijo: una línea que sea solo "No. 1", o "Factura … No. 1" en la misma línea o la siguiente.
  const plain = text.match(/^\s*n(?:o\.?|[°º])\s*[:.]?\s*(\d{1,12})\s*$/im)
    ?? text.match(/\bfactura\b[^\n]*\n?[^\n]*?\bn(?:o\.?|[°º])\s*[:.]?\s*(\d{1,12})\b/i);
  return plain ? plain[1] : '';
}

const PLATE = String.raw`([A-Z]{3}[ \t]*-?[ \t]*\d{2}[A-Z\d])\b`;

/** Placa de carro (ABC123) o moto (ABC12D): "PLACA:WPQ289", "PLACAWMT352", "PLACA;WMT410" o "PLACA MOVIL WMT384". */
function findPlate(text: string): string {
  const match = text.match(new RegExp(String.raw`placa[ \t]*[:;.\-]?[ \t]*` + PLATE, 'i'))
    ?? text.match(new RegExp(String.raw`placa\b[^\n]{0,25}?\b` + PLATE, 'i'));
  return match ? normalizePlate(match[1]) : '';
}

/** Placa escrita sola en su línea, sin la palabra "PLACA" (solo dentro de Observaciones). */
function findBarePlate(block: string): string {
  const line = block.split(/\n/).map((item) => item.trim()).find((item) => /^[A-Z]{3}\s*-?\s*\d{2}[A-Z\d]$/i.test(item));
  return line ? normalizePlate(line) : '';
}

function normalizePlate(value: string): string { return value.replace(/[\s-]+/g, '').toUpperCase(); }
