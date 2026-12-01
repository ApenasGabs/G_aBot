import QRCode from "qrcode";

/**
 * Estado em memoria do QR Code de pareamento do WhatsApp.
 *
 * O socket Baileys publica o QR antes de `initWhatsappBot` resolver, entao o
 * HealthServer nao pode depender do controlador do bot para le-lo. Este modulo
 * e o ponto unico compartilhado entre os dois.
 */
let pendingQr = null;
let pendingQrUpdatedAt = null;

/**
 * Registra o QR mais recente emitido pelo Baileys.
 *
 * @param {string} qr
 */
export const setPendingQr = (qr) => {
  if (typeof qr !== "string" || !qr) return;
  pendingQr = qr;
  pendingQrUpdatedAt = new Date().toISOString();
};

/** Descarta o QR atual (conexao aberta, fechada ou sessao encerrada). */
export const clearPendingQr = () => {
  pendingQr = null;
  pendingQrUpdatedAt = null;
};

/**
 * @returns {{ qr: string | null, updatedAt: string | null }}
 */
export const getPendingQr = () => ({
  qr: pendingQr,
  updatedAt: pendingQrUpdatedAt,
});

/**
 * Renderiza o texto do QR como PNG.
 *
 * @param {string} qr
 * @returns {Promise<Buffer>}
 */
export const renderQrPng = (qr) =>
  QRCode.toBuffer(qr, { type: "png", width: 320, margin: 2 });
