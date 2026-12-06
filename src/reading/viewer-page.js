import { getDocument, GlobalWorkerOptions } from "/vendor/build/pdf.mjs";
import { EventBus, PDFFindController, PDFLinkService, PDFViewer } from "/vendor/web/pdf_viewer.mjs";

const LOADING_STATUS = "正在按原版排版…";
const MIN_SCALE = 0.4;
const MAX_SCALE = 3;
const SCALE_STEP = 1.15;

GlobalWorkerOptions.workerSrc = "/vendor/build/pdf.worker.mjs";

const status = document.getElementById("viewer-status");
const container = document.getElementById("viewerContainer");
const viewerElement = document.getElementById("viewer");
const picked = document.getElementById("picked");
const pageInput = document.getElementById("page-input");
const prevPage = document.getElementById("page-prev");
const nextPage = document.getElementById("page-next");

let lastSelectionKey = "";

function writeStatus(message) {
  if (status) status.textContent = message;
}

function pageElement(node) {
  const element = node && node.nodeType === Node.ELEMENT_NODE ? node : node && node.parentElement;
  if (!element || typeof element.closest !== "function") return null;
  return element.closest(".page");
}

function captureSelection() {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const startPage = pageElement(range.startContainer);
  const endPage = pageElement(range.endContainer);
  if (!startPage || startPage !== endPage) return;
  const quote = selection.toString();
  if (!quote.trim()) return;
  const page = Number(startPage.getAttribute("data-page-number"));
  if (!Number.isInteger(page) || page < 1) return;
  if (picked) picked.textContent = quote;
  window.__pendingHighlight = { page, quote };
  placeSelectionToolbar(range);
  const selectionKey = page + ":" + quote;
  if (selectionKey !== lastSelectionKey) {
    document.getElementById("note").value = "";
    document.getElementById("question").value = "";
  }
  lastSelectionKey = selectionKey;
}

function bindZoom(viewer) {
  const zoomIn = document.getElementById("zoom-in");
  const zoomOut = document.getElementById("zoom-out");
  function setScale(next) {
    const current = viewer.currentScale;
    if (!Number.isFinite(current) || current <= 0) return;
    viewer.currentScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
  }
  document.getElementById("zoom-fit").addEventListener("click", function () {
    viewer.currentScaleValue = "page-width";
  });
  if (zoomIn) zoomIn.addEventListener("click", function () {
    setScale(viewer.currentScale * SCALE_STEP);
  });
  if (zoomOut) zoomOut.addEventListener("click", function () {
    setScale(viewer.currentScale / SCALE_STEP);
  });
}

function placeSelectionToolbar(range) {
  const toolbar = document.getElementById("selection-toolbar");
  if (!toolbar) return;
  const rect = range.getBoundingClientRect();
  toolbar.hidden = false;
  const preferredTop = rect.top - toolbar.offsetHeight - 8;
  const top = Math.max(
    8,
    preferredTop < 8 ? Math.min(rect.bottom + 8, window.innerHeight - toolbar.offsetHeight - 8) : preferredTop,
  );
  const left = Math.max(8, Math.min(window.innerWidth - toolbar.offsetWidth - 8, rect.left));
  toolbar.style.top = `${top}px`;
  toolbar.style.left = `${left}px`;
}

function hideSelectionToolbar() {
  const toolbar = document.getElementById("selection-toolbar");
  if (toolbar) toolbar.hidden = true;
}

const selectionToolbar = document.getElementById("selection-toolbar");
if (selectionToolbar) {
  selectionToolbar.addEventListener("mousedown", function (event) {
    event.preventDefault();
  });
}

document.addEventListener("mouseup", captureSelection);
container.addEventListener("keyup", function (event) {
  if (event.shiftKey) captureSelection();
});
let selectionTimer;
document.addEventListener("selectionchange", function () {
  if (!window.matchMedia("(pointer: coarse)").matches) return;
  clearTimeout(selectionTimer);
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && container.contains(selection.anchorNode)) {
    selectionTimer = setTimeout(captureSelection, 180);
  }
});
document.addEventListener("mousedown", function (event) {
  const toolbar = document.getElementById("selection-toolbar");
  if (!toolbar || toolbar.hidden) return;
  if (event.target instanceof Node && toolbar.contains(event.target)) return;
  hideSelectionToolbar();
});

function locateQuote(page, quote) {
  const viewer = window.__pdfViewer;
  const eventBus = window.__pdfEventBus;
  if (!viewer || !eventBus) return;
  if (Number.isInteger(page) && page >= 1 && page <= viewer.pagesCount) viewer.currentPageNumber = page;
  const query = String(quote || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!query) return;
  eventBus.dispatch("find", {
    source: window,
    type: "",
    query,
    phraseSearch: true,
    caseSensitive: false,
    entireWord: false,
    highlightAll: true,
    findPrevious: false,
  });
}

window.__locateQuote = locateQuote;
window.__hideSelectionToolbar = hideSelectionToolbar;

async function openDocument() {
  if (!container || !viewerElement) {
    throw new Error("缺少 #viewerContainer 或 #viewer");
  }
  writeStatus(LOADING_STATUS);
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  const findController = new PDFFindController({ linkService, eventBus });
  const viewer = new PDFViewer({
    container,
    viewer: viewerElement,
    eventBus,
    linkService,
    findController,
    textLayerMode: 1,
    annotationEditorMode: 0,
  });
  linkService.setViewer(viewer);
  window.__pdfViewer = viewer;
  window.__pdfEventBus = eventBus;
  window.__pdfPage = 1;
  const documentId = typeof window.__documentId === "string" ? window.__documentId : "";
  const bookmarkKey = "learn-agent:reader-page:" + documentId;
  let pageReady = false;
  function publishPage(pageNumber) {
    if (!Number.isInteger(pageNumber) || pageNumber < 1) return;
    window.__pdfPage = pageNumber;
    if (pageReady && documentId) {
      try { localStorage.setItem(bookmarkKey, String(pageNumber)); } catch {}
    }
    pageInput.value = String(pageNumber);
    prevPage.disabled = pageNumber === 1;
    nextPage.disabled = pageNumber >= viewer.pagesCount;
    if (typeof window.__onPdfPage === "function") window.__onPdfPage(pageNumber);
  }
  eventBus.on("pagesinit", function () {
    viewer.currentScaleValue = "auto";
    const openAt = window.__openAt;
    if (openAt && Number.isInteger(openAt.page) && openAt.page >= 1) {
      locateQuote(openAt.page, openAt.quote || "");
    } else if (documentId) {
      try {
        const lastPage = Number(localStorage.getItem(bookmarkKey));
        if (lastPage > 1 && Number.isInteger(lastPage) && lastPage <= viewer.pagesCount) viewer.currentPageNumber = lastPage;
      } catch {}
    }
    pageReady = true;
    publishPage(viewer.currentPageNumber);
    if (status && status.textContent === LOADING_STATUS) status.textContent = "";
  });
  eventBus.on("pagechanging", function (evt) {
    publishPage(evt && evt.pageNumber);
  });
  document.getElementById("page-form").addEventListener("submit", function (event) {
    event.preventDefault();
    const page = pageInput.valueAsNumber;
    if (Number.isInteger(page) && page >= 1 && page <= viewer.pagesCount) {
      viewer.currentPageNumber = page;
      container.focus();
    }
  });
  prevPage.addEventListener("click", () => viewer.previousPage());
  nextPage.addEventListener("click", () => viewer.nextPage());
  bindZoom(viewer);
  const task = getDocument({
    url: documentId ? `/document.pdf?doc=${encodeURIComponent(documentId)}` : "/document.pdf",
    cMapUrl: "/vendor/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/vendor/standard_fonts/",
    disableRange: true,
    disableStream: true,
    isEvalSupported: false,
  });
  const pdf = await task.promise;
  viewer.setDocument(pdf);
  linkService.setDocument(pdf, null);
}

openDocument().catch(function (error) {
  writeStatus(error && error.message ? error.message : String(error));
});
