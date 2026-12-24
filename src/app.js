'use strict';

/* 必须通过本地服务访问：直接双击 index.html（file://）时浏览器禁止加载 OCR 引擎。
   打包成桌面客户端后（PakePlus / Tauri）页面走应用内置协议，这里不做拦截。 */
const IN_DESKTOP_SHELL = !!(window.__TAURI__ || window.__TAURI_INTERNALS__ || window.__TAURI_METADATA__);

if (location.protocol === 'file:' && !IN_DESKTOP_SHELL) {
  document.body.innerHTML =
    '<div class="file-warning">' +
    '<h2>请使用「启动软件.cmd」打开本软件</h2>' +
    '<p>本软件需要本地服务才能加载 OCR 识别引擎，直接双击 index.html 无法运行。</p>' +
    '<p>请在文件夹中双击 <b>启动软件.cmd</b>（Windows）或执行 <b>bash 启动软件.sh</b>（统信 / 麒麟）。</p>' +
    '</div>';
  throw new Error('请通过启动脚本运行本软件');
}

/* =========================================================
   图文取字 —— 图片 / PDF 中文文字提取
   1. 打开图片或 PDF 后自动提取文字（PDF 有文字层时直接取，扫描件走 OCR）
   2. 提取结果按页放在可编辑文本框中，支持自由选择、剪切、复制、粘贴
   ========================================================= */

const BASE_URL = new URL('.', location.href).href;

const el = {
  openBtn: document.getElementById('openBtn'),
  fileInput: document.getElementById('fileInput'),
  langSelect: document.getElementById('langSelect'),
  tidyToggle: document.getElementById('tidyToggle'),
  dropZone: document.getElementById('dropZone'),
  previewList: document.getElementById('previewList'),
  previewScroll: document.getElementById('previewScroll'),
  pageTexts: document.getElementById('pageTexts'),
  textScroll: document.getElementById('textScroll'),
  emptyHint: document.getElementById('emptyHint'),
  docMeta: document.getElementById('docMeta'),
  totalInfo: document.getElementById('totalInfo'),
  statusText: document.getElementById('statusText'),
  progressBar: document.getElementById('progressBar'),
  selInfo: document.getElementById('selInfo'),
  selectAllBtn: document.getElementById('selectAllBtn'),
  copyBtn: document.getElementById('copyBtn'),
  cutBtn: document.getElementById('cutBtn'),
  pasteBtn: document.getElementById('pasteBtn'),
  copyAllBtn: document.getElementById('copyAllBtn'),
  exportBtn: document.getElementById('exportBtn'),
  errorBanner: document.getElementById('errorBanner'),
  errorTitle: document.getElementById('errorTitle'),
  errorDetail: document.getElementById('errorDetail'),
  copyErrBtn: document.getElementById('copyErrBtn'),
  closeErrBtn: document.getElementById('closeErrBtn'),
  toast: document.getElementById('toast')
};

const state = {
  fileName: '',
  pages: [],          // { no, kind, text, confidence, card, editor }
  activeEditor: null,
  worker: null,
  workerLang: '',
  busy: false,
  donePages: 0,
  totalPages: 0
};

/* ---------------- 通用小工具 ---------------- */

let toastTimer = null;
function toast(msg) {
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('show'), 2000);
}

function setStatus(text) {
  el.statusText.textContent = text;
}

function setProgress(ratio) {
  const p = Math.max(0, Math.min(1, ratio || 0));
  el.progressBar.style.width = (p * 100).toFixed(1) + '%';
}

/* 出错时把可排查的信息显示出来，方便定位不同系统上的问题 */
function buildDiagnostics(stage, err) {
  const lines = [];
  lines.push('阶段：' + stage);
  lines.push('错误：' + (err && err.name ? err.name + ': ' : '') + (err && err.message ? err.message : String(err)));
  lines.push('PDF 引擎：' + (typeof pdfjsLib === 'undefined' ? '未加载' : ('已加载 ' + (pdfjsLib.version || ''))));
  lines.push('文件：' + (state.fileName || ''));
  lines.push('地址：' + location.href);
  lines.push('浏览器：' + navigator.userAgent);
  return lines.join('\n');
}

function showErrorBanner(stage, err) {
  if (!el.errorBanner) return;
  el.errorTitle.textContent = stage + ' 处理失败';
  el.errorDetail.textContent = buildDiagnostics(stage, err);
  el.errorBanner.hidden = false;
}

function hideErrorBanner() {
  if (el.errorBanner) el.errorBanner.hidden = true;
}

if (el.closeErrBtn) {
  el.closeErrBtn.addEventListener('click', hideErrorBanner);
}

if (el.copyErrBtn) {
  el.copyErrBtn.addEventListener('click', async () => {
    const ok = await writeClipboard(el.errorDetail.textContent);
    toast(ok ? '错误详情已复制' : '复制失败，请手动选择文本复制');
  });
}

function countChars(str) {
  return (str || '').replace(/\s/g, '').length;
}

function autoGrow(editor) {
  editor.style.height = 'auto';
  editor.style.height = Math.max(120, editor.scrollHeight) + 'px';
}

/* 整理 OCR 结果：去掉中文字之间的多余空格，并把中文语境里的半角标点换成全角 */
const CJK = '\\u3000-\\u303f\\u4e00-\\u9fff\\uff00-\\uffef';
const HALF_TO_FULL = { ',': '，', ';': '；', ':': '：', '?': '？', '!': '！' };

function tidyChineseSpace(text) {
  const spaceRe = new RegExp('[' + CJK + '][ \\t]+(?=[' + CJK + '])', 'g');
  return text
    .replace(spaceRe, m => m[0])
    .replace(/([\u4e00-\u9fff])[ \t]*([,;:?!])/g, (m, c, p) => c + HALF_TO_FULL[p])
    .replace(/([,;:?!])(?=[\u4e00-\u9fff])/g, (m, p) => HALF_TO_FULL[p])
    .replace(/\n{3,}/g, '\n\n');
}

function cleanup(text) {
  const t = (text || '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n');
  return el.tidyToggle.checked ? tidyChineseSpace(t) : t.replace(/\n{4,}/g, '\n\n\n');
}

/* ---------------- OCR 引擎 ---------------- */

const ENGINE_STATUS = {
  'loading tesseract core': '正在加载 OCR 内核…',
  'initializing tesseract': '正在初始化 OCR 引擎…',
  'loading language traineddata': '正在加载中文语言包（首次较慢，之后会缓存）…',
  'initializing api': '正在准备识别接口…',
  'recognizing text': '正在识别文字…'
};

function onEngineLog(m) {
  if (m.status === 'recognizing text') {
    const ratio = (state.donePages + (m.progress || 0)) / Math.max(1, state.totalPages);
    setProgress(ratio);
    setStatus(`正在识别第 ${Math.min(state.donePages + 1, state.totalPages)} / ${state.totalPages} 页…`);
    return;
  }
  setStatus(ENGINE_STATUS[m.status] || m.status);
}

async function ensureWorker() {
  const lang = el.langSelect.value;
  if (state.worker && state.workerLang === lang) return state.worker;

  if (state.worker) {
    try { await state.worker.terminate(); } catch (e) { /* ignore */ }
    state.worker = null;
    state.workerLang = '';
  }

  setProgress(0);
  setStatus(ENGINE_STATUS['loading tesseract core']);

  const worker = await Tesseract.createWorker(lang, 1, {
    workerPath: BASE_URL + 'vendor/worker.min.js',
    corePath: BASE_URL + 'vendor/core',
    langPath: BASE_URL + 'tessdata',
    workerBlobURL: false,
    gzip: true,
    cacheMethod: 'write',
    logger: onEngineLog
  });

  await worker.setParameters({
    preserve_interword_spaces: '1',
    user_defined_dpi: '300'
  });

  state.worker = worker;
  state.workerLang = lang;
  return worker;
}

async function ocrImage(blob) {
  const worker = await ensureWorker();
  const result = await worker.recognize(blob);
  return {
    text: result.data.text || '',
    confidence: typeof result.data.confidence === 'number' ? result.data.confidence : null
  };
}

/* ---------------- 画布 / 图片处理 ---------------- */

function canvasToBlob(canvas) {
  return new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
}

function drawToCanvas(source, width, height, targetWidth) {
  const scale = targetWidth / width;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/* OCR 前把图片调整到合适尺寸：太小的放大有助于识别，太大的适当缩小节省时间 */
function ocrTargetWidth(width) {
  if (width < 1200) return Math.min(width * 2.5, 2000);
  if (width > 2600) return 2600;
  return width;
}

/* ---------------- 页面构建 ---------------- */

function resetDocument(fileName) {
  state.fileName = fileName || '';
  state.pages = [];
  state.activeEditor = null;
  state.donePages = 0;
  state.totalPages = 0;
  el.pageTexts.innerHTML = '';
  el.previewList.innerHTML = '';
  el.previewList.classList.add('show');
  el.dropZone.classList.add('hidden');
  el.emptyHint.classList.add('hidden');
  el.selInfo.textContent = '';
  el.totalInfo.textContent = '';
  el.docMeta.textContent = fileName || '';
  hideErrorBanner();
  setProgress(0);
}

function addPageCard(pageNo, kindLabel, kindClass) {
  const card = document.createElement('article');
  card.className = 'page-card';

  const head = document.createElement('div');
  head.className = 'page-card-head';

  const no = document.createElement('span');
  no.className = 'page-no';
  no.textContent = `第 ${pageNo} 页`;

  const tag = document.createElement('span');
  tag.className = 'tag ' + kindClass;
  tag.textContent = kindLabel;

  const stat = document.createElement('span');
  stat.className = 'page-stat';
  stat.textContent = '识别中…';

  head.append(no, tag, stat);

  const editor = document.createElement('textarea');
  editor.className = 'page-editor loading';
  editor.spellcheck = false;
  editor.dataset.page = String(pageNo);
  editor.placeholder = '（本页未识别到文字，可直接在此输入）';

  card.append(head, editor);
  el.pageTexts.appendChild(card);

  editor.addEventListener('focus', () => setActiveEditor(editor));
  editor.addEventListener('input', () => {
    autoGrow(editor);
    const page = state.pages.find(p => p.editor === editor);
    if (page) {
      page.text = editor.value;
      stat.textContent = `${countChars(editor.value)} 字`;
    }
    updateTotalInfo();
  });
  editor.addEventListener('select', updateSelectionInfo);
  editor.addEventListener('keyup', updateSelectionInfo);
  editor.addEventListener('mouseup', updateSelectionInfo);

  head.addEventListener('click', () => {
    editor.focus();
    const preview = el.previewList.querySelector(`[data-page="${pageNo}"]`);
    if (preview) preview.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  const page = { no: pageNo, kind: kindClass, text: '', confidence: null, card, editor, stat, tag };
  state.pages.push(page);
  return page;
}

function setActiveEditor(editor) {
  if (state.activeEditor === editor) return;
  if (state.activeEditor) {
    const prev = state.activeEditor.closest('.page-card');
    if (prev) prev.classList.remove('focused');
  }
  state.activeEditor = editor;
  const card = editor.closest('.page-card');
  if (card) card.classList.add('focused');
  updateSelectionInfo();
}

function updateSelectionInfo() {
  const editor = state.activeEditor;
  if (!editor) { el.selInfo.textContent = ''; return; }
  const { start, end } = editor;
  const n = countChars(editor.value.slice(start, end));
  el.selInfo.textContent = n > 0 ? `已选中 ${n} 字` : '';
}

function updateTotalInfo() {
  const total = state.pages.reduce((sum, p) => sum + countChars(p.text), 0);
  el.totalInfo.textContent = total ? `共 ${state.pages.length} 页 · ${total} 字` : '';
}

function fillPage(page, text, confidence) {
  const editor = page.editor;
  editor.value = text;
  editor.classList.remove('loading');
  page.text = text;
  const chars = countChars(text);
  page.stat.textContent = confidence != null
    ? `${chars} 字 · 置信度 ${confidence.toFixed(1)}%`
    : `${chars} 字`;
  if (confidence != null) page.confidence = confidence;
  autoGrow(editor);
  updateTotalInfo();
}

/* ---------------- 图片流程 ---------------- */

async function handleImage(file) {
  resetDocument(file.name);
  state.totalPages = 1;
  setStatus('正在读取图片…');

  const bitmap = await loadImageSource(file);
  const page = addPageCard(1, '图片识别', 'ocr');
  addPreviewImage(bitmap.element, '图片');

  setStatus('正在识别文字…');
  setProgress(0.1);

  const targetWidth = ocrTargetWidth(bitmap.width);
  const canvas = drawToCanvas(bitmap.element, bitmap.width, bitmap.height, targetWidth);
  const blob = await canvasToBlob(canvas);
  canvas.width = canvas.height = 0;

  const started = performance.now();
  const { text, confidence } = await ocrImage(blob);
  state.donePages = 1;
  fillPage(page, cleanup(text), confidence);
  setProgress(1);
  setStatus(`识别完成，用时 ${((performance.now() - started) / 1000).toFixed(1)} 秒`);

  page.editor.focus();
  page.editor.setSelectionRange(0, 0);
}

function loadImageSource(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({
      element: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      release: () => URL.revokeObjectURL(url)
    });
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片无法解析')); };
    img.src = url;
  });
}

function addPreviewImage(source, caption, pageNo) {
  const wrap = document.createElement('div');
  wrap.className = 'preview-page';
  if (pageNo) wrap.dataset.page = String(pageNo);

  let node;
  if (source instanceof HTMLCanvasElement) {
    node = source;
  } else {
    node = document.createElement('img');
    node.src = source.src;
  }

  const cap = document.createElement('div');
  cap.className = 'preview-cap';
  const label = document.createElement('span');
  label.textContent = caption;
  const size = document.createElement('span');
  size.textContent = `${source.width} × ${source.height}`;
  cap.append(label, size);

  wrap.append(node, cap);
  el.previewList.appendChild(wrap);
  return wrap;
}

/* ---------------- PDF 流程 ---------------- */

let pdfEnginePromise = null;

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('脚本加载失败：' + src));
    document.head.appendChild(s);
  });
}

/* 明确指定 worker 路径，避免部分系统上 worker 启动失败导致 PDF 无法解析；
   若主引擎脚本本身无法执行（浏览器过旧），自动改用 legacy 兼容版。 */
function ensurePdfEngine() {
  if (pdfEnginePromise) return pdfEnginePromise;

  pdfEnginePromise = (async () => {
    if (typeof pdfjsLib === 'undefined') {
      await loadScriptOnce(BASE_URL + 'vendor/legacy/pdf.min.js');
      if (typeof pdfjsLib === 'undefined') {
        throw new Error('PDF 解析引擎无法加载，当前浏览器版本可能过低');
      }
      pdfjsLib.GlobalWorkerOptions.workerSrc = BASE_URL + 'vendor/legacy/pdf.worker.min.js';
    } else {
      pdfjsLib.GlobalWorkerOptions.workerSrc = BASE_URL + 'vendor/pdf.worker.min.js';
    }
    return pdfjsLib;
  })();

  return pdfEnginePromise;
}

async function openPdfDocument(bytes) {
  const lib = await ensurePdfEngine();
  const params = { data: bytes, isEvalSupported: false };

  try {
    return await lib.getDocument(params).promise;
  } catch (err) {
    // 部分环境无法创建 Web Worker，退回主线程解析
    let canRetry = false;
    try {
      if (lib.PDFWorker && lib.PDFWorker.isWorkerDisabled !== true) {
        lib.PDFWorker.isWorkerDisabled = true;
        canRetry = true;
      }
    } catch (e) {
      canRetry = false;
    }
    if (!canRetry) throw err;
    setStatus('PDF Worker 不可用，已切换为主线程解析…');
    return await lib.getDocument(params).promise;
  }
}

async function handlePdf(file) {
  resetDocument(file.name);
  setStatus('正在加载 PDF 解析引擎…');

  const buffer = await file.arrayBuffer();
  const pdf = await openPdfDocument(new Uint8Array(buffer));

  state.totalPages = pdf.numPages;
  setStatus(`PDF 共 ${pdf.numPages} 页，开始提取…`);

  let ocrCount = 0;

  for (let i = 1; i <= pdf.numPages; i++) {
    const pdfPage = await pdf.getPage(i);

    // 先尝试读取文字层
    let text = '';
    try {
      const content = await pdfPage.getTextContent();
      text = textFromContent(content);
    } catch (e) {
      text = '';
    }

    const isDigital = countChars(text) >= 20;
    const page = addPageCard(i, isDigital ? '文字层' : 'OCR 识别', isDigital ? 'text-layer' : 'ocr');

    if (isDigital) {
      fillPage(page, cleanup(text));
      try {
        await renderPdfPreview(pdfPage, i);
      } catch (e) {
        console.warn('预览渲染失败', e);
      }
      state.donePages = i;
      setProgress(i / pdf.numPages);
      setStatus(`已提取第 ${i} / ${pdf.numPages} 页（文字层）`);
      continue;
    }

    // 扫描页：渲染成图片后 OCR
    ocrCount++;
    page.tag.textContent = 'OCR 识别中';
    page.tag.className = 'tag doing';
    setStatus(`第 ${i} / ${pdf.numPages} 页为扫描页，正在渲染并识别…`);

    let render;
    try {
      render = await renderPdfCanvas(pdfPage, 1800);
    } catch (e) {
      console.warn('页面渲染失败', e);
      page.tag.textContent = '渲染失败';
      page.tag.className = 'tag ocr';
      page.stat.textContent = '本页无法渲染';
      state.donePages = i;
      setProgress(i / pdf.numPages);
      continue;
    }

    addPreviewImage(render.preview, `第 ${i} 页`, i);
    const blob = await canvasToBlob(render.ocrCanvas);
    render.ocrCanvas.width = render.ocrCanvas.height = 0;

    const { text: ocrText, confidence } = await ocrImage(blob);
    fillPage(page, cleanup(ocrText), confidence);
    page.tag.textContent = 'OCR 识别';
    page.tag.className = 'tag ocr';
    state.donePages = i;
    setProgress(i / pdf.numPages);
  }

  setProgress(1);
  setStatus(ocrCount > 0
    ? `提取完成：共 ${pdf.numPages} 页，其中 ${ocrCount} 页为 OCR 识别`
    : `提取完成：共 ${pdf.numPages} 页，全部来自文字层`);

  const first = state.pages[0];
  if (first) first.editor.focus();
}

/* 把 PDF 文字层拼成带换行的纯文本 */
function textFromContent(content) {
  const items = (content.items || []).filter(it => it && typeof it.str === 'string');
  if (!items.length) return '';

  const lines = [];
  let current = null;

  for (const item of items) {
    const y = item.transform ? item.transform[5] : 0;
    const h = Math.abs(item.height) || Math.abs(item.transform ? item.transform[3] : 10) || 10;
    if (!current || Math.abs(current.y - y) > h * 0.6) {
      current = { y, items: [] };
      lines.push(current);
    }
    current.items.push(item);
  }

  const out = [];
  for (const line of lines) {
    line.items.sort((a, b) => (a.transform ? a.transform[4] : 0) - (b.transform ? b.transform[4] : 0));
    let text = '';
    let prevEnd = null;
    for (const item of line.items) {
      const x = item.transform ? item.transform[4] : 0;
      const h = Math.abs(item.height) || 10;
      if (prevEnd !== null && x - prevEnd > h * 0.28 && text && !/\s$/.test(text)) text += ' ';
      text += item.str;
      prevEnd = x + (item.width || 0);
    }
    out.push(text.replace(/\s+$/, ''));
  }
  return out.join('\n');
}

async function renderPdfPreview(pdfPage, pageNo) {
  const scale = Math.min(2, 1000 / pdfPage.getViewport({ scale: 1 }).width);
  const viewport = pdfPage.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await pdfPage.render({ canvasContext: ctx, viewport }).promise;
  addPreviewImage(canvas, `第 ${pageNo} 页`, pageNo);
}

/* 同时产出预览小图与 OCR 用大图 */
async function renderPdfCanvas(pdfPage, targetWidth) {
  const base = pdfPage.getViewport({ scale: 1 });

  const previewScale = Math.min(2, 1000 / base.width);
  const previewViewport = pdfPage.getViewport({ scale: previewScale });
  const preview = document.createElement('canvas');
  preview.width = Math.round(previewViewport.width);
  preview.height = Math.round(previewViewport.height);
  const pctx = preview.getContext('2d', { alpha: false });
  pctx.fillStyle = '#ffffff';
  pctx.fillRect(0, 0, preview.width, preview.height);
  await pdfPage.render({ canvasContext: pctx, viewport: previewViewport }).promise;

  const ocrViewport = pdfPage.getViewport({ scale: targetWidth / base.width });
  const ocrCanvas = document.createElement('canvas');
  ocrCanvas.width = Math.round(ocrViewport.width);
  ocrCanvas.height = Math.round(ocrViewport.height);
  const octx = ocrCanvas.getContext('2d', { alpha: false });
  octx.fillStyle = '#ffffff';
  octx.fillRect(0, 0, ocrCanvas.width, ocrCanvas.height);
  await pdfPage.render({ canvasContext: octx, viewport: ocrViewport }).promise;

  return { preview, ocrCanvas };
}

/* ---------------- 打开文件入口 ---------------- */

async function openFile(file) {
  if (!file || state.busy) return;

  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  const isImage = /^image\//.test(file.type) || /\.(png|jpe?g|webp|bmp|gif|tiff?)$/i.test(file.name || '');

  if (!isPdf && !isImage) {
    toast('目前只支持图片（JPG / PNG / WEBP / BMP）和 PDF 文件');
    return;
  }

  state.busy = true;
  el.openBtn.disabled = true;
  el.previewList.innerHTML = '';
  el.pageTexts.innerHTML = '';
  state.pages = [];

  try {
    if (isPdf) await handlePdf(file);
    else await handleImage(file);
    el.docMeta.textContent = file.name || '';
  } catch (err) {
    console.error(err);
    setStatus('处理失败：' + (err && err.message ? err.message : err));
    showErrorBanner(isPdf ? 'PDF' : '图片', err);
    toast('处理失败，详情见右侧提示');
  } finally {
    state.busy = false;
    el.openBtn.disabled = false;
  }
}

el.openBtn.addEventListener('click', () => el.fileInput.click());
el.fileInput.addEventListener('change', () => {
  const file = el.fileInput.files && el.fileInput.files[0];
  el.fileInput.value = '';
  if (file) openFile(file);
});

/* 拖拽打开 */
['dragenter', 'dragover'].forEach(type => {
  document.addEventListener(type, e => {
    e.preventDefault();
    el.dropZone.classList.add('drag');
  });
});
['dragleave', 'drop'].forEach(type => {
  document.addEventListener(type, e => {
    e.preventDefault();
    if (type === 'drop' || e.target === document.documentElement) el.dropZone.classList.remove('drag');
  });
});
document.addEventListener('drop', e => {
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) openFile(file);
});

/* 直接粘贴剪贴板里的图片 */
document.addEventListener('paste', e => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const item of items) {
    if (item.kind === 'file' && /^image\//.test(item.type)) {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        openFile(file);
        return;
      }
    }
  }
});

/* ---------------- 选中 / 剪切 / 复制 / 粘贴 ---------------- */

function targetEditor() {
  if (state.activeEditor && document.activeElement === state.activeEditor) return state.activeEditor;
  if (document.activeElement && document.activeElement.classList &&
      document.activeElement.classList.contains('page-editor')) {
    return document.activeElement;
  }
  return state.activeEditor || (state.pages[0] ? state.pages[0].editor : null);
}

function getSelectionText(editor) {
  return editor.value.slice(editor.selectionStart, editor.selectionEnd);
}

async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(helper);
    return ok;
  }
}

el.selectAllBtn.addEventListener('click', () => {
  const editor = targetEditor();
  if (!editor) { toast('请先打开文件'); return; }
  editor.focus();
  editor.setSelectionRange(0, editor.value.length);
  updateSelectionInfo();
});

el.copyBtn.addEventListener('click', async () => {
  const editor = targetEditor();
  if (!editor) { toast('请先打开文件'); return; }
  editor.focus();
  const selected = getSelectionText(editor);
  const text = selected || editor.value;
  if (!text) { toast('这里还没有可复制的文字'); return; }
  const ok = await writeClipboard(text);
  if (ok) toast(selected ? `已复制选中内容（${countChars(selected)} 字）` : `已复制整页（${countChars(text)} 字）`);
  else toast('复制失败，请改用右键菜单或 Ctrl+C');
});

el.cutBtn.addEventListener('click', async () => {
  const editor = targetEditor();
  if (!editor) { toast('请先打开文件'); return; }
  editor.focus();
  const selected = getSelectionText(editor);
  if (!selected) { toast('请先选中要剪切的文字'); return; }
  const ok = await writeClipboard(selected);
  if (!ok) { toast('剪切失败，请改用 Ctrl+X'); return; }
  editor.setRangeText('', editor.selectionStart, editor.selectionEnd, 'end');
  editor.dispatchEvent(new Event('input'));
  toast(`已剪切 ${countChars(selected)} 字`);
});

el.pasteBtn.addEventListener('click', async () => {
  const editor = targetEditor();
  if (!editor) { toast('请先打开文件'); return; }
  editor.focus();

  let text = '';
  try {
    text = await navigator.clipboard.readText();
  } catch (e) {
    toast('浏览器不允许读取剪贴板，请在文本框内直接按 Ctrl+V');
    return;
  }
  if (!text) { toast('剪贴板里没有文字'); return; }

  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  if (!document.execCommand('insertText', false, text)) {
    editor.setRangeText(text, start, end, 'end');
  }
  editor.dispatchEvent(new Event('input'));
  toast('已粘贴');
});

el.copyAllBtn.addEventListener('click', async () => {
  const text = state.pages.map(p => p.text).filter(t => t && t.trim()).join('\n\n');
  if (!text) { toast('还没有可复制的文字'); return; }
  const ok = await writeClipboard(text);
  toast(ok ? `已复制全文（${countChars(text)} 字）` : '复制失败');
});

el.exportBtn.addEventListener('click', () => {
  const text = state.pages.map(p => p.text).filter(t => t && t.trim()).join('\n\n');
  if (!text) { toast('还没有可导出的文字'); return; }

  const base = (state.fileName || '提取结果').replace(/\.[^.]+$/, '');
  const blob = new Blob(['\ufeff' + text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = base + '.txt';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  toast('已导出 TXT 文件');
});

/* 快捷键：Ctrl+Shift+A 全选当前页 */
document.addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
    const editor = targetEditor();
    if (editor) {
      e.preventDefault();
      editor.focus();
      editor.setSelectionRange(0, editor.value.length);
      updateSelectionInfo();
    }
  }
});

document.addEventListener('selectionchange', () => {
  if (document.activeElement && document.activeElement.classList &&
      document.activeElement.classList.contains('page-editor')) {
    updateSelectionInfo();
  }
});

window.addEventListener('beforeunload', () => {
  if (state.worker) { try { state.worker.terminate(); } catch (e) { /* ignore */ } }
});
