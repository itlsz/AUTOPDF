import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { EncryptedPDFError, PDFDocument, PDFHexString, PDFName, PDFRef } from 'pdf-lib';
import './style.css';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

type Order = 'orig' | 'asc' | 'desc';
type TextItemLike = { str?: string; transform?: number[] };

interface SourceFile {
  id: string;
  file: File;
  /** Documento ya cargado con pdf-lib: valida que se pueda unir y se reutiliza al generar. */
  doc?: PDFDocument;
  count?: number;
}

interface Invoice {
  id: string;
  fileId: string;
  archivo: string;
  paginas: number[];
  pagOrigen: number;
  codigo: number | null;
  factura: string;
  placa: string;
  manual?: boolean;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = $<HTMLInputElement>('inp');
const drop = $('drop');
const tool = $('tool');
const filesEl = $('files');
const results = $('res');
const tableBody = $('tb');
const summary = $('summary');
const goBtn = $<HTMLButtonElement>('go');
const clearAllBtn = $<HTMLButtonElement>('clearAll');
const DEFAULT_MESSAGE = 'Agrega al menos un PDF para empezar.';

const state: { files: SourceFile[]; invoices: Invoice[]; order: Order; busy: boolean; generated: boolean; sequence: number } = {
  files: [], invoices: [], order: 'orig', busy: false, generated: false, sequence: 0
};

/* ---------- Cola de trabajos: lecturas y generación nunca se pisan ---------- */
let pendingJobs = 0;
let queue: Promise<void> = Promise.resolve();
function enqueue(job: () => Promise<void>): void {
  pendingJobs += 1;
  state.busy = true;
  render();
  queue = queue.then(job).catch((error) => console.error(error)).finally(() => {
    pendingJobs -= 1;
    state.busy = pendingJobs > 0;
    if (!state.busy) setProgress(0);
    render();
  });
}

/* ---------- Eventos ---------- */
input.addEventListener('change', () => {
  const picked = Array.from(input.files ?? []);
  input.value = '';
  if (picked.length) enqueue(() => addFiles(picked));
});

['dragenter', 'dragover'].forEach((eventName) => drop.addEventListener(eventName, (event) => {
  event.preventDefault();
  drop.classList.add('dragging');
}));
drop.addEventListener('dragleave', (event) => {
  if (!drop.contains((event as DragEvent).relatedTarget as Node | null)) drop.classList.remove('dragging');
});
drop.addEventListener('drop', (event) => {
  event.preventDefault();
  drop.classList.remove('dragging');
  const dropped = Array.from(event.dataTransfer?.files ?? []);
  if (dropped.length) enqueue(() => addFiles(dropped));
});
// Evita que soltar un PDF fuera de la zona abra el archivo en el navegador.
['dragover', 'drop'].forEach((eventName) => window.addEventListener(eventName, (event) => event.preventDefault()));

document.querySelectorAll<HTMLButtonElement>('[data-order]').forEach((button) => {
  button.addEventListener('click', () => {
    if (state.order === button.dataset.order) return;
    state.order = button.dataset.order as Order;
    document.querySelectorAll<HTMLButtonElement>('[data-order]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
    hideSummary();
    render();
  });
});

filesEl.addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-file]');
  if (!button || state.busy) return;
  state.files = state.files.filter((source) => source.id !== button.dataset.file);
  state.invoices = state.invoices.filter((invoice) => invoice.fileId !== button.dataset.file);
  hideSummary();
  render();
  setMessage(state.invoices.length ? readyMessage() : DEFAULT_MESSAGE);
});

filesEl.addEventListener('scroll', updateFilesFade, { passive: true });
clearAllBtn.addEventListener('click', resetAll);
$('restart').addEventListener('click', resetAll);
goBtn.addEventListener('click', () => { if (!state.busy) enqueue(generatePdf); });
$('jumpMissing').addEventListener('click', () => focusNextMissing());

// COD manual: solo dígitos; se actualiza en vivo y se reordena al confirmar (Enter o salir del campo).
tableBody.addEventListener('input', (event) => {
  const field = (event.target as HTMLElement).closest<HTMLInputElement>('.ci');
  const invoice = field && state.invoices.find((item) => item.id === field.dataset.id);
  if (!field || !invoice) return;
  const digits = field.value.replace(/\D/g, '').slice(0, 7);
  if (digits !== field.value) field.value = digits;
  invoice.manual = true;
  invoice.codigo = digits ? Number(digits) : null;
  field.classList.toggle('ok', invoice.codigo !== null);
  field.closest('tr')?.classList.toggle('sin', invoice.codigo === null);
  hideSummary();
  renderStats();
});
tableBody.addEventListener('change', (event) => {
  if ((event.target as HTMLElement).matches('.ci')) render();
});
tableBody.addEventListener('keydown', (event) => {
  const field = (event.target as HTMLElement).closest<HTMLInputElement>('.ci');
  if (!field || event.key !== 'Enter') return;
  event.preventDefault();
  const id = field.dataset.id;
  field.blur();
  focusNextMissing(id);
});

/* ---------- Carga y lectura ---------- */
async function addFiles(incoming: File[]): Promise<void> {
  const fresh = incoming.filter((file) => {
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    return isPdf && !state.files.some((known) => known.file.name === file.name && known.file.size === file.size && known.file.lastModified === file.lastModified);
  });
  if (!fresh.length) {
    setMessage('No se agregó nada: elige archivos PDF que no estén ya en la lista.', true);
    return;
  }

  hideSummary();
  const failed: string[] = [];
  for (const file of fresh) {
    const source: SourceFile = { id: crypto.randomUUID(), file };
    state.files.push(source);
    render();
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      // Se valida con pdf-lib al cargar (no al unir) para avisar de PDFs protegidos desde el principio.
      source.doc = await PDFDocument.load(bytes);
      const invoices = await readPdf(source, bytes);
      state.invoices.push(...invoices);
      source.count = invoices.length;
    } catch (error) {
      console.error(error);
      state.files = state.files.filter((item) => item.id !== source.id);
      failed.push(`${file.name} (${error instanceof EncryptedPDFError || (error as Error)?.name === 'PasswordException' ? 'protegido con contraseña' : 'dañado o no es un PDF válido'})`);
    }
    render();
  }

  const ready = state.invoices.length ? readyMessage() : '';
  if (failed.length) setMessage(`No se pudo leer: ${failed.join(', ')}. ${ready}`.trim(), true);
  else setMessage(ready || DEFAULT_MESSAGE);
}

async function readPdf(source: SourceFile, bytes: Uint8Array): Promise<Invoice[]> {
  // pdf.js transfiere el buffer al worker: se le pasa una copia.
  const documentProxy = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  try {
    const invoices: Invoice[] = [];
    let pages: number[] = [];
    let accumulated = '';
    for (let pageNumber = 1; pageNumber <= documentProxy.numPages; pageNumber += 1) {
      const page = await documentProxy.getPage(pageNumber);
      const text = pageTextInReadingOrder((await page.getTextContent()).items as TextItemLike[]);
      page.cleanup();
      pages.push(pageNumber - 1);
      accumulated += `\n${text}`;
      setProgress(pageNumber / documentProxy.numPages, `Leyendo ${source.file.name}: página ${pageNumber} de ${documentProxy.numPages}`);
      // Una factura termina en la página que contiene "Total a pagar" (o al final del archivo).
      if (/total\s+a\s+pagar/i.test(text) || pageNumber === documentProxy.numPages) {
        invoices.push({ id: `invoice-${++state.sequence}`, fileId: source.id, archivo: source.file.name, paginas: pages, pagOrigen: pages[0] + 1, ...extractFields(accumulated) });
        pages = [];
        accumulated = '';
      }
      await yieldToBrowser();
    }
    return invoices;
  } finally {
    void documentProxy.destroy();
  }
}

function pageTextInReadingOrder(items: TextItemLike[]): string {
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

// Del más fiable al menos fiable. "\b" evita falsos positivos como "Teléfono PBX 601…".
const INVOICE_PATTERNS = [
  /factura[^\n]{0,80}?\bn(?:o\.?|[°º])\s*[:.]?\s*([A-Z]{2,8})\s*[-.]?\s*(\d{2,12})/i,
  /\bn(?:o\s*[.:]|[°º])\s*([A-Z]{2,8})\s*[-.]?\s*(\d{2,12})/i,
  /\bno\s+([A-Z]{2,8})\s*[-.]?\s*(\d{2,12})/i
];

function extractFields(text: string): Pick<Invoice, 'codigo' | 'factura' | 'placa'> {
  const observation = text.match(/observaciones\s*[:;]?/i);
  let block = observation?.index !== undefined ? text.slice(observation.index + observation[0].length) : '';
  const stop = block.search(/total\s+bruto|a\s+esta\s+factura|cufe|total\s+a\s+pagar/i);
  if (stop >= 0) block = block.slice(0, stop);

  const codMatch = block.match(/c[óo]d(?:igo)?\s*[*:;.,=\-]?\s*(\d{2,7})/i);
  const solo = block.split(/\n/).map((line) => line.trim()).find((line) => /^\d{2,7}$/.test(line));
  let factura = '';
  for (const pattern of INVOICE_PATTERNS) {
    const match = text.match(pattern);
    if (match) { factura = `${match[1].toUpperCase()} ${match[2]}`; break; }
  }
  // Carro ABC123 o moto ABC12D.
  const plateMatch = (block || text).match(/placa\s*[:;.]?\s*([A-Z]{3}\s*-?\s*\d{2}[A-Z\d])/i);
  return {
    codigo: codMatch ? Number(codMatch[1]) : solo ? Number(solo) : null,
    factura,
    placa: plateMatch ? plateMatch[1].replace(/[\s-]+/g, '').toUpperCase() : ''
  };
}

/* ---------- Orden ---------- */
function orderedInvoices(): Invoice[] {
  const copy = state.invoices.slice();
  if (state.order === 'orig') return copy;
  const direction = state.order === 'desc' ? -1 : 1;
  const coded = copy.filter((invoice) => invoice.codigo !== null);
  const missing = copy.filter((invoice) => invoice.codigo === null);
  coded.sort((a, b) => direction * ((a.codigo! - b.codigo!) || (invoiceNumber(a) - invoiceNumber(b))));
  return coded.concat(missing);
}

function invoiceNumber(invoice: Invoice): number {
  const match = invoice.factura.match(/(\d+)$/);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

/* ---------- Render ---------- */
function render(): void {
  renderFiles();
  renderStats();
  renderTable();
  renderSteps();
}

function renderFiles(): void {
  tool.classList.toggle('has-files', state.files.length > 0);
  $('dropTitle').textContent = state.files.length ? 'Agregar más PDF' : 'Arrastra aquí tus PDF';
  clearAllBtn.hidden = state.files.length < 2;
  clearAllBtn.disabled = state.busy;
  const count = $('filesCount');
  count.hidden = state.files.length < 2;
  count.textContent = `${state.files.length} archivos`;
  const scrollTop = filesEl.scrollTop;
  filesEl.innerHTML = state.files.map((source) => {
    const loading = source.count === undefined;
    const missing = state.invoices.filter((invoice) => invoice.fileId === source.id && invoice.codigo === null).length;
    const meta = loading
      ? 'Leyendo…'
      : `${plural(source.count!, 'factura', 'facturas')} · ${formatBytes(source.file.size)}${missing ? ` · <span class="w">${missing} sin COD</span>` : ''}`;
    return `<li class="${loading ? 'loading' : ''}"><span class="ficon" aria-hidden="true">PDF</span><div class="finfo"><span class="n" title="${escapeHtml(source.file.name)}">${escapeHtml(source.file.name)}</span><span class="m">${meta}</span></div><button type="button" class="x" data-file="${source.id}" ${state.busy ? 'disabled' : ''} aria-label="Quitar ${escapeHtml(source.file.name)}" title="Quitar"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></li>`;
  }).join('');
  // Conserva la posición del desplazamiento y, mientras se lee un archivo, lo mantiene a la vista.
  const reading = filesEl.querySelector<HTMLLIElement>('li.loading');
  filesEl.scrollTop = scrollTop;
  if (reading) {
    const list = filesEl.getBoundingClientRect();
    const item = reading.getBoundingClientRect();
    if (item.bottom > list.bottom) filesEl.scrollTop += item.bottom - list.bottom;
    else if (item.top < list.top) filesEl.scrollTop -= list.top - item.top;
  }
  updateFilesFade();
}

/** Difumina los bordes de la lista solo donde hay archivos ocultos (arriba o abajo). */
function updateFilesFade(): void {
  const scrolls = filesEl.scrollHeight > filesEl.clientHeight + 1;
  filesEl.classList.toggle('scrolls', scrolls);
  filesEl.classList.toggle('fade-top', scrolls && filesEl.scrollTop > 2);
  filesEl.classList.toggle('fade-bottom', scrolls && filesEl.scrollTop + filesEl.clientHeight < filesEl.scrollHeight - 2);
}

function renderStats(): void {
  const invoices = state.invoices;
  const total = invoices.length;
  const missing = invoices.filter((invoice) => invoice.codigo === null).length;
  const pages = invoices.reduce((sum, invoice) => sum + invoice.paginas.length, 0);

  results.hidden = total === 0;
  goBtn.disabled = !total || state.busy;
  goBtn.classList.toggle('loading', state.busy);
  // Sin ordenar solo se une; con orden asc/desc se une y se ordena.
  $('goLabel').textContent = state.busy ? 'PROCESANDO…' : state.order === 'orig' ? 'UNIR Y DESCARGAR' : 'UNIR, ORDENAR Y DESCARGAR';

  $('stats').innerHTML = `<div><b>${total}</b>${total === 1 ? 'factura' : 'facturas'}</div><div><b>${pages}</b>${pages === 1 ? 'página' : 'páginas'}</div><div><b>${state.files.length}</b>${state.files.length === 1 ? 'archivo' : 'archivos'}</div>${missing ? `<div class="w"><b>${missing}</b>sin código</div>` : ''}`;
  $('missingCallout').hidden = missing === 0;
  $('missingText').innerHTML = `<b>${plural(missing, 'factura no tiene', 'facturas no tienen')} COD.</b> Quedan al final, resaltadas en amarillo. Escribe el código y pulsa Enter para reubicarlas.`;
}

function renderTable(): void {
  const invoices = orderedInvoices();
  tableBody.innerHTML = invoices.map((invoice, index) => {
    const editable = invoice.codigo === null || invoice.manual;
    const codeCell = editable
      ? `<input class="ci${invoice.codigo !== null ? ' ok' : ''}" inputmode="numeric" autocomplete="off" maxlength="7" data-id="${invoice.id}" value="${invoice.codigo ?? ''}" placeholder="Escribe COD" aria-label="Código para ${escapeHtml(invoice.factura || `factura ${index + 1}`)}" />`
      : `<span class="cod-pill">${invoice.codigo}</span>`;
    return `<tr class="${invoice.codigo === null ? 'sin' : ''}"><td class="r pos" data-l="#">${index + 1}</td><td data-l="COD">${codeCell}</td><td class="fac" data-l="Factura">${invoice.factura ? escapeHtml(invoice.factura) : '<span class="dash">—</span>'}</td><td data-l="Placa">${invoice.placa ? `<span class="plate">${escapeHtml(invoice.placa)}</span>` : '<span class="dash">—</span>'}</td><td class="src" data-l="Archivo">${escapeHtml(invoice.archivo)}</td><td class="r src" data-l="Página">${pageRange(invoice)}</td></tr>`;
  }).join('');
}

function renderSteps(): void {
  const step = state.generated ? 4 : state.invoices.length ? 2 : 1;
  document.querySelectorAll<HTMLLIElement>('#steps li').forEach((item) => {
    const s = Number(item.dataset.s);
    const current = step === 2 ? s === 2 || s === 3 : s === step;
    item.classList.toggle('done', s < step && !current);
    item.classList.toggle('current', current);
  });
}

function focusNextMissing(afterId?: string): void {
  const fields = Array.from(tableBody.querySelectorAll<HTMLInputElement>('.ci')).filter((field) => !field.value && field.dataset.id !== afterId);
  const next = fields[0];
  if (!next) return;
  next.scrollIntoView({ block: 'center', behavior: 'smooth' });
  next.focus({ preventScroll: true });
}

/* ---------- Generar PDF ---------- */
async function generatePdf(): Promise<void> {
  const invoices = orderedInvoices();
  if (!invoices.length) return;
  setMessage('Uniendo páginas…');
  try {
    const output = await PDFDocument.create();
    const firstPages: PDFRef[] = [];
    for (let index = 0; index < invoices.length; index += 1) {
      const invoice = invoices[index];
      const source = state.files.find((item) => item.id === invoice.fileId);
      if (!source?.doc) throw new Error(`No se encontraron los datos de ${invoice.archivo}`);
      const copied = await output.copyPages(source.doc, invoice.paginas);
      copied.forEach((page) => output.addPage(page));
      firstPages.push(copied[0].ref);
      setProgress((index + 1) / invoices.length, `Uniendo factura ${index + 1} de ${invoices.length}…`);
      await yieldToBrowser();
    }
    if ($<HTMLInputElement>('marc').checked) createBookmarks(output, firstPages, invoices);
    setMessage('Guardando PDF…');
    const bytes = await output.save();
    const name = `FACTURAS_ORDENADAS_${today()}.pdf`;
    download(bytes, name, 'application/pdf');
    showSummary(invoices, name);
    setMessage('PDF descargado. Revisa tu carpeta de descargas.', false, true);
  } catch (error) {
    console.error(error);
    setMessage(`Error al unir: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

/** Índice (marcadores / outline) del PDF: una entrada por factura que salta a su primera página. */
function createBookmarks(pdf: PDFDocument, firstPages: PDFRef[], invoices: Invoice[]): void {
  const context = pdf.context;
  const root = context.nextRef();
  const refs = invoices.map(() => context.nextRef());
  invoices.forEach((invoice, index) => {
    const title = `COD ${invoice.codigo ?? 'SIN COD'} - ${invoice.factura} ${invoice.placa}`.trim();
    const dict: Record<string, unknown> = { Title: PDFHexString.fromText(title), Parent: root, Dest: [firstPages[index], 'XYZ', null, null, null] };
    if (index > 0) dict.Prev = refs[index - 1];
    if (index < refs.length - 1) dict.Next = refs[index + 1];
    context.assign(refs[index], context.obj(dict as never));
  });
  context.assign(root, context.obj({ Type: 'Outlines', First: refs[0], Last: refs[refs.length - 1], Count: refs.length }));
  pdf.catalog.set(PDFName.of('Outlines'), root);
  pdf.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
}

function showSummary(invoices: Invoice[], fileName: string): void {
  const missing = invoices.filter((invoice) => invoice.codigo === null);
  const pages = invoices.reduce((total, invoice) => total + invoice.paginas.length, 0);
  $('summaryFile').textContent = fileName;
  $('summaryStats').innerHTML = `<div><b>${invoices.length}</b>${invoices.length === 1 ? 'factura' : 'facturas'}</div><div><b>${pages}</b>páginas totales</div><div class="${missing.length ? 'w' : ''}"><b>${missing.length}</b>sin código</div>`;
  $('missingWrap').hidden = missing.length === 0;
  $('missingList').innerHTML = missing.map((invoice) => `<li>${escapeHtml(invoice.factura || 'Factura sin número')} · ${escapeHtml(invoice.archivo)} · página ${invoice.pagOrigen}</li>`).join('');
  summary.hidden = false;
  state.generated = true;
  renderSteps();
  summary.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function hideSummary(): void {
  summary.hidden = true;
  state.generated = false;
}

function resetAll(): void {
  if (state.busy) return;
  state.files = [];
  state.invoices = [];
  hideSummary();
  render();
  setMessage(DEFAULT_MESSAGE);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ---------- Utilidades ---------- */
function readyMessage(): string {
  const missing = state.invoices.filter((invoice) => invoice.codigo === null).length;
  return `${plural(state.invoices.length, 'factura lista', 'facturas listas')}.${missing ? ` ${missing} sin código: escríbelo en las filas amarillas.` : ''}`;
}
function setMessage(message: string, error = false, ok = false): void {
  const element = $('msg');
  element.textContent = message;
  element.className = `msg${error ? ' e' : ok ? ' ok' : ''}`;
}
function setProgress(value: number, message?: string): void {
  $('prog').style.width = `${Math.max(0, Math.min(1, value)) * 100}%`;
  if (message) setMessage(message);
}
function pageRange(invoice: Invoice): string {
  const last = invoice.paginas[invoice.paginas.length - 1] + 1;
  return last === invoice.pagOrigen ? String(invoice.pagOrigen) : `${invoice.pagOrigen}–${last}`;
}
function plural(count: number, one: string, many: string): string { return `${count} ${count === 1 ? one : many}`; }
function formatBytes(value: number): string { return value > 1_048_576 ? `${(value / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(value / 1024))} KB`; }
function today(): string { const date = new Date(); const pad = (value: number) => String(value).padStart(2, '0'); return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`; }
function download(data: Uint8Array, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([data.slice().buffer as ArrayBuffer], { type }));
  const link = document.createElement('a'); link.href = url; link.download = name; document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] ?? char)); }
function yieldToBrowser(): Promise<void> { return new Promise((resolve) => setTimeout(resolve, 0)); }

render();
